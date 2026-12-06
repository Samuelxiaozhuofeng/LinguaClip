// 看图学词图片归一化与落盘：纠正 EXIF 方向、长边缩至 ≤1600、重编码 JPEG 去全部元数据、按输出字节 SHA-256 前 32 位原子落盘。
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageReader, Rgb, RgbImage};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::Manager;
use uuid::Uuid;

use crate::paths;

const MAX_IMPORT_SIDE: u32 = 1600;
const DEFAULT_B64_MAX_SIDE: u32 = 1024;
const JPEG_QUALITY: u8 = 85;
const MAX_INPUT_BYTES: usize = 50 * 1024 * 1024;
const HEIC_UNSUPPORTED_ERR: &str = "picture:heic_unsupported";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImportedPicture {
  pub name: String,
  pub w: u32,
  pub h: u32,
}

pub(crate) fn valid_picture_name(name: &str) -> bool {
  let Some(stem) = name.strip_suffix(".jpg") else {
    return false;
  };
  stem.len() == 32 && stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn valid_pack_id(pack_id: &str) -> bool {
  !pack_id.is_empty()
    && pack_id.len() <= 64
    && pack_id
      .bytes()
      .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn images_dir() -> Result<PathBuf, String> {
  Ok(paths::own_dir()?.join("images"))
}

pub(crate) fn is_heic_path(path: &Path) -> bool {
  path
    .extension()
    .and_then(|e| e.to_str())
    .map(|e| e.eq_ignore_ascii_case("heic") || e.eq_ignore_ascii_case("heif"))
    .unwrap_or(false)
}

pub(crate) fn is_heic_bytes(bytes: &[u8]) -> bool {
  if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
    return false;
  }
  let box_len = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
  let end = box_len.clamp(12, bytes.len().min(64));
  let is_brand = |b: &[u8]| {
    matches!(
      b,
      b"heic" | b"heix" | b"hevc" | b"hevx" | b"heim" | b"heis" | b"mif1" | b"msf1"
    )
  };
  if is_brand(&bytes[8..12]) {
    return true;
  }
  let mut off = 16;
  while off + 4 <= end {
    if is_brand(&bytes[off..off + 4]) {
      return true;
    }
    off += 4;
  }
  false
}

pub(crate) fn convert_heic_path_for_platform(src: &Path, is_macos: bool) -> Result<Vec<u8>, String> {
  if !is_macos {
    return Err(HEIC_UNSUPPORTED_ERR.into());
  }
  let tmp_jpg = std::env::temp_dir().join(format!("lc-heic-{}.jpg", Uuid::new_v4()));
  let out = paths::command("/usr/bin/sips")
    .args(["-s", "format", "jpeg"])
    .arg(src)
    .arg("--out")
    .arg(&tmp_jpg)
    .output()
    .map_err(|e| format!("picture:heic:{e}"))?;
  if !out.status.success() {
    let _ = fs::remove_file(&tmp_jpg);
    let msg = String::from_utf8_lossy(&out.stderr);
    return Err(format!("picture:heic:{}", msg.trim()));
  }
  let bytes = fs::read(&tmp_jpg).map_err(|e| format!("picture:heic:{e}"));
  let _ = fs::remove_file(&tmp_jpg);
  bytes
}

pub(crate) fn convert_heic_bytes_for_platform(
  bytes: &[u8],
  is_macos: bool,
) -> Result<Vec<u8>, String> {
  if !is_macos {
    return Err(HEIC_UNSUPPORTED_ERR.into());
  }
  let tmp_in = std::env::temp_dir().join(format!("lc-heic-{}.heic", Uuid::new_v4()));
  fs::write(&tmp_in, bytes).map_err(|e| format!("picture:heic:{e}"))?;
  let res = convert_heic_path_for_platform(&tmp_in, true);
  let _ = fs::remove_file(&tmp_in);
  res
}

fn flatten_to_rgb(img: &DynamicImage) -> RgbImage {
  if !img.color().has_alpha() {
    return img.to_rgb8();
  }
  let rgba = img.to_rgba8();
  let (w, h) = rgba.dimensions();
  let mut rgb = RgbImage::new(w, h);
  for (x, y, px) in rgba.enumerate_pixels() {
    let a = px[3] as u32;
    let inv = 255 - a;
    let r = ((px[0] as u32 * a + 255 * inv + 127) / 255) as u8;
    let g = ((px[1] as u32 * a + 255 * inv + 127) / 255) as u8;
    let b = ((px[2] as u32 * a + 255 * inv + 127) / 255) as u8;
    rgb.put_pixel(x, y, Rgb([r, g, b]));
  }
  rgb
}

fn encode_clean_jpeg(rgb: &RgbImage, quality: u8) -> Result<Vec<u8>, String> {
  let mut out = Vec::new();
  let mut enc = JpegEncoder::new_with_quality(&mut out, quality);
  enc
    .encode(rgb.as_raw(), rgb.width(), rgb.height(), image::ExtendedColorType::Rgb8)
    .map_err(|e| format!("picture:encode:{e}"))?;
  Ok(out)
}

pub(crate) fn normalize_to_jpeg(bytes: &[u8], max_side: u32) -> Result<(Vec<u8>, u32, u32), String> {
  if bytes.is_empty() {
    return Err("picture:empty".into());
  }
  if bytes.len() > MAX_INPUT_BYTES {
    return Err("picture:too_large".into());
  }
  let reader = ImageReader::new(Cursor::new(bytes))
    .with_guessed_format()
    .map_err(|e| format!("picture:decode:{e}"))?;
  let mut decoder = reader
    .into_decoder()
    .map_err(|e| format!("picture:decode:{e}"))?;
  let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
  let mut img = DynamicImage::from_decoder(decoder).map_err(|e| format!("picture:decode:{e}"))?;
  img.apply_orientation(orientation);

  let mut rgb = flatten_to_rgb(&img);
  let (w, h) = rgb.dimensions();
  if w == 0 || h == 0 {
    return Err("picture:empty_dimensions".into());
  }
  if max_side > 0 && (w > max_side || h > max_side) {
    rgb = DynamicImage::ImageRgb8(rgb)
      .resize(max_side, max_side, FilterType::Lanczos3)
      .into_rgb8();
  }
  let (out_w, out_h) = rgb.dimensions();
  let jpeg = encode_clean_jpeg(&rgb, JPEG_QUALITY)?;
  Ok((jpeg, out_w, out_h))
}

fn sha256_prefix32(bytes: &[u8]) -> String {
  let digest = Sha256::digest(bytes);
  let mut hex = String::with_capacity(32);
  for b in &digest[..16] {
    hex.push_str(&format!("{b:02x}"));
  }
  hex
}

pub(crate) fn save_jpeg_to_dir(
  dir: &Path,
  jpeg: &[u8],
  w: u32,
  h: u32,
) -> Result<ImportedPicture, String> {
  let hash32 = sha256_prefix32(jpeg);
  let name = format!("{hash32}.jpg");
  fs::create_dir_all(dir).map_err(|e| format!("picture:io:{e}"))?;
  let dest = dir.join(&name);
  let part = dir.join(format!("{hash32}.{}.part", Uuid::new_v4()));
  fs::write(&part, jpeg).map_err(|e| {
    let _ = fs::remove_file(&part);
    format!("picture:io:{e}")
  })?;
  if let Err(e) = fs::rename(&part, &dest) {
    let _ = fs::remove_file(&part);
    if !dest.is_file() {
      return Err(format!("picture:io:{e}"));
    }
  }
  Ok(ImportedPicture { name, w, h })
}

pub(crate) fn import_bytes_to_dir(
  dir: &Path,
  bytes: &[u8],
  is_macos: bool,
) -> Result<ImportedPicture, String> {
  let owned;
  let src_bytes = if is_heic_bytes(bytes) {
    owned = convert_heic_bytes_for_platform(bytes, is_macos)?;
    owned.as_slice()
  } else {
    bytes
  };
  let (jpeg, w, h) = normalize_to_jpeg(src_bytes, MAX_IMPORT_SIDE)?;
  save_jpeg_to_dir(dir, &jpeg, w, h)
}

pub(crate) fn import_path_to_dir(
  dir: &Path,
  src: &Path,
  is_macos: bool,
) -> Result<ImportedPicture, String> {
  if !src.is_file() {
    return Err("picture:missing_source".into());
  }
  let meta = fs::metadata(src).map_err(|e| format!("picture:io:{e}"))?;
  if meta.len() as usize > MAX_INPUT_BYTES {
    return Err("picture:too_large".into());
  }
  if is_heic_path(src) {
    let converted = convert_heic_path_for_platform(src, is_macos)?;
    let (jpeg, w, h) = normalize_to_jpeg(&converted, MAX_IMPORT_SIDE)?;
    return save_jpeg_to_dir(dir, &jpeg, w, h);
  }
  let bytes = fs::read(src).map_err(|e| format!("picture:io:{e}"))?;
  import_bytes_to_dir(dir, &bytes, is_macos)
}

pub(crate) fn picture_file_in_dir(dir: &Path, name: &str) -> Result<Option<String>, String> {
  if !valid_picture_name(name) {
    return Err("picture:invalid_name".into());
  }
  let path = dir.join(name);
  if path.parent() != Some(dir) {
    return Err("picture:invalid_name".into());
  }
  if path.is_file() {
    Ok(Some(path.to_string_lossy().into_owned()))
  } else {
    Ok(None)
  }
}

pub(crate) fn picture_b64_in_dir(dir: &Path, name: &str, max_side: u32) -> Result<String, String> {
  let Some(path) = picture_file_in_dir(dir, name)? else {
    return Err("picture:missing".into());
  };
  let bytes = fs::read(&path).map_err(|e| format!("picture:io:{e}"))?;
  let target = if max_side == 0 {
    DEFAULT_B64_MAX_SIDE
  } else {
    max_side.min(MAX_IMPORT_SIDE)
  };
  let reader = ImageReader::new(Cursor::new(&bytes))
    .with_guessed_format()
    .map_err(|e| format!("picture:decode:{e}"))?;
  let (w, h) = reader
    .into_dimensions()
    .map_err(|e| format!("picture:decode:{e}"))?;
  if w <= target && h <= target {
    return Ok(B64.encode(&bytes));
  }
  let (resized, _, _) = normalize_to_jpeg(&bytes, target)?;
  Ok(B64.encode(&resized))
}

pub(crate) fn import_pack_from_dirs(
  pack_dirs: &[PathBuf],
  images_dir: &Path,
  pack_id: &str,
) -> Result<ImportedPicture, String> {
  if !valid_pack_id(pack_id) {
    return Err("picture:invalid_pack_id".into());
  }
  for dir in pack_dirs {
    for ext in ["jpg", "jpeg", "png", "webp"] {
      let candidate = dir.join(format!("{pack_id}.{ext}"));
      if candidate.is_file() {
        return import_path_to_dir(images_dir, &candidate, cfg!(target_os = "macos"));
      }
    }
  }
  Err(format!("picture:pack_missing:{pack_id}"))
}

fn strip_data_url_prefix(b64: &str) -> &str {
  let trimmed = b64.trim();
  if let Some(rest) = trimmed.strip_prefix("data:") {
    if let Some(pos) = rest.find(";base64,") {
      return &rest[pos + 8..];
    }
  }
  trimmed
}

pub(crate) async fn run_blocking<T: Send + 'static>(
  f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
  tauri::async_runtime::spawn_blocking(f)
    .await
    .map_err(|e| format!("picture:io:{e}"))?
}

#[tauri::command]
pub async fn picture_import_path(src: String) -> Result<ImportedPicture, String> {
  run_blocking(move || {
    let dir = images_dir()?;
    import_path_to_dir(&dir, Path::new(&src), cfg!(target_os = "macos"))
  })
  .await
}

#[tauri::command]
pub async fn picture_import_bytes(b64: String) -> Result<ImportedPicture, String> {
  run_blocking(move || {
    let clean: String = strip_data_url_prefix(&b64)
      .chars()
      .filter(|c| !c.is_ascii_whitespace())
      .collect();
    if clean.is_empty() {
      return Err("picture:empty".into());
    }
    let bytes = B64
      .decode(&clean)
      .map_err(|e| format!("picture:bad_base64:{e}"))?;
    let dir = images_dir()?;
    import_bytes_to_dir(&dir, &bytes, cfg!(target_os = "macos"))
  })
  .await
}

#[tauri::command]
pub async fn picture_file(name: String) -> Result<Option<String>, String> {
  run_blocking(move || {
    let dir = images_dir()?;
    picture_file_in_dir(&dir, &name)
  })
  .await
}

#[tauri::command]
pub async fn picture_b64(name: String, max_side: u32) -> Result<String, String> {
  run_blocking(move || {
    let dir = images_dir()?;
    picture_b64_in_dir(&dir, &name, max_side)
  })
  .await
}

#[tauri::command]
pub async fn picture_pack_import(
  app: tauri::AppHandle,
  pack_id: String,
) -> Result<ImportedPicture, String> {
  let mut pack_dirs = Vec::new();
  if let Ok(res_dir) = app.path().resource_dir() {
    pack_dirs.push(res_dir.join("picture-packs"));
  }
  if cfg!(debug_assertions) {
    pack_dirs.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../public/picture-packs"));
  }
  run_blocking(move || {
    let dir = images_dir()?;
    import_pack_from_dirs(&pack_dirs, &dir, &pack_id)
  })
  .await
}

#[cfg(test)]
#[path = "picture_tests.rs"]
mod tests;

#[cfg(test)]
mod fix_tests {
  use super::*;

  #[test]
  fn a9_6_non_macos_heic_returns_stable_error_code_without_chinese() {
    let dir = std::env::temp_dir().join(format!("lc-pic-a96-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let heic_bytes = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic";

    // File with .jpg extension whose contents are actually HEIC (detected by bytes)
    let fake_jpg = dir.join("renamed.jpg");
    fs::write(&fake_jpg, heic_bytes).unwrap();
    let err_path = import_path_to_dir(&dir, &fake_jpg, false).unwrap_err();
    assert_eq!(err_path, "picture:heic_unsupported");

    // File with .heic extension
    let heic_file = dir.join("photo.heic");
    fs::write(&heic_file, heic_bytes).unwrap();
    let err_heic_ext = import_path_to_dir(&dir, &heic_file, false).unwrap_err();
    assert_eq!(err_heic_ext, "picture:heic_unsupported");

    // Raw bytes path (e.g. clipboard paste)
    let err_bytes = import_bytes_to_dir(&dir, heic_bytes, false).unwrap_err();
    assert_eq!(err_bytes, "picture:heic_unsupported");

    let _ = fs::remove_dir_all(&dir);
  }
}
