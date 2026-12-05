// Streaming clip-pack zip upload/download and safe clip extraction for Desktop + Android sync (docs/sync.md).
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::clips::safe_name;
use crate::picture::valid_picture_name;
use crate::sync_webdav::{
  build_client, download_to_file_limited, put_bytes_atomic, validate_rel_path, Endpoint, WebDavConfig,
};

const DEFAULT_PACK_MAX_BYTES: u64 = 10 * 1024 * 1024;
const DEFAULT_CLIP_MAX_BYTES: u64 = 1_572_864; // 1.5 MiB
const DOWNLOAD_PACK_MAX_BYTES: u64 = 20 * 1024 * 1024;
const CLIP_EXTRACT_MAX_FILE: u64 = 20 * 1024 * 1024;
const CLIP_EXTRACT_MAX_TOTAL: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_ZIP_ENTRIES: usize = 50_000;

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
  fn drop(&mut self) {
    let _ = fs::remove_file(&self.0);
  }
}

fn io_err(e: impl std::fmt::Display) -> String {
  format!("sync:io:{e}")
}

// Writes a zip entry to `<clips_dir>/<name>.sync.part` (removing any stale .sync.part first
// so the newly created file always carries a fresh current mtime), syncs, then renames atomically.
fn extract_clip_entry<R: Read>(entry: &mut R, clips_dir: &Path, name: &str, max_file: u64) -> Result<u64, String> {
  fs::create_dir_all(clips_dir).map_err(io_err)?;
  let dest = clips_dir.join(name);
  let part = clips_dir.join(format!("{name}.sync.part"));
  let _ = fs::remove_file(&part);
  let res = (|| -> Result<u64, String> {
    let mut f = File::create(&part).map_err(io_err)?;
    let got = std::io::copy(&mut entry.take(max_file + 1), &mut f).map_err(|e| format!("sync:corrupt:{e}"))?;
    if got > max_file {
      return Err("sync:corrupt:clip_too_large".into());
    }
    f.sync_all().map_err(io_err)?;
    Ok(got)
  })();
  match res {
    Ok(got) => {
      fs::rename(&part, &dest).map_err(|e| {
        let _ = fs::remove_file(&part);
        io_err(e)
      })?;
      Ok(got)
    }
    Err(e) => {
      let _ = fs::remove_file(&part);
      Err(e)
    }
  }
}

fn pack_clips_to_zip(own: &Path, zip_path: &Path, files: &[String], max_bytes: u64, max_file_bytes: u64) -> Result<Vec<String>, String> {
  if let Some(parent) = zip_path.parent() {
    fs::create_dir_all(parent).map_err(io_err)?;
  }
  let clips_dir = own.join("clips");
  let (mut seen, mut selected, mut raw_total) = (HashSet::new(), Vec::new(), 0u64);
  for name in files {
    safe_name(name)?;
    if !seen.insert(name.clone()) {
      continue;
    }
    let path = clips_dir.join(name);
    let Ok(meta) = fs::metadata(&path) else { continue };
    let len = meta.len();
    if !meta.is_file() || len > max_file_bytes || raw_total.saturating_add(len) > max_bytes {
      continue;
    }
    raw_total += len;
    selected.push((name.clone(), path));
  }
  if selected.is_empty() {
    return Ok(vec![]);
  }
  let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored).large_file(true);
  let mut z = ZipWriter::new(File::create(zip_path).map_err(io_err)?);
  let mut packed = Vec::with_capacity(selected.len());
  for (name, path) in selected {
    z.start_file(&name, stored).map_err(io_err)?;
    std::io::copy(&mut File::open(&path).map_err(io_err)?, &mut z).map_err(io_err)?;
    packed.push(name);
  }
  z.finish().map_err(io_err)?.sync_all().map_err(io_err)?;
  Ok(packed)
}

pub(crate) fn unpack_clips_from_zip(
  own: &Path,
  zip_path: &Path,
  wanted: &HashSet<String>,
  require_clips_prefix: bool,
  max_file: u64,
  max_total: u64,
) -> Result<Vec<String>, String> {
  let mut z = ZipArchive::new(File::open(zip_path).map_err(io_err)?).map_err(|e| format!("sync:corrupt:bad_zip:{e}"))?;
  if z.len() > MAX_ZIP_ENTRIES {
    return Err("sync:corrupt:too_many_entries".into());
  }
  let clips_dir = own.join("clips");
  let (mut total, mut extracted, mut seen) = (0u64, Vec::new(), HashSet::new());
  for i in 0..z.len() {
    let mut entry = z.by_index(i).map_err(|e| format!("sync:corrupt:{e}"))?;
    if !entry.is_file() {
      continue;
    }
    let raw_name = entry.name().to_string();
    let name = if require_clips_prefix {
      let Some(rest) = raw_name.strip_prefix("clips/") else { continue };
      rest
    } else {
      raw_name.strip_prefix("clips/").unwrap_or(&raw_name)
    };
    if safe_name(name).is_err() || !wanted.contains(name) || !seen.insert(name.to_string()) {
      continue;
    }
    total = total.saturating_add(extract_clip_entry(&mut entry, &clips_dir, name, max_file)?);
    if total > max_total {
      return Err("sync:corrupt:pack_total_too_large".into());
    }
    extracted.push(name.to_string());
  }
  Ok(extracted)
}

pub(crate) async fn upload_clip_pack_in(
  own: PathBuf,
  config: WebDavConfig,
  rel_path: String,
  files: Vec<String>,
  max_bytes: Option<u64>,
  max_file_bytes: Option<u64>,
) -> Result<Vec<String>, String> {
  let ep = Endpoint::from_config(&config)?;
  validate_rel_path(&rel_path)?;
  if !rel_path.starts_with("clip-packs/") {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  let (pack_cap, file_cap) = (max_bytes.unwrap_or(DEFAULT_PACK_MAX_BYTES), max_file_bytes.unwrap_or(DEFAULT_CLIP_MAX_BYTES));
  let tmp_zip = own.join("tmp").join(format!("sync-up-{}.zip", uuid::Uuid::new_v4()));
  let _guard = TempFileGuard(tmp_zip.clone());

  let zip_for_pack = tmp_zip.clone();
  let packed = tauri::async_runtime::spawn_blocking(move || pack_clips_to_zip(&own, &zip_for_pack, &files, pack_cap, file_cap))
    .await
    .map_err(io_err)??;
  if packed.is_empty() {
    return Ok(vec![]);
  }
  let bytes = tokio::fs::read(&tmp_zip).await.map_err(io_err)?;
  put_bytes_atomic(&build_client(ep.is_local, 180)?, &ep, &rel_path, bytes, "application/zip").await?;
  Ok(packed)
}

pub(crate) async fn download_clip_pack_in(
  own: PathBuf,
  config: WebDavConfig,
  rel_path: String,
  wanted_files: Vec<String>,
) -> Result<Vec<String>, String> {
  let ep = Endpoint::from_config(&config)?;
  validate_rel_path(&rel_path)?;
  if !rel_path.starts_with("clip-packs/") {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  let mut wanted = HashSet::with_capacity(wanted_files.len());
  for name in wanted_files {
    safe_name(&name)?;
    wanted.insert(name);
  }
  if wanted.is_empty() {
    return Ok(vec![]);
  }
  let tmp_dir = own.join("tmp");
  fs::create_dir_all(&tmp_dir).map_err(io_err)?;
  let tmp_zip = tmp_dir.join(format!("sync-dl-{}.zip", uuid::Uuid::new_v4()));
  let _guard = TempFileGuard(tmp_zip.clone());

  let client = build_client(ep.is_local, 180)?;
  download_to_file_limited(&client, &ep, &rel_path, &tmp_zip, DOWNLOAD_PACK_MAX_BYTES).await?;
  let zip_for_unpack = tmp_zip.clone();
  tauri::async_runtime::spawn_blocking(move || {
    unpack_clips_from_zip(&own, &zip_for_unpack, &wanted, false, CLIP_EXTRACT_MAX_FILE, CLIP_EXTRACT_MAX_TOTAL)
  })
  .await
  .map_err(io_err)?
}

pub(crate) fn read_merge_pack_picture_at(path: &Path, image_name: &str, max_bytes: u64) -> Result<Option<String>, String> {
  if !valid_picture_name(image_name) {
    return Err(format!("sync:invalid_path:pictures/{image_name}"));
  }
  let mut z = ZipArchive::new(File::open(path).map_err(io_err)?).map_err(|e| format!("sync:corrupt:bad_zip:{e}"))?;
  if z.len() > MAX_ZIP_ENTRIES {
    return Err("sync:corrupt:too_many_entries".into());
  }
  let mut entry = match z.by_name(&format!("pictures/{image_name}")) {
    Ok(e) => e,
    Err(zip::result::ZipError::FileNotFound) => return Ok(None),
    Err(e) => return Err(format!("sync:corrupt:{e}")),
  };
  if !entry.is_file() { return Ok(None); }
  if entry.size() > max_bytes { return Err("sync:corrupt:too_large".into()); }
  let mut buf = Vec::new();
  (&mut entry).take(max_bytes + 1).read_to_end(&mut buf).map_err(|e| format!("sync:corrupt:{e}"))?;
  if buf.is_empty() { return Ok(None); }
  if buf.len() as u64 > max_bytes { return Err("sync:corrupt:too_large".into()); }
  Ok(Some(B64.encode(&buf)))
}
