// Kept original sound to the phone (docs/keep-audio.md §8): the desktop streams one kept-audio/<sha32>.m4a to
// keep/<devId>/<sha32>.m4a; the phone streams it into kept-audio/<random>.part (created exclusively), checks its
// sha256 and that it decodes from start to end and lasts at least the longest logical segment that uses it (symphonia:
// no ffmpeg on the phone; shorter = keep:decode short), then publishes it under its
// name (keep_audio_fs::publish: a damaged copy is moved aside until the new one checks out; one that can't be read
// stops the publish). A failed check never touches a copy already there. Only those paths, only whitelisted names,
// never through a link.
use std::path::{Path, PathBuf};

use crate::cache::valid_id;
use crate::keep_audio::{kept_dir, name_ok};
use crate::sync_webdav::{
  build_client, build_stream_client, build_upload_client, download_to_file_sha256, ensure_subdir, put_file_atomic,
  valid_sha256_hex, validate_rel_path, Endpoint, WebDavConfig,
};

pub(crate) const MAX_KEEP_SEG_BYTES: u64 = 64 * 1024 * 1024;

fn io_err(e: impl std::fmt::Display) -> String {
  format!("sync:io:{e}")
}

// keep/<devId>/<32 hex>.m4a → (devId, name).
pub(crate) fn split_seg_rel(rel_path: &str) -> Option<(&str, &str)> {
  let rest = rel_path.strip_prefix("keep/")?;
  let (dev, name) = rest.split_once('/')?;
  (valid_id(dev) && name_ok(name, "m4a")).then_some((dev, name))
}

// Removes a half-downloaded .part unless it was published.
struct PartGuard(Option<PathBuf>);

impl Drop for PartGuard {
  fn drop(&mut self) {
    if let Some(p) = self.0.take() {
      let _ = std::fs::remove_file(p);
    }
  }
}

pub(crate) async fn upload_keep_in(dir: &Path, ep: &Endpoint, rel_path: &str, name: &str) -> Result<(), String> {
  validate_rel_path(rel_path)?;
  let Some((dev, target)) = split_seg_rel(rel_path) else {
    return Err(format!("sync:invalid_path:{rel_path}"));
  };
  if target != name {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  let src = dir.join(name);
  let meta = std::fs::symlink_metadata(&src).map_err(io_err)?;
  if !meta.file_type().is_file() {
    return Err("keep:not_file".into());
  }
  if meta.len() == 0 || meta.len() > MAX_KEEP_SEG_BYTES {
    return Err("sync:corrupt:too_large".into());
  }
  let client = build_upload_client(ep.is_local)?;
  match put_file_atomic(&client, ep, rel_path, &src, "audio/mp4").await {
    Err(ref e) if e == "sync:notfound" || e.starts_with("sync:http:409:") => {
      let dir_client = build_client(ep.is_local, 60)?;
      ensure_subdir(&dir_client, ep, "keep").await?;
      ensure_subdir(&dir_client, ep, &format!("keep/{dev}")).await?;
      put_file_atomic(&client, ep, rel_path, &src, "audio/mp4").await.map(|_| ())
    }
    res => res.map(|_| ()),
  }
}

pub(crate) async fn download_keep_in(
  dir: &Path,
  ep: &Endpoint,
  rel_path: &str,
  name: &str,
  sha256: &str,
  min_dur: f64,
  check: fn(&Path) -> Result<f64, String>,
) -> Result<u64, String> {
  validate_rel_path(rel_path)?;
  let Some((_, target)) = split_seg_rel(rel_path) else {
    return Err(format!("sync:invalid_path:{rel_path}"));
  };
  if target != name {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  if !valid_sha256_hex(sha256) || name != format!("{}.m4a", &sha256[..32]) {
    return Err("sync:corrupt:sha256".into());
  }
  std::fs::create_dir_all(dir).map_err(io_err)?;
  let (part, file) = crate::keep_audio_fs::create_tmp(dir, "part")?;
  drop(file);
  let mut guard = PartGuard(Some(part.clone()));
  let client = build_stream_client(ep.is_local, 120)?;
  let (bytes, actual) = download_to_file_sha256(&client, ep, rel_path, &part, MAX_KEEP_SEG_BYTES).await?;
  if bytes == 0 {
    return Err("sync:corrupt:empty".into());
  }
  if actual != sha256 {
    return Err("sync:corrupt:sha256".into());
  }
  let part_for_check = part.clone();
  let dur = tauri::async_runtime::spawn_blocking(move || check(&part_for_check)).await.map_err(io_err)??;
  // Decoded length must cover the declared range (50 ms slack for codec priming / frame rounding).
  if min_dur.is_finite() && min_dur > 0.0 && dur + 0.05 < min_dur {
    return Err(format!("keep:decode short {dur:.3} < {min_dur:.3}"));
  }
  // Same content already here = keep it (the .part goes); damaged = replaced only once the new one checks out in place;
  // unreadable / not a plain file = error, the copy there stays as it is.
  crate::keep_audio_fs::publish(&part, &dir.join(name), sha256)?;
  guard.0 = None;
  Ok(bytes)
}

// The whole file decodes: an audio track, every packet decodes, and at least one frame comes out.
// Returns the decoded length in seconds (frames / sample rate).
pub(crate) fn decodes_whole(path: &Path) -> Result<f64, String> {
  use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
  use symphonia::core::errors::Error;
  use symphonia::core::formats::FormatOptions;
  use symphonia::core::io::MediaSourceStream;
  use symphonia::core::meta::MetadataOptions;
  use symphonia::core::probe::Hint;

  let file = std::fs::File::open(path).map_err(|e| format!("keep:decode {e}"))?;
  let stream = MediaSourceStream::new(Box::new(file), Default::default());
  let mut hint = Hint::new();
  hint.with_extension("m4a");
  let probed = symphonia::default::get_probe()
    .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default())
    .map_err(|e| format!("keep:decode {e}"))?;
  let mut format = probed.format;
  let track = format
    .tracks()
    .iter()
    .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
    .ok_or_else(|| "keep:decode no_audio".to_string())?;
  let track_id = track.id;
  let mut decoder = symphonia::default::get_codecs()
    .make(&track.codec_params, &DecoderOptions::default())
    .map_err(|e| format!("keep:decode {e}"))?;
  let mut frames = 0u64;
  let mut rate = track.codec_params.sample_rate.unwrap_or(0);
  loop {
    let packet = match format.next_packet() {
      Ok(p) => p,
      Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
      Err(e) => return Err(format!("keep:decode {e}")),
    };
    if packet.track_id() != track_id {
      continue;
    }
    let decoded = decoder.decode(&packet).map_err(|e| format!("keep:decode {e}"))?;
    if rate == 0 {
      rate = decoded.spec().rate;
    }
    frames += decoded.frames() as u64;
  }
  if frames == 0 {
    return Err("keep:decode empty".into());
  }
  if rate == 0 {
    return Err("keep:decode no_rate".into());
  }
  Ok(frames as f64 / rate as f64)
}

#[tauri::command]
pub async fn sync_keep_upload(config: WebDavConfig, rel_path: String, name: String) -> Result<(), String> {
  let ep = Endpoint::from_config(&config)?;
  upload_keep_in(&kept_dir()?, &ep, &rel_path, &name).await
}

#[tauri::command]
pub async fn sync_keep_download(
  config: WebDavConfig,
  rel_path: String,
  name: String,
  sha256: String,
  min_dur: Option<f64>,
) -> Result<u64, String> {
  let ep = Endpoint::from_config(&config)?;
  download_keep_in(&kept_dir()?, &ep, &rel_path, &name, &sha256, min_dur.unwrap_or(0.0), decodes_whole).await
}

#[cfg(test)]
#[path = "sync_keep_audio_tests.rs"]
mod tests;
