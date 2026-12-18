// keep_audio_files.rs: listing only our own plain files, removing only whitelisted .m4a names, never through a link.
use super::*;

const A: &str = "0123456789abcdef0123456789abcdef.m4a";
const B: &str = "fedcba9876543210fedcba9876543210.m4a";

fn tmp(tag: &str) -> std::path::PathBuf {
  let dir = std::env::temp_dir().join(format!("keep-files-{tag}-{}", std::process::id()));
  let _ = std::fs::remove_dir_all(&dir);
  std::fs::create_dir_all(&dir).unwrap();
  dir
}

#[test]
fn lists_only_kept_files() {
  let dir = tmp("list");
  assert_eq!(list_in(&dir.join("nope")).unwrap(), vec![], "no folder = nothing kept");
  std::fs::write(dir.join(A), b"abc").unwrap();
  std::fs::write(dir.join("0123456789abcdef0123456789abcdef.part"), b"x").unwrap();
  std::fs::write(dir.join("notes.txt"), b"x").unwrap();
  std::fs::create_dir_all(dir.join(B)).unwrap(); // a folder under a kept name is not a file
  let got = list_in(&dir).unwrap();
  let names: Vec<&str> = got.iter().map(|f| f.name.as_str()).collect();
  assert_eq!(names, vec![A, "0123456789abcdef0123456789abcdef.part"]); // sorted by name
  assert_eq!(got[0].bytes, 3);
  assert!(got[0].mtime_ms > 0);
  std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn removes_only_whitelisted_names() {
  let dir = tmp("remove");
  std::fs::write(dir.join(A), b"a").unwrap();
  std::fs::write(dir.join("keep.txt"), b"x").unwrap();
  // One bad name anywhere in the list: nothing at all is removed.
  for bad in ["../keep.txt", "keep.txt", "0123456789abcdef0123456789abcdef.part", "0123456789ABCDEF0123456789ABCDEF.m4a", "sub/0123456789abcdef0123456789abcdef.m4a"] {
    assert!(remove_in(&dir, &[A.to_string(), bad.to_string()]).is_err(), "{bad}");
    assert!(dir.join(A).is_file());
  }
  assert_eq!(remove_in(&dir, &[A.to_string(), B.to_string()]).unwrap(), 1, "already gone counts as done");
  assert!(!dir.join(A).exists() && dir.join("keep.txt").is_file());
  std::fs::remove_dir_all(&dir).unwrap();
}

#[cfg(unix)]
#[test]
fn never_follows_a_link() {
  let dir = tmp("link");
  let outside = tmp("link-out");
  std::fs::write(outside.join("precious.m4a"), b"p").unwrap();
  std::os::unix::fs::symlink(outside.join("precious.m4a"), dir.join(A)).unwrap();
  assert!(list_in(&dir).unwrap().is_empty());
  assert_eq!(remove_in(&dir, &[A.to_string()]).unwrap(), 0);
  assert!(outside.join("precious.m4a").is_file());
  std::fs::remove_dir_all(&dir).unwrap();
  std::fs::remove_dir_all(&outside).unwrap();
}

#[test]
fn kept_pictures_are_listed_and_removable() {
  let dir = tmp("pics");
  let jpg = "0123456789abcdef0123456789abcdef.jpg";
  let mp4 = "fedcba9876543210fedcba9876543210.mp4";
  std::fs::write(dir.join(jpg), b"j").unwrap();
  std::fs::write(dir.join(mp4), b"m").unwrap();
  std::fs::write(dir.join("0123456789abcdef0123456789abcdef.png"), b"x").unwrap();
  let names: Vec<String> = list_in(&dir).unwrap().into_iter().map(|f| f.name).collect();
  assert_eq!(names, vec![jpg.to_string(), mp4.to_string()]);
  assert!(remove_in(&dir, &["0123456789abcdef0123456789abcdef.png".to_string()]).is_err());
  assert_eq!(remove_in(&dir, &[jpg.to_string(), mp4.to_string()]).unwrap(), 2);
  std::fs::remove_dir_all(&dir).unwrap();
}
