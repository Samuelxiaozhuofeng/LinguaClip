// Safe file plumbing for kept original sound (docs/keep-audio.md §4 / §7): the own dir itself may be a link (users
// point ~/Movies/LinguaClip at an external drive) — it is resolved once per operation and that real folder is used
// for the whole operation — but kept-audio/ (and the restore staging folder) inside it must be real folders, never
// a link, junction or other reparse point, checked before every operation; temporary files get random names and are created exclusively (never through something already
// there); and publishing over a damaged file moves the old one aside first, checks the new one in place, and only
// then drops the old one (any failure puts it back). A file that can't be read is never treated as damaged.
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};

use crate::keep_audio::sha256_file;

#[cfg(windows)]
pub(crate) fn is_reparse(meta: &std::fs::Metadata) -> bool {
  use std::os::windows::fs::MetadataExt;
  meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT (symlinks, junctions, mount points)
}

#[cfg(not(windows))]
pub(crate) fn is_reparse(_meta: &std::fs::Metadata) -> bool {
  false
}

// A real folder right at `dir` (the last component itself, not followed).
fn real_dir_at(dir: &Path) -> Result<bool, String> {
  match std::fs::symlink_metadata(dir) {
    Ok(m) => {
      if m.file_type().is_symlink() || is_reparse(&m) || !m.file_type().is_dir() {
        return Err(format!("keep:dir_link {}", dir.display()));
      }
      Ok(true)
    }
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
    Err(e) => Err(format!("keep:dir {e}")),
  }
}

// The own dir resolved to its real folder (following a link the user made to another drive). Missing = error
// (never created here); something that isn't a folder = error.
pub(crate) fn own_real(own: &Path) -> Result<PathBuf, String> {
  let real = match own.canonicalize() {
    Ok(p) => p,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(format!("keep:dir missing {}", own.display())),
    Err(e) => return Err(format!("keep:dir {e}")),
  };
  if !real_dir_at(&real)? {
    return Err(format!("keep:dir missing {}", own.display()));
  }
  Ok(real)
}

// `<real own>/sub` as a real folder: the own dir is resolved once (it may be a link), `sub` inside it is created
// (one level, never through a link) when missing and checked again afterwards; the returned path is rooted at the
// resolved own dir, so the rest of the operation keeps using that same folder. `sub` being a link / reparse
// point = error, nothing touched.
pub(crate) fn safe_sub(own: &Path, sub: &str) -> Result<PathBuf, String> {
  let own = own_real(own)?;
  let dir = own.join(sub);
  if !real_dir_at(&dir)? {
    match std::fs::create_dir(&dir) {
      Ok(()) => {}
      Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
      Err(e) => return Err(format!("keep:{e}")),
    }
    if !real_dir_at(&dir)? {
      return Err(format!("keep:dir missing {}", dir.display()));
    }
  }
  Ok(dir)
}

// `<real own>/sub` for reading: Some when it is there as a real folder, None when it isn't there at all (never
// created here); a link / reparse point (or not a folder) = error, so nothing is read through it.
pub(crate) fn real_sub(own: &Path, sub: &str) -> Result<Option<PathBuf>, String> {
  let dir = own_real(own)?.join(sub);
  Ok(real_dir_at(&dir)?.then_some(dir))
}

// A new, empty file with a random <32 hex>.<ext> name in `dir`, created exclusively (O_EXCL / CREATE_NEW: an
// existing file or link under the name fails instead of being followed or truncated).
pub(crate) fn create_tmp(dir: &Path, ext: &str) -> Result<(PathBuf, File), String> {
  for _ in 0..8 {
    let path = dir.join(format!("{}.{ext}", uuid::Uuid::new_v4().simple()));
    match OpenOptions::new().write(true).create_new(true).open(&path) {
      Ok(f) => return Ok((path, f)),
      Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
      Err(e) => return Err(format!("keep:tmp {e}")),
    }
  }
  Err("keep:tmp exhausted".into())
}

fn plain_file(path: &Path) -> Result<Option<()>, String> {
  match std::fs::symlink_metadata(path) {
    Ok(m) if m.file_type().is_file() && !is_reparse(&m) => Ok(Some(())),
    Ok(_) => Err("keep:not_file".into()),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(e) => Err(format!("keep:read {e}")),
  }
}

// Puts the checked file `from` (same folder) at `to`, whose content must hash to `sha`. Returns true when `from`
// became `to`, false when `to` already had exactly that content (then `from` goes).
// - nothing at `to`: rename, then re-hash `to`;
// - a plain file with other content: it is moved aside (random .part name, so a crash leaves only a .part the
//   start-up cleanup takes), `from` is renamed in, re-hashed, and only then the old one is removed; any failure
//   puts the old one back;
// - something that isn't a plain file, or a file that can't be read: error, nothing changes (never "damaged").
pub(crate) fn publish(from: &Path, to: &Path, sha: &str) -> Result<bool, String> {
  let dir = to.parent().ok_or("keep:path")?;
  let check = || -> Result<(), String> {
    match sha256_file(to) {
      Ok(h) if h == sha => Ok(()),
      Ok(_) => Err("keep:publish hash".into()),
      Err(e) => Err(e),
    }
  };
  if plain_file(to)?.is_none() {
    std::fs::rename(from, to).map_err(|e| format!("keep:{e}"))?;
    return check().map(|_| true);
  }
  if sha256_file(to)? == sha {
    let _ = std::fs::remove_file(from);
    return Ok(false);
  }
  let aside = dir.join(format!("{}.part", uuid::Uuid::new_v4().simple()));
  std::fs::rename(to, &aside).map_err(|e| format!("keep:{e}"))?;
  if let Err(e) = std::fs::rename(from, to) {
    let _ = std::fs::rename(&aside, to);
    return Err(format!("keep:{e}"));
  }
  if let Err(e) = check() {
    // Put the old one back; the new one goes back to `from` so the caller's cleanup still finds it.
    let _ = std::fs::rename(to, from);
    let _ = std::fs::rename(&aside, to);
    return Err(e);
  }
  let _ = std::fs::remove_file(&aside);
  Ok(true)
}

#[cfg(test)]
#[path = "keep_audio_fs_tests.rs"]
mod tests;
