// kept-audio/ housekeeping for Settings → Data & sync → Saved original sound (docs/keep-audio.md §7):
// list its plain files (name, size, last written) and remove the <32 hex>.m4a files the frontend's holder
// check (manifests, backups, job log, sync) found nobody holds. Never anything else, never through a link.
use std::path::Path;
use std::time::UNIX_EPOCH;

use crate::keep_audio::{kept_dir, name_ok};

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeepFile {
  name: String,
  bytes: u64,
  mtime_ms: u64,
}

// No folder yet = nothing kept. Other names (and links, folders) are not ours and not listed.
pub(crate) fn list_in(dir: &Path) -> Result<Vec<KeepFile>, String> {
  let rd = match std::fs::read_dir(dir) {
    Ok(rd) => rd,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
    Err(e) => return Err(format!("keep:list {e}")),
  };
  let mut out = vec![];
  for e in rd {
    let e = e.map_err(|e| format!("keep:list {e}"))?;
    let Some(name) = e.file_name().to_str().map(String::from) else { continue };
    if !(name_ok(&name, "m4a") || name_ok(&name, "part") || name_ok(&name, "jpg") || name_ok(&name, "mp4")) {
      continue;
    }
    let meta = std::fs::symlink_metadata(e.path()).map_err(|e| format!("keep:list {e}"))?;
    if !meta.file_type().is_file() || crate::keep_audio_fs::is_reparse(&meta) {
      continue;
    }
    let mtime_ms = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
    out.push(KeepFile { name, bytes: meta.len(), mtime_ms });
  }
  out.sort_by(|a, b| a.name.cmp(&b.name));
  Ok(out)
}

// Every name is checked before anything goes: one that isn't <32 hex>.m4a / .jpg / .mp4 (sound, kept pictures) fails the whole call.
// Already gone counts as done; a link or folder under the name is left alone (not counted).
pub(crate) fn remove_in(dir: &Path, names: &[String]) -> Result<u32, String> {
  if let Some(bad) = names.iter().find(|n| !(name_ok(n, "m4a") || name_ok(n, "jpg") || name_ok(n, "mp4"))) {
    return Err(format!("keep:name {bad}"));
  }
  let mut n = 0;
  for name in names {
    let path = dir.join(name);
    match std::fs::symlink_metadata(&path) {
      Ok(m) if m.file_type().is_file() && !crate::keep_audio_fs::is_reparse(&m) => {
        std::fs::remove_file(&path).map_err(|e| format!("keep:remove {e}"))?;
        n += 1;
      }
      Ok(_) => {}
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
      Err(e) => return Err(format!("keep:remove {e}")),
    }
  }
  Ok(n)
}

#[tauri::command]
pub async fn keep_audio_list() -> Result<Vec<KeepFile>, String> {
  tauri::async_runtime::spawn_blocking(|| list_in(&kept_dir()?)).await.map_err(|e| format!("keep:{e}"))?
}

#[tauri::command]
pub async fn keep_audio_remove(names: Vec<String>) -> Result<u32, String> {
  tauri::async_runtime::spawn_blocking(move || remove_in(&kept_dir()?, &names)).await.map_err(|e| format!("keep:{e}"))?
}

#[cfg(test)]
#[path = "keep_audio_files_tests.rs"]
mod tests;
