// Dual-stack Rust SSE streaming transport for Desktop & Android (docs/route-b-roadmap.md B0.2).
use std::collections::HashMap;
use std::future::Future;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri_plugin_http::reqwest::{self, header::{HeaderName, HeaderValue}};

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
const MAX_ERR_BODY: usize = 512;
const EARLY_ABORT_TTL: Duration = Duration::from_secs(30);
const MAX_EARLY_ABORTS: usize = 256;
/// Throttle for `StreamEvent::Activity` (one IPC frame at most this often while bytes flow).
const ACTIVITY_EVERY: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StreamEvent {
  Delta { text: String },
  Usage { input: u64, output: u64 },
  /// Raw bytes still arriving (reasoning / heartbeats) — renews the front-end idle timeout.
  Activity,
  Done,
  Error {
    code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    message: String,
  },
}

fn err_ev(code: &str, status: Option<u16>, msg: impl Into<String>) -> StreamEvent {
  StreamEvent::Error { code: code.into(), status, message: msg.into() }
}

// Race-free multi-waiter cancellation token backed by tokio::sync::watch.
struct CancelToken {
  tx: tokio::sync::watch::Sender<bool>,
}

impl CancelToken {
  fn new(cancelled: bool) -> Self {
    let (tx, _rx) = tokio::sync::watch::channel(cancelled);
    Self { tx }
  }
  fn cancel(&self) {
    let _ = self.tx.send_replace(true);
  }
  fn is_cancelled(&self) -> bool {
    *self.tx.borrow()
  }
  async fn wait_cancelled(&self) {
    let mut rx = self.tx.subscribe();
    let _ = rx.wait_for(|&v| v).await;
  }
}

async fn until_cancel<T>(tok: &CancelToken, fut: impl Future<Output = T>) -> Option<T> {
  tokio::select! {
    biased;
    _ = tok.wait_cancelled() => None,
    out = fut => Some(out),
  }
}

#[derive(Default)]
struct ActiveState {
  active: HashMap<String, Arc<CancelToken>>,
  early_aborts: HashMap<String, Instant>,
}

static STATE: OnceLock<Mutex<ActiveState>> = OnceLock::new();
fn state_lock() -> &'static Mutex<ActiveState> {
  STATE.get_or_init(|| Mutex::new(ActiveState::default()))
}

fn prune_early(early: &mut HashMap<String, Instant>, now: Instant, make_room: bool) {
  early.retain(|_, ts| now.saturating_duration_since(*ts) < EARLY_ABORT_TTL);
  let limit = if make_room { MAX_EARLY_ABORTS.saturating_sub(1) } else { MAX_EARLY_ABORTS };
  while early.len() > limit {
    if let Some(oldest) = early.iter().min_by_key(|(_, ts)| *ts).map(|(k, _)| k.clone()) {
      early.remove(&oldest);
    } else {
      break;
    }
  }
}

struct ActiveGuard {
  id: String,
  token: Arc<CancelToken>,
}

impl Drop for ActiveGuard {
  fn drop(&mut self) {
    let mut st = state_lock().lock().unwrap_or_else(|e| e.into_inner());
    if st.active.get(&self.id).is_some_and(|cur| Arc::ptr_eq(cur, &self.token)) {
      st.active.remove(&self.id);
    }
  }
}

fn register_active(request_id: String) -> ActiveGuard {
  let now = Instant::now();
  let (token, prev) = {
    let mut st = state_lock().lock().unwrap_or_else(|e| e.into_inner());
    prune_early(&mut st.early_aborts, now, false);
    let early = st.early_aborts.remove(&request_id).is_some();
    let token = Arc::new(CancelToken::new(early));
    let prev = st.active.insert(request_id.clone(), token.clone());
    (token, prev)
  };
  if let Some(old) = prev {
    old.cancel();
  }
  ActiveGuard { id: request_id, token }
}

fn is_local_or_private_host(host: &str) -> bool {
  if let Ok(ip) = host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() {
    return match ip {
      IpAddr::V4(v4) => {
        let [a, b, ..] = v4.octets();
        v4.is_loopback() || v4.is_private() || v4.is_link_local() || (a == 100 && (64..=127).contains(&b))
      }
      IpAddr::V6(v6) => {
        let s0 = v6.segments()[0];
        v6.is_loopback() || (s0 & 0xfe00) == 0xfc00 || (s0 & 0xffc0) == 0xfe80
      }
    };
  }
  let l = host.to_ascii_lowercase();
  l == "localhost" || (!l.starts_with('.') && (l.ends_with(".local") || l.ends_with(".lan") || l.ends_with(".ts.net")))
}

pub(crate) fn validate_url(raw: &str) -> Result<(reqwest::Url, bool), String> {
  let url = reqwest::Url::parse(raw.trim()).map_err(|e| format!("invalid url: {e}"))?;
  let host = url.host_str().filter(|h| !h.is_empty()).ok_or("invalid url: missing host")?;
  let is_local = is_local_or_private_host(host);
  match url.scheme() {
    "https" => Ok((url, is_local)),
    "http" if is_local => Ok((url, true)),
    _ => Err("invalid url: only https or local http allowed".into()),
  }
}

enum JsonSplit { Ok(Vec<Value>), Incomplete, Invalid }

fn extract_json_objects(raw: &str) -> JsonSplit {
  let trimmed = raw.trim_end();
  let s = trimmed.strip_suffix("[DONE]")
    .and_then(|p| p.trim_end().strip_suffix("data:"))
    .map(str::trim_end).unwrap_or(trimmed).trim();
  if s.is_empty() { return JsonSplit::Ok(Vec::new()); }
  if !s.starts_with('{') && !s.starts_with('[') { return JsonSplit::Invalid; }
  let mut items = Vec::new();
  for res in serde_json::Deserializer::from_str(s).into_iter::<Value>() {
    match res {
      Ok(v) => items.push(v),
      Err(e) if e.is_eof() => return JsonSplit::Incomplete,
      Err(_) => return JsonSplit::Invalid,
    }
  }
  JsonSplit::Ok(items)
}

fn looks_json(s: &str) -> bool { matches!(s.trim_start().as_bytes().first(), Some(b'{' | b'[')) }

fn text_from_content(val: &Value) -> String {
  if let Some(s) = val.as_str() { return s.to_string(); }
  val.as_array().map(|a| a.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect()).unwrap_or_default()
}

#[derive(Default)]
pub(crate) struct SseParser {
  raw_buf: Vec<u8>,
  data_buf: String,
  plain_buf: String,
  seen_first_line: bool,
  seen_sse: bool,
  plain_failed: bool,
  done: bool,
  emitted_text: bool,
  /// A JSON-looking frame failed to parse: corruption, the stream stops right there.
  had_parse_error: bool,
  /// Non-JSON payload / unrecognised JSON (heartbeats, vendor frames): only an error when no text came.
  saw_unknown: bool,
  usage_in: u64,
  usage_out: u64,
}

impl SseParser {
  pub(crate) fn new() -> Self { Self::default() }
  pub(crate) fn is_done(&self) -> bool { self.done }

  fn finalize(&mut self, emit: &mut impl FnMut(StreamEvent)) {
    if self.done { return; }
    self.done = true;
    if self.had_parse_error || (self.saw_unknown && !self.emitted_text) {
      emit(err_ev("http_fallback", None, if self.emitted_text { "SSE stream interrupted" } else { "SSE parse error" }));
    } else {
      emit(StreamEvent::Done);
    }
  }

  fn bad_payload(&mut self, text: &str, emit: &mut impl FnMut(StreamEvent)) {
    if looks_json(text) { self.had_parse_error = true; self.finalize(emit); } else { self.saw_unknown = true; }
  }

  fn emit_delta(&mut self, text: String, emit: &mut impl FnMut(StreamEvent)) -> bool {
    if text.is_empty() { return false; }
    self.emitted_text = true;
    emit(StreamEvent::Delta { text });
    true
  }

  fn update_usage(&mut self, inp: Option<u64>, out: Option<u64>, emit: &mut impl FnMut(StreamEvent)) -> bool {
    let mut changed = false;
    if let Some(i) = inp { self.usage_in = i; changed = true; }
    if let Some(o) = out { self.usage_out = o; changed = true; }
    if changed { emit(StreamEvent::Usage { input: self.usage_in, output: self.usage_out }); }
    changed
  }

  fn apply_value(&mut self, val: &Value, emit: &mut impl FnMut(StreamEvent)) -> bool {
    if self.done { return true; }
    if let Some(arr) = val.as_array() { return arr.iter().fold(false, |acc, v| self.apply_value(v, emit) || acc); }
    let Some(obj) = val.as_object() else { return false; };
    let (mut recognized, mut emitted_delta) = (false, false);

    if let Some(choices) = obj.get("choices").and_then(Value::as_array) {
      recognized = true;
      if let Some(c0) = choices.first() {
        if let Some(c) = c0.pointer("/delta/content") { emitted_delta |= self.emit_delta(text_from_content(c), emit); }
        if !emitted_delta {
          if let Some(c) = c0.pointer("/message/content") { emitted_delta |= self.emit_delta(text_from_content(c), emit); }
        }
        if !emitted_delta {
          if let Some(s) = c0.get("text").and_then(Value::as_str) { emitted_delta |= self.emit_delta(s.into(), emit); }
        }
      }
    }
    if let Some(ev_type) = obj.get("type").and_then(Value::as_str) {
      if matches!(ev_type, "message_start" | "message_delta" | "message_stop" | "content_block_start" | "content_block_delta" | "content_block_stop" | "ping") {
        recognized = true;
        match ev_type {
          "content_block_delta" => if let Some(s) = val.pointer("/delta/text").and_then(Value::as_str) { emitted_delta |= self.emit_delta(s.into(), emit); },
          "content_block_start" => if let Some(s) = val.pointer("/content_block/text").and_then(Value::as_str) { emitted_delta |= self.emit_delta(s.into(), emit); },
          "message_start" => if let Some(u) = val.pointer("/message/usage") {
            self.update_usage(u.get("input_tokens").and_then(Value::as_u64), u.get("output_tokens").and_then(Value::as_u64), emit);
          },
          _ => {}
        }
      }
    }
    if let Some(content) = obj.get("content").filter(|v| v.is_array()) {
      recognized = true; emitted_delta |= self.emit_delta(text_from_content(content), emit);
    }
    if let Some(cands) = obj.get("candidates").and_then(Value::as_array) {
      recognized = true;
      if let Some(parts) = cands.first().and_then(|c| c.pointer("/content/parts")) { emitted_delta |= self.emit_delta(text_from_content(parts), emit); }
    }
    if let Some(u) = obj.get("usage").filter(|v| v.is_object()) {
      let inp = u.get("prompt_tokens").or_else(|| u.get("input_tokens")).and_then(Value::as_u64);
      let out = u.get("completion_tokens").or_else(|| u.get("output_tokens")).and_then(Value::as_u64);
      recognized |= self.update_usage(inp, out, emit);
    }
    if let Some(u) = obj.get("usageMetadata").filter(|v| v.is_object()) {
      recognized |= self.update_usage(u.get("promptTokenCount").and_then(Value::as_u64), u.get("candidatesTokenCount").and_then(Value::as_u64), emit);
    }
    if !emitted_delta {
      if let Some(err) = obj.get("error").filter(|v| !v.is_null()) {
        let msg = err.as_str().or_else(|| err.get("message").and_then(Value::as_str)).map(str::to_string).unwrap_or_else(|| err.to_string());
        self.done = true; emit(err_ev("http", None, msg)); return true;
      }
    }
    recognized || emitted_delta
  }

  fn parse_and_apply(&mut self, text: &str, emit: &mut impl FnMut(StreamEvent)) -> Option<bool> {
    match extract_json_objects(text) {
      JsonSplit::Ok(items) if !items.is_empty() => {
        for v in items { if self.done { break; } if !self.apply_value(&v, emit) { self.saw_unknown = true; } }
        Some(true)
      }
      JsonSplit::Incomplete => None,
      _ => Some(false),
    }
  }

  fn flush_data_buf(&mut self, final_flush: bool, emit: &mut impl FnMut(StreamEvent)) {
    let trimmed = std::mem::take(&mut self.data_buf);
    let t = trimmed.trim();
    if t.is_empty() || self.done { return; }
    if t == "[DONE]" { self.finalize(emit); return; }
    match self.parse_and_apply(t, emit) {
      Some(true) => {}
      None if !final_flush => self.data_buf = t.to_string(),
      _ => self.bad_payload(t, emit),
    }
  }

  fn push_buf_and_parse(buf: &mut String, line: &str, stop_plain_on_err: bool, parser: &mut Self, emit: &mut impl FnMut(StreamEvent)) {
    let sep = usize::from(!buf.is_empty());
    if buf.len() + sep + line.len() > MAX_LINE_BYTES {
      buf.clear();
      parser.done = true;
      emit(err_ev("http_fallback", None, "SSE frame too large"));
      return;
    }
    if sep == 1 { buf.push('\n'); }
    buf.push_str(line);
    let owned = std::mem::take(buf);
    match parser.parse_and_apply(&owned, emit) {
      Some(true) => {}
      None => *buf = owned,
      Some(false) => {
        if stop_plain_on_err { parser.plain_failed = true; }
        parser.bad_payload(&owned, emit);
      }
    }
  }

  fn decode_line(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
  }

  fn process_line(&mut self, raw: &str, emit: &mut impl FnMut(StreamEvent)) {
    if self.done { return; }
    let mut line = raw.strip_suffix('\r').unwrap_or(raw);
    if !self.seen_first_line { self.seen_first_line = true; line = line.strip_prefix('\u{FEFF}').unwrap_or(line); }
    if line.is_empty() { if !self.data_buf.is_empty() { self.flush_data_buf(false, emit); } return; }
    if line.starts_with(':') { self.seen_sse = true; return; }
    if let Some(rest) = line.strip_prefix("data:") {
      self.seen_sse = true;
      let val = rest.strip_prefix(' ').unwrap_or(rest);
      if val.trim() == "[DONE]" {
        if !self.data_buf.is_empty() { self.flush_data_buf(true, emit); }
        self.finalize(emit);
        return;
      }
      if val.trim().is_empty() && self.data_buf.is_empty() { return; }
      let mut buf = std::mem::take(&mut self.data_buf);
      Self::push_buf_and_parse(&mut buf, val, false, self, emit);
      self.data_buf = buf;
      return;
    }
    if line.starts_with("event:") || line.starts_with("id:") || line.starts_with("retry:") {
      self.seen_sse = true;
      if line.starts_with("event:") && !self.data_buf.is_empty() { self.flush_data_buf(true, emit); }
      return;
    }
    if self.seen_sse {
      if !self.data_buf.is_empty() {
        let mut buf = std::mem::take(&mut self.data_buf);
        Self::push_buf_and_parse(&mut buf, line, false, self, emit);
        self.data_buf = buf;
      } else if looks_json(line) && self.parse_and_apply(line, emit) != Some(true) {
        self.bad_payload(line, emit);
      } // else: an unknown SSE field (`x-trace-id: …`) — ignored, as the SSE spec says
      return;
    }
    if self.plain_failed { return; }
    let mut buf = std::mem::take(&mut self.plain_buf);
    Self::push_buf_and_parse(&mut buf, line, true, self, emit);
    self.plain_buf = buf;
  }

  pub(crate) fn push_bytes(&mut self, bytes: &[u8], emit: &mut impl FnMut(StreamEvent)) {
    if self.done || bytes.is_empty() { return; }
    if self.raw_buf.len() + bytes.len() > MAX_LINE_BYTES {
      self.done = true; emit(err_ev("http_fallback", None, "SSE frame too large")); return;
    }
    self.raw_buf.extend_from_slice(bytes);
    while let Some(pos) = self.raw_buf.iter().position(|&b| b == b'\n') {
      let mut lb: Vec<u8> = self.raw_buf.drain(..=pos).collect();
      lb.pop();
      self.process_line(&Self::decode_line(lb), emit);
      if self.done { return; }
    }
  }

  pub(crate) fn finish(&mut self, emit: &mut impl FnMut(StreamEvent)) {
    if self.done { return; }
    if !self.raw_buf.is_empty() { let rem = std::mem::take(&mut self.raw_buf); self.process_line(&Self::decode_line(rem), emit); }
    if !self.data_buf.is_empty() && !self.done { self.flush_data_buf(true, emit); }
    if !self.plain_buf.trim().is_empty() && !self.done {
      let rem = std::mem::take(&mut self.plain_buf);
      if self.parse_and_apply(&rem, emit) != Some(true) { self.bad_payload(&rem, emit); }
    }
    if self.done { return; }
    self.finalize(emit);
  }
}

pub(crate) async fn stream_request(
  request_id: String, url: String, headers: HashMap<String, String>, body: String, mut emit: impl FnMut(StreamEvent),
) -> Result<(), String> {
  if request_id.trim().is_empty() { return Err("empty request_id".into()); }
  let (parsed_url, is_local) = validate_url(&url)?;
  let guard = register_active(request_id);
  let token = guard.token.clone();
  if token.is_cancelled() {
    emit(err_ev("aborted", None, "aborted"));
    return Ok(());
  }

  let mut builder = reqwest::Client::builder()
    .redirect(reqwest::redirect::Policy::none())
    .connect_timeout(Duration::from_secs(15))
    .read_timeout(Duration::from_secs(60));
  if is_local { builder = builder.no_proxy(); }
  let client = builder.build().map_err(|e| e.to_string())?;

  let mut req = client.post(parsed_url).body(body);
  if !headers.keys().any(|k| k.eq_ignore_ascii_case("accept")) { req = req.header("Accept", "text/event-stream, application/json"); }
  for (k, v) in headers {
    let name = HeaderName::from_bytes(k.as_bytes()).map_err(|e| format!("invalid header name: {e}"))?;
    let val = HeaderValue::from_str(&v).map_err(|e| format!("invalid header value: {e}"))?;
    req = req.header(name, val);
  }

  let Some(send_res) = until_cancel(&token, req.send()).await else { emit(err_ev("aborted", None, "aborted")); return Ok(()); };
  let mut resp = match send_res {
    Ok(r) => r,
    Err(e) => { emit(err_ev(if e.is_timeout() { "timeout" } else { "network" }, None, e.to_string())); return Ok(()); }
  };

  let status = resp.status();
  if !status.is_success() {
    let Some(t_res) = until_cancel(&token, resp.text()).await else { emit(err_ev("aborted", None, "aborted")); return Ok(()); };
    let st = status.as_u16();
    let code = if matches!(st, 400 | 405 | 501) { "http_fallback" } else { "http" };
    let msg: String = t_res.unwrap_or_default().trim().chars().take(MAX_ERR_BODY).collect();
    emit(err_ev(code, Some(st), if msg.is_empty() { format!("HTTP {st}") } else { msg }));
    return Ok(());
  }

  let mut parser = SseParser::new();
  let mut last_activity = Instant::now();
  loop {
    let Some(chunk) = until_cancel(&token, resp.chunk()).await else { emit(err_ev("aborted", None, "aborted")); return Ok(()); };
    match chunk {
      Ok(Some(bytes)) => {
        parser.push_bytes(&bytes, &mut emit);
        if parser.is_done() { break; }
        if last_activity.elapsed() >= ACTIVITY_EVERY { last_activity = Instant::now(); emit(StreamEvent::Activity); }
      }
      Ok(None) => break,
      Err(e) => {
        let code = if token.is_cancelled() { "aborted" } else if e.is_timeout() { "timeout" } else { "network" };
        emit(err_ev(code, None, e.to_string()));
        return Ok(());
      }
    }
  }
  if !parser.is_done() && token.is_cancelled() {
    emit(err_ev("aborted", None, "aborted"));
    return Ok(());
  }
  parser.finish(&mut emit);
  Ok(())
}

#[tauri::command]
pub async fn ai_chat_stream(
  request_id: String, url: String, headers: HashMap<String, String>, body: String, on_event: tauri::ipc::Channel<StreamEvent>,
) -> Result<(), String> {
  stream_request(request_id, url, headers, body, |ev| { let _ = on_event.send(ev); }).await
}

#[tauri::command]
pub async fn ai_chat_abort(request_id: String) -> Result<(), String> {
  let active_tok = {
    let mut st = state_lock().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(tok) = st.active.remove(&request_id) {
      Some(tok)
    } else {
      if !request_id.trim().is_empty() {
        let now = Instant::now();
        prune_early(&mut st.early_aborts, now, true);
        st.early_aborts.insert(request_id, now);
      }
      None
    }
  };
  if let Some(tok) = active_tok {
    tok.cancel();
  }
  Ok(())
}

#[cfg(test)]
#[path = "ai_stream_tests.rs"]
mod tests;
