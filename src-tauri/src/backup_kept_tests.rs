// backup_kept.rs: kept sound named by our own backups, packing only named files, and checking a list
// against a backup zip and this computer (right / missing / damaged, zip first, never through a link).
use super::*;
use std::fs::File;
use std::io::Write;
use zip::write::SimpleFileOptions;
use zip::ZipWriter;

fn temp(tag: &str) -> PathBuf {
  let dir = std::env::temp_dir().join(format!("backup-kept-{tag}-{}", std::process::id()));
  let _ = fs::remove_dir_all(&dir);
  fs::create_dir_all(&dir).unwrap();
  dir
}

fn sha(bytes: &[u8]) -> String {
  Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

// A kept file with real content-addressed name: (name, sha256).
fn kept(own: &Path, body: &[u8]) -> (String, String) {
  let h = sha(body);
  let name = format!("{}.m4a", &h[..32]);
  fs::create_dir_all(own.join(DIR)).unwrap();
  fs::write(own.join(DIR).join(&name), body).unwrap();
  (name, h)
}

fn entry(name: &str, sha256: &str, bytes: u64) -> KeptEntry {
  KeptEntry { name: name.into(), sha256: sha256.into(), bytes }
}

fn manifest(kept: Option<&[&str]>) -> String {
  match kept {
    Some(list) => serde_json::json!({ "format": 1, "createdAt": 1, "clips": [], "keptAudio": list.iter().map(|n| serde_json::json!({ "name": n, "sha256": "x", "bytes": 1 })).collect::<Vec<_>>() }),
    None => serde_json::json!({ "format": 1, "createdAt": 1, "clips": [] }),
  }
  .to_string()
}

fn put_zip(path: &Path, manifest: &str, files: &[(&str, &[u8])]) {
  let mut z = ZipWriter::new(File::create(path).unwrap());
  z.start_file("manifest.json", SimpleFileOptions::default()).unwrap();
  z.write_all(manifest.as_bytes()).unwrap();
  for (name, body) in files {
    z.start_file(*name, SimpleFileOptions::default()).unwrap();
    z.write_all(body).unwrap();
  }
  z.finish().unwrap();
}

#[test]
fn good_as_checks_content_against_name() {
  let own = temp("good");
  let (name, _) = kept(&own, b"sound");
  assert!(good_as(&own.join(DIR).join(&name), &name));
  fs::write(own.join(DIR).join(&name), b"other").unwrap();
  assert!(!good_as(&own.join(DIR).join(&name), &name), "damaged");
  assert!(!good_as(&own.join(DIR).join("x.m4a"), "x.m4a"), "bad name");
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn packs_only_named_files() {
  let own = temp("pack");
  let (a, _) = kept(&own, b"aaa");
  let (b, _) = kept(&own, b"bbb");
  let missing = "0123456789abcdef0123456789abcdef.m4a".to_string();
  let got: Vec<String> = pack_entries(&own, 100, &[a.clone(), a.clone(), missing, "../x.m4a".into()]).unwrap().into_iter().map(|(n, _)| n).collect();
  assert_eq!(got, vec![format!("files/{DIR}/{a}")], "named once, missing and bad names left out, {b} not named");
  assert!(pack_entries(&own, 2, &[a]).unwrap().is_empty(), "over the size limit");
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn refs_from_our_backups_only() {
  let own = temp("refs");
  assert_eq!(refs_in(&own), Some(vec![]), "no backups folder yet");
  let dir = own.join("backups");
  fs::create_dir_all(&dir).unwrap();
  let a = "0123456789abcdef0123456789abcdef.m4a";
  let b = "fedcba9876543210fedcba9876543210.m4a";
  put_zip(&dir.join("LinguaClip-auto-2026-01-01.zip"), &manifest(Some(&[b, a][..])), &[]);
  put_zip(&dir.join("restore-staged.zip"), &manifest(Some(&[a][..])), &[]);
  put_zip(&dir.join("LinguaClip-pre-1.zip"), &manifest(None), &[]); // written before kept sound: names none
  fs::write(dir.join("someone-elses.zip"), b"not a zip").unwrap(); // not ours: ignored
  assert_eq!(refs_in(&own), Some(vec![a.to_string(), b.to_string()]));
  put_zip(&dir.join("LinguaClip-pre-2.zip"), &manifest(Some(&["../etc.m4a"][..])), &[]);
  assert_eq!(refs_in(&own), None, "a name that isn't a kept file = nobody knows");
  fs::write(dir.join("LinguaClip-pre-2.zip"), b"broken").unwrap();
  assert_eq!(refs_in(&own), None, "one of ours unreadable = nobody knows");
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn check_against_zip_then_local() {
  let own = temp("check");
  let dir = own.join("backups");
  fs::create_dir_all(&dir).unwrap();
  let (in_zip, zsha) = {
    let h = sha(b"zipped");
    (format!("{}.m4a", &h[..32]), h)
  };
  let (here, hsha) = kept(&own, b"local");
  let (damaged, dsha) = kept(&own, b"good once");
  fs::write(own.join(DIR).join(&damaged), b"rot").unwrap();
  let (gone, gsha) = {
    let h = sha(b"nowhere");
    (format!("{}.m4a", &h[..32]), h)
  };
  let (zbad, zbsha) = {
    let h = sha(b"bad in zip");
    (format!("{}.m4a", &h[..32]), h)
  };
  let zip = dir.join("restore-staged.zip");
  let (za, zb) = (format!("files/{DIR}/{in_zip}"), format!("files/{DIR}/{zbad}"));
  let files: [(&str, &[u8]); 2] = [(za.as_str(), b"zipped"), (zb.as_str(), b"bad in zip!!")];
  put_zip(&zip, "{}", &files);
  let list = [
    entry(&in_zip, &zsha, 6),
    entry(&here, &hsha, 5),
    entry(&damaged, &dsha, 9),
    entry(&gone, &gsha, 7),
    entry(&zbad, &zbsha, 10),
    entry("../x.m4a", &gsha, 7),
    entry(&in_zip, &gsha, 6), // hash doesn't match the name
  ];
  let states: Vec<&str> = check_in(&own, Some(&zip), &list).unwrap().iter().map(|s| s.state).collect();
  assert_eq!(states, vec!["zip", "local", "bad", "missing", "bad", "bad", "bad"]);
  // Without a zip only this computer counts (before a hand-made backup).
  let states: Vec<&str> = check_in(&own, None, &list[..4]).unwrap().iter().map(|s| s.state).collect();
  assert_eq!(states, vec!["missing", "local", "bad", "missing"]);
  // Only zips inside backups/.
  assert!(check_in(&own, Some(&own.join(DIR).join(&here)), &list[..1]).is_err());
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn pack_plan_hashes_now_and_reports_every_entry() {
  let own = temp("plan");
  let (good, gh) = kept(&own, b"good sound");
  let (rot, rh) = kept(&own, b"will rot");
  fs::write(own.join(DIR).join(&rot), b"rotten now").unwrap();
  let (big, bh) = kept(&own, b"0123456789-too-big");
  let gone = format!("{}.m4a", &sha(b"gone")[..32]);
  let list = [entry(&good, &gh, 10), entry(&rot, &rh, 8), entry(&big, &bh, 18), entry(&gone, &sha(b"gone"), 4), entry("x.m4a", &gh, 1)];
  let (names, states) = pack_plan(&own, 12, &list).unwrap();
  assert_eq!(names, vec![good.clone()]);
  let st: Vec<&str> = states.iter().map(|s| s.state).collect();
  assert_eq!(st, vec!["zip", "bad", "tooBig", "missing", "bad"]);
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn zip_has_catches_a_file_that_changed_while_packing() {
  let own = temp("zip-has");
  let (good, gh) = kept(&own, b"good sound");
  let z = own.join("t.zip");
  put_zip(&z, "{}", &[(format!("files/{DIR}/{good}").as_str(), b"good sound".as_slice())]);
  let list = [entry(&good, &gh, 10)];
  assert_eq!(zip_has(&z, &list, &[good.clone()]), Ok(()));
  put_zip(&z, "{}", &[(format!("files/{DIR}/{good}").as_str(), b"changed!!!".as_slice())]);
  assert!(zip_has(&z, &list, &[good.clone()]).unwrap_err().starts_with("keptPack:changed"));
  put_zip(&z, "{}", &[]);
  assert!(zip_has(&z, &list, &[good.clone()]).unwrap_err().starts_with("keptPack:missing"));
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn stage_then_promote_never_touches_existing_files_until_promoted() {
  let own = temp("stage");
  fs::create_dir_all(own.join("backups")).unwrap();
  let fresh = b"fresh sound".to_vec();
  let fh = sha(&fresh);
  let fname = format!("{}.m4a", &fh[..32]);
  let (here, hh) = kept(&own, b"already right");
  let damaged_body = b"right content".to_vec();
  let dh = sha(&damaged_body);
  let dname = format!("{}.m4a", &dh[..32]);
  fs::write(own.join(DIR).join(&dname), b"local rot").unwrap();
  let z = own.join("backups").join("restore-staged.zip");
  let (e1, e2, e3) = (format!("files/{DIR}/{fname}"), format!("files/{DIR}/{dname}"), format!("files/{DIR}/{here}"));
  put_zip(&z, "{}", &[(e1.as_str(), fresh.as_slice()), (e2.as_str(), damaged_body.as_slice()), (e3.as_str(), b"wrong bytes in zip".as_slice())]);
  let gone = format!("{}.m4a", &sha(b"gone")[..32]);
  let list = [entry(&fname, &fh, fresh.len() as u64), entry(&dname, &dh, damaged_body.len() as u64), entry(&here, &hh, 13), entry(&gone, &sha(b"gone"), 4)];
  let st: Vec<&str> = stage_in(&own, &z, &list).unwrap().iter().map(|s| s.state).collect();
  assert_eq!(st, vec!["zip", "zip", "local", "missing"]);
  // Staged only: kept-audio/ is exactly as before.
  assert!(!own.join(DIR).join(&fname).exists());
  assert_eq!(fs::read(own.join(DIR).join(&dname)).unwrap(), b"local rot");
  assert_eq!(fs::read(own.join(STAGE).join(&fname)).unwrap(), fresh);
  // Giving up (names = []) just empties the staging folder.
  assert_eq!(promote_in(&own, &[]), Ok(0));
  assert!(!own.join(STAGE).exists());
  assert_eq!(fs::read(own.join(DIR).join(&dname)).unwrap(), b"local rot");
  // Again, then publish both.
  stage_in(&own, &z, &list).unwrap();
  assert_eq!(promote_in(&own, &[fname.clone(), dname.clone()]), Ok(2));
  assert_eq!(fs::read(own.join(DIR).join(&fname)).unwrap(), fresh);
  assert_eq!(fs::read(own.join(DIR).join(&dname)).unwrap(), damaged_body);
  assert_eq!(fs::read(own.join(DIR).join(&here)).unwrap(), b"already right");
  assert!(!own.join(STAGE).exists());
  fs::remove_dir_all(&own).unwrap();
}

#[cfg(unix)]
#[test]
fn a_linked_kept_folder_is_refused_for_staging_and_promoting() {
  let own = temp("stage-link");
  fs::create_dir_all(own.join("backups")).unwrap();
  let elsewhere = temp("stage-elsewhere");
  std::os::unix::fs::symlink(&elsewhere, own.join(STAGE)).unwrap();
  let z = own.join("backups").join("restore-staged.zip");
  put_zip(&z, "{}", &[]);
  assert!(stage_in(&own, &z, &[]).unwrap_err().starts_with("keep:dir_link"));
  fs::remove_file(own.join(STAGE)).unwrap();
  std::os::unix::fs::symlink(&elsewhere, own.join(DIR)).unwrap();
  assert!(promote_in(&own, &["0123456789abcdef0123456789abcdef.m4a".to_string()]).unwrap_err().starts_with("keep:dir_link"));
  fs::remove_dir_all(&own).unwrap();
  fs::remove_dir_all(&elsewhere).unwrap();
}

// A linked kept-audio/ is never read through: checking, planning a hand-made backup's kept files and the restore's
// local fallback all refuse (keep:dir_link) instead of reporting the link target's files as this computer's.
#[cfg(unix)]
#[test]
fn a_linked_kept_folder_is_never_read_through() {
  let own = temp("linked-read");
  let elsewhere = temp("linked-read-target");
  let (name, h) = kept(&elsewhere, b"someone else's sound");
  std::os::unix::fs::symlink(elsewhere.join(DIR), own.join(DIR)).unwrap();
  let list = [entry(&name, &h, 20)];
  assert!(check_in(&own, None, &list).unwrap_err().starts_with("keep:dir_link"));
  assert!(pack_plan(&own, 1 << 20, &list).unwrap_err().starts_with("keep:dir_link"));
  assert!(pack_entries(&own, 1 << 20, &[name.clone()]).unwrap_err().starts_with("keep:dir_link"));
  fs::create_dir_all(own.join("backups")).unwrap();
  let zip = own.join("backups").join("x.zip");
  put_zip(&zip, &manifest(None), &[]);
  assert!(stage_in(&own, &zip, &list).unwrap_err().starts_with("keep:dir_link"));
  // No kept-audio/ at all is just "missing", not an error.
  let bare = temp("linked-read-bare");
  assert_eq!(check_in(&bare, None, &list).unwrap()[0].state, "missing");
  assert_eq!(pack_plan(&bare, 1 << 20, &list).unwrap().1[0].state, "missing");
  for d in [own, elsewhere, bare] {
    fs::remove_dir_all(d).unwrap();
  }
}

// Android's restore check (no ffmpeg): bytes that don't decode, a bad name or a missing file never pass.
#[test]
fn android_decode_check_refuses_what_does_not_decode() {
  let own = temp("decode");
  let (name, _) = kept(&own, b"not sound at all");
  let dir = own.join(DIR);
  assert!(decode_in(&dir, &name, 0.0).is_err(), "undecodable");
  assert!(decode_in(&dir, "../x.m4a", 0.0).is_err(), "bad name");
  assert!(decode_in(&dir, &format!("{}.m4a", "0".repeat(32)), 0.0).is_err(), "missing");
  let _ = fs::remove_dir_all(&own);
}
