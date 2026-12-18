// keep_audio_grant.rs: a grant moves its file once and only once; expired / other digest / unknown grants never
// reach the Trash; the file or its folder changing between authorize and trash is caught; a link anywhere on the
// way is refused at authorize; a linked own dir works; presence tells absent from unknown.
use super::*;
use std::cell::Cell;

fn tmp(tag: &str) -> PathBuf {
  let d = std::env::temp_dir().join(format!("lc-keep-grant-{tag}-{}", uuid::Uuid::new_v4().simple()));
  std::fs::create_dir_all(&d).unwrap();
  d
}

fn ident(p: &Path) -> KeepIdent {
  ident_of(p).unwrap().0
}

// Counts calls; on success the file really leaves (like the system Trash).
fn counting<'a>(n: &'a Cell<u32>) -> impl FnMut(&Path) -> Result<(), String> + 'a {
  move |p: &Path| {
    n.set(n.get() + 1);
    std::fs::remove_file(p).unwrap();
    Ok(())
  }
}

#[cfg(unix)]
#[test]
fn a_grant_moves_its_file_once() {
  let own = tmp("once");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video bytes").unwrap();
  let book = Mutex::new(Grants::default());
  let now = Instant::now();
  let g = book.lock().unwrap().authorize(&f, &ident(&f), "plan-1", &own, now).unwrap();
  let n = Cell::new(0);
  let mut t = counting(&n);
  assert_eq!(trash_with_grant(&book, &g, "plan-1", &own, now, &mut t), Ok(()));
  assert_eq!(n.get(), 1);
  assert!(!f.exists());
  // Used: a second call (double submit) finds nothing.
  assert_eq!(trash_with_grant(&book, &g, "plan-1", &own, now, &mut t), Err("keep:grant none".into()));
  assert_eq!(n.get(), 1);
  let _ = std::fs::remove_dir_all(own);
}

#[cfg(unix)]
#[test]
fn expired_other_digest_and_unknown_grants_never_trash() {
  let own = tmp("refuse");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video").unwrap();
  let book = Mutex::new(Grants::default());
  let now = Instant::now();
  let n = Cell::new(0);
  let mut t = counting(&n);
  let g = book.lock().unwrap().authorize(&f, &ident(&f), "plan", &own, now).unwrap();
  assert_eq!(trash_with_grant(&book, &g, "plan", &own, now + GRANT_TTL + Duration::from_secs(1), &mut t), Err("keep:grant expired".into()));
  assert_eq!(trash_with_grant(&book, &g, "plan", &own, now, &mut t), Err("keep:grant none".into()), "an expired grant is gone too");
  let g2 = book.lock().unwrap().authorize(&f, &ident(&f), "plan", &own, now).unwrap();
  assert_eq!(trash_with_grant(&book, &g2, "another plan", &own, now, &mut t), Err("keep:grant digest".into()));
  assert_eq!(trash_with_grant(&book, &g2, "plan", &own, now, &mut t), Err("keep:grant none".into()), "refused = used up");
  assert_eq!(trash_with_grant(&book, "made-up", "plan", &own, now, &mut t), Err("keep:grant none".into()));
  assert!(book.lock().unwrap().authorize(&f, &ident(&f), "", &own, now).is_err(), "a grant needs a plan digest");
  assert_eq!(n.get(), 0);
  assert!(f.is_file());
  let _ = std::fs::remove_dir_all(own);
}

#[cfg(unix)]
#[test]
fn a_file_replaced_after_authorize_is_refused() {
  let own = tmp("swap");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"first").unwrap();
  let book = Mutex::new(Grants::default());
  let now = Instant::now();
  let g = book.lock().unwrap().authorize(&f, &ident(&f), "plan", &own, now).unwrap();
  std::fs::remove_file(&f).unwrap();
  std::fs::write(&f, b"someone else's file").unwrap();
  let n = Cell::new(0);
  let mut t = counting(&n);
  assert_eq!(trash_with_grant(&book, &g, "plan", &own, now, &mut t), Err("keep:ident".into()));
  assert_eq!(n.get(), 0);
  assert_eq!(std::fs::read(&f).unwrap(), b"someone else's file");
  let _ = std::fs::remove_dir_all(own);
}

// The folder holding the file swapped for another one (same name) between authorize and trash.
#[cfg(unix)]
#[test]
fn a_folder_swapped_after_authorize_is_refused() {
  let own = tmp("dir-swap");
  let sub = own.join("downloads");
  std::fs::create_dir(&sub).unwrap();
  let f = sub.join("ep.mp4");
  std::fs::write(&f, b"video").unwrap();
  let book = Mutex::new(Grants::default());
  let now = Instant::now();
  let g = book.lock().unwrap().authorize(&f, &ident(&f), "plan", &own, now).unwrap();
  std::fs::rename(&sub, own.join("old")).unwrap();
  std::fs::create_dir(&sub).unwrap();
  std::fs::copy(own.join("old").join("ep.mp4"), &f).unwrap();
  let n = Cell::new(0);
  let mut t = counting(&n);
  assert_eq!(trash_with_grant(&book, &g, "plan", &own, now, &mut t), Err("keep:parent changed".into()));
  assert_eq!(n.get(), 0);
  let _ = std::fs::remove_dir_all(own);
}

#[cfg(unix)]
#[test]
fn links_on_the_way_are_refused_at_authorize() {
  let own = tmp("links");
  let elsewhere = tmp("links-elsewhere");
  std::fs::write(elsewhere.join("ep.mp4"), b"video").unwrap();
  std::os::unix::fs::symlink(&elsewhere, own.join("sub")).unwrap();
  std::os::unix::fs::symlink(elsewhere.join("ep.mp4"), own.join("ep.mp4")).unwrap();
  let id = ident(&elsewhere.join("ep.mp4"));
  let mut book = Grants::default();
  let now = Instant::now();
  assert_eq!(book.authorize(&own.join("sub").join("ep.mp4"), &id, "p", &own, now), Err("keep:link".into()));
  assert_eq!(book.authorize(&own.join("ep.mp4"), &id, "p", &own, now), Err("keep:symlink".into()));
  assert_eq!(book.authorize(&elsewhere.join("ep.mp4"), &id, "p", &own, now), Err("keep:outside".into()));
  let hard = own.join("hard.mp4");
  std::fs::hard_link(elsewhere.join("ep.mp4"), &hard).unwrap();
  assert_eq!(book.authorize(&hard, &id, "p", &own, now), Err("keep:hardlink".into()));
  let _ = std::fs::remove_dir_all(own);
  let _ = std::fs::remove_dir_all(elsewhere);
}

// The own dir is a link to another drive: authorize and trash both go through the resolved folder.
#[cfg(unix)]
#[test]
fn a_linked_own_folder_can_be_used() {
  let real = tmp("real");
  let home = tmp("home");
  let own = home.join("LinguaClip");
  std::os::unix::fs::symlink(&real, &own).unwrap();
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video").unwrap();
  let book = Mutex::new(Grants::default());
  let now = Instant::now();
  let g = book.lock().unwrap().authorize(&f, &ident(&f), "plan", &own, now).unwrap();
  let n = Cell::new(0);
  let mut t = counting(&n);
  assert_eq!(trash_with_grant(&book, &g, "plan", &own, now, &mut t), Ok(()));
  assert_eq!(n.get(), 1);
  assert!(!real.join("ep.mp4").exists());
  let _ = std::fs::remove_dir_all(real);
  let _ = std::fs::remove_dir_all(home);
}

// The own-dir link re-pointed at another folder between authorize and trash: refused.
#[cfg(unix)]
#[test]
fn an_own_link_repointed_after_authorize_is_refused() {
  let real = tmp("real-a");
  let other = tmp("real-b");
  let home = tmp("home-b");
  let own = home.join("LinguaClip");
  std::os::unix::fs::symlink(&real, &own).unwrap();
  std::fs::write(real.join("ep.mp4"), b"video").unwrap();
  std::fs::write(other.join("ep.mp4"), b"video").unwrap();
  let book = Mutex::new(Grants::default());
  let now = Instant::now();
  let f = own.join("ep.mp4");
  let g = book.lock().unwrap().authorize(&f, &ident(&f), "plan", &own, now).unwrap();
  std::fs::remove_file(&own).unwrap();
  std::os::unix::fs::symlink(&other, &own).unwrap();
  let n = Cell::new(0);
  let mut t = counting(&n);
  assert_eq!(trash_with_grant(&book, &g, "plan", &own, now, &mut t), Err("keep:own changed".into()));
  assert_eq!(n.get(), 0);
  assert!(real.join("ep.mp4").is_file() && other.join("ep.mp4").is_file());
  for d in [real, other, home] {
    let _ = std::fs::remove_dir_all(d);
  }
}

#[cfg(not(unix))]
#[test]
fn windows_never_authorizes() {
  let own = tmp("win");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video").unwrap();
  let mut book = Grants::default();
  assert_eq!(book.authorize(&f, &ident(&f), "p", &own, Instant::now()), Err("keep:hardlink".into()));
  let _ = std::fs::remove_dir_all(own);
}

#[test]
fn presence_tells_absent_from_unknown() {
  let dir = tmp("presence");
  let f = dir.join("ep.mp4");
  std::fs::write(&f, b"v").unwrap();
  assert_eq!(presence(&f), "present");
  std::fs::remove_file(&f).unwrap();
  assert_eq!(presence(&f), "absent", "folder there, file not: really gone");
  assert_eq!(presence(&dir.join("unplugged").join("ep.mp4")), "unknown", "folder missing (drive not mounted): can't say");
  let _ = std::fs::remove_dir_all(dir);
}

// A file that exists but can't be read is not "missing" (only NotFound is): the probe says keep:read.
#[cfg(unix)]
#[test]
fn unreadable_is_not_missing() {
  use std::os::unix::fs::PermissionsExt;
  let dir = tmp("perm");
  let sub = dir.join("locked");
  std::fs::create_dir(&sub).unwrap();
  let f = sub.join("ep.mp4");
  std::fs::write(&f, b"v").unwrap();
  std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o000)).unwrap();
  // root ignores permissions: only check when the lock really holds.
  if std::fs::symlink_metadata(&f).is_err() {
    assert_eq!(presence(&f), "unknown");
    assert!(ident_of(&f).unwrap_err().starts_with("keep:read"));
  }
  std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o755)).unwrap();
  let _ = std::fs::remove_dir_all(dir);
}
