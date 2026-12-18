// keep_audio_trash.rs: the injected Trash is called exactly once when every check passes and never
// otherwise (changed identity, symlink, a linked folder on the way, hard link, folder, outside our folder,
// missing); the own dir itself may be a link; the path must really be gone afterwards; where_one
// reports canonical paths / links; df output parsing.
use super::*;
use std::cell::Cell;

fn tmp(tag: &str) -> PathBuf {
  let d = std::env::temp_dir().join(format!("lc-keep-trash-{tag}-{}", uuid::Uuid::new_v4().simple()));
  std::fs::create_dir_all(&d).unwrap();
  d
}

// A stand-in Trash that counts its calls; when it "succeeds" the file really leaves (like the system Trash).
fn counting<'a>(n: &'a Cell<u32>, result: Result<(), String>) -> impl FnMut(&Path) -> Result<(), String> + 'a {
  move |p: &Path| {
    n.set(n.get() + 1);
    if result.is_ok() {
      std::fs::remove_file(p).unwrap();
    }
    result.clone()
  }
}

fn ident(path: &Path) -> KeepIdent {
  ident_of(path).unwrap().0
}

// unix: a plain file has one link and may go; Windows can't read the link count (see windows_never_trashes below).
#[cfg(unix)]
#[test]
fn trashes_a_plain_own_file_once() {
  let own = tmp("ok");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video bytes").unwrap();
  let id = ident(&f);
  let n = Cell::new(0);
  let mut t = counting(&n, Ok(()));
  assert_eq!(trash_in(&f, &id, &own, &mut t), Ok(()));
  assert_eq!(n.get(), 1);
  let _ = std::fs::remove_dir_all(own);
}

// unix: a plain file has one link and may go; Windows can't read the link count (see windows_never_trashes below).
#[cfg(unix)]
#[test]
fn changed_identity_is_refused_without_trashing() {
  let own = tmp("ident");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"first").unwrap();
  let id = ident(&f);
  std::fs::write(&f, b"replaced by another file").unwrap();
  let n = Cell::new(0);
  let mut t = counting(&n, Ok(()));
  assert_eq!(trash_in(&f, &id, &own, &mut t), Err("keep:ident".into()));
  assert_eq!(n.get(), 0);
  assert!(f.is_file());
  let _ = std::fs::remove_dir_all(own);
}

#[cfg(unix)]
#[test]
fn links_and_folders_are_refused() {
  let own = tmp("links");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video").unwrap();
  let id = ident(&f);
  let n = Cell::new(0);
  let mut t = counting(&n, Ok(()));

  let sym = own.join("sym.mp4");
  std::os::unix::fs::symlink(&f, &sym).unwrap();
  assert_eq!(trash_in(&sym, &id, &own, &mut t), Err("keep:symlink".into()));

  let hard = own.join("hard.mp4");
  std::fs::hard_link(&f, &hard).unwrap();
  assert_eq!(trash_in(&f, &id, &own, &mut t), Err("keep:hardlink".into()));
  assert_eq!(trash_in(&hard, &id, &own, &mut t), Err("keep:hardlink".into()));
  std::fs::remove_file(&hard).unwrap();

  let dir = own.join("folder.mp4");
  std::fs::create_dir(&dir).unwrap();
  assert_eq!(trash_in(&dir, &id, &own, &mut t), Err("keep:not_file".into()));

  assert!(trash_in(&own.join("gone.mp4"), &id, &own, &mut t).unwrap_err().starts_with("missing:video"));
  assert_eq!(n.get(), 0);
  // Back to one link: now it goes.
  assert_eq!(trash_in(&f, &id, &own, &mut t), Ok(()));
  assert_eq!(n.get(), 1);
  let _ = std::fs::remove_dir_all(own);
}

// A link anywhere on the way (a folder inside the own dir pointing elsewhere) is refused, even when the file
// behind it is a plain one-link file.
#[cfg(unix)]
#[test]
fn a_linked_folder_on_the_way_is_refused() {
  let own = tmp("via");
  let elsewhere = tmp("via-elsewhere");
  let f = elsewhere.join("ep.mp4");
  std::fs::write(&f, b"video").unwrap();
  let id = ident(&f);
  std::os::unix::fs::symlink(&elsewhere, own.join("sub")).unwrap();
  let n = Cell::new(0);
  let mut t = counting(&n, Ok(()));
  assert_eq!(trash_in(&own.join("sub").join("ep.mp4"), &id, &own, &mut t), Err("keep:link".into()));
  assert_eq!(n.get(), 0);
  assert!(f.is_file());
  let _ = std::fs::remove_dir_all(own);
  let _ = std::fs::remove_dir_all(elsewhere);
}

// The own dir itself may be a link (to an external drive): a file in it is still ours, reached through the
// resolved folder; written either way (through the link or the real path) it is the same file.
#[cfg(unix)]
#[test]
fn a_linked_own_folder_still_works() {
  let real = tmp("real-own");
  let home = tmp("home");
  let own = home.join("LinguaClip");
  std::os::unix::fs::symlink(&real, &own).unwrap();
  for name in ["a.mp4", "b.mp4"] {
    std::fs::write(real.join(name), name.as_bytes()).unwrap();
  }
  let n = Cell::new(0);
  let mut t = counting(&n, Ok(()));
  let a = own.join("a.mp4");
  assert_eq!(trash_in(&a, &ident(&a), &own, &mut t), Ok(()));
  let b = real.canonicalize().unwrap().join("b.mp4");
  assert_eq!(trash_in(&b, &ident(&b), &own, &mut t), Ok(()));
  assert_eq!(n.get(), 2);
  assert!(!real.join("a.mp4").exists() && !real.join("b.mp4").exists());
  let _ = std::fs::remove_dir_all(real);
  let _ = std::fs::remove_dir_all(home);
}

// The Trash said yes but the file is still there: reported, never taken as moved.
#[cfg(unix)]
#[test]
fn still_there_after_the_trash_is_an_error() {
  let own = tmp("still");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video").unwrap();
  let id = ident(&f);
  let mut lying = |_p: &Path| -> Result<(), String> { Ok(()) };
  assert_eq!(trash_in(&f, &id, &own, &mut lying), Err("keep:still_there".into()));
  assert!(f.is_file());
  let _ = std::fs::remove_dir_all(own);
}

// unix: a plain file has one link and may go; Windows can't read the link count (see windows_never_trashes below).
#[cfg(unix)]
#[test]
fn outside_own_folder_is_refused() {
  let own = tmp("own");
  let other = tmp("elsewhere");
  let f = other.join("ep.mp4");
  std::fs::write(&f, b"user file").unwrap();
  let id = ident(&f);
  let n = Cell::new(0);
  let mut t = counting(&n, Ok(()));
  assert_eq!(trash_in(&f, &id, &own, &mut t), Err("keep:outside".into()));
  // A ../ path that resolves outside is caught after canonicalizing.
  let sneaky = own.join("..").join(other.file_name().unwrap()).join("ep.mp4");
  assert_eq!(trash_in(&sneaky, &id, &own, &mut t), Err("keep:outside".into()));
  assert_eq!(n.get(), 0);
  let _ = std::fs::remove_dir_all(own);
  let _ = std::fs::remove_dir_all(other);
}

// unix: a plain file has one link and may go; Windows can't read the link count (see windows_never_trashes below).
#[cfg(unix)]
#[test]
fn trash_failure_comes_back_and_file_stays() {
  let own = tmp("fail");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video").unwrap();
  let id = ident(&f);
  let n = Cell::new(0);
  let mut t = counting(&n, Err("no trash here".into()));
  assert_eq!(trash_in(&f, &id, &own, &mut t), Err("no trash here".into()));
  assert_eq!(n.get(), 1);
  assert!(f.is_file());
  let _ = std::fs::remove_dir_all(own);
}

// Windows: std can't read the link count, so even a plain file of ours is refused before any trash call
// (the frontend then offers the manual "I moved it" flow).
#[cfg(not(unix))]
#[test]
fn windows_never_trashes() {
  let own = tmp("win");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"video bytes").unwrap();
  let id = ident(&f);
  let n = Cell::new(0);
  let mut t = counting(&n, Ok(()));
  assert_eq!(trash_in(&f, &id, &own, &mut t), Err("keep:hardlink".into()));
  assert_eq!(n.get(), 0);
  assert!(f.is_file());
  let _ = std::fs::remove_dir_all(own);
}

#[test]
fn where_reports_canonical_paths_and_links() {
  let own = tmp("where");
  let f = own.join("ep.mp4");
  std::fs::write(&f, b"v").unwrap();
  let own_c = own.canonicalize().unwrap();
  let w = where_one(&f.to_string_lossy(), Some(&own_c));
  assert!(w.is_file && !w.is_symlink && w.in_own);
  assert_eq!(w.size, Some(1));
  assert!(w.mtime_ms.is_some_and(|t| t > 0));
  assert_eq!(w.canon.as_deref(), Some(f.canonicalize().unwrap().to_string_lossy().as_ref()));
  #[cfg(unix)]
  {
    assert_eq!(w.nlink, Some(1));
    let sym = own.join("s.mp4");
    std::os::unix::fs::symlink(&f, &sym).unwrap();
    let ws = where_one(&sym.to_string_lossy(), Some(&own_c));
    assert!(ws.is_symlink);
    assert_eq!(ws.canon, w.canon);
    assert_eq!((ws.dev.clone(), ws.ino.clone()), (w.dev.clone(), w.ino.clone()));
  }
  let gone = where_one(&own.join("nope.mp4").to_string_lossy(), Some(&own_c));
  assert!(gone.canon.is_none() && !gone.is_file && !gone.in_own);
  assert_eq!((gone.size, gone.mtime_ms), (None, None));
  let _ = std::fs::remove_dir_all(own);
}

#[test]
fn parses_df_output() {
  let out = "Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/disk3s5    971350180 612345678 339004502      65% /System/Volumes/Data\n";
  assert_eq!(parse_df(out), Some(339004502 * 1024));
  assert_eq!(parse_df("Filesystem\n"), None);
  assert_eq!(parse_df(""), None);
}

// Free space is asked of the own folder as configured, or its nearest existing parent before it exists;
// never of the original's folder, never through a canonical (\\?\ on Windows) path.
#[test]
fn space_dir_is_the_own_folder_or_its_existing_parent() {
  let own = tmp("space");
  assert_eq!(space_dir(&own), Some(own.clone()));
  let later = own.join("not").join("yet");
  assert_eq!(space_dir(&later), Some(own.clone()), "own folder not created yet: same disk via its parent");
  #[cfg(unix)]
  assert!(free_space(&space_dir(&later).unwrap()).is_some_and(|b| b > 0));
  std::fs::remove_dir_all(&own).unwrap();
}
