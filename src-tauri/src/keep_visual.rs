// Kept pictures next to the kept sound (docs/keep-audio.md §4.1): one still per covered line (<key>.jpg) or one video clip
// per segment (<key>.mp4: 480p or full size, with the same sound recipe). Written into kept-audio/ through an exclusive
// .part, checked (JPEG header / the picture track decodes whole), then renamed to its plan-key name, so a rebuild
// of the same plan reuses it. The original is checked against `ident` first, like a sound cut.
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use crate::keep_audio::{ffmpeg, ident_of, kept_dir, name_ok, secs, KeepIdent, CANCEL, WORK_LIMIT};
use crate::keep_audio_proc::run;

// A real picture track: not the cover art an audio file may carry.
pub(crate) fn has_video(desc: &str) -> bool {
  desc.lines().map(str::trim).any(|l| l.starts_with("Stream #") && l.contains(": Video: ") && !l.contains("(attached pic)"))
}

pub(crate) fn ext_of(kind: &str) -> Result<&'static str, String> {
  match kind {
    "shot" => Ok("jpg"),
    "low" | "full" => Ok("mp4"),
    _ => Err(format!("keep:kind {kind}")),
  }
}

// Long edge at most 960, never enlarged, even sizes. `0:V` (capital) = picture tracks that are not cover art.
// Full-range 4:2:0 for the JPEG encoder (it refuses 4:4:4 / limited-range sources as they come).
const SHOT_SCALE: &str = "scale=w='trunc(min(1,960/max(iw,ih))*iw/2)*2':h='trunc(min(1,960/max(iw,ih))*ih/2)*2':out_range=full,format=yuvj420p";

// A still asked for past the picture track's end (a last line running past it, a sound track longer than the
// picture) gives no frame: decode the `back` seconds before and keep the last frame there.
pub(crate) fn shot_tail_args(src: &Path, at: f64, back: f64, out: &Path) -> Vec<String> {
  let mut a: Vec<String> = ["-hide_banner", "-v", "error", "-nostdin", "-y", "-ss"].map(String::from).to_vec();
  a.push(secs((at - back).max(0.0)));
  a.push("-i".into());
  a.push(src.to_string_lossy().into_owned());
  a.push("-t".into());
  a.push(secs(at.min(back) + 0.5));
  a.extend(["-map", "0:V:0", "-vf", SHOT_SCALE, "-c:v", "mjpeg", "-q:v", "4", "-update", "1", "-f", "image2"].map(String::from));
  a.push(out.to_string_lossy().into_owned());
  a
}

// ffmpeg arguments for one picture. shot: the frame at `from`; low / full: [from, to] of the first picture track plus
// audio track `track` (sound as in cut_args, so the clip can stand in for the sound piece).
pub(crate) fn visual_args(kind: &str, src: &Path, track: u32, from: f64, to: f64, out: &Path) -> Result<Vec<String>, String> {
  let mut a: Vec<String> = ["-hide_banner", "-v", "error", "-nostdin", "-y", "-ss"].map(String::from).to_vec();
  a.push(secs(from));
  a.push("-i".into());
  a.push(src.to_string_lossy().into_owned());
  let rest: Vec<String> = match kind {
    "shot" => ["-map", "0:V:0", "-frames:v", "1", "-vf", SHOT_SCALE, "-q:v", "4", "-f", "mjpeg"].map(String::from).to_vec(),
    "low" | "full" => {
      let (vf, crf) = if kind == "low" { ("scale=-2:'trunc(min(480,ih)/2)*2'", "28") } else { ("scale=trunc(iw/2)*2:trunc(ih/2)*2", "20") };
      let mut v = vec!["-t".to_string(), secs(to - from), "-map".into(), "0:V:0".into(), "-map".into(), format!("0:a:{track}")];
      v.extend(["-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", crf, "-pix_fmt", "yuv420p", "-af", "aresample=async=1:first_pts=0", "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-sn", "-dn", "-movflags", "+faststart", "-f", "mp4"].map(String::from));
      v
    }
    _ => return Err(format!("keep:kind {kind}")),
  };
  a.extend(rest);
  a.push(out.to_string_lossy().into_owned());
  Ok(a)
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeepVisualMade {
  file: String,
  bytes: u64,
  reused: bool,
}

// What a picture file is: good, surely bad (safe to make again and replace), or not knowable right now
// (cancelled, timed out, unreadable, ffmpeg won't start): then nothing is replaced and the call fails.
#[derive(Debug, PartialEq)]
pub(crate) enum Verdict {
  Good,
  Bad(String),
  Unknown(String),
}

// A JPEG whole from its start to its end marker, or an mp4 whose picture and sound decode from start to end.
pub(crate) fn verdict(ff: &Path, kind: &str, path: &Path) -> Verdict {
  if kind == "shot" {
    let bytes = match std::fs::read(path) {
      Ok(b) => b,
      Err(e) => return Verdict::Unknown(format!("keep:visual {e}")),
    };
    let whole = bytes.len() >= 8 && bytes.starts_with(&[0xFF, 0xD8, 0xFF]) && bytes.ends_with(&[0xFF, 0xD9]);
    return if whole { Verdict::Good } else { Verdict::Bad("keep:visual not a whole jpeg".into()) };
  }
  let mut cmd = crate::paths::command(ff);
  cmd.args(["-hide_banner", "-v", "error", "-nostdin", "-xerror", "-i"]).arg(path).args(["-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"]);
  match run(cmd, WORK_LIMIT, Some(&CANCEL)) {
    Err(e) => Verdict::Unknown(e),
    Ok(_) if CANCEL.load(Ordering::SeqCst) => Verdict::Unknown("keep:cancelled".into()),
    Ok(ran) if ran.status.success() && ran.err.trim().is_empty() => Verdict::Good,
    Ok(ran) => Verdict::Bad(format!("keep:visual decode {}", ran.err.lines().last().unwrap_or("failed"))),
  }
}

// The file under the plan's name: None = not there; Some(Good) = keep it; Some(Bad) = a plain file that may be replaced.
// A link / folder / reparse point, or anything that can't be read or checked, is an error: never replaced.
fn target_state(ff: &Path, kind: &str, target: &Path, file: &str) -> Result<Option<Verdict>, String> {
  match std::fs::symlink_metadata(target) {
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(e) => Err(format!("keep:visual {e}")),
    Ok(m) if !m.file_type().is_file() || crate::keep_audio_fs::is_reparse(&m) => Err(format!("keep:visual not a file {file}")),
    Ok(m) if m.len() == 0 => Ok(Some(Verdict::Bad("empty".into()))),
    Ok(_) => match verdict(ff, kind, target) {
      Verdict::Unknown(e) => Err(e),
      v => Ok(Some(v)),
    },
  }
}

pub(crate) fn make_in(dir: &Path, ff: &Path, src: &Path, kind: &str, track: u32, from: f64, to: f64, key: &str) -> Result<KeepVisualMade, String> {
  let ext = ext_of(kind)?;
  let file = format!("{}.{ext}", key.get(..32).ok_or("keep:key")?);
  if !name_ok(&file, ext) {
    return Err(format!("keep:key {key}"));
  }
  if !(from.is_finite() && to.is_finite() && from >= 0.0 && to >= from && (kind == "shot" || to > from)) {
    return Err(format!("keep:range {from}-{to}"));
  }
  let target = dir.join(&file);
  // Already there (same plan key): reused only if it checks out whole; a surely bad plain file is made again and replaced.
  if let Some(Verdict::Good) = target_state(ff, kind, &target, &file)? {
    let bytes = std::fs::symlink_metadata(&target).map(|m| m.len()).map_err(|e| format!("keep:{e}"))?;
    return Ok(KeepVisualMade { file, bytes, reused: true });
  }
  let cancelled = || CANCEL.load(Ordering::SeqCst);
  if cancelled() {
    return Err("keep:cancelled".into());
  }
  let (part, f) = crate::keep_audio_fs::create_tmp(dir, "part")?;
  drop(f);
  let mut cmd = crate::paths::command(ff);
  cmd.args(visual_args(kind, src, track, from, to, &part)?);
  let written = |p: &Path| std::fs::symlink_metadata(p).map(|m| m.file_type().is_file() && m.len() > 0).unwrap_or(false);
  let done = (|| {
    let mut ran = run(cmd, WORK_LIMIT, Some(&CANCEL))?;
    // Past the picture's end: the last frame in the 10 s before, then the minute before.
    for back in [10.0, 60.0] {
      if kind != "shot" || written(&part) || cancelled() {
        break;
      }
      let mut tail = crate::paths::command(ff);
      tail.args(shot_tail_args(src, from, back, &part));
      ran = run(tail, WORK_LIMIT, Some(&CANCEL))?;
    }
    if !ran.status.success() || !written(&part) {
      return Err(format!("ffmpeg:{}", ran.err.lines().last().unwrap_or("failed")));
    }
    match verdict(ff, kind, &part) {
      Verdict::Good => {}
      Verdict::Bad(e) | Verdict::Unknown(e) => return Err(e),
    }
    if cancelled() {
      return Err("keep:cancelled".into());
    }
    // Look again right before publishing: a good one that appeared meanwhile is kept; only a surely bad plain file is replaced.
    match target_state(ff, kind, &target, &file)? {
      Some(Verdict::Good) => {
        let _ = std::fs::remove_file(&part);
      }
      _ if cancelled() => return Err("keep:cancelled".into()),
      _ => std::fs::rename(&part, &target).map_err(|e| format!("keep:visual {e}"))?,
    }
    let bytes = std::fs::symlink_metadata(&target).map(|m| m.len()).map_err(|e| format!("keep:{e}"))?;
    Ok(KeepVisualMade { file: file.clone(), bytes, reused: false })
  })();
  if done.is_err() {
    let _ = std::fs::remove_file(&part);
  }
  done
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn keep_visual_make(src: String, ident: KeepIdent, kind: String, track: u32, from: f64, to: f64, key: String) -> Result<KeepVisualMade, String> {
  tauri::async_runtime::spawn_blocking(move || {
    CANCEL.store(false, Ordering::SeqCst);
    let src = PathBuf::from(&src);
    let (now, ..) = ident_of(&src)?;
    if now != ident {
      return Err("keep:ident".into());
    }
    make_in(&kept_dir()?, &ffmpeg()?, &src, &kind, track, from, to, &key)
  })
  .await
  .map_err(|e| format!("keep:{e}"))?
}

#[cfg(test)]
#[path = "keep_visual_tests.rs"]
mod tests;
