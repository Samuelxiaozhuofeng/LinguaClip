// End-to-end import pipeline orchestrating download, conversion, audio extraction, and transcription.

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter};

use crate::paths::own_dir as movies_dir;

use super::download::download_video;
use super::probe::{is_url, is_video_site_import};
use super::whisper::{extract_wav, transcribe};
use super::words::{local_words, Word};

const EVENT: &str = "import-progress";

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ImportProgress {
  pub(super) id: String,
  pub(super) stage: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(super) percent: Option<u32>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(super) error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(super) video_path: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(super) subtitle_text: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(super) words: Option<Vec<Word>>,
}

impl ImportProgress {
  pub(super) fn stage(id: &str, stage: &str, percent: Option<u32>) -> Self {
    Self {
      id: id.to_string(),
      stage: stage.to_string(),
      percent,
      error: None,
      video_path: None,
      subtitle_text: None,
      words: None,
    }
  }
}

pub(super) fn emit(app: &AppHandle, payload: ImportProgress) {
  if let Err(e) = app.emit(EVENT, payload) {
    log::error!("emit {EVENT}: {e}");
  }
}

// Settings → Transcription: this machine (with a model size) or a cloud service.
pub(crate) enum Engine {
  // The bool: Windows "Transcribe on the graphics card".
  Local(crate::whisper_setup::Tier, bool),
  Cloud { provider: crate::cloud_asr::Provider, api_key: String },
}

// Subtitles the user brought: then nothing is transcribed.
pub(crate) enum Subs {
  // Their own .srt; the front end already holds its text.
  Own,
  // A text track inside the video (ffmpeg's 0:s:N), read out while converting.
  Track(u32),
}

// Removes a temporary work file (such as the intermediate 16 kHz WAV) when leaving scope,
// covering success, error, cancellation, and unwind across extract -> transcribe.
struct RemoveOnDrop(PathBuf);

impl Drop for RemoveOnDrop {
  fn drop(&mut self) {
    let _ = std::fs::remove_file(&self.0);
  }
}

// Rejects an empty or cue-less transcription so the pipeline never emits `done` with 0 lines.
fn check_srt_non_empty(srt_text: &str) -> Result<(), String> {
  let has_cue = crate::repeat_fix::parse_srt(srt_text)
    .into_iter()
    .any(|c| !c.text.trim().is_empty() && c.to >= c.from);
  if !has_cue {
    return Err("transcribe:empty".into());
  }
  Ok(())
}

struct WorkPaths<'a> {
  wav: &'a Path,
  json: &'a Path,
  work_srt: &'a Path,
  srt: &'a Path,
}

// Extract audio -> transcribe -> keep the finished .srt. The intermediate WAV goes on every way
// out (success, error, cancel, unwind); a transcript with no line fails as `transcribe:empty`
// and never becomes the final .srt; on any failure half-written json / work srt are removed
// (they hold the whole transcript and must not pile up in the user's Movies folder).
fn extract_and_transcribe<T>(
  p: &WorkPaths,
  extract: impl FnOnce() -> Result<(), String>,
  transcribe: impl FnOnce() -> Result<T, String>,
  cancelled: impl Fn() -> Result<(), String>,
) -> Result<(String, T), String> {
  let wav_guard = RemoveOnDrop(p.wav.to_path_buf());
  extract()?;
  let result = cancelled().and_then(|()| transcribe()).and_then(|extra| {
    let subtitle_text = std::fs::read_to_string(p.work_srt).map_err(|e| format!("transcribe:{e}"))?;
    check_srt_non_empty(&subtitle_text)?;
    // Deleted while transcribing or uploading: its subtitles belong to no card.
    cancelled()?;
    std::fs::rename(p.work_srt, p.srt).map_err(|e| format!("transcribe:{e}"))?;
    Ok((subtitle_text, extra))
  });
  drop(wav_guard);
  if result.is_err() {
    let _ = std::fs::remove_file(p.json);
    let _ = std::fs::remove_file(p.work_srt);
  }
  result
}

fn done(app: &AppHandle, id: &str, video: &Path, subtitle_text: Option<String>, words: Option<Vec<Word>>) {
  emit(
    app,
    ImportProgress {
      id: id.to_string(),
      stage: "done".into(),
      percent: Some(100),
      error: None,
      video_path: Some(video.to_string_lossy().into_owned()),
      subtitle_text,
      words,
    },
  );
}

pub(super) fn run_import(
  app: &AppHandle,
  id: &str,
  source: &str,
  name: Option<&str>,
  lang: &str,
  quality: u32,
  engine: &Engine,
  convert: bool,
  subs: Option<Subs>,
) -> Result<(), String> {
  let dir = movies_dir()?;
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

  let is_video_site = is_video_site_import(source, name);
  if is_video_site {
    crate::yt_tools::ensure(|pct| {
      emit(app, ImportProgress::stage(id, "ytSetup", Some(pct)));
    })?;
    crate::import_queue::check()?;
  }

  // First import on a new machine: fetch the transcription parts before anything
  // else, so a failure here never leaves a half-downloaded video behind.
  let parts = match engine {
    _ if subs.is_some() => None,
    Engine::Local(tier, gpu) => Some((
      crate::whisper_setup::ensure(*tier, *gpu, |pct| {
        emit(app, ImportProgress::stage(id, "setup", Some(pct)));
      })?,
      *tier,
    )),
    Engine::Cloud { .. } => None,
  };
  crate::import_queue::check()?;

  let podcast = is_url(source) && !is_video_site;
  let video = if is_video_site {
    download_video(app, id, source, &dir, quality)?
  } else if is_url(source) {
    // Any other link is a podcast episode, which comes with the file name to save it as.
    let stem = name.and_then(crate::podcast::safe_stem).ok_or_else(|| "download:not a supported video URL".to_string())?;
    emit(app, ImportProgress::stage(id, "download", Some(0)));
    crate::podcast::download(source.trim(), &dir, &stem, crate::import_queue::check, |pct| {
      emit(app, ImportProgress::stage(id, "download", Some(pct)));
    })?
  } else {
    let p = PathBuf::from(source.trim());
    if !p.is_file() {
      return Err("extract:video not found".into());
    }
    p
  };

  // What the player cannot open becomes an mp4 in our folder first. Its path
  // goes out with the last progress event, so a retry can skip this step.
  crate::import_queue::check()?;
  let mut track_text = None;
  let video = if convert || !crate::convert::plays_natively(&video) {
    let ffmpeg = crate::convert::ensure(|pct| emit(app, ImportProgress::stage(id, "convertSetup", Some(pct))))?;
    emit(app, ImportProgress::stage(id, "convert", Some(0)));
    let track = match subs {
      Some(Subs::Track(n)) => Some(n),
      _ => None,
    };
    let (mp4, text) = crate::convert::convert(&ffmpeg, &video, &dir, track, |pct| {
      emit(app, ImportProgress::stage(id, "convert", Some(pct)));
    })?;
    let mut converted = ImportProgress::stage(id, "convert", Some(100));
    converted.video_path = Some(mp4.to_string_lossy().into_owned());
    emit(app, converted);
    track_text = text;
    mp4
  } else {
    video
  };
  if subs.is_some() {
    done(app, id, &video, track_text, None);
    return Ok(());
  }

  // Work files always land in our own folder, never beside a user-picked video
  // (it may already have a hand-made lesson.srt next to it).
  let file_stem = video
    .file_stem()
    .ok_or_else(|| "extract:bad path".to_string())?;
  // whisper-cli on Windows reads its arguments in the ANSI code page, so a
  // video named in Chinese would come through as "???". Its work files are
  // named by record id (ASCII); only the finished .srt takes the video's name.
  // That also keeps two lesson.mp4 imports from sharing work files.
  let work = dir.join(id);
  let wav = work.with_extension("wav");
  let json = work.with_extension("json");
  let work_srt = work.with_extension("srt");
  // Append, not with_extension: a title like "Chinese... [id]" has dots in it.
  let mut srt_name = file_stem.to_os_string();
  srt_name.push(".srt");
  let srt = dir.join(srt_name);

  crate::import_queue::check()?;
  let paths = WorkPaths { wav: &wav, json: &json, work_srt: &work_srt, srt: &srt };
  let extract = || {
    emit(app, ImportProgress::stage(id, "extract", None));
    extract_wav(&video, &wav, |pct| {
      let stage = if pct < 100 { ImportProgress::stage(id, "convertSetup", Some(pct)) } else { ImportProgress::stage(id, "extract", Some(0)) };
      emit(app, stage);
    })
    .inspect_err(|_| {
      // An episode whose sound cannot be read came down broken: the retry fetches it again.
      if podcast {
        let _ = std::fs::remove_file(&video);
      }
    })
  };
  let transcribe_all = || {
    let (cloud_words, used_whisper, clock) = match (&parts, engine) {
      (Some((parts, tier)), _) => {
        emit(app, ImportProgress::stage(id, "transcribe", Some(0)));
        let on_pct = |pct| emit(app, ImportProgress::stage(id, "transcribe", Some(pct)));
        let run = |whisper: &Path| transcribe(on_pct, whisper, &parts.model, &parts.vad, tier.dtw(), lang, &wav, &work);
        // A graphics card whose driver cannot run it: same job again on the CPU.
        // Returns the program that worked, for re-transcribing loops with it.
        match (run(&parts.whisper), &parts.fallback) {
          (Err(e), Some(cpu)) if crate::import_queue::check().is_ok() => {
            log::error!("gpu transcribe failed, retrying on cpu: {e}");
            emit(app, ImportProgress::stage(id, "transcribe", Some(0)));
            run(cpu).map(|clock| (cpu.as_path(), clock))
          }
          (r, _) => r.map(|clock| (parts.whisper.as_path(), clock)),
        }
        .map(|(used, clock)| (None, Some(used), Some(clock)))?
      }
      (None, Engine::Cloud { provider, api_key }) => {
        emit(app, ImportProgress::stage(id, "cloud", Some(0)));
        let on_pct = |pct| emit(app, ImportProgress::stage(id, "cloud", Some(pct)));
        // Writes <work>.srt like whisper-cli; the words come back directly.
        crate::cloud_asr::transcribe(on_pct, *provider, api_key, lang, &wav, &work).map(|w| (Some(w), None, None))?
      }
      (None, Engine::Local(..)) => unreachable!("local engine without subtitles always has parts"),
    };
    // Word timings are a bonus: if they are missing the front end just keeps
    // whisper's own line breaks, so a failure here must not fail the import.
    // Before the loop check, so it finds and replaces lines on the DTW times.
    let words = cloud_words.or_else(|| local_words(&json, clock.as_ref(), &work_srt)).filter(|w: &Vec<Word>| !w.is_empty());
    // A stretch whisper wrote over and over: transcribed again, or kept once.
    let on_pct = |pct| emit(app, ImportProgress::stage(id, "retranscribe", Some(pct)));
    crate::repeat_fix::fix(&work_srt, words, on_pct, |from, to| match (&parts, used_whisper, engine) {
      (Some((parts, tier)), Some(whisper), _) => crate::repeat_fix::redo_local(whisper, &parts.model, tier.dtw(), lang, &wav, &work, from, to),
      (None, _, Engine::Cloud { provider, api_key }) => crate::cloud_asr::transcribe_range(*provider, api_key, lang, &wav, &work, from, to),
      _ => Err("no transcriber".into()),
    })
  };
  let result = extract_and_transcribe(&paths, extract, transcribe_all, crate::import_queue::check);
  let (subtitle_text, words) = result?;
  let _ = std::fs::remove_file(&json);
  // Only whisper can produce these, so keep them for "break it down" before
  // `done` lets the front end open the record. Named by record id, never by
  // video file name: two lesson.mp4 files would overwrite each other. A failed
  // write just means this video has no word timings; the import still succeeds.
  if let Some(w) = &words {
    let saved = serde_json::to_string(w)
      .map_err(|e| e.to_string())
      .and_then(|text| crate::cache::write_cache(id.to_string(), "words".into(), text));
    if let Err(e) = saved {
      log::error!("write words cache for {id}: {e}");
    }
  }
  done(app, id, &video, Some(subtitle_text), words);
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn check_srt_non_empty_rejects_empty_and_invalid_subtitles() {
    assert_eq!(check_srt_non_empty(""), Err("transcribe:empty".to_string()));
    assert_eq!(check_srt_non_empty("   \n\n\t "), Err("transcribe:empty".to_string()));
    assert_eq!(check_srt_non_empty("no timestamps here"), Err("transcribe:empty".to_string()));
    assert_eq!(
      check_srt_non_empty("1\n00:00:00,000 --> 00:00:01,000\n   \n\n"),
      Err("transcribe:empty".to_string())
    );
    assert_eq!(
      check_srt_non_empty("1\n00:00:05,000 --> 00:00:01,000\nreversed\n\n"),
      Err("transcribe:empty".to_string())
    );
    assert!(check_srt_non_empty("1\n00:00:01,000 --> 00:00:02,500\nHello world.\n\n").is_ok());
    assert!(check_srt_non_empty("1\n00:00:00,000 --> 00:00:00,500\n   \n\n2\n00:00:01,000 --> 00:00:02,000\nこんにちは\n\n").is_ok());
  }

  struct Scratch {
    dir: PathBuf,
    wav: PathBuf,
    json: PathBuf,
    work_srt: PathBuf,
    srt: PathBuf,
  }

  fn scratch(label: &str) -> Scratch {
    let dir = std::env::temp_dir().join(format!("lc-pipeline-{label}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Scratch { wav: dir.join("rec.wav"), json: dir.join("rec.json"), work_srt: dir.join("rec.srt"), srt: dir.join("Lesson.srt"), dir }
  }

  fn run(s: &Scratch, extract_ok: bool, srt_text: Option<&str>, cancel_after: bool) -> Result<(String, ()), String> {
    let paths = WorkPaths { wav: &s.wav, json: &s.json, work_srt: &s.work_srt, srt: &s.srt };
    let calls = std::cell::Cell::new(0);
    extract_and_transcribe(
      &paths,
      || {
        std::fs::write(&s.wav, b"RIFF-partial").unwrap();
        if extract_ok { Ok(()) } else { Err("extract:boom".into()) }
      },
      || {
        std::fs::write(&s.json, b"{\"half\":").unwrap();
        match srt_text {
          Some(t) => { std::fs::write(&s.work_srt, t).unwrap(); Ok(()) }
          None => Err("transcribe:whisper crashed".into()),
        }
      },
      || {
        calls.set(calls.get() + 1);
        if cancel_after && calls.get() > 1 { Err("cancelled".into()) } else { Ok(()) }
      },
    )
  }

  #[test]
  fn extract_failure_removes_half_written_wav() {
    let s = scratch("extract");
    assert_eq!(run(&s, false, Some(GOOD), false).unwrap_err(), "extract:boom");
    assert!(!s.wav.exists(), "half-written wav must be removed when extraction fails");
    assert!(!s.srt.exists());
    let _ = std::fs::remove_dir_all(&s.dir);
  }

  const GOOD: &str = "1\n00:00:01,000 --> 00:00:02,500\nHello world.\n\n";

  #[test]
  fn empty_transcript_fails_and_never_becomes_the_final_srt() {
    let s = scratch("empty");
    assert_eq!(run(&s, true, Some("\n\n"), false).unwrap_err(), "transcribe:empty");
    assert!(!s.wav.exists(), "wav removed");
    assert!(!s.srt.exists(), "no final .srt for an empty transcript");
    assert!(!s.work_srt.exists() && !s.json.exists(), "half-written work files removed");
    let _ = std::fs::remove_dir_all(&s.dir);
  }

  #[test]
  fn transcribe_error_and_cancel_clean_up_work_files() {
    let s = scratch("fail");
    assert!(run(&s, true, None, false).is_err());
    assert!(!s.wav.exists() && !s.json.exists() && !s.srt.exists());
    let s2 = scratch("cancel");
    assert_eq!(run(&s2, true, Some(GOOD), true).unwrap_err(), "cancelled");
    assert!(!s2.wav.exists() && !s2.work_srt.exists() && !s2.srt.exists(), "cancel before rename leaves nothing");
    let _ = std::fs::remove_dir_all(&s.dir);
    let _ = std::fs::remove_dir_all(&s2.dir);
  }

  #[test]
  fn success_keeps_final_srt_and_removes_wav() {
    let s = scratch("ok");
    let (text, ()) = run(&s, true, Some(GOOD), false).unwrap();
    assert_eq!(text, GOOD);
    assert!(s.srt.exists() && !s.work_srt.exists(), "work srt renamed to the final .srt");
    assert!(!s.wav.exists(), "wav removed on success");
    let _ = std::fs::remove_dir_all(&s.dir);
  }
}
