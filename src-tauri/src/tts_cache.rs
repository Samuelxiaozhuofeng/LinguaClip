// 发音服务磁盘缓存：<ownDir>/tts-cache/<hash>.<ext>，.part 原子写入，超 200 MB 按最久未使用淘汰。
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::Serialize;
use uuid::Uuid;

use crate::paths;

pub(crate) const MAX_CACHE_BYTES: u64 = 200 * 1024 * 1024;
const ALLOWED_EXTS: &[&str] = &["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus", "webm"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TtsCacheHit {
  pub ext: String,
  pub b64: String,
}

pub(crate) fn valid_key(key: &str) -> bool {
  key.len() == 64 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn valid_ext(ext: &str) -> bool {
  ALLOWED_EXTS.contains(&ext)
}

fn cache_dir() -> Result<PathBuf, String> {
  Ok(paths::own_dir()?.join("tts-cache"))
}

fn touch_mtime(path: &Path) {
  if let Ok(file) = OpenOptions::new().write(true).open(path) {
    let _ = file.set_modified(SystemTime::now());
  }
}

pub(crate) fn cache_get_in(
  dir: &Path,
  key: &str,
  ext: Option<&str>,
) -> Result<Option<(String, Vec<u8>)>, String> {
  if !valid_key(key) {
    return Err("tts_cache:invalid_key".into());
  }
  if let Some(e) = ext {
    if !valid_ext(e) {
      return Err("tts_cache:invalid_ext".into());
    }
    let path = dir.join(format!("{key}.{e}"));
    if !path.is_file() {
      return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|err| format!("tts_cache:read:{err}"))?;
    if bytes.is_empty() {
      return Ok(None);
    }
    touch_mtime(&path);
    return Ok(Some((e.to_string(), bytes)));
  }

  for &cand in ALLOWED_EXTS {
    let path = dir.join(format!("{key}.{cand}"));
    if path.is_file() {
      let bytes = fs::read(&path).map_err(|err| format!("tts_cache:read:{err}"))?;
      if !bytes.is_empty() {
        touch_mtime(&path);
        return Ok(Some((cand.to_string(), bytes)));
      }
    }
  }
  Ok(None)
}

fn is_cache_file(path: &Path) -> bool {
  let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
    return false;
  };
  let Some((stem, ext)) = name.split_once('.') else {
    return false;
  };
  valid_key(stem) && valid_ext(ext)
}

fn evict_lru(dir: &Path, max_bytes: u64, keep: Option<&Path>) {
  let Ok(rd) = fs::read_dir(dir) else {
    return;
  };
  let mut entries: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
  let mut total: u64 = 0;

  for entry in rd.flatten() {
    let path = entry.path();
    if !path.is_file() || !is_cache_file(&path) {
      continue;
    }
    let Ok(meta) = entry.metadata() else {
      continue;
    };
    let len = meta.len();
    let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    total = total.saturating_add(len);
    entries.push((path, len, mtime));
  }

  if total <= max_bytes {
    return;
  }

  // Oldest mtime first (least recently used).
  entries.sort_by_key(|(_, _, mtime)| *mtime);

  for (path, len, _) in entries {
    if total <= max_bytes {
      break;
    }
    if keep.map(|k| k == path).unwrap_or(false) {
      continue;
    }
    if fs::remove_file(&path).is_ok() {
      total = total.saturating_sub(len);
    }
  }
}

pub(crate) fn cache_put_in(
  dir: &Path,
  key: &str,
  ext: &str,
  bytes: &[u8],
  max_bytes: u64,
) -> Result<(), String> {
  if !valid_key(key) {
    return Err("tts_cache:invalid_key".into());
  }
  if !valid_ext(ext) {
    return Err("tts_cache:invalid_ext".into());
  }
  if bytes.is_empty() || (bytes.len() as u64) > max_bytes {
    return Err("tts_cache:invalid_size".into());
  }
  fs::create_dir_all(dir).map_err(|e| format!("tts_cache:mkdir:{e}"))?;
  let dest = dir.join(format!("{key}.{ext}"));
  let part = dir.join(format!("{key}.{ext}.part.{}", Uuid::new_v4().simple()));
  fs::write(&part, bytes).map_err(|e| {
    let _ = fs::remove_file(&part);
    format!("tts_cache:write:{e}")
  })?;
  if let Err(e) = fs::rename(&part, &dest) {
    // Windows rename fails if destination already exists; replace safely.
    let _ = fs::remove_file(&dest);
    if let Err(e2) = fs::rename(&part, &dest) {
      let _ = fs::remove_file(&part);
      return Err(format!("tts_cache:rename:{e} / {e2}"));
    }
  }
  evict_lru(dir, max_bytes, Some(&dest));
  Ok(())
}

pub(crate) async fn run_blocking<T: Send + 'static>(
  f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
  tauri::async_runtime::spawn_blocking(f)
    .await
    .map_err(|e| format!("tts_cache:io:{e}"))?
}

#[tauri::command]
pub async fn tts_cache_get(key: String, ext: Option<String>) -> Result<Option<TtsCacheHit>, String> {
  run_blocking(move || {
    let dir = cache_dir()?;
    let hit = cache_get_in(&dir, &key, ext.as_deref())?;
    Ok(hit.map(|(found_ext, bytes)| TtsCacheHit {
      ext: found_ext,
      b64: B64.encode(bytes),
    }))
  })
  .await
}

#[tauri::command]
pub async fn tts_cache_put(key: String, ext: String, b64: String) -> Result<(), String> {
  run_blocking(move || {
    let bytes = B64
      .decode(b64.trim())
      .map_err(|e| format!("tts_cache:b64:{e}"))?;
    let dir = cache_dir()?;
    cache_put_in(&dir, &key, &ext, &bytes, MAX_CACHE_BYTES)
  })
  .await
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::thread;
  use std::time::Duration;

  fn temp_dir(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("lc-tts-cache-{tag}-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&p).unwrap();
    p
  }

  fn key_n(n: u8) -> String {
    format!("{:064x}", n)
  }

  #[test]
  fn validates_keys_and_exts() {
    assert!(valid_key(&key_n(1)));
    assert!(!valid_key("../etc/passwd"));
    assert!(!valid_key(&"A".repeat(64)));
    assert!(!valid_key(&"a".repeat(63)));
    assert!(valid_ext("mp3"));
    assert!(valid_ext("wav"));
    assert!(!valid_ext("exe"));
    assert!(!valid_ext("../mp3"));
  }

  #[test]
  fn roundtrip_and_no_leftover_part_files() {
    let dir = temp_dir("rt");
    let k = key_n(42);
    assert_eq!(cache_get_in(&dir, &k, None).unwrap(), None);
    cache_put_in(&dir, &k, "wav", b"RIFFtest", 1024).unwrap();
    let got = cache_get_in(&dir, &k, None).unwrap().unwrap();
    assert_eq!(got.0, "wav");
    assert_eq!(got.1, b"RIFFtest");
    let got_exact = cache_get_in(&dir, &k, Some("wav")).unwrap().unwrap();
    assert_eq!(got_exact.1, b"RIFFtest");
    assert_eq!(cache_get_in(&dir, &k, Some("mp3")).unwrap(), None);
    // Ensure no .part files remain.
    for entry in fs::read_dir(&dir).unwrap() {
      let name = entry.unwrap().file_name().to_string_lossy().to_string();
      assert!(!name.contains(".part"), "leftover part file: {name}");
    }
    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn rejects_traversal_and_oversized_items() {
    let dir = temp_dir("reject");
    assert!(cache_put_in(&dir, "../bad", "mp3", b"abc", 1024).is_err());
    assert!(cache_put_in(&dir, &key_n(1), "sh", b"abc", 1024).is_err());
    assert!(cache_put_in(&dir, &key_n(1), "mp3", b"", 1024).is_err());
    assert!(cache_put_in(&dir, &key_n(1), "mp3", &[1u8; 20], 10).is_err());
    assert!(cache_get_in(&dir, "../bad", None).is_err());
    assert!(cache_get_in(&dir, &key_n(1), Some("../mp3")).is_err());
    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn evicts_least_recently_used_when_over_limit() {
    let dir = temp_dir("lru");
    let k1 = key_n(1);
    let k2 = key_n(2);
    let k3 = key_n(3);
    let k4 = key_n(4);
    let payload = [7u8; 100];

    cache_put_in(&dir, &k1, "mp3", &payload, 250).unwrap();
    thread::sleep(Duration::from_millis(30));
    cache_put_in(&dir, &k2, "mp3", &payload, 250).unwrap();
    thread::sleep(Duration::from_millis(30));
    // Touch k1 via get so k2 becomes the least recently used.
    assert!(cache_get_in(&dir, &k1, Some("mp3")).unwrap().is_some());
    thread::sleep(Duration::from_millis(30));
    // Adding k3 pushes total to 300 > 250 -> should evict k2, keeping k1 and k3.
    cache_put_in(&dir, &k3, "mp3", &payload, 250).unwrap();
    assert!(cache_get_in(&dir, &k2, Some("mp3")).unwrap().is_none(), "k2 should be evicted as LRU");
    assert!(cache_get_in(&dir, &k1, Some("mp3")).unwrap().is_some(), "k1 was recently read and must stay");
    assert!(cache_get_in(&dir, &k3, Some("mp3")).unwrap().is_some(), "k3 just written must stay");

    thread::sleep(Duration::from_millis(30));
    // Adding k4 pushes over 250 again -> k3 was read most recently, k1 was read just before k3, so k1 evicted?
    // Wait: we read k1 then k3 above, so k1 is older than k3 -> k1 evicted, k3 & k4 stay.
    cache_put_in(&dir, &k4, "mp3", &payload, 250).unwrap();
    assert!(cache_get_in(&dir, &k4, Some("mp3")).unwrap().is_some());
    assert!(cache_get_in(&dir, &k3, Some("mp3")).unwrap().is_some());
    assert!(cache_get_in(&dir, &k1, Some("mp3")).unwrap().is_none());

    let _ = fs::remove_dir_all(&dir);
  }

  #[test]
  fn tts_cache_commands_are_async_and_offload_to_blocking_pool() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
      let err_get = tts_cache_get("../bad".into(), None).await;
      assert_eq!(err_get.unwrap_err(), "tts_cache:invalid_key");

      let err_put = tts_cache_put("../bad".into(), "mp3".into(), "YWJj".into()).await;
      assert_eq!(err_put.unwrap_err(), "tts_cache:invalid_key");

      let caller_tid = std::thread::current().id();
      let work_tid = run_blocking(move || Ok(std::thread::current().id())).await.unwrap();
      assert_ne!(caller_tid, work_tid, "tts_cache work must run on blocking thread pool");
    });
  }
}
