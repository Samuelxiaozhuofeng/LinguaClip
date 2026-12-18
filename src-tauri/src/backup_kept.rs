// Kept original sound in backups (docs/keep-audio.md §7): packing the kept-audio/<sha32>.m4a files a
// hand-made backup names, which of them our own backups in backups/ still name (manifest `keptAudio`,
// so the explicit cleanup in Settings keeps them), and checking a list of them — against a backup zip's
// entries and this computer's kept-audio/ — before a backup or a restore may say it is whole.
// A hand-made backup reports what really went into the finished zip (backup_write_kept); a desktop restore first
// unpacks the kept entries into <own>/kept-restore/ (backup_kept_stage), the frontend decodes them there, and only
// then they are published into kept-audio/ (backup_kept_promote) — a failure on the way changes no existing file.
use std::collections::BTreeSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::backup::{blocking, inside, manifest_of, open, zips, ENTRY_MAX};
use crate::keep_audio_fs::{create_tmp, publish, real_sub, safe_sub};
use crate::keep_audio::{kept_file_in, name_ok, sha256_file, KeepVerify, SHORT_OK};

pub(crate) const DIR: &str = "kept-audio";
// Where a restore puts the backup's kept files while they are checked (never listed, never backed up).
const STAGE: &str = "kept-restore";

pub(crate) fn stage_dir() -> Result<PathBuf, String> {
  safe_sub(&crate::paths::own_dir()?, STAGE)
}

fn plain_file(path: &Path) -> bool {
  fs::symlink_metadata(path).map(|m| m.file_type().is_file()).unwrap_or(false)
}

// A plain file (never through a link) whose content is what `name` (<sha256 first 32>.m4a) says.
#[cfg(test)]
pub(crate) fn good_as(path: &Path, name: &str) -> bool {
  let Some(stem) = name.strip_suffix(".m4a") else { return false };
  name_ok(name, "m4a") && plain_file(path) && sha256_file(path).map(|h| h.starts_with(stem)).unwrap_or(false)
}

// A kept entry just unpacked to `tmp` (beside `dest`, Android's restore): bytes that don't hash to the name are dropped,
// never written under it (Ok(false)). A right copy already at `dest` stays; a damaged one is replaced only once the new
// one checks out in place; one that can't be read (or isn't a plain file) is an error that stops the unpack — never
// "damaged, overwrite it" (keep_audio_fs::publish). `tmp` is always gone afterwards. Ok(true) = written.
pub(crate) fn publish_unpacked(tmp: &Path, dest: &Path, name: &str) -> Result<bool, String> {
  let res = sha256_file(tmp).and_then(|sha| {
    if name.strip_suffix(".m4a").is_some_and(|stem| sha.starts_with(stem)) {
      publish(tmp, dest, &sha)
    } else {
      Ok(false)
    }
  });
  let _ = fs::remove_file(tmp); // already renamed away when published
  res
}

// The named files from kept-audio/ for a hand-made backup: whitelisted names, plain files, ≤ max.
// A missing one is left out (the frontend checked the list first and reports the backup as not whole).
// Read only through the real kept-audio/ of the resolved own dir: missing folder = nothing; a linked one = error.
pub(crate) fn pack_entries(own: &Path, max: u64, names: &[String]) -> Result<Vec<(String, PathBuf)>, String> {
  let mut out = vec![];
  let Some(dir) = real_sub(own, DIR)? else { return Ok(out) };
  let mut seen = BTreeSet::new();
  for name in names {
    if !name_ok(name, "m4a") || !seen.insert(name.as_str()) {
      continue;
    }
    let path = dir.join(name);
    let meta = match fs::symlink_metadata(&path) {
      Ok(m) => m,
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
      Err(e) => return Err(e.to_string()),
    };
    if meta.file_type().is_file() && meta.len() <= max {
      out.push((format!("files/{DIR}/{name}"), path));
    }
  }
  Ok(out)
}

// kept-audio/ names our own backups (auto, pre, staged) still need; None = one of them can't be read
// (or names something that isn't a kept file), so nobody knows and the cleanup stops. A manifest without
// `keptAudio` was written before kept sound existed: it needs none.
pub(crate) fn refs_in(own: &Path) -> Option<Vec<String>> {
  let list = match zips(own, true, true) {
    Ok(l) => l,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
    Err(_) => return None,
  };
  let mut out = vec![];
  for p in list {
    let v: serde_json::Value = serde_json::from_str(&manifest_of(&p).ok()?).ok()?;
    let Some(list) = v.get("keptAudio") else { continue };
    for e in list.as_array()? {
      let name = e.get("name")?.as_str()?;
      if !name_ok(name, "m4a") {
        return None;
      }
      out.push(name.to_string());
    }
  }
  out.sort();
  out.dedup();
  Some(out)
}

#[derive(serde::Deserialize, Clone)]
pub struct KeptEntry {
  name: String,
  sha256: String,
  bytes: u64,
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct KeptState {
  name: String,
  // zip = the backup's entry is right; local = this computer already has it right; missing / bad = neither.
  state: &'static str,
}

fn hash_of(r: impl Read, max: u64) -> Result<(String, u64), String> {
  let mut hasher = Sha256::new();
  let n = std::io::copy(&mut r.take(max + 1), &mut hasher).map_err(|e| e.to_string())?;
  Ok((hasher.finalize().iter().map(|b| format!("{b:02x}")).collect(), n))
}

fn entry_ok(e: &KeptEntry) -> bool {
  name_ok(&e.name, "m4a")
    && e.sha256.len() == 64
    && e.sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    && e.name.strip_suffix(".m4a").is_some_and(|stem| e.sha256.starts_with(stem))
}

// This computer's right copy of `e`, read only through the real kept-audio/ (`dir` None = the folder isn't there).
fn local_state(dir: Option<&Path>, e: &KeptEntry, zip_bad: bool) -> &'static str {
  let Some(local) = dir.map(|d| d.join(&e.name)).filter(|p| plain_file(p)) else { return if zip_bad { "bad" } else { "missing" } };
  let right = fs::metadata(&local).map(|m| m.len() == e.bytes).unwrap_or(false) && sha256_file(&local).ok().as_deref() == Some(e.sha256.as_str());
  if right { "local" } else { "bad" }
}

pub(crate) fn check_in(own: &Path, zip: Option<&Path>, entries: &[KeptEntry]) -> Result<Vec<KeptState>, String> {
  let mut z = match zip {
    Some(p) => Some(open(&inside(own, p)?)?),
    None => None,
  };
  let dir = real_sub(own, DIR)?;
  let mut out = vec![];
  for e in entries {
    let mk = |state| KeptState { name: e.name.clone(), state };
    if !entry_ok(e) {
      out.push(mk("bad"));
      continue;
    }
    let mut zip_bad = false;
    if let Some(z) = z.as_mut() {
      if let Ok(f) = z.by_name(&format!("files/{DIR}/{}", e.name)) {
        let right = f.size() == e.bytes && hash_of(f, e.bytes)? == (e.sha256.clone(), e.bytes);
        if right {
          out.push(mk("zip"));
          continue;
        }
        zip_bad = true;
      }
    }
    out.push(mk(local_state(dir.as_deref(), e, zip_bad)));
  }
  Ok(out)
}

// --- Hand-made backup: pack what the list names, report what really went in ---

// Before packing: each named file of this computer, hashed now. Right → packed (state decided after the zip is
// written); missing / damaged / over the per-file limit → not packed, said so.
pub(crate) fn pack_plan(own: &Path, max: u64, entries: &[KeptEntry]) -> Result<(Vec<String>, Vec<KeptState>), String> {
  let dir = real_sub(own, DIR)?;
  let mut names = vec![];
  let mut states = vec![];
  let mut seen = BTreeSet::new();
  for e in entries {
    if !seen.insert(e.name.as_str()) {
      continue;
    }
    let mk = |state| KeptState { name: e.name.clone(), state };
    if !entry_ok(e) {
      states.push(mk("bad"));
      continue;
    }
    let Some(path) = dir.as_ref().map(|d| d.join(&e.name)) else {
      states.push(mk("missing"));
      continue;
    };
    let meta = match fs::symlink_metadata(&path) {
      Ok(m) => m,
      Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
        states.push(mk("missing"));
        continue;
      }
      Err(err) => return Err(err.to_string()),
    };
    if !meta.file_type().is_file() {
      states.push(mk("bad"));
    } else if meta.len() > max {
      states.push(mk("tooBig"));
    } else if meta.len() != e.bytes || sha256_file(&path)? != e.sha256 {
      states.push(mk("bad"));
    } else {
      names.push(e.name.clone());
      states.push(mk("zip"));
    }
  }
  Ok((names, states))
}

// After packing, on the finished temporary zip: every file meant to go in is there with exactly the promised bytes;
// anything else (the file changed while it was read) fails the backup before it is published.
pub(crate) fn zip_has(zip: &Path, entries: &[KeptEntry], names: &[String]) -> Result<(), String> {
  let mut z = open(zip)?;
  for e in entries.iter().filter(|e| names.contains(&e.name)) {
    let f = z.by_name(&format!("files/{DIR}/{}", e.name)).map_err(|_| format!("keptPack:missing {}", e.name))?;
    if f.size() != e.bytes || hash_of(f, e.bytes)? != (e.sha256.clone(), e.bytes) {
      return Err(format!("keptPack:changed {}", e.name));
    }
  }
  Ok(())
}

#[derive(serde::Serialize)]
pub struct KeptPacked {
  path: String,
  kept: Vec<KeptState>,
}

// A hand-made backup with kept sound: `kept` is the full list the data's keep_audio rows reference.
#[tauri::command]
pub async fn backup_write_kept(
  dest: Option<String>,
  kind: String,
  manifest: String,
  data: String,
  images: Option<Vec<String>>,
  kept: Vec<KeptEntry>,
) -> Result<KeptPacked, String> {
  blocking(move |own| {
    let (names, states) = pack_plan(own, ENTRY_MAX, &kept)?;
    let mut check = |tmp: &Path| zip_has(tmp, &kept, &names);
    let path = crate::backup::write_checked(own, dest, &kind, &manifest, &data, true, images.as_deref(), &names, &mut check)?;
    Ok(KeptPacked { path: path.to_string_lossy().into_owned(), kept: states })
  })
  .await
}

// --- Restore: stage, let the frontend decode, then publish ---

fn clear_stage(dir: &Path) -> Result<(), String> {
  let rd = match fs::read_dir(dir) {
    Ok(rd) => rd,
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
    Err(e) => return Err(e.to_string()),
  };
  for e in rd.flatten() {
    let plain = e.file_type().map(|t| t.is_file()).unwrap_or(false);
    let ours = e.file_name().to_str().is_some_and(|n| name_ok(n, "m4a") || name_ok(n, "part"));
    if plain && ours {
      fs::remove_file(e.path()).map_err(|e| e.to_string())?;
    }
  }
  Ok(())
}

// Each entry: the zip's copy right (size + sha256) → unpacked into the staging folder, "zip"; else this computer's
// kept-audio/ copy right → "local"; else "bad" / "missing". Nothing in kept-audio/ changes here.
pub(crate) fn stage_in(own: &Path, zip: &Path, entries: &[KeptEntry]) -> Result<Vec<KeptState>, String> {
  let dir = safe_sub(own, STAGE)?;
  let kept = real_sub(own, DIR)?;
  clear_stage(&dir)?;
  let mut z = open(&inside(own, zip)?)?;
  let mut out = vec![];
  for e in entries {
    let mk = |state| KeptState { name: e.name.clone(), state };
    if !entry_ok(e) {
      out.push(mk("bad"));
      continue;
    }
    let mut zip_bad = false;
    if let Ok(mut f) = z.by_name(&format!("files/{DIR}/{}", e.name)) {
      if f.size() == e.bytes && e.bytes <= ENTRY_MAX {
        let (tmp, mut file) = create_tmp(&dir, "part")?;
        let mut hasher = Sha256::new();
        let res = (|| -> Result<u64, String> {
          let mut buf = vec![0u8; 64 * 1024];
          let mut n = 0u64;
          let mut r = (&mut f).take(e.bytes + 1);
          loop {
            let k = r.read(&mut buf).map_err(|e| e.to_string())?;
            if k == 0 {
              break;
            }
            hasher.update(&buf[..k]);
            std::io::Write::write_all(&mut file, &buf[..k]).map_err(|e| e.to_string())?;
            n += k as u64;
          }
          file.sync_all().map_err(|e| e.to_string())?;
          Ok(n)
        })();
        let got: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
        match res {
          Ok(n) if n == e.bytes && got == e.sha256 => {
            fs::rename(&tmp, dir.join(&e.name)).map_err(|e| e.to_string())?;
            out.push(mk("zip"));
            continue;
          }
          Ok(_) => {
            let _ = fs::remove_file(&tmp);
            zip_bad = true;
          }
          Err(err) => {
            let _ = fs::remove_file(&tmp);
            return Err(err);
          }
        }
      } else {
        zip_bad = true;
      }
    }
    out.push(mk(local_state(kept.as_deref(), e, zip_bad)));
  }
  Ok(out)
}

// Publishes the named staged files (the frontend decoded them) into kept-audio/ — a right copy already there stays,
// a damaged one is replaced only once the new one checks out — then empties the staging folder. names = [] just empties it.
pub(crate) fn promote_in(own: &Path, names: &[String]) -> Result<u32, String> {
  let stage = safe_sub(own, STAGE)?;
  let mut n = 0;
  let res = (|| -> Result<(), String> {
    if names.is_empty() {
      return Ok(());
    }
    let kept = safe_sub(own, DIR)?;
    for name in names {
      if !name_ok(name, "m4a") {
        return Err(format!("keep:name {name}"));
      }
      let from = stage.join(name);
      let sha = sha256_file(&from)?;
      if !name.strip_suffix(".m4a").is_some_and(|stem| sha.starts_with(stem)) {
        return Err(format!("keep:hash {name}"));
      }
      if publish(&from, &kept.join(name), &sha)? {
        n += 1;
      }
    }
    Ok(())
  })();
  clear_stage(&stage)?;
  let _ = fs::remove_dir(&stage);
  res.map(|_| n)
}

#[tauri::command]
pub async fn backup_kept_stage(path: String, entries: Vec<KeptEntry>) -> Result<Vec<KeptState>, String> {
  blocking(move |own| stage_in(own, Path::new(&path), &entries)).await
}

#[tauri::command]
pub async fn backup_kept_promote(names: Vec<String>) -> Result<u32, String> {
  blocking(move |own| promote_in(own, &names)).await
}

#[tauri::command]
pub async fn backup_kept_audio() -> Result<Option<Vec<String>>, String> {
  blocking(|own| Ok(refs_in(own))).await
}

// path: a zip in backups/ (restore: the staged copy) or none (before a hand-made backup: only this computer).
#[tauri::command]
pub async fn backup_kept_check(path: Option<String>, entries: Vec<KeptEntry>) -> Result<Vec<KeptState>, String> {
  blocking(move |own| check_in(own, path.as_deref().map(Path::new), &entries)).await
}

// Android has no ffmpeg: a restore's kept file (staged, or already in kept-audio/) is decoded whole with Symphonia
// (sync_keep_audio::decodes_whole) instead — the sound it really produced must last `expect_dur` (less SHORT_OK).
pub(crate) fn decode_in(dir: &Path, file: &str, expect_dur: f64) -> Result<KeepVerify, String> {
  let path = kept_file_in(dir, file)?;
  let dur = crate::sync_keep_audio::decodes_whole(&path)?;
  if !dur.is_finite() || dur + SHORT_OK < expect_dur {
    return Err(format!("keep:verify short {dur:.3}<{expect_dur:.3}"));
  }
  KeepVerify::of(&path, dur)
}

#[tauri::command]
pub async fn backup_kept_decode(file: String, expect_dur: f64, staged: Option<bool>) -> Result<KeepVerify, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let dir = if staged == Some(true) { stage_dir()? } else { crate::keep_audio::kept_dir()? };
    decode_in(&dir, &file, expect_dur)
  })
  .await
  .map_err(|e| format!("keep:{e}"))?
}

#[cfg(test)]
#[path = "backup_kept_tests.rs"]
mod tests;
