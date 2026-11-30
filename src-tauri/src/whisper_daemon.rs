// Optional desktop local whisper-server daemon (B2.3):
// Strictly loopback-only (`127.0.0.1:0`, NEVER `0.0.0.0`), reuses already-installed
// Whisper `.bin` model from `whisper_setup`, auto-terminates after 5 minutes idle,
// and gracefully reports unavailable when `whisper-server` is not installed.
use std::time::Duration;

pub const IDLE_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
  pub available: bool,
  pub running: bool,
  pub endpoint: Option<String>,
  pub model: Option<String>,
  pub server_path: Option<String>,
  pub idle_timeout_secs: u64,
}

#[cfg(not(target_os = "android"))]
#[path = "whisper_daemon_pid.rs"]
mod pid;

#[cfg(not(target_os = "android"))]
mod desktop {
  use super::pid::{
    cleanup_stale_pid_file_with, default_pid_file, is_pid_alive, is_whisper_server_pid,
    remove_pid_file_if_matches, terminate_pid, write_pid_file,
  };
  pub(crate) use super::pid::cleanup_stale_on_startup;
  use super::{DaemonStatus, IDLE_TIMEOUT};
  use crate::cloud_asr::form_body;
  use crate::import::Word;
  use crate::whisper_setup::{self, Tier};
  use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
  use std::path::{Path, PathBuf};
  use std::process::{Child, Stdio};
  use std::sync::{Mutex, OnceLock};
  use std::time::{Duration, Instant};
  use tauri_plugin_http::reqwest;

  const LOOPBACK_HOST: &str = "127.0.0.1";
  const WATCHDOG_POLL: Duration = Duration::from_secs(10);

  pub(crate) fn validate_bind_addr(addr: &SocketAddr) -> Result<(), String> {
    match addr.ip() {
      IpAddr::V4(ip) if ip == Ipv4Addr::LOCALHOST => Ok(()),
      other => Err(format!("whisper_daemon:refused non-loopback bind {other}")),
    }
  }

  pub(crate) fn reserve_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
      .map_err(|e| format!("whisper_daemon:bind {e}"))?;
    let local = listener.local_addr().map_err(|e| format!("whisper_daemon:addr {e}"))?;
    validate_bind_addr(&local)?;
    let port = local.port();
    if port == 0 {
      return Err("whisper_daemon:ephemeral port zero".into());
    }
    drop(listener);
    Ok(port)
  }

  pub(crate) fn is_idle_expired(last_used: Instant, now: Instant, timeout: Duration) -> bool {
    now.checked_duration_since(last_used).is_some_and(|d| d >= timeout)
  }

  pub(crate) fn build_server_args(model: &Path, port: u16) -> Vec<String> {
    vec![
      "-m".into(), model.to_string_lossy().into_owned(),
      "--host".into(), LOOPBACK_HOST.into(),
      "--port".into(), port.to_string(),
    ]
  }

  pub(crate) fn find_whisper_server() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "whisper-server.exe" } else { "whisper-server" };
    let parts = whisper_setup::parts_dir();
    [parts.join(exe), parts.join("Release").join(exe), parts.join("vulkan").join(exe)]
      .into_iter()
      .find(|p| p.is_file())
      .or_else(|| crate::import::find_bin("whisper-server").ok())
  }

  pub(crate) fn find_installed_model(tier: Tier) -> Option<PathBuf> {
    if let Some(parts) = whisper_setup::find(tier, false) {
      return Some(parts.model);
    }
    let parts_dir = whisper_setup::parts_dir();
    let cache_dir = crate::paths::home_dir().unwrap_or_default().join(".cache/whisper.cpp");
    let names: &[&str] = match tier {
      Tier::Standard => &["ggml-large-v3-turbo-q5_0.bin", "ggml-large-v3-turbo.bin"],
      Tier::Light => &["ggml-small-q5_1.bin", "ggml-small.bin"],
    };
    for name in names {
      for dir in [&parts_dir, &cache_dir] {
        let p = dir.join(name);
        if p.is_file() { return Some(p); }
      }
    }
    None
  }

  pub(crate) struct RunningDaemon {
    child: Child,
    port: u16,
    model: PathBuf,
    server: PathBuf,
    pid_file: Option<PathBuf>,
    last_used: Instant,
    idle_timeout: Duration,
    generation: u64,
  }

  impl RunningDaemon {
    #[cfg(test)]
    pub(crate) fn new_for_test(child: Child, port: u16, last_used: Instant, idle_timeout: Duration, generation: u64) -> Self {
      Self { child, port, model: PathBuf::from("test-model.bin"), server: PathBuf::from("whisper-server"), pid_file: None, last_used, idle_timeout, generation }
    }
    fn is_alive(&mut self) -> bool { matches!(self.child.try_wait(), Ok(None)) }
    fn endpoint(&self) -> String { format!("http://{LOOPBACK_HOST}:{}", self.port) }
    fn to_status(&self) -> DaemonStatus {
      DaemonStatus {
        available: true, running: true, endpoint: Some(self.endpoint()),
        model: Some(self.model.to_string_lossy().into_owned()),
        server_path: Some(self.server.to_string_lossy().into_owned()),
        idle_timeout_secs: self.idle_timeout.as_secs(),
      }
    }
  }

  impl Drop for RunningDaemon {
    fn drop(&mut self) {
      let pid = self.child.id();
      let _ = self.child.kill();
      let _ = self.child.wait();
      if let Some(pid_path) = self.pid_file.as_deref() {
        remove_pid_file_if_matches(pid_path, pid);
      }
    }
  }

  #[derive(Default)]
  pub(crate) struct DaemonManager {
    running: Option<RunningDaemon>,
    generation: u64,
    pid_file_override: Option<PathBuf>,
  }

  impl DaemonManager {
    fn pid_file(&self) -> PathBuf {
      self.pid_file_override.clone().unwrap_or_else(default_pid_file)
    }
    #[cfg(test)]
    pub(crate) fn with_pid_file_for_test(pid_file: PathBuf) -> Self {
      Self { running: None, generation: 0, pid_file_override: Some(pid_file) }
    }
    pub(crate) fn reap_if_idle(&mut self, now: Instant) -> bool {
      let dead = self.running.as_mut().is_some_and(|d| !d.is_alive() || is_idle_expired(d.last_used, now, d.idle_timeout));
      if dead { self.running = None; }
      dead
    }

    pub(crate) fn stop(&mut self) { self.running = None; }

    pub(crate) fn status(&mut self, tier: Tier) -> DaemonStatus {
      self.reap_if_idle(Instant::now());
      if let Some(d) = self.running.as_ref() {
        return d.to_status();
      }
      let server = find_whisper_server();
      let model = find_installed_model(tier);
      DaemonStatus {
        available: server.is_some() && model.is_some(),
        running: false,
        endpoint: None,
        model: model.map(|p| p.to_string_lossy().into_owned()),
        server_path: server.map(|p| p.to_string_lossy().into_owned()),
        idle_timeout_secs: IDLE_TIMEOUT.as_secs(),
      }
    }

    pub(crate) fn start_with_paths(
      &mut self,
      server: Option<PathBuf>,
      model: Option<PathBuf>,
      idle_timeout: Duration,
    ) -> Result<(DaemonStatus, Option<u64>), String> {
      let now = Instant::now();
      self.reap_if_idle(now);
      let Some(server) = server.filter(|p| p.is_file()) else { return Err("missing:whisper-server".into()); };
      let Some(model) = model.filter(|p| p.is_file()) else { return Err("missing:model".into()); };
      if let Some(d) = self.running.as_mut() {
        if d.model == model && d.server == server && d.is_alive() {
          d.last_used = now;
          return Ok((d.to_status(), None));
        }
        self.running = None;
      }

      let pid_path = self.pid_file();
      let _ = cleanup_stale_pid_file_with(&pid_path, std::process::id(), is_pid_alive, is_whisper_server_pid, terminate_pid);

      let port = reserve_loopback_port()?;
      let mut cmd = crate::paths::command(&server);
      cmd.args(build_server_args(&model, port))
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
      let child = cmd.spawn().map_err(|e| format!("whisper_daemon:spawn {e}"))?;
      write_pid_file(&pid_path, child.id());
      self.generation = self.generation.wrapping_add(1).max(1);
      let gen = self.generation;
      let daemon = RunningDaemon { child, port, model, server, pid_file: Some(pid_path), last_used: now, idle_timeout, generation: gen };
      let status = daemon.to_status();
      self.running = Some(daemon);
      Ok((status, Some(gen)))
    }

    #[cfg(test)]
    pub(crate) fn attach_for_test(&mut self, daemon: RunningDaemon) { self.running = Some(daemon); }
    #[cfg(test)]
    pub(crate) fn is_running_for_test(&self) -> bool { self.running.is_some() }
  }

  static MANAGER: OnceLock<Mutex<DaemonManager>> = OnceLock::new();
  fn manager() -> &'static Mutex<DaemonManager> { MANAGER.get_or_init(|| Mutex::new(DaemonManager::default())) }

  fn spawn_watchdog(generation: u64) {
    let _ = std::thread::Builder::new().name("whisper-daemon-idle".into()).spawn(move || loop {
      std::thread::sleep(WATCHDOG_POLL);
      let mut guard = manager().lock().unwrap_or_else(|e| e.into_inner());
      if !guard.running.as_ref().is_some_and(|d| d.generation == generation) || guard.reap_if_idle(Instant::now()) {
        break;
      }
    });
  }

  fn parse_tier(model: Option<String>) -> Tier {
    model.as_deref().and_then(|m| Tier::parse(m).ok()).unwrap_or(Tier::Standard)
  }

  pub fn status(model: Option<String>) -> DaemonStatus {
    manager().lock().unwrap_or_else(|e| e.into_inner()).status(parse_tier(model))
  }

  pub fn start(model: Option<String>) -> Result<DaemonStatus, String> {
    let tier = parse_tier(model);
    let (status, gen_opt) = manager()
      .lock().unwrap_or_else(|e| e.into_inner())
      .start_with_paths(find_whisper_server(), find_installed_model(tier), IDLE_TIMEOUT)?;
    if let Some(gen) = gen_opt { spawn_watchdog(gen); }
    Ok(status)
  }

  pub fn stop() -> DaemonStatus {
    let mut guard = manager().lock().unwrap_or_else(|e| e.into_inner());
    guard.stop();
    guard.status(Tier::Standard)
  }

  pub fn shutdown_on_exit() {
    if let Some(m) = MANAGER.get() {
      m.lock().unwrap_or_else(|e| e.into_inner()).stop();
    }
  }

  #[derive(serde::Deserialize)]
  struct DaemonWord { word: String, #[serde(default)] start: f64, #[serde(default)] end: f64 }
  #[derive(serde::Deserialize)]
  struct DaemonSeg { #[serde(default)] start: f64, #[serde(default)] end: f64, #[serde(default)] text: String, #[serde(default)] words: Vec<DaemonWord> }
  #[derive(serde::Deserialize)]
  struct DaemonResp {
    #[serde(default)] text: Option<String>,
    #[serde(default)] words: Option<Vec<DaemonWord>>,
    #[serde(default)] segments: Option<Vec<DaemonSeg>>,
    #[serde(default)] error: Option<serde_json::Value>,
  }

  fn sec_to_ms(s: f64) -> u32 {
    if !s.is_finite() || s <= 0.0 { 0 } else { (s * 1000.0).round().min(u32::MAX as f64) as u32 }
  }

  fn map_words<'a>(iter: impl Iterator<Item = &'a DaemonWord>) -> Vec<Word> {
    iter.filter_map(|w| {
      let s = w.word.trim();
      if s.is_empty() || s.starts_with("[_") { return None; }
      let from = sec_to_ms(w.start);
      Some(Word { w: s.to_string(), from, to: sec_to_ms(w.end).max(from) })
    }).collect()
  }

  pub(crate) fn parse_inference_json(body: &str) -> Option<Vec<Word>> {
    let resp: DaemonResp = serde_json::from_str(body).ok()?;
    if resp.error.is_some() || (resp.text.is_none() && resp.words.is_none() && resp.segments.is_none()) { return None; }
    if let Some(ws) = resp.words.as_ref().map(|w| map_words(w.iter())).filter(|w| !w.is_empty()) { return Some(ws); }
    if let Some(segs) = resp.segments.as_ref() {
      let nested = map_words(segs.iter().flat_map(|s| s.words.iter()));
      if !nested.is_empty() { return Some(nested); }
      let mut out = Vec::new();
      for seg in segs {
        let toks: Vec<&str> = seg.text.split_whitespace().filter(|t| !t.starts_with("[_")).collect();
        if toks.is_empty() { continue; }
        let (f0, f1) = (sec_to_ms(seg.start), sec_to_ms(seg.end).max(sec_to_ms(seg.start)));
        let (span, n) = ((f1 - f0) as f64, toks.len() as f64);
        for (i, tok) in toks.into_iter().enumerate() {
          let from = f0 + ((span * i as f64) / n).round() as u32;
          let to = (f0 + ((span * (i + 1) as f64) / n).round() as u32).max(from);
          out.push(Word { w: tok.to_string(), from, to });
        }
      }
      if !out.is_empty() { return Some(out); }
    }
    Some(resp.text.as_deref().unwrap_or("").split_whitespace()
      .filter(|t| !t.starts_with("[_"))
      .map(|t| Word { w: t.to_string(), from: 0, to: 0 }).collect())
  }

  fn wait_loopback_ready(port: u16, max_wait: Duration) -> bool {
    let (deadline, addr) = (Instant::now() + max_wait, SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port));
    while Instant::now() < deadline {
      if TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok() { return true; }
      let alive = manager().lock().unwrap_or_else(|e| e.into_inner())
        .running.as_mut().is_some_and(|d| d.port == port && d.is_alive());
      if !alive { return false; }
      std::thread::sleep(Duration::from_millis(50));
    }
    false
  }

  fn run_async<F: std::future::Future>(fut: F) -> F::Output {
    if let Ok(handle) = tokio::runtime::Handle::try_current() { handle.block_on(fut) }
    else { tauri::async_runtime::block_on(fut) }
  }

  pub(crate) fn post_inference_to_endpoint(endpoint: &str, wav_bytes: &[u8], language: Option<&str>) -> Option<Vec<Word>> {
    let url = format!("{}/inference", endpoint.trim_end_matches('/'));
    let boundary = format!("lc{}", uuid::Uuid::new_v4().simple());
    let mut fields = vec![("response_format", "verbose_json"), ("temperature", "0.0"), ("word_timestamps", "true")];
    if let Some(lang) = language.map(str::trim).filter(|l| !l.is_empty() && *l != "auto") { fields.push(("language", lang)); }
    let body = form_body(&boundary, &fields, (wav_bytes, "shadow.wav", "audio/wav"));
    let client = reqwest::Client::builder().no_proxy()
      .connect_timeout(Duration::from_secs(5)).timeout(Duration::from_secs(30)).build().ok()?;
    let text = run_async(async move {
      let res = client.post(&url).header("Content-Type", format!("multipart/form-data; boundary={boundary}")).body(body).send().await.ok()?;
      res.status().is_success().then(|| res.text())?.await.ok()
    })?;
    parse_inference_json(&text)
  }

  pub(crate) fn try_transcribe_wav(model_path: &Path, wav_path: &Path, language: Option<&str>) -> Option<Vec<Word>> {
    let server = find_whisper_server()?;
    if !model_path.is_file() || !wav_path.is_file() { return None; }
    let (endpoint, port, freshly_spawned) = {
      let mut guard = manager().lock().unwrap_or_else(|e| e.into_inner());
      let (status, gen_opt) = guard.start_with_paths(Some(server), Some(model_path.to_path_buf()), IDLE_TIMEOUT).ok()?;
      let port = guard.running.as_ref()?.port;
      if let Some(gen) = gen_opt { spawn_watchdog(gen); }
      (status.endpoint?, port, gen_opt.is_some())
    };
    if freshly_spawned && !wait_loopback_ready(port, Duration::from_secs(5)) { return None; }
    let wav_bytes = std::fs::read(wav_path).ok()?;
    let words = post_inference_to_endpoint(&endpoint, &wav_bytes, language)?;
    if let Some(d) = manager().lock().unwrap_or_else(|e| e.into_inner()).running.as_mut() { d.last_used = Instant::now(); }
    Some(words)
  }
}

#[cfg(not(target_os = "android"))]
pub fn shutdown_on_exit() { desktop::shutdown_on_exit(); }
#[cfg(target_os = "android")]
pub fn shutdown_on_exit() {}

#[cfg(not(target_os = "android"))]
pub fn cleanup_stale_on_startup() { desktop::cleanup_stale_on_startup(); }
#[cfg(target_os = "android")]
pub fn cleanup_stale_on_startup() {}

#[cfg(not(target_os = "android"))]
pub(crate) fn try_transcribe_wav(model_path: &std::path::Path, wav_path: &std::path::Path, language: Option<&str>) -> Option<Vec<crate::import::Word>> {
  desktop::try_transcribe_wav(model_path, wav_path, language)
}
#[cfg(all(test, not(target_os = "android")))]
pub(crate) fn parse_inference_json_for_test(body: &str) -> Option<Vec<crate::import::Word>> {
  desktop::parse_inference_json(body)
}
#[cfg(all(test, not(target_os = "android")))]
pub(crate) fn post_inference_for_test(endpoint: &str, wav_bytes: &[u8], language: Option<&str>) -> Option<Vec<crate::import::Word>> {
  desktop::post_inference_to_endpoint(endpoint, wav_bytes, language)
}

#[cfg(target_os = "android")]
fn android_unavailable() -> DaemonStatus {
  DaemonStatus { available: false, running: false, endpoint: None, model: None, server_path: None, idle_timeout_secs: IDLE_TIMEOUT.as_secs() }
}

#[tauri::command]
pub fn whisper_daemon_status(model: Option<String>) -> DaemonStatus {
  #[cfg(not(target_os = "android"))]
  { desktop::status(model) }
  #[cfg(target_os = "android")]
  { let _ = model; android_unavailable() }
}

#[tauri::command]
pub fn whisper_daemon_start(model: Option<String>) -> Result<DaemonStatus, String> {
  #[cfg(not(target_os = "android"))]
  { desktop::start(model) }
  #[cfg(target_os = "android")]
  { let _ = model; Err("whisper_daemon:desktop_only".into()) }
}

#[tauri::command]
pub fn whisper_daemon_stop() -> DaemonStatus {
  #[cfg(not(target_os = "android"))]
  { desktop::stop() }
  #[cfg(target_os = "android")]
  { android_unavailable() }
}

#[cfg(all(test, not(target_os = "android")))]
#[path = "whisper_daemon_tests.rs"]
mod tests;
