// backup.rs temporary files (docs/keep-audio.md §7): a backup / staged copy is written through a random, exclusively
// created temporary file — a user's own `<name>.tmp` (or a link under that name) is never truncated or followed; and
// the Android unpack publishes kept sound safely: a damaged copy is replaced, one that can't be read stops it.
use super::*;

fn temp(tag: &str) -> PathBuf {
  let dir = std::env::temp_dir().join(format!("backup-tmp-test-{tag}-{}", std::process::id()));
  let _ = fs::remove_dir_all(&dir);
  fs::create_dir_all(&dir).unwrap();
  dir
}

const MAN: &str = "{\"format\":1,\"createdAt\":1,\"clips\":[]}";

#[test]
fn a_users_file_named_like_the_old_temporary_is_left_alone() {
  let own = temp("user-tmp");
  let dest = own.join("mine.zip");
  let theirs = own.join("mine.zip.tmp");
  fs::write(&theirs, b"the user's own notes").unwrap();
  write_in(&own, Some(dest.to_string_lossy().into_owned()), "auto", MAN, "{}", false, None).unwrap();
  assert_eq!(fs::read(&theirs).unwrap(), b"the user's own notes");
  assert!(open(&dest).is_ok(), "the backup itself is a whole zip");
  // The staged copy too.
  fs::create_dir_all(backups_dir(&own)).unwrap();
  let staged_tmp = backups_dir(&own).join(format!("{STAGED}.tmp"));
  fs::write(&staged_tmp, b"also theirs").unwrap();
  stage_in(&own, dest.to_str().unwrap()).unwrap();
  assert_eq!(fs::read(&staged_tmp).unwrap(), b"also theirs");
  assert_eq!(fs::read(backups_dir(&own).join(STAGED)).unwrap(), fs::read(&dest).unwrap());
  fs::remove_dir_all(&own).unwrap();
}

#[cfg(unix)]
#[test]
fn a_link_under_the_old_temporary_name_is_never_written_through() {
  let own = temp("link-tmp");
  let target = own.join("elsewhere.txt");
  fs::write(&target, b"untouched").unwrap();
  let dest = own.join("b.zip");
  std::os::unix::fs::symlink(&target, own.join("b.zip.tmp")).unwrap();
  write_in(&own, Some(dest.to_string_lossy().into_owned()), "auto", MAN, "{}", false, None).unwrap();
  assert_eq!(fs::read(&target).unwrap(), b"untouched");
  assert!(fs::symlink_metadata(own.join("b.zip.tmp")).unwrap().file_type().is_symlink());
  fs::remove_dir_all(&own).unwrap();
}

fn zip_kept(path: &Path, name: &str, body: &[u8]) {
  let mut z = ZipWriter::new(File::create(path).unwrap());
  z.start_file(format!("files/kept-audio/{name}"), SimpleFileOptions::default()).unwrap();
  z.write_all(body).unwrap();
  z.finish().unwrap();
}

fn kept_name(body: &[u8]) -> String {
  use sha2::{Digest, Sha256};
  let hex: String = Sha256::digest(body).iter().map(|x| format!("{x:02x}")).collect();
  format!("{}.m4a", &hex[..32])
}

#[test]
fn android_unpack_replaces_a_damaged_copy_but_stops_on_one_it_cannot_read() {
  let own = temp("kept-safe");
  fs::create_dir_all(backups_dir(&own)).unwrap();
  fs::create_dir_all(own.join("kept-audio")).unwrap();
  let name = kept_name(b"the real sound");
  let zip = backups_dir(&own).join("x.zip");
  zip_kept(&zip, &name, b"the real sound");
  // Damaged copy here: replaced (checked in place first).
  fs::write(own.join("kept-audio").join(&name), b"rotten").unwrap();
  assert_eq!(unpack_in(&own, zip.to_str().unwrap(), false).unwrap(), 1);
  assert_eq!(fs::read(own.join("kept-audio").join(&name)).unwrap(), b"the real sound");
  // Something there that isn't a plain readable file: the unpack stops, nothing replaces it.
  fs::remove_file(own.join("kept-audio").join(&name)).unwrap();
  fs::create_dir(own.join("kept-audio").join(&name)).unwrap();
  assert!(unpack_in(&own, zip.to_str().unwrap(), false).is_err());
  assert!(own.join("kept-audio").join(&name).is_dir());
  assert!(fs::read_dir(own.join("kept-audio")).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".part")));
  fs::remove_dir_all(&own).unwrap();
}
