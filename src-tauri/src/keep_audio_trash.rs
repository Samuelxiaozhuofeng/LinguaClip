// Moving an episode's original away once its kept sound is verified (docs/keep-audio.md §6):
// `keep_audio_where` tells the frontend where files really are (canonical path, dev / ino, links,
// inside our own folder) plus the free space on our own folder's disk (kept pieces are written there); `trash_in` is the last check and
// move behind keep_audio_grant.rs's one-time grants: a plain, single-linked file reached inside our
// own folder without any link, still the file the plan was made for, then the system Trash, then a
// check that it is really gone. Never deletes for good; the Trash is passed in so tests count calls.
use std::path::{Path, PathBuf};

use crate::keep_audio::{ident_of, KeepIdent};

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeepWhere {
  path: String,
  canon: Option<String>, // None = could not be read (missing, no permission)
  dev: Option<String>,
  ino: Option<String>,
  nlink: Option<u64>,
  is_file: bool,
  is_symlink: bool,
  in_own: bool,
  size: Option<u64>,     // the file's size and modified time now (None = unreadable): the frontend's identity-check
  mtime_ms: Option<u64>, // cache keys on them, so content rewritten in place under the same dev / ino is checked again
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeepWhereAll {
  items: Vec<KeepWhere>,
  free: Option<u64>, // bytes free on the own folder's volume (where kept-audio/ lives); None = unknown
}

#[cfg(unix)]
fn link_info(meta: &std::fs::Metadata) -> (Option<String>, Option<String>, Option<u64>) {
  use std::os::unix::fs::MetadataExt;
  (Some(meta.dev().to_string()), Some(meta.ino().to_string()), Some(meta.nlink()))
}

#[cfg(not(unix))]
fn link_info(_meta: &std::fs::Metadata) -> (Option<String>, Option<String>, Option<u64>) {
  (None, None, None)
}

pub(crate) fn where_one(path: &str, own: Option<&Path>) -> KeepWhere {
  let p = Path::new(path);
  let is_symlink = std::fs::symlink_metadata(p).map(|m| m.file_type().is_symlink()).unwrap_or(false);
  let canon = p.canonicalize().ok();
  let meta = std::fs::metadata(p).ok();
  let (dev, ino, nlink) = meta.as_ref().map(link_info).unwrap_or((None, None, None));
  let in_own = matches!((&canon, own), (Some(c), Some(o)) if c.starts_with(o));
  KeepWhere {
    path: path.to_string(),
    canon: canon.map(|c| c.to_string_lossy().into_owned()),
    dev,
    ino,
    nlink,
    is_file: meta.as_ref().map(|m| m.is_file()).unwrap_or(false),
    is_symlink,
    in_own,
    size: meta.as_ref().map(|m| m.len()),
    mtime_ms: meta
      .as_ref()
      .and_then(|m| m.modified().ok())
      .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
      .map(|d| d.as_millis() as u64),
  }
}

// `df -Pk <dir>`: the second line's fourth column is the free space in KiB.
pub(crate) fn parse_df(out: &str) -> Option<u64> {
  let line = out.lines().nth(1)?;
  line.split_whitespace().nth(3)?.parse::<u64>().ok().map(|k| k * 1024)
}

#[cfg(all(unix, not(target_os = "android")))]
fn free_space(dir: &Path) -> Option<u64> {
  let out = crate::paths::command("df").arg("-Pk").arg(dir).output().ok()?;
  if !out.status.success() {
    return None;
  }
  parse_df(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(windows)]
fn free_space(dir: &Path) -> Option<u64> {
  // The path travels in an env var, never spliced into the script.
  let out = crate::paths::command("powershell")
    .args(["-NoProfile", "-NonInteractive", "-Command", "[System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($env:LC_DF_PATH)).AvailableFreeSpace"])
    .env("LC_DF_PATH", dir)
    .output()
    .ok()?;
  if !out.status.success() {
    return None;
  }
  String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

#[cfg(target_os = "android")]
fn free_space(_dir: &Path) -> Option<u64> {
  None
}

// Which folder to ask for free space: the own folder as configured (never canonicalized: on Windows that adds a
// \\?\ prefix DriveInfo can't read), or its nearest existing parent when it hasn't been created yet (same disk).
pub(crate) fn space_dir(own: &Path) -> Option<PathBuf> {
  own.ancestors().find(|d| !d.as_os_str().is_empty() && d.is_dir()).map(PathBuf::from)
}

#[tauri::command]
pub async fn keep_audio_where(paths: Vec<String>) -> Result<KeepWhereAll, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let raw = crate::paths::own_dir().ok();
    let own = raw.as_ref().and_then(|o| o.canonicalize().ok());
    let items: Vec<KeepWhere> = paths.iter().map(|p| where_one(p, own.as_deref())).collect();
    // Kept pieces are written into <own dir>/kept-audio/, so the room that matters is on that disk, not the original's.
    let free = raw.as_deref().and_then(space_dir).and_then(|d| free_space(&d));
    Ok(KeepWhereAll { items, free })
  })
  .await
  .map_err(|e| format!("keep:{e}"))?
}

#[cfg(unix)]
fn single_link(meta: &std::fs::Metadata) -> bool {
  use std::os::unix::fs::MetadataExt;
  meta.nlink() == 1
}

// Windows: std can't read the link count, so a file there is never treated as safely ours.
#[cfg(not(unix))]
fn single_link(_meta: &std::fs::Metadata) -> bool {
  false
}

// The file at `path` resolved inside the own dir without following any link: the own dir is resolved once (it may
// itself be a link to another drive — docs/keep-audio.md §4) and `path` must sit under it (written either through
// the own dir as given or its resolved form); then every component below it is checked with symlink_metadata —
// no `..`, no link / reparse point anywhere, folders all the way down and a plain file at the end. Returns
// (resolved own dir, the file's path rooted at it).
pub(crate) fn resolve_in_own(path: &Path, own: &Path) -> Result<(PathBuf, PathBuf), String> {
  use std::path::Component;
  let own_c = crate::keep_audio_fs::own_real(own).map_err(|e| format!("keep:own {e}"))?;
  let rel = path.strip_prefix(own).or_else(|_| path.strip_prefix(&own_c)).map_err(|_| "keep:outside".to_string())?;
  let parts: Vec<Component> = rel.components().collect();
  if parts.is_empty() {
    return Err("keep:not_file".into());
  }
  let mut cur = own_c.clone();
  for (i, c) in parts.iter().enumerate() {
    let Component::Normal(name) = c else { return Err("keep:outside".into()) };
    cur.push(name);
    let last = i + 1 == parts.len();
    let meta = std::fs::symlink_metadata(&cur).map_err(|e| {
      if e.kind() == std::io::ErrorKind::NotFound { format!("missing:video {e}") } else { format!("keep:read {e}") }
    })?;
    if meta.file_type().is_symlink() || crate::keep_audio_fs::is_reparse(&meta) {
      return Err(if last { "keep:symlink".into() } else { "keep:link".into() });
    }
    if !last && !meta.file_type().is_dir() {
      return Err("keep:not_file".into());
    }
    if last && !meta.file_type().is_file() {
      return Err("keep:not_file".into());
    }
  }
  Ok((own_c, cur))
}

// Everything checked in one go, right before the move: the path resolves inside `own` with no link in any
// component, it is a plain file with one link only, and it is still the file the plan was made for. `trash` is
// called at most once and only when every check passed; its error comes back as it is. Afterwards the path must
// really be gone (`keep:still_there` otherwise, `keep:unknown_after` when that can't be read).
// Left over: the instant between the last identity read and the system Trash taking the file (docs §6 残余风险).
pub(crate) fn trash_in(path: &Path, ident: &KeepIdent, own: &Path, trash: &mut dyn FnMut(&Path) -> Result<(), String>) -> Result<(), String> {
  let (_, file) = resolve_in_own(path, own)?;
  let link = std::fs::symlink_metadata(&file).map_err(|e| format!("missing:video {e}"))?;
  if !single_link(&link) {
    return Err("keep:hardlink".into());
  }
  let (now, ..) = ident_of(&file)?;
  if now != *ident {
    return Err("keep:ident".into());
  }
  trash(&file)?;
  match std::fs::symlink_metadata(&file) {
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Ok(_) => Err("keep:still_there".into()),
    Err(e) => Err(format!("keep:unknown_after {e}")),
  }
}

#[cfg(test)]
#[path = "keep_audio_trash_tests.rs"]
mod tests;
