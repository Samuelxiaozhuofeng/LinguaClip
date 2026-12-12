// Audio extraction to 16 kHz WAV and local whisper-cli transcription with VAD handling.

use std::path::Path;

use crate::paths::command;

use super::audio_len::check_complete;
use super::process::{augmented_path, run_streaming, run_streaming_cancellable};

fn parse_whisper_pct(line: &str) -> Option<u32> {
  let marker = "progress = ";
  let pos = line.rfind(marker)?;
  // whisper pads the number: "progress =  42%".
  let rest = line[pos + marker.len()..].trim_start();
  let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
  let v: u32 = digits.parse().ok()?;
  Some(v.min(100))
}

// Needs no ffmpeg: macOS's own afconvert, or our built-in decoder elsewhere,
// reads the audio of nearly every video we accept (mp4/mov/m4v). The odd codec
// they refuse (e.g. AAC with a program config element) goes to ffmpeg,
// downloaded first if need be; `on_setup` reports that download, with a
// final 100 once it is over and extracting goes on.
pub(crate) fn extract_wav(video: &Path, wav: &Path, mut on_setup: impl FnMut(u32)) -> Result<(), String> {
  let res = (|| {
    let video_s = video.to_str().ok_or_else(|| "extract:bad path".to_string())?;
    let wav_s = wav.to_str().ok_or_else(|| "extract:bad path".to_string())?;
    extract_with(video, wav, || native_extract(video_s, wav_s), || ffmpeg_extract(video_s, wav_s, &mut on_setup))
  })();
  if res.is_err() {
    let _ = std::fs::remove_file(wav);
  }
  res
}

// The native reader first, ffmpeg when it fails or stops short; short from
// ffmpeg too is an error, never a transcript of half the video. Split out so tests can stand
// in for both programs.
pub(super) fn extract_with(
  video: &Path,
  wav: &Path,
  native: impl FnOnce() -> Result<(), String>,
  ffmpeg: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
  // afconvert can exit 0 having read only the start of some yt-dlp mp4s, so a
  // wav shorter than the sound track counts as a failure too.
  if let Err(first) = native().and_then(|()| check_complete(video, wav)) {
    crate::import_queue::check()?;
    log::error!("native extract failed, trying ffmpeg: {first}");
    ffmpeg()?;
    check_complete(video, wav)?;
  }
  if !wav.is_file() {
    return Err("extract:wav not created".into());
  }
  Ok(())
}

fn ffmpeg_extract(video: &str, wav: &str, on_setup: &mut impl FnMut(u32)) -> Result<(), String> {
  let mut downloaded = false;
  let ffmpeg = crate::convert::ensure(|pct| {
    downloaded = true;
    on_setup(pct);
  })?;
  if downloaded {
    on_setup(100);
  }
  let mut cmd = command(ffmpeg);
  cmd.env("PATH", augmented_path())
    .args(["-y", "-loglevel", "error", "-i", video, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
  // run_streaming, so deleting the card stops it.
  let (code, err) = run_streaming(cmd, |_| {}).map_err(|e| format!("extract:{e}"))?;
  if code != 0 {
    return Err(format!("extract:{err}"));
  }
  Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn native_extract(video: &str, wav: &str) -> Result<(), String> {
  let mut cmd = command("/usr/bin/afconvert");
  cmd.args(["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", video, wav]);
  // run_streaming, so deleting the card stops it.
  match run_streaming(cmd, |_| {})? {
    (0, _) => Ok(()),
    (_, err) => Err(err),
  }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn native_extract(video: &str, wav: &str) -> Result<(), String> {
  crate::decode::to_wav(Path::new(video), Path::new(wav))
}

pub(crate) fn transcribe(
  mut on_pct: impl FnMut(u32),
  whisper: &Path,
  model: &Path,
  vad: &Path,
  dtw: &str,
  lang: &str,
  wav: &Path,
  stem: &Path,
) -> Result<crate::dtw::Clock, String> {
  let (speech, clock) = run_whisper(&mut on_pct, whisper, model, Some(vad), &[], dtw, lang, wav, stem)?;
  // Silero hears speech under a constant music bed (anime, variety shows) as
  // background: a 25-minute episode came back with 40 s of "speech" and
  // subtitles that stopped at minute 10. Too little speech for the length =
  // run the whole audio through again, without VAD.
  if let Some((speech, total)) = speech {
    if speech < total * 0.2 {
      log::error!("vad kept {speech:.0}s of {total:.0}s, transcribing without vad");
      on_pct(0);
      return Ok(run_whisper(&mut on_pct, whisper, model, None, &[], dtw, lang, wav, stem)?.1);
    }
  }
  Ok(clock)
}

// Returns (speech seconds VAD kept, audio seconds) when VAD ran and said so,
// and what the log said about the clock the json's token times are on.
pub(crate) fn run_whisper(
  on_pct: &mut impl FnMut(u32),
  whisper: &Path,
  model: &Path,
  vad: Option<&Path>,
  extra: &[&str],
  dtw: &str,
  lang: &str,
  wav: &Path,
  stem: &Path,
) -> Result<(Option<(f64, f64)>, crate::dtw::Clock), String> {
  run_whisper_cancellable(on_pct, whisper, model, vad, extra, dtw, lang, wav, stem, None)
}

pub(crate) fn run_whisper_cancellable(
  on_pct: &mut impl FnMut(u32),
  whisper: &Path,
  model: &Path,
  vad: Option<&Path>,
  extra: &[&str],
  dtw: &str,
  lang: &str,
  wav: &Path,
  stem: &Path,
  cancel: Option<&crate::speak_asr::JobCancel>,
) -> Result<(Option<(f64, f64)>, crate::dtw::Clock), String> {
  let path = |p: &Path| p.to_str().map(str::to_string).ok_or_else(|| "transcribe:bad path".to_string());
  let mut cmd = command(whisper);
  cmd.env("PATH", augmented_path());
  // whisper-cli defaults to at most 4 threads; use every core.
  let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).to_string();
  cmd.args(["-t", &threads, "-m", &path(model)?, "-l", lang]);
  // The Vulkan build sees only the card picked for it (gpus.rs).
  if whisper.parent().and_then(Path::file_name).is_some_and(|d| d == "vulkan") {
    if let Some(i) = crate::gpus::visible_device() {
      cmd.env("GGML_VK_VISIBLE_DEVICES", i);
    }
  }
  match vad {
    // Silero's defaults (0.5, 30 ms) take speech over a music bed for background
    // and drop whole lines; docs/import.md「VAD 参数」 has the measurements.
    Some(v) => {
      cmd.args(["--vad", "--vad-model", &path(v)?, "--vad-threshold", "0.35", "--vad-speech-pad-ms", "300"]);
    }
    // Over music and long silences whisper without VAD can loop on one line
    // (seen: the same sentence 74 times); no carried-over context stops that.
    None => {
      cmd.args(["-mc", "0"]);
    }
  }
  cmd.args(extra);
  cmd.args([
    "-pp",
    // Token-level timestamps via DTW. It only runs with flash attention off,
    // and the aheads preset has to match the model (Tier::dtw).
    "-nfa",
    "--dtw",
    dtw,
    "-f",
    &path(wav)?,
    "-osrt",
    "-oj",
    "-ojf",
    "-of",
    &path(stem)?,
  ]);
  let mut last_pct: Option<u32> = None;
  let (mut speech, mut total) = (0.0, None);
  let mut clock = crate::dtw::Clock { vad: vad.map(|_| Vec::new()), audio_ms: None };
  let (code, err_tail) = if let Some(tok) = cancel {
    run_streaming_cancellable(
      cmd,
      |line| {
        if let Some(pct) = parse_whisper_pct(line) {
          if last_pct != Some(pct) {
            last_pct = Some(pct);
            on_pct(pct);
          }
        }
        match parse_vad_line(line) {
          Some(VadLine::Total(t)) => total = Some(t),
          Some(VadLine::Segment(d)) => speech += d,
          None => {}
        }
        crate::dtw::read_log_line(&mut clock, line);
      },
      |child| tok.watch_child(child),
      || tok.unwatch_child(),
      || tok.is_cancelled(),
    )
  } else {
    run_streaming(cmd, |line| {
      if let Some(pct) = parse_whisper_pct(line) {
        if last_pct != Some(pct) {
          last_pct = Some(pct);
          on_pct(pct);
        }
      }
      match parse_vad_line(line) {
        Some(VadLine::Total(t)) => total = Some(t),
        Some(VadLine::Segment(d)) => speech += d,
        None => {}
      }
      crate::dtw::read_log_line(&mut clock, line);
    })
  }
  .map_err(|e| if e == crate::import_queue::CANCELLED { e } else { format!("transcribe:{e}") })?;
  if cancel.is_some_and(|c| c.is_cancelled()) {
    return Err(crate::import_queue::CANCELLED.into());
  }
  if code != 0 {
    return Err(format!("transcribe:{err_tail}"));
  }
  Ok((total.map(|t| (speech, t)), clock))
}

enum VadLine {
  Total(f64),
  Segment(f64),
}

// whisper's VAD log: "...: detecting speech timestamps in 23838912 samples"
// (16 kHz) and one "...: VAD segment 3: start = 93.28, end = 93.89 (duration: 0.61)"
// per kept stretch. No such lines (older build) = no verdict, keep the result.
fn parse_vad_line(line: &str) -> Option<VadLine> {
  if let Some(i) = line.find("detecting speech timestamps in ") {
    let n: f64 = line[i..].split_whitespace().nth(4)?.parse().ok()?;
    return Some(VadLine::Total(n / 16000.0));
  }
  if line.contains("VAD segment ") {
    let i = line.rfind("(duration: ")?;
    let d: f64 = line[i + 11..].trim_end_matches(|c: char| c == ')' || c.is_whitespace()).parse().ok()?;
    return Some(VadLine::Segment(d));
  }
  None
}

#[cfg(test)]
mod tests {
  use std::path::PathBuf;
  use crate::import::words::local_words;
  use crate::paths::home_dir;
  use super::*;

  // LC_WAV=/path/16k.wav [LC_LANG=ja] cargo test … -- --ignored transcribes_sample --nocapture
  // Uses the Homebrew whisper-cli and ~/.cache/whisper.cpp models; writes next to the wav.
  #[test]
  #[ignore]
  fn transcribes_sample() {
    let wav = PathBuf::from(std::env::var("LC_WAV").expect("LC_WAV"));
    let models = home_dir().unwrap().join(".cache/whisper.cpp");
    let stem = wav.with_extension("");
    let clock = transcribe(
      |p| eprintln!("{p}%"),
      Path::new("/opt/homebrew/bin/whisper-cli"),
      &models.join("ggml-large-v3-turbo.bin"),
      &models.join("ggml-silero-v5.1.2.bin"),
      "large.v3.turbo",
      &std::env::var("LC_LANG").unwrap_or("ja".into()),
      &wav,
      &stem,
    )
    .unwrap();
    let words = local_words(&stem.with_extension("json"), Some(&clock), &stem.with_extension("srt")).unwrap_or_default();
    let srt = std::fs::read_to_string(stem.with_extension("srt")).unwrap();
    eprintln!("cues: {} words: {} vad table: {:?}", srt.matches("-->").count(), words.len(), clock.vad.map(|m| m.len()));
    eprintln!("{}", srt.split("\n\n").take(10).collect::<Vec<_>>().join("\n\n"));
    eprintln!("WORDS {}", serde_json::to_string(&words).unwrap());
  }

  #[test]
  fn reads_vad_log() {
    let total = "whisper_vad_segments_from_samples: detecting speech timestamps in 23838912 samples";
    assert!(matches!(parse_vad_line(total), Some(VadLine::Total(t)) if (t - 1489.932).abs() < 0.01));
    let seg = "whisper_vad_segments_from_probs: VAD segment 3: start = 93.28, end = 93.89 (duration: 0.61)";
    assert!(matches!(parse_vad_line(seg), Some(VadLine::Segment(d)) if (d - 0.61).abs() < 1e-9));
    // The later "Including segment" lines repeat the same stretches; don't count them twice.
    assert!(parse_vad_line("whisper_vad: Including segment 0: 82.47 - 84.13 (duration: 1.66)").is_none());
    assert!(parse_vad_line("whisper_vad_detect_speech: detecting speech in 23838912 samples").is_none());
  }

  #[test]
  fn reads_padded_whisper_progress() {
    assert_eq!(parse_whisper_pct("whisper_print_progress_callback: progress =  42%"), Some(42));
    assert_eq!(parse_whisper_pct("whisper_print_progress_callback: progress = 100%"), Some(100));
  }

  #[cfg(unix)]
  #[test]
  fn extract_wav_removes_partial_wav_on_error() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let bad_video = Path::new(OsStr::from_bytes(b"/tmp/bad-\xff.mp4"));
    let wav = std::env::temp_dir().join(format!("lc-extract-err-{}.wav", uuid::Uuid::new_v4()));
    std::fs::write(&wav, b"partial-wav").unwrap();
    let res = extract_wav(bad_video, &wav, |_| {});
    let left_on_disk = wav.exists();
    let _ = std::fs::remove_file(&wav);
    assert!(res.is_err());
    assert!(!left_on_disk, "extract_wav must remove partial wav on error");
  }
}
