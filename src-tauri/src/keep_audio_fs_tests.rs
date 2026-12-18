// keep_audio_fs.rs: a linked own dir is resolved and used through its real path, a linked sub folder refused; exclusive random temp files;
// publish over a damaged file keeps the old one until the new one checks out, never treats an unreadable one as damaged.
use super::*;

fn tmp(tag: &str) -> PathBuf {
  let d = std::env::temp_dir().join(format!("lc-keep-fs-{tag}-{}", uuid::Uuid::new_v4().simple()));
  std::fs::create_dir_all(&d).unwrap();
  d
}

fn sha(b: &[u8]) -> String {
  use sha2::{Digest, Sha256};
  Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn sub_folder_is_made_once_and_must_be_real() {
  let own = tmp("sub");
  let d = safe_sub(&own, "kept-audio").unwrap();
  assert!(d.is_dir());
  assert_eq!(safe_sub(&own, "kept-audio").unwrap(), d);
  assert!(safe_sub(&own.join("nope"), "kept-audio").is_err(), "missing own dir is not created here");
  let _ = std::fs::remove_dir_all(own);
}

#[cfg(unix)]
#[test]
fn a_linked_sub_folder_is_refused() {
  let own = tmp("link");
  let elsewhere = tmp("elsewhere");
  std::os::unix::fs::symlink(&elsewhere, own.join("kept-audio")).unwrap();
  assert!(safe_sub(&own, "kept-audio").unwrap_err().starts_with("keep:dir_link"));
  // Also when the own dir itself is reached through a link: the sub folder inside the real one is still checked.
  let linked_own = elsewhere.join("own-link");
  std::os::unix::fs::symlink(&own, &linked_own).unwrap();
  assert!(safe_sub(&linked_own, "kept-audio").unwrap_err().starts_with("keep:dir_link"));
  assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 1, "nothing made through the link");
  let _ = std::fs::remove_dir_all(own);
  let _ = std::fs::remove_dir_all(elsewhere);
}

// The own dir may be a link to another drive: it is resolved once and the sub folder lives in the real folder.
#[cfg(unix)]
#[test]
fn a_linked_own_folder_is_used_through_its_real_path() {
  let real = tmp("real-own");
  let home = tmp("home");
  let linked_own = home.join("LinguaClip");
  std::os::unix::fs::symlink(&real, &linked_own).unwrap();
  let d = safe_sub(&linked_own, "kept-audio").unwrap();
  assert_eq!(d, real.canonicalize().unwrap().join("kept-audio"), "rooted at the resolved own dir");
  assert!(d.is_dir() && !std::fs::symlink_metadata(&d).unwrap().file_type().is_symlink());
  assert_eq!(safe_sub(&linked_own, "kept-audio").unwrap(), d, "second call finds the same real folder");
  assert_eq!(own_real(&linked_own).unwrap(), real.canonicalize().unwrap());
  assert!(own_real(&home.join("missing")).unwrap_err().starts_with("keep:dir missing"));
  let _ = std::fs::remove_dir_all(real);
  let _ = std::fs::remove_dir_all(home);
}

#[test]
fn temp_files_are_random_and_exclusive() {
  let dir = tmp("tmp");
  let (a, _) = create_tmp(&dir, "part").unwrap();
  let (b, _) = create_tmp(&dir, "part").unwrap();
  assert_ne!(a, b);
  let name = a.file_name().unwrap().to_str().unwrap();
  assert!(crate::keep_audio::name_ok(name, "part"));
  let _ = std::fs::remove_dir_all(dir);
}

#[cfg(unix)]
#[test]
fn a_planted_link_is_never_followed_by_exclusive_create() {
  let dir = tmp("excl");
  let target = dir.join("victim.txt");
  std::fs::write(&target, b"keep me").unwrap();
  let planted = dir.join("planted.part");
  std::os::unix::fs::symlink(&target, &planted).unwrap();
  let r = OpenOptions::new().write(true).create_new(true).open(&planted);
  assert!(r.is_err());
  assert_eq!(std::fs::read(&target).unwrap(), b"keep me");
  let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn publish_fresh_same_and_damaged() {
  let dir = tmp("pub");
  let good = b"good sound".to_vec();
  let h = sha(&good);
  let to = dir.join(format!("{}.m4a", &h[..32]));
  let part = |n: &str| { let p = dir.join(n); std::fs::write(&p, &good).unwrap(); p };
  assert_eq!(publish(&part("a.part"), &to, &h), Ok(true), "nothing there: renamed in");
  assert_eq!(std::fs::read(&to).unwrap(), good);
  let p = part("b.part");
  assert_eq!(publish(&p, &to, &h), Ok(false), "same content: kept, part dropped");
  assert!(!p.exists());
  std::fs::write(&to, b"rotten").unwrap();
  assert_eq!(publish(&part("c.part"), &to, &h), Ok(true), "damaged: replaced");
  assert_eq!(std::fs::read(&to).unwrap(), good);
  let left: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
  assert_eq!(left.len(), 1, "the old copy is gone once the new one checks out: {left:?}");
  let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn publish_keeps_the_old_one_when_the_new_one_is_wrong() {
  let dir = tmp("pubbad");
  let h = sha(b"expected");
  let to = dir.join(format!("{}.m4a", &h[..32]));
  std::fs::write(&to, b"old bytes").unwrap();
  let p = dir.join("x.part");
  std::fs::write(&p, b"not what was promised").unwrap();
  assert!(publish(&p, &to, &h).is_err());
  assert_eq!(std::fs::read(&to).unwrap(), b"old bytes", "old copy put back");
  let _ = std::fs::remove_dir_all(dir);
}

#[cfg(unix)]
#[test]
fn an_unreadable_existing_file_stops_publish() {
  use std::os::unix::fs::PermissionsExt;
  let dir = tmp("unread");
  let h = sha(b"good");
  let to = dir.join(format!("{}.m4a", &h[..32]));
  std::fs::write(&to, b"something").unwrap();
  std::fs::set_permissions(&to, std::fs::Permissions::from_mode(0o000)).unwrap();
  if std::fs::read(&to).is_ok() {
    // Running as root: permissions don't stop reads, nothing to test here.
    let _ = std::fs::remove_dir_all(dir);
    return;
  }
  let p = dir.join("y.part");
  std::fs::write(&p, b"good").unwrap();
  assert!(publish(&p, &to, &h).unwrap_err().starts_with("keep:read"));
  std::fs::set_permissions(&to, std::fs::Permissions::from_mode(0o644)).unwrap();
  assert_eq!(std::fs::read(&to).unwrap(), b"something", "never replaced on a read failure");
  let _ = std::fs::remove_dir_all(dir);
}

#[cfg(unix)]
#[test]
fn publish_refuses_a_link_under_the_name() {
  let dir = tmp("publink");
  let h = sha(b"good");
  let to = dir.join(format!("{}.m4a", &h[..32]));
  let victim = dir.join("victim");
  std::fs::write(&victim, b"other").unwrap();
  std::os::unix::fs::symlink(&victim, &to).unwrap();
  let p = dir.join("z.part");
  std::fs::write(&p, b"good").unwrap();
  assert_eq!(publish(&p, &to, &h), Err("keep:not_file".into()));
  assert_eq!(std::fs::read(&victim).unwrap(), b"other");
  let _ = std::fs::remove_dir_all(dir);
}
