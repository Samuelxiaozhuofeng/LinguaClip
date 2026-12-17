// Import module root: Tauri commands, public re-exports, and submodule declarations.

mod audio_len;
mod download;
mod pipeline;
mod playlist;
mod probe;
mod process;
mod whisper;
mod words;

use std::path::Path;
use std::thread;
use tauri::AppHandle;

pub use playlist::PlaylistInfo;
pub use probe::QualitySizes;
pub(crate) use pipeline::{Engine, Subs};
#[allow(unused_imports)]
pub(crate) use probe::is_supported_video_url;
#[allow(unused_imports)]
pub(crate) use process::{find_bin, run_streaming, run_streaming_cancellable, tail_chars};
#[allow(unused_imports)]
pub(crate) use whisper::{extract_wav, run_whisper, run_whisper_cancellable, transcribe};
#[allow(unused_imports)]
pub(crate) use words::{is_cjk, local_words, read_words, Word};

use pipeline::{emit, run_import, ImportProgress};
use probe::is_url;

#[tauri::command]
pub fn start_import(
  app: AppHandle,
  id: String,
  source: String,
  lang: String,
  quality: u32,
  engine: Option<String>,
  model: Option<String>,
  gpu: Option<bool>,
  gpu_name: Option<String>,
  api_key: Option<String>,
  convert: Option<bool>,
  subs: Option<String>,
  name: Option<String>,
) -> Result<(), String> {
  if id.trim().is_empty() || source.trim().is_empty() {
    return Err("missing id or source".into());
  }
  // The id names work files on disk, so it must not carry a path.
  if id.len() > 80 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
    return Err("bad id".into());
  }
  // A list / channel URL would download every video in it (docs/youtube.md「播放清单」).
  if name.is_none() && playlist::is_youtube_non_video(&source) {
    return Err("download:not a video".into());
  }
  crate::gpus::set_choice(gpu_name);
  let lang = lang.trim().to_string();
  if !matches!(lang.as_str(), "en" | "es" | "ja" | "zh" | "fr" | "de" | "ko" | "no" | "auto") {
    return Err("bad-lang".into());
  }
  if !matches!(quality, 1080 | 720 | 480) {
    return Err("bad-quality".into());
  }
  // Older front ends send neither: convert only what the player cannot open, transcribe.
  let subs = match subs.as_deref() {
    None | Some("") => None,
    Some("own") => Some(Subs::Own),
    Some(n) => Some(Subs::Track(n.parse().map_err(|_| "bad-subs".to_string())?)),
  };
  // Older front ends send no engine: that is the local standard model. With
  // subtitles nothing is transcribed, so a missing cloud key does not matter.
  let engine = match engine.as_deref().unwrap_or("local") {
    _ if subs.is_some() => Engine::Local(crate::whisper_setup::Tier::Standard, false),
    "local" => Engine::Local(crate::whisper_setup::Tier::parse(model.as_deref().unwrap_or("standard"))?, gpu.unwrap_or(false)),
    cloud @ ("groq" | "bailian") => {
      let key = api_key.unwrap_or_default().trim().to_string();
      if key.is_empty() {
        return Err("cloud:key".into());
      }
      let provider = if cloud == "groq" { crate::cloud_asr::Provider::Groq } else { crate::cloud_asr::Provider::Bailian };
      Engine::Cloud { provider, api_key: key }
    }
    _ => return Err("bad-engine".into()),
  };
  let convert = convert.unwrap_or(false);
  // Their own .srt and a video the player opens: nothing heavy to do, no waiting.
  let light = subs.is_some() && !convert && !is_url(&source) && crate::convert::plays_natively(Path::new(source.trim()));
  // Register before returning so an immediate cancel_import is never dropped while the worker starts.
  let ticket = match crate::import_queue::reserve(&id, light) {
    Ok(ticket) => ticket,
    Err(e) => {
      emit(
        &app,
        ImportProgress {
          id,
          stage: "error".into(),
          percent: None,
          error: Some(e),
          video_path: None,
          subtitle_text: None,
          words: None,
        },
      );
      return Ok(());
    }
  };
  thread::spawn(move || {
    let run = || run_import(&app, &id, &source, name.as_deref(), &lang, quality, &engine, convert, subs);
    let result = ticket
      .wait_turn(|| emit(&app, ImportProgress::stage(&id, "queued", None)))
      .and_then(|_turn| run());
    if let Err(e) = result {
      emit(
        &app,
        ImportProgress {
          id: id.clone(),
          stage: "error".into(),
          percent: None,
          error: Some(e),
          video_path: None,
          subtitle_text: None,
          words: None,
        },
      );
    }
  });
  Ok(())
}

// The card is being deleted: stop its import, queued or running, and any same-id retry
// whose start hasn't reached the queue yet. A deleted record's id is never used again,
// so the mark lasts for the rest of the process (tombstone, not the 5-second early cancel).
#[tauri::command]
pub fn cancel_import(id: String) {
  crate::import_queue::tombstone(&id);
}

#[tauri::command]
pub fn open_youtube_login() -> Result<(), String> {
  download::open_youtube_login_impl()
}

// Asking YouTube takes a few seconds. A plain (non-async) command runs inline on
// the main thread, which would freeze the window — including dragging it — for the
// whole query, so hand the blocking work to a worker thread.
#[tauri::command]
pub async fn probe_import_sizes(url: String) -> Result<QualitySizes, String> {
  tauri::async_runtime::spawn_blocking(move || probe::probe_sizes_blocking(url))
    .await
    .map_err(|e| format!("probe:{e}"))?
}

// The videos of one YouTube playlist (docs/youtube.md「播放清单」). A few seconds, off the main thread.
#[tauri::command]
pub async fn youtube_playlist(url: String) -> Result<PlaylistInfo, String> {
  tauri::async_runtime::spawn_blocking(move || playlist::read_playlist_blocking(url))
    .await
    .map_err(|e| format!("playlist:{e}"))?
}
