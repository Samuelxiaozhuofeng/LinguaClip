// Offline merge-pack zip/json read/write/unpack and local cache/media rekey commands
// for Desktop + Android sync (docs/sync.md). Streaming clip-pack helpers live in sync_packs_clips.rs.
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::cache::valid_id;
use crate::clips::safe_name;
use crate::paths::own_dir;
use crate::picture::valid_picture_name;
pub(crate) use crate::sync_packs_clips::{download_clip_pack_in, upload_clip_pack_in};
use crate::sync_packs_clips::{read_merge_pack_picture_at as read_picture_zip_entry, unpack_clips_from_zip, MAX_ZIP_ENTRIES};
use crate::sync_webdav::{
  gzip_compress, gzip_decompress_utf8, valid_sha256_hex, WebDavConfig, MAX_VOCAB_GZ_BYTES,
};

const MERGE_SNAPSHOT_MAX: u64 = 64 * 1024 * 1024;
const MERGE_SUB_GZ_MAX: u64 = 16 * 1024 * 1024;
const MERGE_SUB_RAW_MAX: u64 = 32 * 1024 * 1024;
const MERGE_SUBS_TOTAL_MAX: u64 = 256 * 1024 * 1024;
const MERGE_VOCAB_TOTAL_MAX: u64 = 64 * 1024 * 1024;
const MERGE_CLIP_MAX_FILE: u64 = 50 * 1024 * 1024;
const MERGE_CLIP_MAX_TOTAL: u64 = 500 * 1024 * 1024;
const MERGE_PIC_MANIFEST_MAX: u64 = 8 * 1024 * 1024;
const MERGE_PIC_IMAGE_MAX: u64 = 20 * 1024 * 1024;
const MERGE_PIC_IMAGES_TOTAL_MAX: u64 = 500 * 1024 * 1024;
const REKEY_CACHE_KINDS: [&str; 10] = [
  "words", "cloze", "breakdown", "segments", "levels", "trans", "keywords", "phrases", "phrasework", "topics",
];

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePackContents {
  pub snapshot_json: String,
  pub subs: Vec<(String, String)>,
  pub clip_names: Vec<String>,
  #[serde(default)]
  pub vocab: Vec<(String, String)>,
  #[serde(default)]
  pub picture_manifests: Vec<(String, String)>,
  #[serde(default)]
  pub picture_image_names: Vec<String>,
}

fn tmp_sibling(dest: &Path) -> PathBuf {
  let mut name = dest.file_name().unwrap_or_default().to_os_string();
  name.push(".tmp");
  dest.with_file_name(name)
}

fn io_err(e: impl std::fmt::Display) -> String {
  format!("sync:io:{e}")
}

#[cfg(test)]
pub(crate) fn write_merge_pack_in(
  own: &Path,
  dest: Option<String>,
  snapshot_json: &str,
  subs: &[(String, String)],
  clip_files: &[String],
) -> Result<String, String> {
  write_merge_pack_with_vocab_in(own, dest, snapshot_json, subs, clip_files, None)
}

#[cfg(test)]
pub(crate) fn write_merge_pack_with_vocab_in(
  own: &Path,
  dest: Option<String>,
  snapshot_json: &str,
  subs: &[(String, String)],
  clip_files: &[String],
  vocab: Option<&[(String, String)]>,
) -> Result<String, String> {
  write_merge_pack_full_in(own, dest, snapshot_json, subs, clip_files, vocab, None, None)
}

pub(crate) fn write_merge_pack_full_in(
  own: &Path,
  dest: Option<String>,
  snapshot_json: &str,
  subs: &[(String, String)],
  clip_files: &[String],
  vocab: Option<&[(String, String)]>,
  picture_manifest: Option<&(String, String)>,
  picture_files: Option<&[String]>,
) -> Result<String, String> {
  if snapshot_json.len() as u64 > MERGE_SNAPSHOT_MAX {
    return Err("sync:corrupt:snapshot_too_large".into());
  }
  let out_path = match dest {
    Some(d) => {
      let p = PathBuf::from(d);
      if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
      }
      p
    }
    None => {
      let dir = own.join("tmp").join("exports").join(uuid::Uuid::new_v4().to_string());
      fs::create_dir_all(&dir).map_err(io_err)?;
      dir.join(format!("LinguaClip-sync-{}.zip", chrono::Local::now().format("%Y-%m-%d")))
    }
  };
  let tmp = tmp_sibling(&out_path);
  let res = (|| -> Result<(), String> {
    let deflate = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated).large_file(true);
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored).large_file(true);
    let mut z = ZipWriter::new(File::create(&tmp).map_err(io_err)?);
    z.start_file("sync.json", deflate).map_err(io_err)?;
    z.write_all(snapshot_json.as_bytes()).map_err(io_err)?;

    let mut seen_subs = HashSet::new();
    for (hash, srt) in subs {
      if !valid_sha256_hex(hash) {
        return Err(format!("sync:invalid_path:subs/{hash}.srt.gz"));
      }
      if seen_subs.insert(hash.as_str()) {
        let gz = gzip_compress(srt.as_bytes())?;
        z.start_file(format!("subs/{hash}.srt.gz"), stored).map_err(io_err)?;
        z.write_all(&gz).map_err(io_err)?;
      }
    }
    let mut seen_vocab = HashSet::new();
    let mut vocab_total = 0u64;
    for (hash, json) in vocab.unwrap_or(&[]) {
      if !valid_sha256_hex(hash) {
        return Err(format!("sync:invalid_path:vocab/{hash}.json.gz"));
      }
      if seen_vocab.insert(hash.as_str()) {
        let raw_len = json.len() as u64;
        if raw_len > MAX_VOCAB_GZ_BYTES {
          return Err("sync:corrupt:vocab_too_large".into());
        }
        vocab_total = vocab_total.saturating_add(raw_len);
        if vocab_total > MERGE_VOCAB_TOTAL_MAX {
          return Err("sync:corrupt:vocab_too_large".into());
        }
        let gz = gzip_compress(json.as_bytes())?;
        if gz.len() as u64 > MAX_VOCAB_GZ_BYTES {
          return Err("sync:corrupt:vocab_too_large".into());
        }
        z.start_file(format!("vocab/{hash}.json.gz"), stored).map_err(io_err)?;
        z.write_all(&gz).map_err(io_err)?;
      }
    }
    let clips_dir = own.join("clips");
    let mut seen_clips = HashSet::new();
    for name in clip_files {
      safe_name(name)?;
      if !seen_clips.insert(name.as_str()) {
        continue;
      }
      let src_path = clips_dir.join(name);
      if src_path.is_file() {
        z.start_file(format!("clips/{name}"), stored).map_err(io_err)?;
        std::io::copy(&mut File::open(&src_path).map_err(io_err)?, &mut z).map_err(io_err)?;
      }
    }
    if let Some((dev_id, json)) = picture_manifest {
      if !valid_id(dev_id) {
        return Err(format!("sync:invalid_path:pictures/{dev_id}.json"));
      }
      if json.len() as u64 > MERGE_PIC_MANIFEST_MAX {
        return Err("sync:corrupt:too_large".into());
      }
      z.start_file(format!("pictures/{dev_id}.json"), deflate).map_err(io_err)?;
      z.write_all(json.as_bytes()).map_err(io_err)?;
    }
    if let Some(pic_names) = picture_files {
      let images_dir = own.join("images");
      let mut seen_pics = HashSet::new();
      let mut pic_total = 0u64;
      for name in pic_names {
        if !valid_picture_name(name) {
          return Err(format!("sync:invalid_path:pictures/{name}"));
        }
        if !seen_pics.insert(name.as_str()) {
          continue;
        }
        let src_path = images_dir.join(name);
        if src_path.is_file() {
          let len = fs::metadata(&src_path).map_err(io_err)?.len();
          if len == 0 || len > MERGE_PIC_IMAGE_MAX || pic_total.saturating_add(len) > MERGE_PIC_IMAGES_TOTAL_MAX {
            continue;
          }
          pic_total = pic_total.saturating_add(len);
          z.start_file(format!("pictures/{name}"), stored).map_err(io_err)?;
          std::io::copy(&mut File::open(&src_path).map_err(io_err)?, &mut z).map_err(io_err)?;
        }
      }
    }
    z.finish().map_err(io_err)?.sync_all().map_err(io_err)
  })();
  match res {
    Ok(()) => {
      fs::rename(&tmp, &out_path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        io_err(e)
      })?;
      Ok(out_path.to_string_lossy().into_owned())
    }
    Err(e) => {
      let _ = fs::remove_file(&tmp);
      Err(e)
    }
  }
}

pub(crate) fn read_merge_pack_at(path: &Path) -> Result<MergePackContents, String> {
  let mut z = ZipArchive::new(File::open(path).map_err(io_err)?).map_err(|e| format!("sync:corrupt:bad_zip:{e}"))?;
  if z.len() > MAX_ZIP_ENTRIES {
    return Err("sync:corrupt:too_many_entries".into());
  }
  let (mut snapshot_json, mut subs, mut clip_names, mut vocab) = (None, Vec::new(), Vec::new(), Vec::new());
  let (mut picture_manifests, mut picture_image_names) = (Vec::new(), Vec::new());
  let (mut subs_total, mut vocab_total) = (0u64, 0u64);
  for i in 0..z.len() {
    let mut entry = z.by_index(i).map_err(|e| format!("sync:corrupt:{e}"))?;
    if !entry.is_file() {
      continue;
    }
    let name = entry.name().to_string();
    if name == "sync.json" {
      if entry.size() > MERGE_SNAPSHOT_MAX {
        return Err("sync:corrupt:snapshot_too_large".into());
      }
      let mut s = String::new();
      (&mut entry).take(MERGE_SNAPSHOT_MAX + 1).read_to_string(&mut s).map_err(|e| format!("sync:corrupt:{e}"))?;
      if s.len() as u64 > MERGE_SNAPSHOT_MAX {
        return Err("sync:corrupt:snapshot_too_large".into());
      }
      snapshot_json = Some(s);
    } else if let Some(hash) = name.strip_prefix("subs/").and_then(|r| r.strip_suffix(".srt.gz")) {
      if !valid_sha256_hex(hash) {
        continue;
      }
      let mut gz_buf = Vec::new();
      (&mut entry).take(MERGE_SUB_GZ_MAX + 1).read_to_end(&mut gz_buf).map_err(|e| format!("sync:corrupt:{e}"))?;
      if gz_buf.len() as u64 > MERGE_SUB_GZ_MAX {
        return Err("sync:corrupt:sub_too_large".into());
      }
      let text = gzip_decompress_utf8(&gz_buf, MERGE_SUB_RAW_MAX)?;
      subs_total = subs_total.saturating_add(text.len() as u64);
      if subs_total > MERGE_SUBS_TOTAL_MAX {
        return Err("sync:corrupt:subs_too_large".into());
      }
      subs.push((hash.to_string(), text));
    } else if let Some(hash) = name.strip_prefix("vocab/").and_then(|r| r.strip_suffix(".json.gz")) {
      if !valid_sha256_hex(hash) {
        continue;
      }
      let mut gz_buf = Vec::new();
      (&mut entry).take(MAX_VOCAB_GZ_BYTES + 1).read_to_end(&mut gz_buf).map_err(|e| format!("sync:corrupt:{e}"))?;
      if gz_buf.len() as u64 > MAX_VOCAB_GZ_BYTES {
        return Err("sync:corrupt:vocab_too_large".into());
      }
      let text = gzip_decompress_utf8(&gz_buf, MAX_VOCAB_GZ_BYTES)?;
      let actual: String = Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
      if actual != hash {
        return Err("sync:corrupt:sha256".into());
      }
      vocab_total = vocab_total.saturating_add(text.len() as u64);
      if vocab_total > MERGE_VOCAB_TOTAL_MAX {
        return Err("sync:corrupt:vocab_too_large".into());
      }
      vocab.push((hash.to_string(), text));
    } else if let Some(clip) = name.strip_prefix("clips/") {
      // Never read audio/video bytes into memory here — only collect validated names.
      if safe_name(clip).is_ok() {
        clip_names.push(clip.to_string());
      }
    } else if let Some(rest) = name.strip_prefix("pictures/") {
      if let Some(dev_id) = rest.strip_suffix(".json") {
        if valid_id(dev_id) && entry.size() <= MERGE_PIC_MANIFEST_MAX {
          let mut s = String::new();
          if (&mut entry).take(MERGE_PIC_MANIFEST_MAX + 1).read_to_string(&mut s).is_ok()
            && s.len() as u64 <= MERGE_PIC_MANIFEST_MAX
          {
            picture_manifests.push((dev_id.to_string(), s));
          }
        }
      } else if valid_picture_name(rest) && entry.size() > 0 && entry.size() <= MERGE_PIC_IMAGE_MAX {
        // Preview never reads picture bytes into RAM; phone loads each needed image lazily at apply time.
        picture_image_names.push(rest.to_string());
      }
    }
  }
  let snapshot_json = snapshot_json.ok_or_else(|| "sync:corrupt:missing_sync_json".to_string())?;
  Ok(MergePackContents { snapshot_json, subs, clip_names, vocab, picture_manifests, picture_image_names })
}

pub(crate) fn read_merge_pack_picture_at(path: &Path, image_name: &str) -> Result<Option<String>, String> {
  read_picture_zip_entry(path, image_name, MERGE_PIC_IMAGE_MAX)
}

pub(crate) fn unpack_merge_pack_in(own: &Path, path: &Path, wanted_files: Vec<String>) -> Result<Vec<String>, String> {
  let mut wanted = HashSet::with_capacity(wanted_files.len());
  for name in wanted_files {
    safe_name(&name)?;
    wanted.insert(name);
  }
  if wanted.is_empty() {
    return Ok(vec![]);
  }
  unpack_clips_from_zip(own, path, &wanted, true, MERGE_CLIP_MAX_FILE, MERGE_CLIP_MAX_TOTAL)
}

#[derive(Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RekeyResult {
  pub moved: u32,
  pub media_paths: Vec<(String, String)>,
}

pub(crate) fn write_merge_json_in(own: &Path, dest: Option<String>, content: &str) -> Result<String, String> {
  let out_path = match dest {
    Some(d) if !d.trim().is_empty() => {
      let p = PathBuf::from(d);
      if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(io_err)?;
      }
      p
    }
    _ => {
      let dir = own.join("tmp").join("exports").join(uuid::Uuid::new_v4().to_string());
      fs::create_dir_all(&dir).map_err(io_err)?;
      dir.join(format!("LinguaClip-sync-{}.json", chrono::Local::now().format("%Y-%m-%d")))
    }
  };
  let tmp = tmp_sibling(&out_path);
  let res = (|| -> Result<(), String> {
    let mut f = File::create(&tmp).map_err(io_err)?;
    f.write_all(content.as_bytes()).map_err(io_err)?;
    f.sync_all().map_err(io_err)
  })();
  match res {
    Ok(()) => {
      fs::rename(&tmp, &out_path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        io_err(e)
      })?;
      Ok(out_path.to_string_lossy().into_owned())
    }
    Err(e) => {
      let _ = fs::remove_file(&tmp);
      Err(e)
    }
  }
}

pub(crate) fn rekey_files_in(own: &Path, from_id: &str, to_id: &str, include_media: bool) -> Result<RekeyResult, String> {
  if !valid_id(from_id) || !valid_id(to_id) {
    return Err("sync:invalid_id".into());
  }
  if from_id == to_id {
    return Ok(RekeyResult::default());
  }
  let mut moved = 0u32;
  let mut media_paths = Vec::new();
  for kind in REKEY_CACHE_KINDS {
    let (src, dst) = (own.join(format!("{from_id}.{kind}.json")), own.join(format!("{to_id}.{kind}.json")));
    if src.is_file() && !dst.exists() {
      fs::rename(&src, &dst).map_err(io_err)?;
      moved += 1;
    }
  }
  if include_media {
    let media_dir = own.join("media");
    let prefix = format!("{from_id}.");
    if let Ok(entries) = fs::read_dir(&media_dir) {
      for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
          continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
        let Some(ext) = name.strip_prefix(&prefix) else { continue };
        let skip = ext.is_empty()
          || ext.contains(['/', '\\'])
          || ext == "part"
          || ext == "tmp"
          || ext.ends_with(".part")
          || ext.ends_with(".tmp");
        if skip {
          continue;
        }
        let src_path = entry.path();
        let dst = media_dir.join(format!("{to_id}.{ext}"));
        let pair = (src_path.to_string_lossy().into_owned(), dst.to_string_lossy().into_owned());
        if !dst.exists() {
          fs::rename(&src_path, &dst).map_err(io_err)?;
          moved += 1;
        }
        media_paths.push(pair);
      }
    }
  }
  Ok(RekeyResult { moved, media_paths })
}

#[tauri::command]
pub async fn sync_upload_clip_pack(
  config: WebDavConfig,
  rel_path: String,
  files: Vec<String>,
  max_bytes: Option<u64>,
  max_file_bytes: Option<u64>,
) -> Result<Vec<String>, String> {
  upload_clip_pack_in(own_dir()?, config, rel_path, files, max_bytes, max_file_bytes).await
}

#[tauri::command]
pub async fn sync_download_clip_pack(
  config: WebDavConfig,
  rel_path: String,
  wanted_files: Vec<String>,
) -> Result<Vec<String>, String> {
  download_clip_pack_in(own_dir()?, config, rel_path, wanted_files).await
}

#[tauri::command]
pub async fn sync_write_merge_pack(
  dest: Option<String>,
  snapshot_json: String,
  subs: Vec<(String, String)>,
  clip_files: Vec<String>,
  vocab: Option<Vec<(String, String)>>,
  picture_manifest: Option<(String, String)>,
  picture_files: Option<Vec<String>>,
) -> Result<String, String> {
  let own = own_dir()?;
  tauri::async_runtime::spawn_blocking(move || {
    write_merge_pack_full_in(
      &own,
      dest,
      &snapshot_json,
      &subs,
      &clip_files,
      vocab.as_deref(),
      picture_manifest.as_ref(),
      picture_files.as_deref(),
    )
  })
  .await
  .map_err(io_err)?
}

#[tauri::command]
pub async fn sync_write_merge_json(dest: Option<String>, content: String) -> Result<String, String> {
  let own = own_dir()?;
  tauri::async_runtime::spawn_blocking(move || write_merge_json_in(&own, dest, &content))
    .await
    .map_err(io_err)?
}

#[tauri::command]
pub async fn sync_read_merge_pack(path: String) -> Result<MergePackContents, String> {
  tauri::async_runtime::spawn_blocking(move || read_merge_pack_at(Path::new(&path))).await.map_err(io_err)?
}

#[tauri::command]
pub async fn sync_read_merge_pack_picture(path: String, image_name: String) -> Result<Option<String>, String> {
  tauri::async_runtime::spawn_blocking(move || read_merge_pack_picture_at(Path::new(&path), &image_name))
    .await
    .map_err(io_err)?
}

#[tauri::command]
pub async fn sync_unpack_merge_pack(path: String, wanted_files: Vec<String>) -> Result<Vec<String>, String> {
  let own = own_dir()?;
  tauri::async_runtime::spawn_blocking(move || unpack_merge_pack_in(&own, Path::new(&path), wanted_files))
    .await
    .map_err(io_err)?
}

#[tauri::command]
pub async fn sync_rekey_files(from_id: String, to_id: String) -> Result<RekeyResult, String> {
  let own = own_dir()?;
  tauri::async_runtime::spawn_blocking(move || rekey_files_in(&own, &from_id, &to_id, cfg!(target_os = "android")))
    .await
    .map_err(io_err)?
}
