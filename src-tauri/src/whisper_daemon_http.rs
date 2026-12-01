// Loopback HTTP `/inference` client and verbose_json response parser for whisper_daemon.
use std::time::Duration;

use tauri_plugin_http::reqwest;

use crate::cloud_asr::form_body;
use crate::import::Word;
use crate::speak_asr::JobCancel;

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

fn run_async<F: std::future::Future>(fut: F) -> F::Output {
  if let Ok(handle) = tokio::runtime::Handle::try_current() { handle.block_on(fut) }
  else { tauri::async_runtime::block_on(fut) }
}

pub(crate) fn post_inference_to_endpoint_cancellable(
  endpoint: &str,
  wav_bytes: &[u8],
  language: Option<&str>,
  cancel: Option<&JobCancel>,
) -> Result<Option<Vec<Word>>, ()> {
  if cancel.is_some_and(|c| c.is_cancelled()) {
    return Err(());
  }
  let url = format!("{}/inference", endpoint.trim_end_matches('/'));
  let boundary = format!("lc{}", uuid::Uuid::new_v4().simple());
  let mut fields = vec![("response_format", "verbose_json"), ("temperature", "0.0"), ("word_timestamps", "true")];
  if let Some(lang) = language.map(str::trim).filter(|l| !l.is_empty() && *l != "auto") { fields.push(("language", lang)); }
  let body = form_body(&boundary, &fields, (wav_bytes, "shadow.wav", "audio/wav"));
  let Ok(client) = reqwest::Client::builder().no_proxy()
    .connect_timeout(Duration::from_secs(5)).timeout(Duration::from_secs(30)).build()
  else {
    return Ok(None);
  };
  let rx = cancel.map(|c| c.subscribe());
  let fetched: Result<Option<String>, ()> = run_async(async move {
    let send_fut = async {
      let res = client.post(&url).header("Content-Type", format!("multipart/form-data; boundary={boundary}")).body(body).send().await.ok()?;
      res.status().is_success().then(|| res.text())?.await.ok()
    };
    if let Some(mut rx) = rx {
      if *rx.borrow() { return Err(()); }
      tokio::select! {
        biased;
        _ = rx.wait_for(|&v| v) => Err(()),
        out = send_fut => Ok(out),
      }
    } else {
      Ok(send_fut.await)
    }
  });
  match fetched {
    Err(()) => Err(()),
    Ok(Some(text)) => Ok(parse_inference_json(&text)),
    Ok(None) => Ok(None),
  }
}

#[cfg(test)]
pub(crate) fn post_inference_to_endpoint(endpoint: &str, wav_bytes: &[u8], language: Option<&str>) -> Option<Vec<Word>> {
  post_inference_to_endpoint_cancellable(endpoint, wav_bytes, language, None).ok().flatten()
}
