use super::*;

const ID: &str = "550e8400-e29b-41d4-a716-446655440000";
const PIC_A: &str = "0123456789abcdef0123456789abcdef.jpg";
const PIC_B: &str = "fedcba9876543210fedcba9876543210.jpg";
const PIC_UNREF: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg";

fn temp(tag: &str) -> PathBuf {
  let dir = std::env::temp_dir().join(format!("backup-test-{tag}-{}", std::process::id()));
  let _ = fs::remove_dir_all(&dir);
  fs::create_dir_all(&dir).unwrap();
  dir
}

fn manifest(clips: &[&str], at: u64) -> String {
  serde_json::json!({ "format": 1, "createdAt": at, "clips": clips }).to_string()
}

#[test]
fn whitelist() {
  assert_eq!(target(&format!("files/{ID}.cloze.json"), true), Some(PathBuf::from(format!("{ID}.cloze.json"))));
  assert_eq!(target("files/clips/a_1.50.mp4", true), Some(Path::new("clips").join("a_1.50.mp4")));
  assert_eq!(target(&format!("files/images/{PIC_A}"), true), Some(Path::new("images").join(PIC_A)));
  assert_eq!(target(&format!("files/images/{PIC_A}"), false), None, "android skips files/images/");
  for bad in [
    "files/../x",
    "files/../../etc/passwd",
    "/etc/passwd",
    "files//etc/x.cloze.json",
    "files/clips/a/b",
    "files/clips/../x",
    "files/clips/.hidden",
    "files/images/../secret.jpg",
    "files/images/sub/0123456789abcdef0123456789abcdef.jpg",
    "files/images/not-32-hex.jpg",
    "files/images/0123456789ABCDEF0123456789ABCDEF.jpg",
    "files/images/0123456789abcdef0123456789abcdef.png",
    &format!("files/{ID}.exe.json"),
    &format!("files/{ID}.cloze.json.tmp"),
    "files/../abc.cloze.json",
    "manifest.json",
    &format!("{ID}.cloze.json"),
  ] {
    assert_eq!(target(bad, true), None, "{bad}");
  }
}

#[test]
fn write_read_unpack_round_trip() {
  let own = temp("trip");
  fs::create_dir_all(own.join("clips")).unwrap();
  fs::write(own.join(format!("{ID}.cloze.json")), b"{\"c\":1}").unwrap();
  fs::write(own.join("clips/a_1.50.mp4"), b"clipbytes").unwrap();
  fs::write(own.join("video.mp4"), b"not packed").unwrap();
  fs::write(own.join("cookies.txt"), b"secret").unwrap();
  let man = manifest(&["a_1.50.mp4"], 5);
  let path = write_in(&own, None, "pre", &man, "{\"videos\":[]}", true, None).unwrap();
  assert!(path.starts_with(backups_dir(&own)) && path.is_file());
  // tmp + rename: no .tmp left behind
  assert!(fs::read_dir(backups_dir(&own)).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".tmp")));
  let names: Vec<String> = {
    let z = open(&path).unwrap();
    z.file_names().map(String::from).collect()
  };
  assert!(names.contains(&"files/clips/a_1.50.mp4".to_string()));
  assert!(!names.iter().any(|n| n.contains("video.mp4") || n.contains("cookies")));
  let got = read_in(&own, path.to_str().unwrap()).unwrap();
  assert_eq!(got.manifest, man);
  assert_eq!(got.data, "{\"videos\":[]}");
  // Unpack into a fresh own dir: the same files come back, nothing else.
  let other = temp("trip2");
  fs::create_dir_all(backups_dir(&other)).unwrap();
  let copy = backups_dir(&other).join("x.zip");
  fs::copy(&path, &copy).unwrap();
  assert_eq!(unpack_in(&other, copy.to_str().unwrap(), false).unwrap(), 2);
  assert_eq!(fs::read(other.join(format!("{ID}.cloze.json"))).unwrap(), b"{\"c\":1}");
  assert_eq!(fs::read(other.join("clips/a_1.50.mp4")).unwrap(), b"clipbytes");
  assert!(!other.join("video.mp4").exists());
  // Only files inside backups/ are read.
  assert!(read_in(&own, own.join("video.mp4").to_str().unwrap()).is_err());
  // No files when not asked for.
  let lean = write_in(&own, Some(own.join("lean.zip").to_string_lossy().into_owned()), "auto", &man, "{}", false, None).unwrap();
  assert_eq!(open(&lean).unwrap().len(), 2);
  fs::remove_dir_all(&own).unwrap();
  fs::remove_dir_all(&other).unwrap();
}

#[test]
fn unpack_skips_what_the_whitelist_refuses() {
  let own = temp("evil");
  fs::create_dir_all(backups_dir(&own)).unwrap();
  let path = backups_dir(&own).join("evil.zip");
  let mut z = ZipWriter::new(File::create(&path).unwrap());
  for name in ["files/../escape.cloze.json", "files/clips/a/b", "/abs.json", &format!("files/{ID}.exe.json"), &format!("files/{ID}.words.json")] {
    z.start_file(name, SimpleFileOptions::default()).unwrap();
    z.write_all(b"x").unwrap();
  }
  z.finish().unwrap();
  assert_eq!(unpack_in(&own, path.to_str().unwrap(), false).unwrap(), 1);
  assert!(own.join(format!("{ID}.words.json")).is_file());
  assert!(!own.parent().unwrap().join("escape.cloze.json").exists());
  assert!(!own.join("clips/a").exists());
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn kept_clips_union_and_bad_zip() {
  let own = temp("kept");
  assert_eq!(kept_in(&own), Some(vec![])); // no backups folder yet
  write_in(&own, None, "auto", &manifest(&["b.mp4", "a.mp4"], 1), "{}", false, None).unwrap();
  write_in(&own, Some(backups_dir(&own).join(STAGED).to_string_lossy().into_owned()), "auto", &manifest(&["a.mp4", "c.m4a"], 2), "{}", false, None).unwrap();
  assert_eq!(kept_in(&own), Some(vec!["a.mp4".into(), "b.mp4".into(), "c.m4a".into()]));
  // A zip that isn't ours (copied in by hand, broken or not) is ignored.
  fs::write(backups_dir(&own).join("broken.zip"), b"not a zip").unwrap();
  fs::write(backups_dir(&own).join("LinguaClip-backup-2026.zip"), b"not a zip").unwrap();
  assert_eq!(kept_in(&own), Some(vec!["a.mp4".into(), "b.mp4".into(), "c.m4a".into()]));
  // One of ours unreadable: nobody knows.
  fs::write(backups_dir(&own).join("LinguaClip-pre-bad.zip"), b"not a zip").unwrap();
  assert_eq!(kept_in(&own), None);
  // The list skips what it can't read, and leaves the staged copy out.
  let listed = list_in(&own);
  assert_eq!(listed.len(), 1);
  assert!(listed[0].path.contains("LinguaClip-auto-"));
  // One of ours with no proper time is still listed (last): the rotation must see it to hold off.
  let odd = backups_dir(&own).join("LinguaClip-pre-odd.zip");
  fs::remove_file(backups_dir(&own).join("LinguaClip-pre-bad.zip")).unwrap();
  write_in(&own, Some(odd.to_string_lossy().into_owned()), "auto", r#"{"format":1,"createdAt":"yesterday"}"#, "{}", false, None).unwrap();
  let listed = list_in(&own);
  assert_eq!(listed.len(), 2);
  assert!(listed[1].path.contains("LinguaClip-pre-odd"));
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn refuses_to_write_what_it_could_not_read_back() {
  let own = temp("toobig");
  let big = "x".repeat(MANIFEST_MAX as usize + 1);
  assert_eq!(write_in(&own, None, "auto", &big, "{}", false, None), Err("tooBig".into()));
  assert!(zips(&own, true, false).unwrap_or_default().is_empty());
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn stage_always_copies() {
  let own = temp("stage");
  let outside = own.join("picked.zip");
  write_in(&own, Some(outside.to_string_lossy().into_owned()), "auto", &manifest(&[], 1), "{}", false, None).unwrap();
  let staged = stage_in(&own, outside.to_str().unwrap()).unwrap();
  assert_eq!(PathBuf::from(&staged), backups_dir(&own).join(STAGED));
  assert_eq!(fs::read(&staged).unwrap(), fs::read(&outside).unwrap());
  assert!(!backups_dir(&own).join(format!("{STAGED}.tmp")).exists());
  // One already in backups/ is copied too; the original stays where it is.
  let auto = write_in(&own, None, "auto", &manifest(&[], 2), "{}", false, None).unwrap();
  let staged = stage_in(&own, auto.to_str().unwrap()).unwrap();
  assert_eq!(PathBuf::from(&staged), backups_dir(&own).join(STAGED));
  assert!(auto.is_file());
  assert_eq!(fs::read(&staged).unwrap(), fs::read(&auto).unwrap());
  fs::remove_dir_all(&own).unwrap();
}

fn zip_with(path: &Path, entries: &[(&str, usize)]) {
  let mut z = ZipWriter::new(File::create(path).unwrap());
  for (name, len) in entries {
    z.start_file(*name, SimpleFileOptions::default()).unwrap();
    z.write_all(&vec![b'x'; *len]).unwrap();
  }
  z.finish().unwrap();
}

#[test]
fn unpack_limits() {
  let own = temp("limits");
  fs::create_dir_all(backups_dir(&own)).unwrap();
  let lim = Limits { entry: 10, total: 25, count: 3 };
  let path = backups_dir(&own).join("x.zip");
  let p = path.to_str().unwrap();
  // One file over the per-file limit: fails, no temp file left.
  zip_with(&path, &[("files/clips/big.mp4", 11)]);
  assert_eq!(unpack_limited(&own, p, &lim, true), Err("tooBig:file".into()));
  assert!(!own.join("clips/big.mp4").exists() && !own.join("clips/big.mp4.tmp").exists());
  zip_with(&path, &[("files/clips/ok.mp4", 10)]);
  assert_eq!(unpack_limited(&own, p, &lim, true), Ok(1));
  // Each under the limit, together over the total.
  zip_with(&path, &[("files/clips/a.mp4", 10), ("files/clips/b.mp4", 10), ("files/clips/c.mp4", 10)]);
  assert_eq!(unpack_limited(&own, p, &lim, true), Err("tooBig:total".into()));
  // Too many entries.
  zip_with(&path, &[("files/clips/a.mp4", 1), ("files/clips/b.mp4", 1), ("files/clips/c.mp4", 1), ("files/clips/d.mp4", 1)]);
  assert_eq!(unpack_limited(&own, p, &lim, true), Err("tooBig:entries".into()));
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn packing_leaves_out_files_over_the_limit() {
  let own = temp("packmax");
  fs::create_dir_all(own.join("clips")).unwrap();
  fs::write(own.join("clips/small.mp4"), b"1234").unwrap();
  fs::write(own.join("clips/big.mp4"), b"123456789").unwrap();
  let names: Vec<String> = pack_list(&own, 4, &[]).unwrap().into_iter().map(|(n, _)| n).collect();
  assert_eq!(names, vec!["files/clips/small.mp4".to_string()]);
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn pack_skips_anki_cuts() {
  let own = temp("anki");
  fs::create_dir_all(own.join("clips")).unwrap();
  fs::write(own.join("clips/v_1.50.m4a"), b"1").unwrap();
  fs::write(own.join("clips/anki_1700000000000_v_1.50.m4a"), b"1").unwrap();
  fs::write(own.join("clips/anki_1700000000000_v_1.50.jpg"), b"1").unwrap();
  let names: Vec<String> = pack_list(&own, 100, &[]).unwrap().into_iter().map(|(n, _)| n).collect();
  assert_eq!(names, vec!["files/clips/v_1.50.m4a".to_string()]);
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn remove_only_our_names() {
  let own = temp("remove");
  let auto = write_in(&own, None, "auto", &manifest(&[], 1), "{}", false, None).unwrap();
  assert!(remove_in(&own, &["../x.zip".into()]).is_err());
  assert!(remove_in(&own, &["LinguaClip-auto-../../x.zip".into()]).is_err());
  assert!(remove_in(&own, &["other.zip".into()]).is_err());
  remove_in(&own, &[auto.file_name().unwrap().to_string_lossy().into_owned(), STAGED.into()]).unwrap();
  assert!(!auto.exists());
  fs::remove_dir_all(&own).unwrap();
}

#[test]
fn manual_backup_packs_only_referenced_images_and_platform_unpacks() {
  let own = temp("pic-backup");
  fs::create_dir_all(own.join("images")).unwrap();
  fs::create_dir_all(own.join("clips")).unwrap();
  fs::write(own.join("images").join(PIC_A), b"jpeg-a-bytes").unwrap();
  fs::write(own.join("images").join(PIC_B), b"jpeg-b-bytes").unwrap();
  // Unreferenced photo from a deleted scene stays on disk, must NEVER enter backup.
  fs::write(own.join("images").join(PIC_UNREF), b"private-deleted-photo").unwrap();
  fs::write(own.join("clips/v1_1.00.m4a"), b"clip-audio").unwrap();

  let data = serde_json::json!({
    "videos": [
      { "id": "img-en-1", "mediaKind": "image", "picture": { "image": PIC_A, "items": [], "nextSlot": 0, "rev": 0, "level": "daily" } },
      { "id": "img-ja-2", "mediaKind": "image", "picture": { "image": PIC_B, "items": [], "nextSlot": 0, "rev": 0, "level": "daily" } },
      { "id": "img-en-dup", "mediaKind": "image", "picture": { "image": PIC_A, "items": [], "nextSlot": 0, "rev": 0, "level": "daily" } }
    ],
    "cards": []
  })
  .to_string();
  let man = manifest(&["v1_1.00.m4a"], 10);

  // 1) Explicit referenced list (deduped, rejects bad names, omits unreferenced disk photo).
  let dest = own.join("manual.zip");
  let explicit = vec![PIC_A.to_string(), PIC_A.to_string(), PIC_B.to_string(), "../evil.jpg".to_string()];
  write_in(&own, Some(dest.to_string_lossy().into_owned()), "auto", &man, &data, true, Some(&explicit)).unwrap();
  let entries: Vec<String> = {
    let z = open(&dest).unwrap();
    z.file_names().map(String::from).collect()
  };
  assert!(entries.contains(&format!("files/images/{PIC_A}")));
  assert!(entries.contains(&format!("files/images/{PIC_B}")));
  assert_eq!(entries.iter().filter(|n| *n == &format!("files/images/{PIC_A}")).count(), 1, "deduped");
  assert!(!entries.iter().any(|n| n.contains(PIC_UNREF)), "deleted scene photo must not be packed");
  assert!(!entries.iter().any(|n| n.contains("evil")), "invalid filename rejected");

  // 2) Fallback extraction from data.json when `images` param is None also packs only referenced images.
  let dest_auto_extract = own.join("manual-data.zip");
  write_in(&own, Some(dest_auto_extract.to_string_lossy().into_owned()), "auto", &man, &data, true, None).unwrap();
  let entries2: Vec<String> = {
    let z = open(&dest_auto_extract).unwrap();
    z.file_names().map(String::from).collect()
  };
  assert!(entries2.contains(&format!("files/images/{PIC_A}")));
  assert!(entries2.contains(&format!("files/images/{PIC_B}")));
  assert!(!entries2.iter().any(|n| n.contains(PIC_UNREF)));

  // 3) Auto / pre backups (files=false) never pack any images.
  let auto_zip = write_in(&own, None, "auto", &man, &data, false, Some(&explicit)).unwrap();
  assert_eq!(open(&auto_zip).unwrap().len(), 2);

  // 4) Desktop unpack (allow_images=true) restores clips + referenced images into fresh empty ownDir.
  let desktop_dir = temp("pic-desktop");
  fs::create_dir_all(backups_dir(&desktop_dir)).unwrap();
  let d_staged = backups_dir(&desktop_dir).join(STAGED);
  fs::copy(&dest, &d_staged).unwrap();
  let d_count = unpack_limited(&desktop_dir, d_staged.to_str().unwrap(), &LIMITS, true).unwrap();
  assert_eq!(d_count, 3); // 1 clip + 2 images
  assert_eq!(fs::read(desktop_dir.join("images").join(PIC_A)).unwrap(), b"jpeg-a-bytes");
  assert_eq!(fs::read(desktop_dir.join("images").join(PIC_B)).unwrap(), b"jpeg-b-bytes");
  assert!(!desktop_dir.join("images").join(PIC_UNREF).exists());
  assert_eq!(fs::read(desktop_dir.join("clips/v1_1.00.m4a")).unwrap(), b"clip-audio");

  // 5) Android unpack (allow_images=false) skips files/images/ in Rust so photos NEVER hit disk.
  let android_dir = temp("pic-android");
  fs::create_dir_all(backups_dir(&android_dir)).unwrap();
  let a_staged = backups_dir(&android_dir).join(STAGED);
  fs::copy(&dest, &a_staged).unwrap();
  let a_count = unpack_limited(&android_dir, a_staged.to_str().unwrap(), &LIMITS, false).unwrap();
  assert_eq!(a_count, 1); // only the clip, 0 images
  assert!(!android_dir.join("images").exists(), "android must not create images/ dir or unpack photos");
  assert_eq!(fs::read(android_dir.join("clips/v1_1.00.m4a")).unwrap(), b"clip-audio");

  fs::remove_dir_all(&own).unwrap();
  fs::remove_dir_all(&desktop_dir).unwrap();
  fs::remove_dir_all(&android_dir).unwrap();
}

// Kept original sound (docs/keep-audio.md §7): whitelist, packing only named files, unpack never trades
// a good file for bad bytes and never deletes what this computer has that the backup doesn't.
#[test]
fn kept_audio_whitelist_and_round_trip() {
  use sha2::{Digest, Sha256};
  let sha = |b: &[u8]| -> String { Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect() };
  let good = format!("{}.m4a", &sha(b"kept one")[..32]);
  assert_eq!(target(&format!("files/kept-audio/{good}"), true), Some(Path::new("kept-audio").join(&good)));
  assert_eq!(target(&format!("files/kept-audio/{good}"), false), Some(Path::new("kept-audio").join(&good)), "android too");
  for bad in [
    "files/kept-audio/../x.m4a",
    "files/kept-audio/../../etc/passwd",
    "files/kept-audio/sub/0123456789abcdef0123456789abcdef.m4a",
    "files/kept-audio/0123456789abcdef0123456789abcdef.part",
    "files/kept-audio/0123456789ABCDEF0123456789ABCDEF.m4a",
    "files/kept-audio/0123456789abcdef0123456789abcde.m4a",
    "files/kept-audio/",
    "kept-audio/0123456789abcdef0123456789abcdef.m4a",
  ] {
    assert_eq!(target(bad, true), None, "{bad}");
  }
  let own = temp("kept-trip");
  fs::create_dir_all(own.join("kept-audio")).unwrap();
  fs::write(own.join("kept-audio").join(&good), b"kept one").unwrap();
  let unnamed = format!("{}.m4a", &sha(b"not named")[..32]);
  fs::write(own.join("kept-audio").join(&unnamed), b"not named").unwrap();
  let path = write_kept(&own, None, "pre", &manifest(&[], 1), "{}", true, None, &[good.clone()]).unwrap();
  let names: Vec<String> = open(&path).unwrap().file_names().map(String::from).collect();
  assert!(names.contains(&format!("files/kept-audio/{good}")));
  assert!(!names.iter().any(|n| n.contains(&unnamed)), "only the files the frontend named");
  // A fresh computer that already has a file of its own the backup doesn't know: it stays.
  let other = temp("kept-trip2");
  fs::create_dir_all(backups_dir(&other)).unwrap();
  fs::create_dir_all(other.join("kept-audio")).unwrap();
  let mine = format!("{}.m4a", &sha(b"only here")[..32]);
  fs::write(other.join("kept-audio").join(&mine), b"only here").unwrap();
  let copy = backups_dir(&other).join("x.zip");
  fs::copy(&path, &copy).unwrap();
  unpack_in(&other, copy.to_str().unwrap(), false).unwrap();
  assert_eq!(fs::read(other.join("kept-audio").join(&good)).unwrap(), b"kept one");
  assert_eq!(fs::read(other.join("kept-audio").join(&mine)).unwrap(), b"only here");
  fs::remove_dir_all(&own).unwrap();
  fs::remove_dir_all(&other).unwrap();
}

#[test]
fn kept_audio_unpack_keeps_good_and_skips_bad_bytes() {
  use sha2::{Digest, Sha256};
  let sha = |b: &[u8]| -> String { Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect() };
  let own = temp("kept-bad");
  fs::create_dir_all(backups_dir(&own)).unwrap();
  fs::create_dir_all(own.join("kept-audio")).unwrap();
  let here = format!("{}.m4a", &sha(b"right")[..32]);
  fs::write(own.join("kept-audio").join(&here), b"right").unwrap();
  let fresh = format!("{}.m4a", &sha(b"fresh")[..32]);
  let rotten = format!("{}.m4a", &sha(b"was fine")[..32]);
  let path = backups_dir(&own).join("x.zip");
  let (e1, e2, e3) = (format!("files/kept-audio/{here}"), format!("files/kept-audio/{fresh}"), format!("files/kept-audio/{rotten}"));
  let entries: [(&str, &[u8]); 4] = [
    (e1.as_str(), b"WRONG BYTES"), // must not replace the good local copy
    (e2.as_str(), b"fresh"),
    (e3.as_str(), b"damaged in the zip"),
    ("files/kept-audio/../../escape.m4a", b"x"),
  ];
  zip_bytes(&path, &entries);
  // The desktop restore stages kept sound itself: the main unpack then writes none of it.
  assert_eq!(unpack_in(&own, path.to_str().unwrap(), true).unwrap(), 0);
  assert!(!own.join("kept-audio").join(&fresh).exists());
  assert_eq!(unpack_in(&own, path.to_str().unwrap(), false).unwrap(), 1);
  assert_eq!(fs::read(own.join("kept-audio").join(&here)).unwrap(), b"right");
  assert_eq!(fs::read(own.join("kept-audio").join(&fresh)).unwrap(), b"fresh");
  assert!(!own.join("kept-audio").join(&rotten).exists(), "bad bytes never land under a kept name");
  assert!(fs::read_dir(own.join("kept-audio")).unwrap().all(|e| {
    let n = e.unwrap().file_name().to_string_lossy().into_owned();
    !n.ends_with(".tmp") && !n.ends_with(".part")
  }));
  assert!(!own.parent().unwrap().join("escape.m4a").exists());
  fs::remove_dir_all(&own).unwrap();
}

fn zip_bytes(path: &Path, entries: &[(&str, &[u8])]) {
  let mut z = ZipWriter::new(File::create(path).unwrap());
  for (name, body) in entries {
    z.start_file(*name, SimpleFileOptions::default()).unwrap();
    z.write_all(body).unwrap();
  }
  z.finish().unwrap();
}
