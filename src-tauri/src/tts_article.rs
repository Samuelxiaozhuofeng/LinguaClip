// Article-level Edge TTS synthesis with WordBoundary timing & symphonia drift-free MP3 alignment.
// Keeps existing tts::tts() untouched (which leaves metadataoptions false).
use std::fs::{self, File};
use std::future::Future;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use reqwest_websocket::{Message, RequestBuilderExt};
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use tauri_plugin_http::reqwest;

use crate::{cache, paths, tts, tts_gec};

const CHUNK_TIMEOUT: Duration = Duration::from_secs(20);
const TICKS_PER_SEC: f64 = 10_000_000.0;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsProgress { pub done: usize, pub total: usize }

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsWord { pub word: String, pub start: f64, pub end: f64, pub line: usize }

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsArticleResult { pub audio_path: String, pub srt: String, pub words: Vec<TtsWord> }

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RawWord { pub word: String, pub start: f64, pub end: f64 }

#[derive(Debug, Clone)]
pub(crate) struct ChunkSynth { pub mp3: Vec<u8>, pub words: Vec<RawWord> }

#[derive(serde::Deserialize)]
struct MetadataEnvelope {
  #[serde(rename = "Metadata", default)]
  metadata: Vec<MetadataEntry>,
}
#[derive(serde::Deserialize)]
struct MetadataEntry {
  #[serde(rename = "Type", default)]
  kind: String,
  #[serde(rename = "Data")]
  data: Option<MetadataData>,
}
#[derive(serde::Deserialize)]
struct MetadataData {
  #[serde(rename = "Offset", default)]
  offset: f64,
  #[serde(rename = "Duration", default)]
  duration: f64,
  #[serde(alias = "Text")]
  text: Option<MetadataText>,
}
#[derive(serde::Deserialize)]
struct MetadataText {
  #[serde(rename = "Text", alias = "text", default)]
  text: String,
}

fn round6(v: f64) -> f64 { (v * 1_000_000.0).round() / 1_000_000.0 }

pub(crate) fn normalize_rate(rate: Option<&str>) -> Result<String, String> {
  let Some(raw) = rate.map(str::trim).filter(|s| !s.is_empty()) else { return Ok("+0%".into()); };
  let Some(rest) = raw.strip_suffix('%') else { return Err("invalid rate".into()); };
  let (sign, digits) = if let Some(d) = rest.strip_prefix('+') { ('+', d) }
    else if let Some(d) = rest.strip_prefix('-') { ('-', d) }
    else { ('+', rest) };
  if digits.is_empty() || digits.len() > 3 || !digits.bytes().all(|b| b.is_ascii_digit()) {
    return Err("invalid rate".into());
  }
  let val: u16 = digits.parse().map_err(|_| "invalid rate".to_string())?;
  if (sign == '-' && val >= 100) || (sign == '+' && val > 200) {
    return Err("invalid rate".into());
  }
  if val == 0 { return Ok("+0%".into()); }
  Ok(format!("{sign}{val}%"))
}

// Replace characters forbidden by XML 1.0 before XML-escaping SSML payloads.
pub(crate) fn sanitize_xml_text(s: &str) -> String {
  s.chars()
    .map(|c| {
      if matches!(c as u32, 0x00..=0x08 | 0x0B | 0x0C | 0x0E..=0x1F | 0xFFFE | 0xFFFF) {
        ' '
      } else {
        c
      }
    })
    .collect()
}

pub(crate) fn build_ssml(voice: &str, rate: &str, text: &str) -> String {
  format!(
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>\
     <voice name='{}'><prosody pitch='+0Hz' rate='{}' volume='+0%'>{}</prosody></voice></speak>",
    tts::xml_escape(voice),
    rate,
    tts::xml_escape(&sanitize_xml_text(text))
  )
}

fn is_break_punct(c: char) -> bool {
  matches!(c, '.' | '!' | '?' | '。' | '！' | '？' | ';' | '；' | ',' | '，' | '、')
}

pub(crate) fn split_line_chunks(line: &str, max_chars: usize) -> Vec<String> {
  let max_chars = max_chars.max(1);
  let trimmed = line.trim();
  if trimmed.is_empty() { return Vec::new(); }
  let chars: Vec<char> = trimmed.chars().collect();
  let (mut out, mut pos) = (Vec::new(), 0usize);
  while pos < chars.len() {
    while pos < chars.len() && chars[pos].is_whitespace() { pos += 1; }
    if pos >= chars.len() { break; }
    if chars.len() - pos <= max_chars {
      let piece: String = chars[pos..].iter().collect();
      if !piece.trim().is_empty() { out.push(piece.trim().to_string()); }
      break;
    }
    let end = pos + max_chars;
    let min_split = pos + (max_chars / 3).max(1);
    let split = (min_split..end).rev().find(|&i| is_break_punct(chars[i])).map(|i| i + 1)
      .or_else(|| (min_split..end).rev().find(|&i| chars[i].is_whitespace()))
      .unwrap_or(end);
    let piece: String = chars[pos..split].iter().collect();
    if !piece.trim().is_empty() { out.push(piece.trim().to_string()); }
    pos = split;
  }
  out
}

fn split_frame(frame: &str) -> (&str, Option<&str>) {
  match frame.split_once("\r\n\r\n").or_else(|| frame.split_once("\n\n")) {
    Some((head, body)) => (head, Some(body)),
    None => (frame, None),
  }
}

pub(crate) fn parse_audio_metadata_frame(frame: &str) -> Vec<RawWord> {
  let (head, Some(body)) = split_frame(frame) else { return Vec::new(); };
  if !head.contains("Path:audio.metadata") { return Vec::new(); }
  let Ok(env) = serde_json::from_str::<MetadataEnvelope>(body.trim()) else { return Vec::new(); };
  let mut words = Vec::new();
  for item in env.metadata {
    if item.kind != "WordBoundary" { continue; }
    let Some(data) = item.data else { continue };
    let Some(text) = data.text else { continue };
    let word = text.text.trim();
    if word.is_empty() { continue; }
    let offset = data.offset.max(0.0);
    let dur = data.duration.max(0.0);
    words.push(RawWord {
      word: word.to_string(),
      start: round6(offset / TICKS_PER_SEC),
      end: round6((offset + dur) / TICKS_PER_SEC),
    });
  }
  words
}

#[derive(Default)]
pub(crate) struct WsChunkCollector {
  mp3: Vec<u8>,
  words: Vec<RawWord>,
  saw_turn_end: bool,
}

impl WsChunkCollector {
  pub(crate) fn on_binary(&mut self, frame: &[u8]) {
    if let Some(audio) = tts::audio_payload(frame) {
      self.mp3.extend_from_slice(audio);
    }
  }

  // Returns true once Path:turn.end is observed in the frame header.
  pub(crate) fn on_text(&mut self, frame: &str) -> bool {
    let (head, _) = split_frame(frame);
    if head.contains("Path:audio.metadata") {
      self.words.extend(parse_audio_metadata_frame(frame));
      false
    } else if head.contains("Path:turn.end") {
      self.saw_turn_end = true;
      true
    } else {
      false
    }
  }

  pub(crate) fn finish(self) -> Result<ChunkSynth, String> {
    if !self.saw_turn_end { return Err("incomplete audio".into()); }
    if self.mp3.is_empty() { return Err("no audio".into()); }
    Ok(ChunkSynth { mp3: self.mp3, words: self.words })
  }
}

pub(crate) fn measure_mp3_duration_secs(mp3_bytes: &[u8]) -> Result<f64, String> {
  if mp3_bytes.is_empty() { return Err("empty mp3".into()); }
  let stream = MediaSourceStream::new(Box::new(Cursor::new(mp3_bytes.to_vec())), Default::default());
  let mut hint = Hint::new();
  hint.with_extension("mp3");
  let probed = symphonia::default::get_probe()
    .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default())
    .map_err(|e| format!("probe mp3: {e}"))?;
  let mut format = probed.format;
  let track = format.tracks().iter()
    .find(|t| t.codec_params.codec != CODEC_TYPE_NULL && t.codec_params.sample_rate.is_some())
    .ok_or_else(|| "no audio track in mp3".to_string())?;
  let track_id = track.id;
  let mut decoder = symphonia::default::get_codecs()
    .make(&track.codec_params, &DecoderOptions::default())
    .map_err(|e| format!("mp3 decoder: {e}"))?;

  let (mut total_secs, mut decoded_frames) = (0.0_f64, 0_u64);
  loop {
    let packet = match format.next_packet() {
      Ok(p) => p,
      Err(SymphoniaError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
      Err(SymphoniaError::ResetRequired) => { decoder.reset(); continue; }
      Err(e) => return Err(format!("read mp3 packet: {e}")),
    };
    if packet.track_id() != track_id { continue; }
    let decoded = match decoder.decode(&packet) {
      Ok(d) => d,
      Err(SymphoniaError::DecodeError(_)) => continue,
      Err(e) => return Err(format!("decode mp3: {e}")),
    };
    let frames = decoded.frames() as u64;
    if frames > 0 {
      decoded_frames += frames;
      total_secs += frames as f64 / decoded.spec().rate.max(1) as f64;
    }
  }
  if decoded_frames == 0 { return Err("no audio decoded".into()); }
  Ok(total_secs)
}

pub(crate) fn format_srt_timestamp(secs: f64) -> String {
  let total_ms = (secs.max(0.0) * 1000.0).round() as u64;
  let (ms, total_s) = (total_ms % 1000, total_ms / 1000);
  let (s, m, h) = (total_s % 60, (total_s / 60) % 60, total_s / 3600);
  format!("{h:02}:{m:02}:{s:02},{ms:03}")
}

pub(crate) fn build_srt(cues: &[(f64, f64, String)]) -> String {
  let mut out = String::new();
  for (i, (start, end, text)) in cues.iter().enumerate() {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    out.push_str(&format!("{}\n{} --> {}\n{}\n\n", i + 1, format_srt_timestamp(*start), format_srt_timestamp(*end), clean));
  }
  out
}

pub(crate) fn article_audio_path(id: &str) -> Result<PathBuf, String> {
  if !cache::valid_id(id) { return Err("invalid id".into()); }
  #[cfg(not(target_os = "android"))]
  let dir = paths::own_dir()?;
  #[cfg(target_os = "android")]
  let dir = paths::own_dir()?.join("media");
  let dest = dir.join(format!("{id}.mp3"));
  if dest.parent() != Some(dir.as_path()) { return Err("invalid path".into()); }
  Ok(dest)
}

// Keep `{id}.` prefix (no leading dot) so Android orphan sweep & purge clean crashed .tmp files.
pub(crate) fn temp_path_for(dest: &Path) -> Result<PathBuf, String> {
  let dir = dest.parent().ok_or("invalid path")?;
  let stem = dest.file_name().and_then(|s| s.to_str()).unwrap_or("article.mp3");
  Ok(dir.join(format!("{stem}.{}.tmp", tts::hex_id())))
}

fn write_atomic(dest: &Path, bytes: &[u8]) -> Result<(), String> {
  let dir = dest.parent().ok_or("invalid path")?;
  fs::create_dir_all(dir).map_err(|e| e.to_string())?;
  let tmp = temp_path_for(dest)?;
  let write_res = (|| -> Result<(), String> {
    let mut f = File::create(&tmp).map_err(|e| e.to_string())?;
    f.write_all(bytes).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())
  })();
  if let Err(e) = write_res { let _ = fs::remove_file(&tmp); return Err(e); }
  if let Err(e) = fs::rename(&tmp, dest) { let _ = fs::remove_file(&tmp); return Err(e.to_string()); }
  Ok(())
}

async fn synthesize_chunk_with_boundaries(client: &reqwest::Client, text: &str, voice: &str, rate: &str) -> Result<ChunkSynth, String> {
  let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs();
  let url = format!(
    "{}?TrustedClientToken={}&ConnectionId={}&Sec-MS-GEC={}&Sec-MS-GEC-Version={}",
    tts::ENDPOINT, tts::TOKEN, tts::hex_id(), tts_gec::sec_ms_gec_v2(now, tts::TOKEN), tts::GEC_VERSION
  );
  let res = client.get(url)
    .header("Origin", "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold")
    .header("Pragma", "no-cache")
    .header("Cache-Control", "no-cache")
    .header("Cookie", format!("muid={};", tts::hex_id().to_uppercase()))
    .upgrade().send().await.map_err(|e| format!("connect: {e}"))?;
  let mut ws = res.into_websocket().await.map_err(|e| format!("handshake: {e}"))?;

  let ts = chrono::Utc::now().format("%a %b %d %Y %H:%M:%S GMT+0000 (Coordinated Universal Time)").to_string();
  ws.send(Message::Text(format!(
    "X-Timestamp:{ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n\
     {{\"context\":{{\"synthesis\":{{\"audio\":{{\"metadataoptions\":{{\"sentenceBoundaryEnabled\":\"true\",\"wordBoundaryEnabled\":\"true\"}},\"outputFormat\":\"audio-24khz-48kbitrate-mono-mp3\"}}}}}}}}\r\n"
  ))).await.map_err(|e| e.to_string())?;
  ws.send(Message::Text(format!(
    "X-RequestId:{}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:{ts}Z\r\nPath:ssml\r\n\r\n{}",
    tts::hex_id(), build_ssml(voice, rate, text)
  ))).await.map_err(|e| e.to_string())?;

  let mut col = WsChunkCollector::default();
  while let Some(msg) = ws.next().await {
    match msg.map_err(|e| e.to_string())? {
      Message::Binary(b) => col.on_binary(&b),
      Message::Text(t) if col.on_text(&t) => break,
      Message::Close { .. } => break,
      _ => {}
    }
  }
  col.finish()
}

pub(crate) async fn run_article_synthesis<F, Fut>(
  dest: &Path, lines: &[String], voice: &str, voices: Option<&[String]>, rate: Option<&str>,
  mut on_progress: impl FnMut(TtsProgress), mut synth_chunk: F,
) -> Result<TtsArticleResult, String>
where
  F: FnMut(String, String, String) -> Fut,
  Fut: Future<Output = Result<ChunkSynth, String>>,
{
  if !tts::valid_voice(voice) { return Err("invalid voice".into()); }
  if let Some(list) = voices {
    for v in list {
      if !tts::valid_voice(v) { return Err("invalid voice".into()); }
    }
  }
  let clean_rate = normalize_rate(rate)?;
  // Pair (line, voice) BEFORE filtering empty lines so caller indices stay aligned.
  let clean_lines: Vec<(String, String)> = lines
    .iter()
    .enumerate()
    .filter_map(|(i, l)| {
      let trimmed = l.trim();
      if trimmed.is_empty() { return None; }
      let v = voices.and_then(|list| list.get(i)).map(String::as_str).unwrap_or(voice);
      Some((trimmed.to_string(), v.to_string()))
    })
    .collect();
  if clean_lines.is_empty() { return Err("empty lines".into()); }

  let total = clean_lines.len();
  on_progress(TtsProgress { done: 0, total });
  let (mut all_mp3, mut all_words, mut cues, mut offset_sec) = (Vec::new(), Vec::new(), Vec::with_capacity(total), 0.0_f64);

  for (line_idx, (line_text, line_voice)) in clean_lines.iter().enumerate() {
    let line_start = offset_sec;
    for chunk in split_line_chunks(line_text, tts::MAX_TEXT) {
      let synth = synth_chunk(chunk, line_voice.clone(), clean_rate.clone()).await?;
      let dur = measure_mp3_duration_secs(&synth.mp3)?;
      for w in synth.words {
        let start = round6(offset_sec + w.start.max(0.0));
        let end = round6(offset_sec + w.end.max(w.start.max(0.0)));
        all_words.push(TtsWord { word: w.word, start, end, line: line_idx });
      }
      all_mp3.extend_from_slice(&synth.mp3);
      offset_sec += dur;
    }
    cues.push((line_start, offset_sec, line_text.clone()));
    on_progress(TtsProgress { done: line_idx + 1, total });
  }

  write_atomic(dest, &all_mp3)?;
  Ok(TtsArticleResult { audio_path: dest.to_string_lossy().into_owned(), srt: build_srt(&cues), words: all_words })
}

#[tauri::command]
pub async fn tts_article(
  id: String, lines: Vec<String>, voice: String, voices: Option<Vec<String>>, rate: Option<String>, on_progress: tauri::ipc::Channel<TtsProgress>,
) -> Result<TtsArticleResult, String> {
  let dest = article_audio_path(&id)?;
  let client = reqwest::Client::builder().http1_only().user_agent(tts::USER_AGENT).build().map_err(|e| e.to_string())?;
  run_article_synthesis(
    &dest, &lines, &voice, voices.as_deref(), rate.as_deref(),
    |p| { let _ = on_progress.send(p); },
    |chunk, v, r| {
      let client = client.clone();
      async move {
        tokio::time::timeout(CHUNK_TIMEOUT, synthesize_chunk_with_boundaries(&client, &chunk, &v, &r))
          .await.map_err(|_| "timeout".to_string())?
      }
    },
  ).await
}

#[cfg(test)]
#[path = "tts_article_tests.rs"]
mod tests;
