use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

use crate::paths::{command, home_dir, own_dir as movies_dir};

const EVENT: &str = "import-progress";

// One spoken word with its own start/end, merged back together from whisper's
// sub-word tokens. This is what lets the front end re-cut long lines by meaning.
#[derive(Clone, serde::Serialize)]
pub(crate) struct Word {
  pub(crate) w: String,
  pub(crate) from: u32,
  pub(crate) to: u32,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportProgress {
  id: String,
  stage: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  percent: Option<u32>,
  #[serde(skip_serializing_if = "Option::is_none")]
  error: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  video_path: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  subtitle_text: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  words: Option<Vec<Word>>,
}

impl ImportProgress {
  fn stage(id: &str, stage: &str, percent: Option<u32>) -> Self {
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

fn emit(app: &AppHandle, payload: ImportProgress) {
  if let Err(e) = app.emit(EVENT, payload) {
    log::error!("emit {EVENT}: {e}");
  }
}

pub(crate) fn tail_chars(s: &str, max: usize) -> String {
  let count = s.chars().count();
  if count <= max {
    return s.to_string();
  }
  s.chars().skip(count - max).collect()
}


// A Chrome profile we own. Chrome's real profile dir is shielded by macOS app-data
// protection (yt-dlp just reports "could not find cookies database"), but a dir of
// ours is readable, so the user signs in once here.
fn yt_login_dir() -> Result<PathBuf, String> {
  Ok(movies_dir()?.join(".yt-login"))
}

// Finder-launched apps get a bare PATH; helper tools may still come from these dirs.
fn tool_dirs() -> Vec<PathBuf> {
  let home = home_dir().unwrap_or_default();
  let mut dirs: Vec<PathBuf> = vec![
    PathBuf::from("/opt/homebrew/bin"),
    home.join(".local/bin"),
    PathBuf::from("/usr/local/bin"),
  ];
  if let Some(path) = std::env::var_os("PATH") {
    dirs.extend(std::env::split_paths(&path));
  }
  dirs
}

fn augmented_path() -> std::ffi::OsString {
  std::env::join_paths(tool_dirs()).unwrap_or_default()
}

pub(crate) fn find_bin(name: &str) -> Result<PathBuf, String> {
  for dir in tool_dirs() {
    let candidate = dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
    if candidate.is_file() {
      return Ok(candidate);
    }
  }
  Err(format!("missing:{name}"))
}

fn is_url(source: &str) -> bool {
  let lower = source.trim().to_ascii_lowercase();
  lower.starts_with("https://") || lower.starts_with("http://")
}

fn extract_http_host(source: &str) -> Option<String> {
  let t = source.trim();
  let rest = if t.len() >= 8 && t[..8].eq_ignore_ascii_case("https://") {
    &t[8..]
  } else if t.len() >= 7 && t[..7].eq_ignore_ascii_case("http://") {
    &t[7..]
  } else {
    return None;
  };
  let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
  if authority.is_empty()
    || authority.contains('@')
    || authority.chars().any(|c| c.is_whitespace() || c.is_control())
  {
    return None;
  }
  let (host_raw, port_opt) = match authority.rsplit_once(':') {
    Some((h, p)) if !h.contains('[') => (h, Some(p)),
    _ => (authority, None),
  };
  if let Some(p) = port_opt {
    if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
      return None;
    }
  }
  let lower = host_raw.to_ascii_lowercase();
  let host = lower.strip_prefix("www.").unwrap_or(&lower);
  if host.is_empty() { None } else { Some(host.to_string()) }
}

fn matches_domain(host: &str, domain: &str) -> bool {
  host == domain || host.ends_with(&format!(".{domain}"))
}

fn is_youtube_url(source: &str) -> bool {
  let Some(host) = extract_http_host(source) else { return false };
  matches_domain(&host, "youtube.com") || host == "youtu.be"
}

pub(crate) fn is_supported_video_url(source: &str) -> bool {
  let Some(host) = extract_http_host(source) else { return false };
  matches_domain(&host, "youtube.com")
    || host == "youtu.be"
    || matches_domain(&host, "bilibili.com")
    || host == "b23.tv"
    || matches_domain(&host, "ted.com")
    || matches_domain(&host, "vimeo.com")
}

fn download_format_selector(quality: u32, is_yt: bool) -> String {
  if is_yt {
    format!("bv*[height<={quality}][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<={quality}][vcodec^=avc1]")
  } else {
    format!(
      "bv*[height<={quality}][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<={quality}][vcodec^=avc1]/bv*[height<={quality}][ext=mp4]+ba[ext=m4a]/b[height<={quality}][ext=mp4]/bv*[height<={quality}]+ba/b[height<={quality}]"
    )
  }
}

fn parse_download_pct(line: &str) -> Option<u32> {
  let idx = line.rfind("[download]")?;
  let after = &line[idx..];
  let pct_idx = after.find('%')?;
  let before = after[..pct_idx].trim_end();
  let num = before.split_whitespace().last()?;
  let v: f32 = num.parse().ok()?;
  Some(v.clamp(0.0, 100.0).round() as u32)
}

fn parse_whisper_pct(line: &str) -> Option<u32> {
  let marker = "progress = ";
  let pos = line.rfind(marker)?;
  // whisper pads the number: "progress =  42%".
  let rest = line[pos + marker.len()..].trim_start();
  let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
  let v: u32 = digits.parse().ok()?;
  Some(v.min(100))
}

fn looks_like_video_path(line: &str) -> bool {
  let t = line.trim();
  let lower = t.to_ascii_lowercase();
  let ok_ext = lower.ends_with(".mp4") || lower.ends_with(".mov") || lower.ends_with(".m4v");
  ok_ext && Path::new(t).is_absolute()
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct QualitySizes {
  #[serde(rename = "1080")]
  h1080: Option<u64>,
  #[serde(rename = "720")]
  h720: Option<u64>,
  #[serde(rename = "480")]
  h480: Option<u64>,
}

fn json_u64(v: &serde_json::Value) -> Option<u64> {
  v.as_u64()
    .or_else(|| v.as_i64().and_then(|n| u64::try_from(n).ok()))
    .or_else(|| {
      v.as_f64().and_then(|n| {
        if n.is_finite() && n > 0.0 {
          Some(n.round() as u64)
        } else {
          None
        }
      })
    })
}

fn format_height(fmt: &serde_json::Value) -> Option<u32> {
  fmt.get("height").and_then(json_u64).and_then(|n| u32::try_from(n).ok())
}

fn format_bytes(fmt: &serde_json::Value) -> Option<u64> {
  fmt
    .get("filesize")
    .and_then(json_u64)
    .or_else(|| fmt.get("filesize_approx").and_then(json_u64))
    .filter(|&n| n > 0)
}

fn is_h264(fmt: &serde_json::Value) -> bool {
  let c = fmt
    .get("vcodec")
    .and_then(|v| v.as_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  c.contains("avc1") || c.contains("h264")
}

fn is_m4a_audio(fmt: &serde_json::Value) -> bool {
  let vcodec = fmt.get("vcodec").and_then(|v| v.as_str()).unwrap_or("none");
  if vcodec != "none" && !vcodec.is_empty() {
    return false;
  }
  let ext = fmt.get("ext").and_then(|v| v.as_str()).unwrap_or("");
  let acodec = fmt
    .get("acodec")
    .and_then(|v| v.as_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  ext.eq_ignore_ascii_case("m4a") || acodec.starts_with("mp4a")
}

fn best_m4a_bytes(formats: &[serde_json::Value]) -> Option<u64> {
  formats
    .iter()
    .filter(|f| is_m4a_audio(f))
    .max_by_key(|f| {
      let abr = f.get("abr").and_then(json_u64).unwrap_or(0);
      let tbr = f.get("tbr").and_then(json_u64).unwrap_or(0);
      (abr.max(tbr), format_bytes(f).unwrap_or(0))
    })
    .and_then(format_bytes)
}

fn video_bytes_for_cap(formats: &[serde_json::Value], cap: u32) -> Option<u64> {
  formats
    .iter()
    .filter(|f| is_h264(f) && format_height(f).is_some_and(|h| h <= cap))
    .max_by_key(|f| (format_height(f).unwrap_or(0), format_bytes(f).unwrap_or(0)))
    .and_then(format_bytes)
}

fn parse_quality_sizes(json: &serde_json::Value) -> QualitySizes {
  let empty: Vec<serde_json::Value> = Vec::new();
  let formats = json
    .get("formats")
    .and_then(|v| v.as_array())
    .unwrap_or(&empty);
  let audio = best_m4a_bytes(formats);
  let pair = |cap: u32| match (video_bytes_for_cap(formats, cap), audio) {
    (Some(v), Some(a)) => Some(v.saturating_add(a)),
    _ => None,
  };
  QualitySizes {
    h1080: pair(1080),
    h720: pair(720),
    h480: pair(480),
  }
}

pub(crate) fn run_streaming(cmd: Command, on_line: impl FnMut(&str)) -> Result<(i32, String), String> {
  run_streaming_cancellable(
    cmd,
    on_line,
    |child| crate::import_queue::watch(child),
    || crate::import_queue::unwatch(),
    || crate::import_queue::check().is_err(),
  )
}

pub(crate) fn run_streaming_cancellable(
  mut cmd: Command,
  mut on_line: impl FnMut(&str),
  on_watch: impl FnOnce(&Arc<Mutex<std::process::Child>>),
  on_unwatch: impl FnOnce(),
  is_cancelled: impl Fn() -> bool,
) -> Result<(i32, String), String> {
  if is_cancelled() {
    return Err(crate::import_queue::CANCELLED.into());
  }
  cmd.stdout(Stdio::piped());
  cmd.stderr(Stdio::piped());
  // Its own process group, so a cancel also stops helpers it starts (a
  // single-file yt-dlp unpacks itself and runs as a child that holds our pipes).
  #[cfg(unix)]
  std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
  let mut child = cmd.spawn().map_err(|e| e.to_string())?;
  let stdout = child.stdout.take().ok_or_else(|| "no stdout".to_string())?;
  let stderr = child.stderr.take().ok_or_else(|| "no stderr".to_string())?;
  // Register child so cancellation kills it immediately.
  let child = Arc::new(Mutex::new(child));
  on_watch(&child);
  let (tx, rx) = mpsc::channel::<(bool, String)>();
  let tx_out = tx.clone();
  thread::spawn(move || {
    for line in BufReader::new(stdout).lines().flatten() {
      let _ = tx_out.send((false, line));
    }
  });
  thread::spawn(move || {
    for line in BufReader::new(stderr).lines().flatten() {
      let _ = tx.send((true, line));
    }
  });
  let mut err_acc = String::new();
  loop {
    match rx.recv_timeout(Duration::from_millis(100)) {
      Ok((is_err, line)) => {
        on_line(&line);
        if is_err {
          err_acc.push_str(&line);
          err_acc.push('\n');
        }
        if is_cancelled() {
          crate::import_queue::kill(&child);
          break;
        }
      }
      // Cancelled: don't wait for whatever still holds the pipes.
      Err(RecvTimeoutError::Timeout) if is_cancelled() => {
        crate::import_queue::kill(&child);
        break;
      }
      Err(RecvTimeoutError::Timeout) => {}
      Err(RecvTimeoutError::Disconnected) => break,
    }
  }
  // Polled, never held across a wait, so cancel can't block on this lock.
  let status = loop {
    match child.lock().unwrap_or_else(PoisonError::into_inner).try_wait() {
      Ok(Some(status)) => break Ok(status),
      Ok(None) => {}
      Err(e) => break Err(e),
    }
    thread::sleep(Duration::from_millis(50));
  };
  on_unwatch();
  let code = status.map_err(|e| e.to_string())?.code().unwrap_or(-1);
  // yt-dlp puts the useful part at the start of its last "ERROR:" line, so keep
  // the head of that line; other tools get the plain tail.
  let summary = match err_acc.rfind("ERROR:") {
    Some(i) => err_acc[i..].lines().next().unwrap_or("").chars().take(300).collect(),
    None => tail_chars(&err_acc, 300),
  };
  Ok((code, summary))
}

fn download_video(
  app: &AppHandle,
  id: &str,
  url: &str,
  dir: &Path,
  quality: u32,
) -> Result<PathBuf, String> {
  let _yt_lock = crate::yt_tools::yt_dlp_lock();
  let yt_dlp = crate::yt_tools::find_yt_dlp().ok_or_else(|| "missing:yt-dlp".to_string())?;
  emit(app, ImportProgress::stage(id, "download", Some(0)));
  let template = dir.join("%(title).80s [%(id)s].%(ext)s");
  let is_yt = is_youtube_url(url);
  let runtime = crate::yt_tools::js_runtime_args();
  // Only attach YouTube Chrome cookies for YouTube URLs; never send YouTube cookies to third-party sites.
  let cookies = if is_yt {
    let login_dir = yt_login_dir()?;
    Some(crate::yt_cookies::prepare(&login_dir).map_err(|e| format!("download:{e}"))?)
  } else {
    None
  };
  let mut args: Vec<String> = cookies.as_ref().map(|c| c.args().to_vec()).unwrap_or_default();
  args.extend(runtime);
  // Windows writes a pipe in the ANSI code page: a CJK title or user name would come
  // back as a path that does not exist. The path line we parse must be UTF-8.
  args.push("--encoding".into());
  args.push("utf-8".into());
  if let Some(ffmpeg) = crate::convert::find() {
    args.push("--ffmpeg-location".into());
    args.push(ffmpeg.to_string_lossy().into_owned());
  }
  // The codec belongs in the filter, not only in `-S`: `-S` merely sorts, so a clip
  // with no H.264 at this height would still download as VP9/AV1, which this Mac's
  // player cannot show — and the file then sits on disk with no way to delete it from
  // the app. Non-YouTube sites (Bilibili / TED / Vimeo) fall back safely to mp4/best.
  args.push("-f".into());
  args.push(download_format_selector(quality, is_yt));
  // A watch URL copied out of a playlist carries `list=`; without this yt-dlp would
  // fetch the whole playlist while the size we showed was for one video.
  args.push("--no-playlist".into());
  args.push("-S".into());
  args.push("vcodec:h264,res:1080,acodec:m4a".into());
  args.push("--merge-output-format".into());
  args.push("mp4".into());
  args.push("-o".into());
  args.push(template.to_string_lossy().into_owned());
  args.push("--print".into());
  args.push("after_move:filepath".into());
  args.push("--no-simulate".into());
  args.push("--newline".into());
  // `--print` puts yt-dlp in quiet mode, which swallows the `[download] xx%` lines;
  // `--progress` brings them back without losing the filepath line we parse below.
  args.push("--progress".into());
  args.push("--".into());
  args.push(url.trim().into());

  let mut cmd = command(&yt_dlp);
  cmd.args(&args);
  cmd.current_dir(dir);
  cmd.env("PATH", augmented_path());

  let mut last_path: Option<String> = None;
  let mut shown_pct: u32 = 0;
  let (code, err_tail) = run_streaming(cmd, |line| {
    if looks_like_video_path(line) {
      last_path = Some(line.trim().to_string());
    }
    if let Some(pct) = parse_download_pct(line) {
      // Video and audio are fetched as two passes that each count 0->100, so report a
      // running max or the bar would snap back to zero partway through. Capped at 99
      // because "download done" is the stage change, and the audio pass is a rounding
      // error next to the video one.
      let pct = pct.min(99);
      if pct > shown_pct {
        shown_pct = pct;
        emit(app, ImportProgress::stage(id, "download", Some(pct)));
      }
    }
  })
  .map_err(|e| format!("download:{e}"))?;
  drop(cookies);

  if code != 0 {
    return Err(format!("download:{err_tail}"));
  }
  let path = last_path.ok_or_else(|| format!("download:{err_tail}"))?;
  let pb = PathBuf::from(&path);
  let ext = pb
    .extension()
    .and_then(|e| e.to_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  if ext != "mp4" || !pb.is_file() {
    return Err(format!("download:{err_tail}"));
  }
  Ok(pb)
}

// Needs no ffmpeg: macOS's own afconvert, or our built-in decoder elsewhere,
// reads the audio of nearly every video we accept (mp4/mov/m4v). The odd codec
// they refuse (e.g. AAC with a program config element) goes to ffmpeg,
// downloaded first if need be; `on_setup` reports that download, with a
// final 100 once it is over and extracting goes on.
pub(crate) fn extract_wav(video: &Path, wav: &Path, mut on_setup: impl FnMut(u32)) -> Result<(), String> {
  let video_s = video.to_str().ok_or_else(|| "extract:bad path".to_string())?;
  let wav_s = wav.to_str().ok_or_else(|| "extract:bad path".to_string())?;
  if let Err(first) = native_extract(video_s, wav_s) {
    crate::import_queue::check()?;
    log::error!("native extract failed, trying ffmpeg: {first}");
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
      .args(["-y", "-loglevel", "error", "-i", video_s, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav_s]);
    // run_streaming, so deleting the card stops it.
    let (code, err) = run_streaming(cmd, |_| {}).map_err(|e| format!("extract:{e}"))?;
    if code != 0 {
      return Err(format!("extract:{err}"));
    }
  }
  if !wav.is_file() {
    return Err("extract:wav not created".into());
  }
  Ok(())
}

#[cfg(target_os = "macos")]
fn native_extract(video: &str, wav: &str) -> Result<(), String> {
  let mut cmd = command("/usr/bin/afconvert");
  cmd.args(["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", video, wav]);
  // run_streaming, so deleting the card stops it.
  match run_streaming(cmd, |_| {})? {
    (0, _) => Ok(()),
    (_, err) => Err(err),
  }
}

#[cfg(not(target_os = "macos"))]
fn native_extract(video: &str, wav: &str) -> Result<(), String> {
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

// whisper emits sub-word tokens (" mer" + "cado"); a token that does not start
// with a space continues the word before it. Punctuation rides along with its word.
// `clock` is what the run's log said (None = unknown): when the DTW times hold
// (dtw.rs), words take them and the lines come back too, rebuilt on them; else
// the old estimate below and no lines (whisper's .srt stays).
pub(crate) fn read_words(json_path: &Path, clock: Option<&crate::dtw::Clock>) -> Result<(Vec<Word>, Option<Vec<crate::repeat_fix::Cue>>), String> {
  let raw = std::fs::read(json_path).map_err(|e| format!("transcribe:{e}"))?;
  let doc: serde_json::Value =
    serde_json::from_str(&stray_bytes_as_chars(&raw)).map_err(|e| format!("transcribe:{e}"))?;
  let segments = doc
    .get("transcription")
    .and_then(|v| v.as_array())
    .ok_or_else(|| "transcribe:no transcription in json".to_string())?;

  let starts = clock.and_then(|c| crate::dtw::token_starts(segments, c));
  let audio_end = clock.and_then(|c| c.audio_ms).map_or(u32::MAX, |e| e as u32);
  let mut lines: Vec<crate::dtw::Line> = Vec::new();
  let mut words: Vec<Word> = Vec::new();
  for (si, seg) in segments.iter().enumerate() {
    let dtw = starts.as_ref().map(|s| (&s[si], s[si + 1..].iter().find_map(|t| t.first().copied()).unwrap_or(audio_end)));
    let mut k = 0;
    let mut line_open = false;
    // Chinese / Japanese: the token before ended a sentence (。？！?!, or was
    // the space whisper puts between two), so this one starts a line.
    let mut sentence_ended = false;
    // Bytes of a character whisper split across tokens, waiting for the rest,
    // and the start time of the token they came in.
    let mut pending: (Vec<u8>, u32) = (Vec::new(), 0);
    // A segment's first word never joins the last one of the segment before.
    let first_word_at = words.len();
    let Some(tokens) = seg.get("tokens").and_then(|v| v.as_array()) else {
      return Err("transcribe:segment without tokens".into());
    };
    // Without usable DTW times: with VAD on, whisper maps the SEGMENT times back onto the original audio
    // but leaves the token times on the silence-stripped clock, so they drift
    // further behind the longer the video runs. The segment's own start and end
    // are the two points we know on both clocks: stretch the tokens onto them.
    let seg_from = seg.pointer("/offsets/from").and_then(|v| v.as_i64());
    let seg_to = seg.pointer("/offsets/to").and_then(|v| v.as_i64());
    let speech: Vec<&serde_json::Value> = tokens
      .iter()
      .filter(|t| {
        t.get("text")
          .and_then(|v| v.as_str())
          .is_some_and(|s| !s.starts_with("[_") && !s.trim().is_empty())
      })
      .collect();
    let span = match (seg_from, seg_to, speech.first(), speech.last()) {
      (Some(sf), Some(st), Some(first), Some(last)) => {
        let tf = first.pointer("/offsets/from").and_then(|v| v.as_i64());
        let tl = last.pointer("/offsets/to").and_then(|v| v.as_i64());
        match (tf, tl) {
          (Some(tf), Some(tl)) if tl > tf && st > sf => Some((tf, tl, sf, st)),
          _ => None,
        }
      }
      _ => None,
    };
    let to_audio = |t: i64| -> i64 {
      match span {
        Some((tf, tl, sf, st)) => sf + (t - tf) * (st - sf) / (tl - tf),
        None => t,
      }
    };
    for tok in tokens {
      let Some(text) = tok.get("text").and_then(|v| v.as_str()) else {
        return Err("transcribe:token without text".into());
      };
      if text.starts_with("[_") {
        continue; // whisper's own markers, not speech
      }
      let (mut from, to) = if let Some((times, next_seg)) = dtw {
        let f = times[k];
        // Punctuation shares the start of the token before it; the word ends at
        // the next real one (dtw::cues holds it inside its line afterwards).
        let next = times[k + 1..].iter().copied().find(|&n| n > f);
        k += 1;
        // A gap this long starts a new line: no word stretches across it.
        let after_gap = lines.last().is_none_or(|l| f - l.last > crate::dtw::GAP_MS);
        let rest = text.trim_start();
        let in_cjk = line_open && lines.last().is_some_and(|l| l.text.chars().any(is_cjk));
        let new_sentence = in_cjk && !rest.is_empty() && (sentence_ended || (text.starts_with(' ') && rest.starts_with(is_cjk)));
        if !line_open || after_gap || new_sentence {
          lines.push(crate::dtw::Line { from: f, last: f, text: String::new(), after_gap, words: words.len() });
          line_open = true;
        }
        if !rest.is_empty() {
          sentence_ended = rest.trim_end().ends_with(['。', '？', '！', '?', '!']);
        } else if text.contains(' ') {
          sentence_ended = true;
        }
        lines.last_mut().expect("just pushed").last = f;
        let to = match next {
          Some(n) if n - f <= crate::dtw::GAP_MS => n,
          n => (f + crate::dtw::TAIL_MS).min(n.unwrap_or(next_seg)).min(audio_end),
        };
        (f, to.max(f))
      } else {
        // A word placed at a guessed time is worse than no word timings at all:
        // the front end would re-cut the lines around it and the audio would no
        // longer match what is written. Refuse instead, and keep whisper's lines.
        let (Some(raw_from), Some(raw_to)) = (
          tok.pointer("/offsets/from").and_then(|v| v.as_i64()),
          tok.pointer("/offsets/to").and_then(|v| v.as_i64()),
        ) else {
          return Err("transcribe:token without offsets".into());
        };
        (to_audio(raw_from).max(0) as u32, to_audio(raw_to).max(0) as u32)
      };
      if pending.0.is_empty() {
        pending.1 = from;
      } else {
        from = pending.1;
      }
      let text = take_complete_chars(&mut pending.0, text);
      if dtw.is_some() {
        lines.last_mut().expect("opened above").text.push_str(&text);
      }
      let trimmed = text.trim();
      if trimmed.is_empty() {
        continue;
      }
      // Chinese and Japanese put no spaces between words, so every token there
      // is a word of its own: one per character or kana run, each with its time.
      if text.starts_with(' ') || words.len() == first_word_at || trimmed.starts_with(is_cjk) {
        words.push(Word { w: trimmed.to_string(), from, to });
      } else {
        let last = words.last_mut().expect("checked non-empty");
        last.w.push_str(trimmed);
        last.to = to;
      }
    }
  }

  let cues = starts.map(|_| crate::dtw::cues(lines, audio_end, &mut words));
  // Times have to run forward (the front end relies on it); a stray backwards
  // jump loses only the few words around it, not the whole list.
  Ok((crate::word_order::in_order(words), cues))
}

// Words of a local run; when they are on DTW times, whisper's .srt is
// rewritten on the same times. None = no words (the .srt stays as it was).
pub(crate) fn local_words(json: &Path, clock: Option<&crate::dtw::Clock>, srt: &Path) -> Option<Vec<Word>> {
  let (words, lines) = read_words(json, clock).ok()?;
  if let Some(lines) = lines.filter(|l| !l.is_empty()) {
    if let Err(e) = std::fs::write(srt, crate::repeat_fix::write_srt(&lines)) {
      log::error!("rewrite srt on dtw times: {e}");
    }
  }
  Some(words)
}

// Han, kana and the long-vowel mark: scripts written without spaces between words.
pub(crate) fn is_cjk(c: char) -> bool {
  matches!(c, '\u{3005}' | '\u{3040}'..='\u{30FF}' | '\u{31F0}'..='\u{31FF}' | '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}' | '\u{FF66}'..='\u{FF9F}')
}

// whisper cuts tokens on bytes, so one Japanese character can arrive as two
// tokens, each holding half of it: not UTF-8, and the whole json would be
// refused. Each stray byte becomes a private-use character (U+F780 + low 7
// bits) that take_complete_chars turns back into the byte.
fn stray_bytes_as_chars(raw: &[u8]) -> String {
  let mut out = String::with_capacity(raw.len());
  let mut rest = raw;
  loop {
    match std::str::from_utf8(rest) {
      Ok(s) => {
        out.push_str(s);
        return out;
      }
      Err(e) => {
        let (good, bad) = rest.split_at(e.valid_up_to());
        out.push_str(std::str::from_utf8(good).expect("checked valid"));
        let n = e.error_len().unwrap_or(bad.len());
        out.extend(bad[..n].iter().map(|&b| char::from_u32(0xF700 + b as u32).expect("in range")));
        rest = &bad[n..];
      }
    }
  }
}

// Appends a token's bytes to what an earlier token left unfinished and returns
// the whole characters; an unfinished tail waits in `pending` for the next token.
fn take_complete_chars(pending: &mut Vec<u8>, text: &str) -> String {
  for c in text.chars() {
    match c as u32 {
      b @ 0xF780..=0xF7FF => pending.push((b - 0xF700) as u8),
      _ => pending.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes()),
    }
  }
  let mut out = String::new();
  let mut rest = std::mem::take(pending);
  loop {
    match std::str::from_utf8(&rest) {
      Ok(s) => {
        out.push_str(s);
        return out;
      }
      Err(e) => {
        out.push_str(std::str::from_utf8(&rest[..e.valid_up_to()]).expect("checked valid"));
        match e.error_len() {
          // Cut off at the end: the rest of the character is in the next token.
          None => {
            *pending = rest[e.valid_up_to()..].to_vec();
            return out;
          }
          // Not part of any character: drop it.
          Some(n) => rest.drain(..e.valid_up_to() + n),
        };
      }
    }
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

fn is_video_site_import(source: &str, name: Option<&str>) -> bool {
  name.is_none() && is_url(source) && is_supported_video_url(source)
}

fn run_import(app: &AppHandle, id: &str, source: &str, name: Option<&str>, lang: &str, quality: u32, engine: &Engine, convert: bool, subs: Option<Subs>) -> Result<(), String> {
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
  // Append, not with_extension: a title like "Chinese... [id]" has dots in it.
  let mut srt_name = file_stem.to_os_string();
  srt_name.push(".srt");
  let srt = dir.join(srt_name);

  crate::import_queue::check()?;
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
  })?;

  let result = crate::import_queue::check().and_then(|()| match (&parts, engine) {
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
      .map(|(used, clock)| (None, Some(used), Some(clock)))
    }
    (None, Engine::Cloud { provider, api_key }) => {
      emit(app, ImportProgress::stage(id, "cloud", Some(0)));
      let on_pct = |pct| emit(app, ImportProgress::stage(id, "cloud", Some(pct)));
      // Writes <work>.srt like whisper-cli; the words come back directly.
      crate::cloud_asr::transcribe(on_pct, *provider, api_key, lang, &wav, &work).map(|w| (Some(w), None, None))
    }
    (None, Engine::Local(..)) => unreachable!("local engine without subtitles always has parts"),
  })
  .and_then(|(cloud_words, used_whisper, clock)| {
    // Word timings are a bonus: if they are missing the front end just keeps
    // whisper's own line breaks, so a failure here must not fail the import.
    // Before the loop check, so it finds and replaces lines on the DTW times.
    let words = cloud_words.or_else(|| local_words(&json, clock.as_ref(), &work.with_extension("srt"))).filter(|w: &Vec<Word>| !w.is_empty());
    // A stretch whisper wrote over and over: transcribed again, or kept once.
    let on_pct = |pct| emit(app, ImportProgress::stage(id, "retranscribe", Some(pct)));
    let words = crate::repeat_fix::fix(&work.with_extension("srt"), words, on_pct, |from, to| match (&parts, used_whisper, engine) {
      (Some((parts, tier)), Some(whisper), _) => crate::repeat_fix::redo_local(whisper, &parts.model, tier.dtw(), lang, &wav, &work, from, to),
      (None, _, Engine::Cloud { provider, api_key }) => crate::cloud_asr::transcribe_range(*provider, api_key, lang, &wav, &work, from, to),
      _ => Err("no transcriber".into()),
    })?;
    std::fs::rename(work.with_extension("srt"), &srt).map_err(|e| format!("transcribe:{e}"))?;
    Ok(words)
  });
  let _ = std::fs::remove_file(&wav);
  if result.is_err() {
    // Whisper may have left a half-written json behind; it holds the whole
    // transcript, so it must not pile up in the user's Movies folder.
    let _ = std::fs::remove_file(&json);
    let _ = std::fs::remove_file(work.with_extension("srt"));
  }
  let words = result?;
  // Deleted while a cloud upload finished: its subtitles belong to no card.
  if let Err(e) = crate::import_queue::check() {
    let _ = std::fs::remove_file(&json);
    let _ = std::fs::remove_file(&srt);
    return Err(e);
  }

  let subtitle_text = std::fs::read_to_string(&srt).map_err(|e| {
    let _ = std::fs::remove_file(&json);
    format!("transcribe:{e}")
  })?;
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
  thread::spawn(move || {
    let run = || run_import(&app, &id, &source, name.as_deref(), &lang, quality, &engine, convert, subs);
    let result = if light {
      run()
    } else {
      crate::import_queue::wait_turn(&id, || emit(&app, ImportProgress::stage(&id, "queued", None))).and_then(|_turn| run())
    };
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

// The card is being deleted: stop its import, queued or running.
#[tauri::command]
pub fn cancel_import(id: String) {
  crate::import_queue::cancel(&id);
}

#[tauri::command]
pub fn open_youtube_login() -> Result<(), String> {
  const CHROME: &str = "Google Chrome";
  if !Path::new("/Applications/Google Chrome.app").is_dir() {
    return Err("missing:Google Chrome".into());
  }
  let dir = yt_login_dir()?;
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  // `-n` forces a second Chrome instance, so the user's own windows and session
  // are untouched; the sign-in lands in our profile dir only.
  let status = command("open")
    .args(["-na", CHROME, "--args"])
    .arg(format!("--user-data-dir={}", dir.to_string_lossy()))
    .args([
      "--no-first-run",
      "--no-default-browser-check",
      "https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/",
    ])
    .status()
    .map_err(|e| format!("login:{e}"))?;
  if !status.success() {
    return Err("login:could not launch Google Chrome".into());
  }
  Ok(())
}

// Asking YouTube takes a few seconds. A plain (non-async) command runs inline on
// the main thread, which would freeze the window — including dragging it — for the
// whole query, so hand the blocking work to a worker thread.
#[tauri::command]
pub async fn probe_import_sizes(url: String) -> Result<QualitySizes, String> {
  tauri::async_runtime::spawn_blocking(move || probe_sizes_blocking(url))
    .await
    .map_err(|e| format!("probe:{e}"))?
}

fn probe_sizes_blocking(url: String) -> Result<QualitySizes, String> {
  let url = url.trim().to_string();
  if !is_supported_video_url(&url) {
    return Err("download:not a supported video URL".into());
  }
  let _yt_lock = crate::yt_tools::yt_dlp_lock();
  let yt = crate::yt_tools::find_yt_dlp().ok_or_else(|| "missing:yt-dlp".to_string())?;
  let runtime = crate::yt_tools::js_runtime_args();
  let cookies = if is_youtube_url(&url) {
    let login_dir = yt_login_dir()?;
    Some(crate::yt_cookies::prepare(&login_dir).map_err(|e| format!("probe:{e}"))?)
  } else {
    None
  };
  let mut cmd = command(&yt);
  cmd.env("PATH", augmented_path());
  if let Some(c) = cookies.as_ref() {
    cmd.args(c.args());
  }
  cmd.args(&runtime);
  if let Some(ffmpeg) = crate::convert::find() {
    cmd.arg("--ffmpeg-location").arg(ffmpeg);
  }
  // Without a socket timeout a stalled connection leaves the dropdown on "checking…"
  // for good, and every re-typed URL would start another yt-dlp that never exits.
  cmd.args(["--encoding", "utf-8", "--socket-timeout", "15", "-J", "--no-playlist", "--", &url]);
  let output = cmd.output().map_err(|e| format!("probe:{e}"))?;
  drop(cookies);
  if !output.status.success() {
    let err = String::from_utf8_lossy(&output.stderr);
    return Err(format!("probe:{}", tail_chars(&err, 300)));
  }
  let json: serde_json::Value =
    serde_json::from_slice(&output.stdout).map_err(|e| format!("probe:{e}"))?;
  Ok(parse_quality_sizes(&json))
}

#[cfg(test)]
mod tests {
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

  // LC_JSON=/path/whisper.json cargo test … -- --ignored reads_sample_words --nocapture
  #[test]
  #[ignore]
  fn reads_sample_words() {
    let words = read_words(Path::new(&std::env::var("LC_JSON").expect("LC_JSON")), None).unwrap().0;
    eprintln!("words: {}", words.len());
    eprintln!("{}", serde_json::to_string(&words).unwrap());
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

  // With VAD on, whisper reports segment times on the original audio clock but
  // leaves token times on the silence-stripped one. Unmapped, the gap grows all
  // through a video (measured: 2.8s adrift by the one-minute mark), and every
  // re-cut line would then play the wrong stretch of audio.
  #[test]
  fn maps_token_times_back_onto_the_original_audio_clock() {
    let json = serde_json::json!({
      "transcription": [{
        "offsets": { "from": 10000, "to": 14000 },
        "tokens": [
          { "text": " uno",  "offsets": { "from": 7000, "to": 8000 } },
          { "text": " dos",  "offsets": { "from": 8000, "to": 9000 } },
          { "text": " tres", "offsets": { "from": 9000, "to": 11000 } }
        ]
      }]
    });
    let dir = std::env::temp_dir().join(format!("vadmap-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, serde_json::to_string(&json).unwrap()).unwrap();

    let words = read_words(&path, None).unwrap().0;
    std::fs::remove_dir_all(&dir).ok();

    // Tokens span 7000..11000 and the segment really runs 10000..14000, so the
    // whole run shifts forward and the ends land on the segment's own edges.
    assert_eq!(words[0].from, 10000, "first word starts where the segment does");
    assert_eq!(words[2].to, 14000, "last word ends where the segment does");
    assert_eq!(words[1].from, 11000);
  }

  // Times must come out in order: a 1ms overlap is nudged, a stray word far
  // ahead is dropped alone; the rest of the list survives (word_order::in_order).
  #[test]
  fn word_times_that_run_backwards_are_put_in_order() {
    let seg = |w: &str, f: i64| serde_json::json!({ "offsets": { "from": f, "to": f + 500 },
      "tokens": [{ "text": format!(" {w}"), "offsets": { "from": f, "to": f + 500 } }] });
    let json = serde_json::json!({
      "transcription": [seg("a", 1000), seg("b", 3000), seg("c", 2999), seg("d", 9000), seg("e", 5000)]
    });
    let dir = std::env::temp_dir().join(format!("order-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, serde_json::to_string(&json).unwrap()).unwrap();
    let out = read_words(&path, None).unwrap().0;
    std::fs::remove_dir_all(&dir).ok();
    let got: Vec<(&str, u32)> = out.iter().map(|w| (w.w.as_str(), w.from)).collect();
    assert_eq!(got, [("a", 1000), ("b", 3000), ("c", 3000), ("e", 5000)]);
  }


  // whisper splits rare words across tokens and hands punctuation its own
  // token; a line we hand the model has to read as whole words again.
  #[test]
  fn merges_sub_word_tokens_back_into_words() {
    let json = serde_json::json!({
      "transcription": [{
        "tokens": [
          { "text": "[_BEG_]", "offsets": { "from": 0, "to": 0 } },
          { "text": " mer",    "offsets": { "from": 100, "to": 200 } },
          { "text": "cado",    "offsets": { "from": 200, "to": 400 } },
          { "text": ",",       "offsets": { "from": 400, "to": 430 } },
          { "text": " está",   "offsets": { "from": 500, "to": 700 } }
        ]
      }]
    });
    let dir = std::env::temp_dir().join(format!("words-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, serde_json::to_string(&json).unwrap()).unwrap();

    let words = read_words(&path, None).unwrap().0;
    std::fs::remove_dir_all(&dir).ok();

    assert_eq!(words.len(), 2);
    assert_eq!(words[0].w, "mercado,");
    assert_eq!(words[0].from, 100);
    assert_eq!(words[0].to, 430, "punctuation extends the word it belongs to");
    assert_eq!(words[1].w, "está");
    assert_eq!(words[1].from, 500);
  }

  // whisper cut 予 (e4 ba 88) into two tokens: raw bytes, not UTF-8. The json
  // must still read, the halves join into one character, and Japanese comes
  // out one word per token, punctuation riding on the word before it.
  #[test]
  fn japanese_tokens_with_split_characters() {
    let tok = |text: &[u8], from: u32, to: u32| {
      [&br#"{"text":""#[..], text, format!(r#"","offsets":{{"from":{from},"to":{to}}}}}"#).as_bytes()].concat()
    };
    let toks: Vec<Vec<u8>> = vec![
      tok(b"[_BEG_]", 0, 0),
      tok(b"\xe4\xba", 100, 200),
      tok(b"\x88", 200, 300),
      tok("告".as_bytes(), 300, 400),
      tok("だよ".as_bytes(), 400, 500),
      tok("。".as_bytes(), 500, 550),
      tok(b" OK", 600, 700),
      tok(b"\xff", 700, 720),
    ];
    let next = [tok("「".as_bytes(), 800, 850), tok(b"30", 850, 900), tok("分".as_bytes(), 900, 1000)];
    let raw = [
      &br#"{"transcription":[{"tokens":["#[..], &toks.join(&b","[..]),
      br#"]},{"tokens":["#, &next.join(&b","[..]), br#"]}]}"#,
    ].concat();
    let dir = std::env::temp_dir().join(format!("ja-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, &raw).unwrap();
    let words = read_words(&path, None).unwrap().0;
    std::fs::remove_dir_all(&dir).ok();
    let got: Vec<(&str, u32, u32)> = words.iter().map(|w| (w.w.as_str(), w.from, w.to)).collect();
    // The stray 0xff belongs to no character and is dropped.
    // The next segment opens with a bracket and a number: they start a word of
    // their own, not the tail of "OK".
    assert_eq!(got, [("予", 100, 300), ("告", 300, 400), ("だよ。", 400, 550), ("OK", 600, 700), ("「30", 800, 900), ("分", 900, 1000)]);
  }

  #[test]
  fn login_marker_needs_a_real_sign_in() {
    // A just-launched Chrome profile has a cookie DB but no account cookies.
    assert!(!crate::yt_cookies::db_shows_login(b""));
    assert!(!crate::yt_cookies::db_shows_login(b"SQLite format 3\0cookiesVISITOR_INFO1_LIVEYSCPREF"));
    // Signing in adds LOGIN_INFO; names are plain bytes even though values are not.
    assert!(crate::yt_cookies::db_shows_login(b"SQLite format 3\0cookies\x01LOGIN_INFO\x7f\x80junk"));
    assert!(crate::yt_cookies::db_shows_login(b"LOGIN_INFO"));
  }

  // cargo test --manifest-path src-tauri/Cargo.toml -- --ignored live_yt_probe_and_download --nocapture
  #[test]
  #[ignore]
  fn live_yt_probe_and_download() {
    let url = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
    let sizes = probe_sizes_blocking(url.into()).expect("probe_sizes_blocking");
    eprintln!("probe sizes: {sizes:?}");
    assert!(sizes.h1080.is_some() || sizes.h720.is_some() || sizes.h480.is_some());

    let _yt_lock = crate::yt_tools::yt_dlp_lock();
    let yt = crate::yt_tools::find_yt_dlp().unwrap();
    let login_dir = yt_login_dir().unwrap();
    let runtime = crate::yt_tools::js_runtime_args();
    let cookies = crate::yt_cookies::prepare(&login_dir).unwrap();
    let temp_dir = cookies.args().get(1).and_then(|p| Path::new(p).parent().map(Path::to_path_buf));
    assert!(temp_dir.as_ref().is_some_and(|d| d.is_dir()), "expected temp cookie dir");

    let out_dir = std::env::temp_dir().join(format!("yt-live-dl-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&out_dir).unwrap();
    let template = out_dir.join("%(title).80s [%(id)s].%(ext)s");
    let mut cmd = command(&yt);
    cmd.env("PATH", augmented_path()).current_dir(&out_dir);
    cmd.args(cookies.args()).args(&runtime);
    if let Some(ffmpeg) = crate::convert::find() {
      cmd.arg("--ffmpeg-location").arg(ffmpeg);
    }
    cmd.args([
      "-f", "bv*[height<=480][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<=480][vcodec^=avc1]",
      "--no-playlist", "-S", "vcodec:h264,res:1080,acodec:m4a",
      "--merge-output-format", "mp4", "-o", &template.to_string_lossy(),
      "--print", "after_move:filepath", "--no-simulate", "--newline", "--progress", "--", url,
    ]);
    let (code, err) = run_streaming(cmd, |_| {}).unwrap();
    drop(cookies);
    assert!(temp_dir.as_ref().is_none_or(|d| !d.exists()), "temp cookie dir must be cleaned up");
    assert_eq!(code, 0, "yt-dlp failed: {err}");
    let mp4 = std::fs::read_dir(&out_dir).unwrap().filter_map(|e| e.ok()).map(|e| e.path())
      .find(|p| p.extension().and_then(|x| x.to_str()) == Some("mp4")).expect("mp4 output");
    let len = std::fs::metadata(&mp4).unwrap().len();
    eprintln!("downloaded mp4 bytes={len}");
    assert!(len > 10_000);
    let _ = std::fs::remove_dir_all(&out_dir);
  }

  #[test]
  fn looks_like_video_path_handles_platform_absolute_paths() {
    #[cfg(unix)]
    {
      assert!(looks_like_video_path("/Users/me/Movies/LinguaClip/Clip [abc].mp4"));
      assert!(looks_like_video_path("  /tmp/video.MOV  "));
      assert!(looks_like_video_path("/tmp/video.m4v"));
      assert!(!looks_like_video_path("relative/video.mp4"));
      assert!(!looks_like_video_path("/tmp/video.webm"));
      assert!(!looks_like_video_path("[download] 100% of /tmp/video.mp4"));
    }
    #[cfg(windows)]
    {
      assert!(looks_like_video_path(r"C:\Users\me\Videos\LinguaClip\Clip [abc].mp4"));
      assert!(looks_like_video_path(r"  D:\clips\video.MOV  "));
      assert!(looks_like_video_path(r"C:\clips\video.m4v"));
      assert!(!looks_like_video_path(r"relative\video.mp4"));
      assert!(!looks_like_video_path(r"C:\clips\video.webm"));
      assert!(!looks_like_video_path(r"[download] 100% of C:\clips\video.mp4"));
    }
  }

  #[test]
  fn download_pct_parses_real_yt_dlp_progress_lines() {
    // Captured from `yt-dlp --newline --progress` with the flags download_video uses.
    assert_eq!(parse_download_pct("[download]   0.0% of  461.80MiB at    3.95KiB/s ETA 33:15:06"), Some(0));
    assert_eq!(parse_download_pct("[download]   5.9% of  461.80MiB at    8.01MiB/s ETA 00:54"), Some(6));
    assert_eq!(parse_download_pct("[download]  83.2% of  614.43KiB at    1.01MiB/s ETA 00:00"), Some(83));
    assert_eq!(parse_download_pct("[download] 100% of  614.43KiB in 00:00:01 at 595.76KiB/s"), Some(100));
    // The filepath line yt-dlp prints last must not look like progress.
    assert_eq!(parse_download_pct("/Users/me/Movies/LinguaClip/Clip [abc].mp4"), None);
  }

  #[test]
  fn yt_dlp_error_tail_keeps_the_head_of_the_last_error_line() {
    assert_eq!(tail_chars("abcdef", 3), "def");
    assert_eq!(tail_chars("ab", 5), "ab");
  }

  #[test]
  fn quality_size_uses_h264_m4a_filesize_approx_and_missing() {
    let json = serde_json::json!({
      "formats": [
        { "format_id": "137", "vcodec": "avc1.640028", "acodec": "none", "height": 1080 },
        { "format_id": "136", "vcodec": "avc1.4d401f", "acodec": "none", "height": 720, "filesize": 200000000 },
        { "format_id": "135", "vcodec": "avc1.4d401e", "acodec": "none", "height": 480, "filesize_approx": 100000000 },
        { "format_id": "248", "vcodec": "vp9", "acodec": "none", "height": 1080, "filesize": 999999999 },
        { "format_id": "140", "vcodec": "none", "acodec": "mp4a.40.2", "ext": "m4a", "abr": 128, "filesize": 10000000 },
        { "format_id": "139", "vcodec": "none", "acodec": "mp4a.40.5", "ext": "m4a", "abr": 48, "filesize": 5000000 },
        { "format_id": "251", "vcodec": "none", "acodec": "opus", "ext": "webm", "abr": 160, "filesize": 8000000 }
      ]
    });
    let sizes = parse_quality_sizes(&json);
    assert_eq!(sizes.h1080, None, "1080 avc1 has no filesize so the tier is missing");
    assert_eq!(sizes.h720, Some(210000000));
    assert_eq!(sizes.h480, Some(110000000));
  }

  #[test]
  fn supported_video_url_whitelist_allows_four_sites_and_rejects_others() {
    for ok in [
      "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      "HTTPS://WWW.YOUTUBE.COM/watch?v=jNQXAC9IVRw",
      "https://m.youtube.com/watch?v=jNQXAC9IVRw",
      "https://youtu.be/jNQXAC9IVRw",
      "https://www.bilibili.com/video/BV1xx411c7mD",
      "HTTPS://WWW.BILIBILI.COM/video/BV1xx411c7mD",
      "https://m.bilibili.com/video/BV1xx411c7mD",
      "https://b23.tv/abc123",
      "HTTPS://WWW.b23.tv/abc123",
      "https://www.ted.com/talks/some_talk",
      "https://embed.ted.com/talks/some_talk",
      "https://vimeo.com/123456789",
      "https://player.vimeo.com/video/123456789",
    ] {
      assert!(is_supported_video_url(ok), "expected allowed: {ok}");
    }
    for bad in [
      "https://example.com/video.mp4",
      "https://notyoutube.com/watch?v=abc",
      "https://evilbilibili.com/video/BV1",
      "https://youtube.com@evil.com/watch?v=abc",
      "http://127.0.0.1:8080/watch",
      "http://192.168.1.1/video",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "",
    ] {
      assert!(!is_supported_video_url(bad), "expected rejected: {bad}");
    }
    // YouTube-only helper must stay strict so YouTube cookies never go to Bilibili/TED/Vimeo.
    assert!(is_youtube_url("https://www.youtube.com/watch?v=jNQXAC9IVRw"));
    assert!(is_youtube_url("https://youtu.be/jNQXAC9IVRw"));
    assert!(!is_youtube_url("https://www.bilibili.com/video/BV1xx411c7mD"));
    assert!(!is_youtube_url("https://www.ted.com/talks/some_talk"));
    assert!(!is_youtube_url("https://vimeo.com/123456789"));
  }

  #[test]
  fn download_format_selector_uses_safe_fallback_for_non_youtube() {
    let yt = download_format_selector(1080, true);
    let other = download_format_selector(720, false);
    assert_eq!(yt, "bv*[height<=1080][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<=1080][vcodec^=avc1]");
    assert!(other.starts_with("bv*[height<=720][vcodec^=avc1]+ba[acodec^=mp4a]"));
    assert!(other.contains("[ext=mp4]"));
    assert!(other.ends_with("/b[height<=720]"));
  }

  #[test]
  fn podcast_episode_on_video_site_domain_is_not_treated_as_video_site() {
    assert!(!is_video_site_import("https://www.ted.com/talks/audio.mp3", Some("TED Radio Hour")));
    assert!(!is_video_site_import("https://vimeo.com/12345.mp3", Some("Vimeo Podcast")));
    assert!(!is_video_site_import("https://www.bilibili.com/audio/au123", Some("Bili Podcast")));
    assert!(is_video_site_import("https://www.ted.com/talks/some_talk", None));
    assert!(is_video_site_import("https://vimeo.com/123456789", None));
    assert!(is_video_site_import("https://www.bilibili.com/video/BV1xx411c7mD", None));
  }
}
