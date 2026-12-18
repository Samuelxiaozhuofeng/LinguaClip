// One-time grants for moving an original away (docs/keep-audio.md §6「授权」), plus the three-way "is it still
// there" check. `keep_audio_authorize(path, ident, digest)` checks the file now (inside the own dir, no link in any
// component, one link, same identity) and hands back a random grant id kept only in this process's memory:
// bound to the resolved own dir, the file's resolved path, its parent folder, its identity and the frontend's plan
// digest, valid for GRANT_TTL. `keep_audio_trash(grant, digest)` takes the grant out first (so it can never be used
// twice, whatever happens next), refuses an expired one or another digest, checks the own dir and parent folder are
// still the same folders, then runs keep_audio_trash::trash_in (identity again right before the system Trash, and
// afterwards the path must be gone). A restart forgets every grant. `keep_audio_presence(path)`: present / absent
// (the folder is there and the file isn't) / unknown (no permission, a drive not mounted, any other read error).
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::keep_audio::{ident_of, KeepIdent};
use crate::keep_audio_trash::{resolve_in_own, trash_in};

// How long a grant stays usable: long enough to listen through the result and confirm, short enough that an old
// one lying around is worthless.
pub(crate) const GRANT_TTL: Duration = Duration::from_secs(30 * 60);

#[derive(Debug, Clone, PartialEq)]
struct DirId(Option<(u64, u64)>); // (dev, ino) on unix; None elsewhere (the path compare carries it)

#[cfg(unix)]
fn dir_id(p: &Path) -> Result<DirId, String> {
  use std::os::unix::fs::MetadataExt;
  let m = std::fs::symlink_metadata(p).map_err(|e| format!("keep:read {e}"))?;
  Ok(DirId(Some((m.dev(), m.ino()))))
}

#[cfg(not(unix))]
fn dir_id(p: &Path) -> Result<DirId, String> {
  std::fs::symlink_metadata(p).map_err(|e| format!("keep:read {e}"))?;
  Ok(DirId(None))
}

#[derive(Debug, Clone)]
pub(crate) struct Grant {
  own: PathBuf,
  own_id: DirId,
  file: PathBuf,
  parent_id: DirId,
  ident: KeepIdent,
  digest: String,
  until: Instant,
}

// The grant book: tests use their own; the commands share GRANTS.
#[derive(Default)]
pub(crate) struct Grants(Vec<(String, Grant)>);

static GRANTS: Mutex<Grants> = Mutex::new(Grants(Vec::new()));

impl Grants {
  // Checks the file as it is now and records a grant for it. Expired grants are dropped on the way.
  pub(crate) fn authorize(&mut self, path: &Path, ident: &KeepIdent, digest: &str, own: &Path, now: Instant) -> Result<String, String> {
    if digest.is_empty() {
      return Err("keep:grant digest".into());
    }
    let (own_c, file) = resolve_in_own(path, own)?;
    let (cur, _, _, nlink) = ident_of(&file)?;
    // One link only; Windows can't read the count (None): never ours to move there (same as trash_in).
    if nlink != Some(1) {
      return Err("keep:hardlink".into());
    }
    if cur != *ident {
      return Err("keep:ident".into());
    }
    let parent = file.parent().ok_or("keep:path")?.to_path_buf();
    let g = Grant { own_id: dir_id(&own_c)?, parent_id: dir_id(&parent)?, own: own_c, file, ident: cur, digest: digest.to_string(), until: now + GRANT_TTL };
    self.0.retain(|(_, x)| x.until > now);
    let id = uuid::Uuid::new_v4().simple().to_string();
    self.0.push((id.clone(), g));
    Ok(id)
  }

  // Taken out before anything else: a grant is used at most once, even when the checks below refuse.
  pub(crate) fn take(&mut self, id: &str) -> Option<Grant> {
    let at = self.0.iter().position(|(k, _)| k == id)?;
    Some(self.0.remove(at).1)
  }
}

// Consumes `grant`: same digest, not expired, the own dir and the file's folder still the same folders, then the
// last checks and the move (trash_in). `trash` is called at most once.
pub(crate) fn trash_with_grant(
  book: &Mutex<Grants>, grant: &str, digest: &str, own: &Path, now: Instant, trash: &mut dyn FnMut(&Path) -> Result<(), String>,
) -> Result<(), String> {
  let g = book.lock().map_err(|_| "keep:grant lock")?.take(grant).ok_or("keep:grant none")?;
  if now > g.until {
    return Err("keep:grant expired".into());
  }
  if g.digest != digest {
    return Err("keep:grant digest".into());
  }
  let own_c = crate::keep_audio_fs::own_real(own).map_err(|e| format!("keep:own {e}"))?;
  if own_c != g.own || dir_id(&own_c)? != g.own_id {
    return Err("keep:own changed".into());
  }
  let parent = g.file.parent().ok_or("keep:path")?;
  if dir_id(parent)? != g.parent_id {
    return Err("keep:parent changed".into());
  }
  trash_in(&g.file, &g.ident, &own_c, trash)
}

// present / absent / unknown. Absent only when the folder it lives in is there (so an unplugged drive or an
// unreadable folder is "unknown", never "the user moved it").
pub(crate) fn presence(path: &Path) -> &'static str {
  match std::fs::symlink_metadata(path) {
    Ok(_) => "present",
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => match path.parent().map(std::fs::metadata) {
      Some(Ok(m)) if m.is_dir() => "absent",
      _ => "unknown",
    },
    Err(_) => "unknown",
  }
}

#[tauri::command]
pub async fn keep_audio_authorize(path: String, ident: KeepIdent, digest: String) -> Result<String, String> {
  #[cfg(target_os = "android")]
  {
    let _ = (path, ident, digest);
    return Err("keep:unsupported".into());
  }
  #[cfg(not(target_os = "android"))]
  {
    tauri::async_runtime::spawn_blocking(move || {
      let own = crate::paths::own_dir()?;
      GRANTS.lock().map_err(|_| "keep:grant lock")?.authorize(Path::new(&path), &ident, &digest, &own, Instant::now())
    })
    .await
    .map_err(|e| format!("keep:{e}"))?
  }
}

#[tauri::command]
pub async fn keep_audio_trash(grant: String, digest: String) -> Result<(), String> {
  #[cfg(target_os = "android")]
  {
    let _ = (grant, digest);
    return Err("keep:unsupported".into());
  }
  #[cfg(not(target_os = "android"))]
  {
    tauri::async_runtime::spawn_blocking(move || {
      let own = crate::paths::own_dir()?;
      trash_with_grant(&GRANTS, &grant, &digest, &own, Instant::now(), &mut |p| crate::system_trash(p))
    })
    .await
    .map_err(|e| format!("keep:{e}"))?
  }
}

#[tauri::command]
pub async fn keep_audio_presence(path: String) -> Result<String, String> {
  tauri::async_runtime::spawn_blocking(move || Ok(presence(Path::new(&path)).to_string())).await.map_err(|e| format!("keep:{e}"))?
}

#[cfg(test)]
#[path = "keep_audio_grant_tests.rs"]
mod tests;
