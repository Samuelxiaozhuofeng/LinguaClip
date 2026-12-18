// Kept original sound (docs/keep-audio.md §4): probe an episode's file (identity,
// audio tracks), cut a stretch of one audio track into <own dir>/kept-audio/<id>.part
// with ffmpeg, verify a cut by decoding it again, and publish it under its content
// name <sha256 first 32 hex>.m4a. Only ever writes inside kept-audio/, only names that
// match NAME_RE, never through a linked folder (keep_audio_fs.rs); ffmpeg runs through keep_audio_proc.rs
// (pipes drained, time-limited). utils/keepAudioBuild.ts drives it one cut at a time.
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, UNIX_EPOCH};

use crate::keep_audio_proc::{progress_secs, run};

use sha2::{Digest, Sha256};

const DIR: &str = "kept-audio";
// Identity hash: the first and last 4 MB plus the size (whole file when it is ≤ 8 MB).
const EDGE: u64 = 4 * 1024 * 1024;
// A cut may come out a few ms short of the asked length (AAC frames); more than this is not whole.
pub(crate) const SHORT_OK: f64 = 0.05;

// How long one ffmpeg may run: describing a file / cutting or decoding one segment.
const DESCRIBE_LIMIT: Duration = Duration::from_secs(60);
pub(crate) const WORK_LIMIT: Duration = Duration::from_secs(600);

pub(crate) static CANCEL: AtomicBool = AtomicBool::new(false);

// <own>/kept-audio as a real folder (made when missing); the own dir or it being a link = error.
pub(crate) fn kept_dir() -> Result<PathBuf, String> {
  crate::keep_audio_fs::safe_sub(&crate::paths::own_dir()?, DIR)
}

// <32 lowercase hex>.m4a (published) or <32 lowercase hex>.part (being made).
pub(crate) fn name_ok(name: &str, ext: &str) -> bool {
  let Some(stem) = name.strip_suffix(ext).and_then(|s| s.strip_suffix('.')) else { return false };
  stem.len() == 32 && stem.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn hex(bytes: &[u8]) -> String {
  bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn sha256_file(path: &Path) -> Result<String, String> {
  let mut file = std::fs::File::open(path).map_err(|e| format!("keep:read {e}"))?;
  let mut hasher = Sha256::new();
  std::io::copy(&mut file, &mut hasher).map_err(|e| format!("keep:read {e}"))?;
  Ok(hex(&hasher.finalize()))
}

fn edge_hash(path: &Path, size: u64) -> Result<String, String> {
  let mut file = std::fs::File::open(path).map_err(|e| format!("keep:read {e}"))?;
  let mut hasher = Sha256::new();
  let mut buf = Vec::new();
  (&mut file).take(EDGE).read_to_end(&mut buf).map_err(|e| format!("keep:read {e}"))?;
  hasher.update(&buf);
  if size > EDGE {
    let tail_at = size.saturating_sub(EDGE).max(EDGE);
    file.seek(SeekFrom::Start(tail_at)).map_err(|e| format!("keep:read {e}"))?;
    buf.clear();
    file.take(EDGE).read_to_end(&mut buf).map_err(|e| format!("keep:read {e}"))?;
    hasher.update(&buf);
  }
  hasher.update(size.to_string().as_bytes());
  Ok(hex(&hasher.finalize()))
}

// Who the file is: compared before every cut and again right before it is moved away.
// dev / ino / nlink are None on Windows (std has no stable way there): size, mtime and the
// edge hash carry the check alone, and `exact` says so.
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeepIdent {
  size: u64,
  mtime_ms: u64,
  dev: Option<String>,
  ino: Option<String>,
  head: String,
}

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrack {
  // Among the audio tracks only: ffmpeg's 0:a:N.
  index: u32,
  codec: String,
  rate: Option<u32>,
  ch: Option<u32>,
  lang: Option<String>,
  default: bool,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeepProbe {
  is_file: bool,
  is_symlink: bool,
  nlink: Option<u64>,
  exact: bool,
  ident: KeepIdent,
  dur: Option<f64>,
  start: Option<f64>,
  tracks: Vec<AudioTrack>,
  video: bool, // a real picture track (not cover art): pictures can be kept too (docs/keep-audio.md §4.1)
}

fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
  meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(unix)]
fn dev_ino(meta: &std::fs::Metadata) -> (Option<String>, Option<String>, Option<u64>) {
  use std::os::unix::fs::MetadataExt;
  (Some(meta.dev().to_string()), Some(meta.ino().to_string()), Some(meta.nlink()))
}

#[cfg(not(unix))]
fn dev_ino(_meta: &std::fs::Metadata) -> (Option<String>, Option<String>, Option<u64>) {
  (None, None, None)
}

pub(crate) fn ident_of(path: &Path) -> Result<(KeepIdent, bool, bool, Option<u64>), String> {
  // Only "not found" means the file is gone; any other failure (no permission, I/O) is just unreadable.
  let gone = |e: std::io::Error| if e.kind() == std::io::ErrorKind::NotFound { format!("missing:video {e}") } else { format!("keep:read {e}") };
  let link = std::fs::symlink_metadata(path).map_err(gone)?;
  let meta = std::fs::metadata(path).map_err(gone)?;
  if !meta.is_file() {
    return Err("keep:not_file".into());
  }
  let (dev, ino, nlink) = dev_ino(&meta);
  let head = edge_hash(path, meta.len())?;
  let ident = KeepIdent { size: meta.len(), mtime_ms: mtime_ms(&meta), dev, ino, head };
  Ok((ident, meta.is_file(), link.file_type().is_symlink(), nlink))
}

fn channels(layout: &str) -> Option<u32> {
  match layout {
    "mono" => Some(1),
    "stereo" => Some(2),
    "2.1" | "3.0" => Some(3),
    "quad" | "4.0" => Some(4),
    "5.0" | "5.0(side)" => Some(5),
    "5.1" | "5.1(side)" => Some(6),
    "6.1" => Some(7),
    "7.1" => Some(8),
    l => l.strip_suffix(" channels").and_then(|n| n.trim().parse().ok()),
  }
}

// Reads `ffmpeg -i`'s description: container duration / start and every audio track.
pub(crate) fn parse_tracks(text: &str) -> (Option<f64>, Option<f64>, Vec<AudioTrack>) {
  let (mut dur, mut start, mut tracks) = (None, None, Vec::new());
  for line in text.lines() {
    let t = line.trim();
    if let Some(rest) = t.strip_prefix("Duration: ") {
      let mut parts = rest.split(',');
      let hms = parts.next().unwrap_or("");
      let mut total = 0.0;
      let mut ok = !hms.is_empty();
      for p in hms.split(':') {
        match p.trim().parse::<f64>() {
          Ok(v) => total = total * 60.0 + v,
          Err(_) => ok = false,
        }
      }
      if ok && dur.is_none() {
        dur = Some(total);
      }
      for p in parts {
        if let Some(s) = p.trim().strip_prefix("start: ") {
          start = start.or_else(|| s.trim().parse().ok());
        }
      }
      continue;
    }
    let Some(rest) = t.strip_prefix("Stream #") else { continue };
    let Some((head, body)) = rest.split_once(": ") else { continue };
    let Some(desc) = body.strip_prefix("Audio: ") else { continue };
    let lang = head.split_once('(').and_then(|(_, l)| l.split_once(')')).map(|(l, _)| l.to_string()).filter(|l| l != "und");
    let fields: Vec<&str> = desc.split(", ").collect();
    let codec = fields.first().and_then(|f| f.split(' ').next()).unwrap_or("").to_string();
    let rate = fields.iter().find_map(|f| f.strip_suffix(" Hz").and_then(|n| n.trim().parse().ok()));
    let ch = fields.iter().skip(2).take(1).find_map(|f| channels(f.trim()));
    let index = tracks.len() as u32;
    tracks.push(AudioTrack { index, codec, rate, ch, lang, default: desc.contains("(default)") });
  }
  (dur, start, tracks)
}

pub(crate) fn ffmpeg() -> Result<PathBuf, String> {
  crate::convert::find().ok_or_else(|| "missing:ffmpeg".to_string())
}

pub(crate) fn describe(ffmpeg: &Path, file: &Path) -> Result<String, String> {
  // No output file: ffmpeg describes the input, then exits with an error. Only its Duration / Stream lines are kept
  // (picked while stderr streams, so huge metadata can't push them out — keep_audio_proc.rs).
  let mut cmd = crate::paths::command(ffmpeg);
  cmd.arg("-hide_banner").arg("-nostdin").arg("-i").arg(file);
  Ok(run(cmd, DESCRIBE_LIMIT, None)?.desc)
}

#[tauri::command]
pub async fn keep_audio_probe(path: String) -> Result<KeepProbe, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let src = PathBuf::from(&path);
    let (ident, is_file, is_symlink, nlink) = ident_of(&src)?;
    let desc = describe(&ffmpeg()?, &src)?;
    let (dur, start, tracks) = parse_tracks(&desc);
    let video = crate::keep_visual::has_video(&desc);
    Ok(KeepProbe { is_file, is_symlink, nlink, exact: cfg!(unix), ident, dur, start, tracks, video })
  })
  .await
  .map_err(|e| format!("keep:{e}"))?
}

// Only the file's identity (size, mtime, dev / ino, head + tail hash): what "is this still the original" needs.
// No ffmpeg, so it works before ffmpeg is downloaded and costs no child process on every check.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepIdentOnly {
  is_file: bool,
  is_symlink: bool,
  nlink: Option<u64>,
  ident: KeepIdent,
}

#[tauri::command]
pub async fn keep_audio_ident(path: String) -> Result<KeepIdentOnly, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let (ident, is_file, is_symlink, nlink) = ident_of(Path::new(&path))?;
    Ok(KeepIdentOnly { is_file, is_symlink, nlink, ident })
  })
  .await
  .map_err(|e| format!("keep:{e}"))?
}

pub(crate) fn secs(s: f64) -> String {
  format!("{s:.3}")
}

// Same recipe as utils/keepAudioArgs.ts keepCutArgs (KEEP_CUT_RECIPE); keep_audio_tests.rs pins both to one list.
pub(crate) fn cut_args(src: &Path, track: u32, from: f64, to: f64, out: &Path) -> Vec<String> {
  let mut a: Vec<String> = ["-hide_banner", "-v", "error", "-nostdin", "-y", "-ss"].map(String::from).to_vec();
  a.push(secs(from));
  a.push("-i".into());
  a.push(src.to_string_lossy().into_owned());
  a.push("-t".into());
  a.push(secs(to - from));
  a.push("-map".into());
  a.push(format!("0:a:{track}"));
  let tail = ["-vn", "-sn", "-dn", "-af", "aresample=async=1:first_pts=0", "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-movflags", "+faststart", "-f", "mp4"];
  a.extend(tail.iter().map(|s| s.to_string()));
  a.push(out.to_string_lossy().into_owned());
  a
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepCut {
  part: String,
  bytes: u64,
}

// stderr is drained while ffmpeg runs (a chatty cut can't fill the pipe and hang), only its tail kept.
fn run_cut(ffmpeg: &Path, args: &[String], part: &Path) -> Result<(), String> {
  let mut cmd = crate::paths::command(ffmpeg);
  cmd.args(args);
  let ran = match run(cmd, WORK_LIMIT, Some(&CANCEL)) {
    Ok(r) => r,
    Err(e) => {
      let _ = std::fs::remove_file(part);
      return Err(e);
    }
  };
  let written = std::fs::symlink_metadata(part).map(|m| m.file_type().is_file() && m.len() > 0).unwrap_or(false);
  if !ran.status.success() || !written {
    let _ = std::fs::remove_file(part);
    return Err(format!("ffmpeg:{}", ran.err.lines().last().unwrap_or("failed")));
  }
  Ok(())
}

// Cut [from, to] of audio track `track` into kept-audio/<random>.part, after checking the
// source is still the file `ident` describes (else "keep:ident": the plan is void).
#[tauri::command]
pub async fn keep_audio_cut(src: String, track: u32, from: f64, to: f64, ident: KeepIdent) -> Result<KeepCut, String> {
  tauri::async_runtime::spawn_blocking(move || {
    if !(from.is_finite() && to.is_finite() && from >= 0.0 && to > from) {
      return Err(format!("keep:range {from}-{to}"));
    }
    CANCEL.store(false, Ordering::SeqCst);
    let src = PathBuf::from(&src);
    let (now, ..) = ident_of(&src)?;
    if now != ident {
      return Err("keep:ident".into());
    }
    let dir = kept_dir()?;
    let ffmpeg = ffmpeg()?;
    // A fresh random name, created exclusively before ffmpeg writes into it (never an existing file or link).
    let (path, file) = crate::keep_audio_fs::create_tmp(&dir, "part")?;
    drop(file);
    let part = path.file_name().and_then(|n| n.to_str()).ok_or("keep:name")?.to_string();
    run_cut(&ffmpeg, &cut_args(&src, track, from, to, &path), &path)?;
    let bytes = std::fs::metadata(&path).map(|m| m.len()).map_err(|e| format!("keep:{e}"))?;
    Ok(KeepCut { part, bytes })
  })
  .await
  .map_err(|e| format!("keep:{e}"))?
}

// Stops a running cut (its .part goes); the next cut starts fresh.
#[tauri::command]
pub fn keep_audio_cancel() {
  CANCEL.store(true, Ordering::SeqCst);
}

// A plain file inside `dir` (kept-audio/ or the restore staging folder) with a whitelisted name; never follows a link.
pub(crate) fn kept_file_in(dir: &Path, name: &str) -> Result<PathBuf, String> {
  if !(name_ok(name, "m4a") || name_ok(name, "part")) {
    return Err(format!("keep:name {name}"));
  }
  let path = dir.join(name);
  let meta = std::fs::symlink_metadata(&path).map_err(|e| format!("keep:missing {e}"))?;
  if !meta.file_type().is_file() {
    return Err("keep:not_file".into());
  }
  Ok(path)
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeepVerify {
  sha256: String,
  bytes: u64,
  dur: f64,
}

// Opens a cut again: it must have a sound track, decode from start to end without an error, and the sound the
// decode really produced (ffmpeg -progress, not the header's claim) must last at least `expect_dur` (less SHORT_OK).
// No ffmpeg on this computer (a fresh install restoring a backup: ffmpeg is only downloaded on first conversion):
// the built-in Symphonia decode checks the same thing (backup_kept::decode_in, as on Android).
pub(crate) fn verify_in(dir: &Path, file: &str, expect_dur: f64) -> Result<KeepVerify, String> {
  verify_with(dir, file, expect_dur, crate::convert::find())
}

pub(crate) fn verify_with(dir: &Path, file: &str, expect_dur: f64, ffmpeg: Option<PathBuf>) -> Result<KeepVerify, String> {
  let Some(ffmpeg) = ffmpeg else { return crate::backup_kept::decode_in(dir, file, expect_dur) };
  let path = kept_file_in(dir, file)?;
  let (_, _, tracks) = parse_tracks(&describe(&ffmpeg, &path)?);
  if tracks.is_empty() {
    return Err("keep:verify no_audio".into());
  }
  let mut cmd = crate::paths::command(&ffmpeg);
  cmd.args(["-hide_banner", "-v", "error", "-nostdin", "-xerror", "-i"]).arg(&path).args(["-map", "0:a:0", "-f", "null", "-progress", "pipe:1", "-nostats", "-"]);
  let ran = run(cmd, WORK_LIMIT, None)?;
  if !ran.status.success() || !ran.err.trim().is_empty() {
    return Err(format!("keep:verify decode {}", ran.err.lines().last().unwrap_or("failed")));
  }
  let dur = progress_secs(&ran.out).ok_or("keep:verify no_duration")?;
  if dur + SHORT_OK < expect_dur {
    return Err(format!("keep:verify short {dur:.3}<{expect_dur:.3}"));
  }
  KeepVerify::of(&path, dur)
}

impl KeepVerify {
  // The checked file's bytes and sha256, with the length its decode really produced.
  pub(crate) fn of(path: &Path, dur: f64) -> Result<KeepVerify, String> {
    let bytes = std::fs::metadata(path).map(|m| m.len()).map_err(|e| format!("keep:{e}"))?;
    Ok(KeepVerify { sha256: sha256_file(path)?, bytes, dur })
  }
}

// `staged`: a file the restore unpacked into its staging folder (backup_kept.rs), checked before it is published.
#[tauri::command]
pub async fn keep_audio_verify(file: String, expect_dur: f64, staged: Option<bool>) -> Result<KeepVerify, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let dir = if staged == Some(true) { crate::backup_kept::stage_dir()? } else { kept_dir()? };
    verify_in(&dir, &file, expect_dur)
  })
  .await
  .map_err(|e| format!("keep:{e}"))?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepCommit {
  file: String,
  bytes: u64,
  reused: bool,
}

pub(crate) fn commit_in(dir: &Path, part: &str, sha256: &str) -> Result<KeepCommit, String> {
  if !name_ok(part, "part") {
    return Err(format!("keep:name {part}"));
  }
  if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
    return Err("keep:sha".into());
  }
  let from = dir.join(part);
  if !std::fs::symlink_metadata(&from).map(|m| m.file_type().is_file()).unwrap_or(false) {
    return Err("keep:missing part".into());
  }
  if sha256_file(&from)? != sha256 {
    return Err("keep:hash".into());
  }
  let file = format!("{}.m4a", &sha256[..32]);
  let to = dir.join(&file);
  let bytes = std::fs::metadata(&from).map(|m| m.len()).map_err(|e| format!("keep:{e}"))?;
  // Same content already there = reuse; a damaged one is replaced only after the new one checks out in place;
  // one that can't be read stops here (never taken for damaged).
  let moved = crate::keep_audio_fs::publish(&from, &to, sha256)?;
  Ok(KeepCommit { file, bytes, reused: !moved })
}

// Publish a verified .part as <sha256 first 32>.m4a; one already there with the same
// content is reused and the .part goes.
#[tauri::command]
pub fn keep_audio_commit(part: String, sha256: String) -> Result<KeepCommit, String> {
  commit_in(&kept_dir()?, &part, &sha256)
}

// `older`: only .part files last written longer ago than this (app start); None = all of them (start of a job).
pub(crate) fn clean_parts_in(dir: &Path, older: Option<Duration>) -> u32 {
  let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
  let old_enough = |e: &std::fs::DirEntry| match older {
    None => true,
    Some(age) => e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).map(|d| d >= age).unwrap_or(false),
  };
  entries
    .flatten()
    .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
    .filter(|e| e.file_name().to_str().map(|n| name_ok(n, "part")).unwrap_or(false))
    .filter(|e| old_enough(e))
    .filter(|e| std::fs::remove_file(e.path()).is_ok())
    .count() as u32
}

// Half-made cuts left by a crash or a cancel: all of them at the start of an episode's job,
// only those older than `older_ms` at app start (utils/keepAudioRecovery.ts).
#[tauri::command]
pub fn keep_audio_clean_parts(older_ms: Option<u64>) -> Result<u32, String> {
  Ok(clean_parts_in(&kept_dir()?, older_ms.map(Duration::from_millis)))
}

#[cfg(test)]
#[path = "keep_audio_tests.rs"]
mod tests;
