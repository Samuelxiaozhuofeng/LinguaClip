// keep_audio.rs: name whitelist, the cut recipe (pinned to the same list as utils/keepAudioArgs.ts),
// reading audio tracks from ffmpeg's description, commit / reuse, .part cleanup, and a real cut
// when ffmpeg is around.
use super::*;

#[test]
fn names_are_whitelisted() {
  assert!(name_ok("0123456789abcdef0123456789abcdef.m4a", "m4a"));
  assert!(name_ok("0123456789abcdef0123456789abcdef.part", "part"));
  for bad in [
    "", ".m4a", "0123456789ABCDEF0123456789abcdef.m4a", "0123456789abcdef0123456789abcde.m4a",
    "0123456789abcdef0123456789abcdef0.m4a", "../123456789abcdef0123456789abcdef.m4a",
    "0123456789abcdef0123456789abcdef.mp4", "0123456789abcdef0123456789abcdef.m4a.part",
  ] {
    assert!(!name_ok(bad, "m4a") && !name_ok(bad, "part"), "{bad}");
  }
}

// The same list test-keep-audio-media.mjs pins keepCutArgs to.
#[test]
fn cut_recipe_matches_frontend() {
  let a = cut_args(Path::new("/v/a b.mp4"), 1, 12.5, 15.25, Path::new("/k/x.part"));
  let want = [
    "-hide_banner", "-v", "error", "-nostdin", "-y", "-ss", "12.500", "-i", "/v/a b.mp4", "-t", "2.750",
    "-map", "0:a:1", "-vn", "-sn", "-dn", "-af", "aresample=async=1:first_pts=0",
    "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", "/k/x.part",
  ];
  assert_eq!(a, want.map(String::from).to_vec());
}

const DESC: &str = "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'x.mp4':
  Duration: 00:20:00.05, start: 0.021333, bitrate: 130 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 320x240, 25 fps (default)
  Stream #0:1[0x2](eng): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)
  Stream #0:2[0x3](jpn): Audio: ac3 (ac-3 / 0x332D6361), 44100 Hz, 5.1(side), fltp, 384 kb/s
  Stream #0:3[0x4](und): Audio: opus, 48000 Hz, mono, fltp
  Stream #0:4(eng): Subtitle: mov_text (tx3g / 0x67337874)
At least one output file must be specified";

#[test]
fn reads_audio_tracks() {
  let (dur, start, tracks) = parse_tracks(DESC);
  assert!((dur.unwrap() - 1200.05).abs() < 1e-6);
  assert!((start.unwrap() - 0.021333).abs() < 1e-9);
  assert_eq!(tracks.len(), 3);
  assert_eq!(tracks[0], AudioTrack { index: 0, codec: "aac".into(), rate: Some(48000), ch: Some(2), lang: Some("eng".into()), default: true });
  assert_eq!(tracks[1], AudioTrack { index: 1, codec: "ac3".into(), rate: Some(44100), ch: Some(6), lang: Some("jpn".into()), default: false });
  assert_eq!(tracks[2].lang, None);
  assert_eq!(tracks[2].ch, Some(1));
  let (d, _, none) = parse_tracks("  Duration: N/A, start: 0.000000, bitrate: N/A\n  Stream #0:0: Video: h264");
  assert!(d.is_none() && none.is_empty());
}

fn tmp(tag: &str) -> PathBuf {
  let dir = std::env::temp_dir().join(format!("keep-audio-{tag}-{}", std::process::id()));
  let _ = std::fs::remove_dir_all(&dir);
  std::fs::create_dir_all(&dir).unwrap();
  dir
}

#[test]
fn commit_checks_hash_and_reuses() {
  let dir = tmp("commit");
  let body = b"pretend m4a";
  let sha = hex(&Sha256::digest(body));
  let part = "0123456789abcdef0123456789abcdef.part";
  std::fs::write(dir.join(part), body).unwrap();
  assert_eq!(commit_in(&dir, part, &"0".repeat(64)).err().as_deref(), Some("keep:hash"));
  assert!(commit_in(&dir, "../x.part", &sha).is_err());
  let c = commit_in(&dir, part, &sha).unwrap();
  assert_eq!(c.file, format!("{}.m4a", &sha[..32]));
  assert!(!c.reused && dir.join(&c.file).is_file() && !dir.join(part).exists());
  // The same content again: the published file stays, the part goes.
  let part2 = "fedcba9876543210fedcba9876543210.part";
  std::fs::write(dir.join(part2), body).unwrap();
  let again = commit_in(&dir, part2, &sha).unwrap();
  assert!(again.reused && !dir.join(part2).exists());
  // Damaged bytes under the name: replaced, and the published file checks out afterwards.
  std::fs::write(dir.join(&c.file), b"rotten").unwrap();
  let part3 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.part";
  std::fs::write(dir.join(part3), body).unwrap();
  let fixed = commit_in(&dir, part3, &sha).unwrap();
  assert!(!fixed.reused);
  assert_eq!(std::fs::read(dir.join(&c.file)).unwrap(), body);
  std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn cleans_only_parts() {
  let dir = tmp("clean");
  for f in ["0123456789abcdef0123456789abcdef.part", "0123456789abcdef0123456789abcdef.m4a", "notes.part"] {
    std::fs::write(dir.join(f), b"x").unwrap();
  }
  // Just written: an age limit keeps it (it may be a cut still running), no limit takes it.
  assert_eq!(clean_parts_in(&dir, Some(Duration::from_secs(3600))), 0);
  assert!(dir.join("0123456789abcdef0123456789abcdef.part").is_file());
  assert_eq!(clean_parts_in(&dir, None), 1);
  assert!(dir.join("0123456789abcdef0123456789abcdef.m4a").is_file() && dir.join("notes.part").is_file());
  std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn ident_changes_with_content() {
  let dir = tmp("ident");
  let f = dir.join("v.mp4");
  std::fs::write(&f, vec![7u8; 9 * 1024 * 1024]).unwrap();
  let (a, is_file, link, _) = ident_of(&f).unwrap();
  assert!(is_file && !link && a.size == 9 * 1024 * 1024);
  assert_eq!(ident_of(&f).unwrap().0, a);
  // Same size, one byte changed near the end: the tail hash sees it.
  let mut body = vec![7u8; 9 * 1024 * 1024];
  body[9 * 1024 * 1024 - 10] = 8;
  std::fs::write(&f, body).unwrap();
  assert_ne!(ident_of(&f).unwrap().0.head, a.head);
  assert!(ident_of(&dir).is_err());
  std::fs::remove_dir_all(&dir).unwrap();
}

// Real cut of a generated tone with a real ffmpeg; skipped when there is none.
#[test]
fn cuts_generated_tone() {
  let Some(ff) = crate::convert::find() else { return };
  let dir = tmp("cut");
  let src = dir.join("tone.mp4");
  let ok = crate::paths::command(&ff)
    .args(["-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=12", "-c:a", "aac"])
    .arg(&src)
    .status()
    .map(|s| s.success())
    .unwrap_or(false);
  assert!(ok);
  let out = dir.join("0123456789abcdef0123456789abcdef.part");
  run_cut(&ff, &cut_args(&src, 0, 2.0, 5.0, &out), &out).unwrap();
  let (dur, _, tracks) = parse_tracks(&describe(&ff, &out).unwrap());
  assert_eq!(tracks.len(), 1);
  assert!((dur.unwrap() - 3.0).abs() < 0.1, "{dur:?}");
  // Verify measures the sound the decode really produced, not the header.
  let v = verify_in(&dir, "0123456789abcdef0123456789abcdef.part", 3.0).unwrap();
  assert!((v.dur - 3.0).abs() < 0.1, "{}", v.dur);
  assert!(verify_in(&dir, "0123456789abcdef0123456789abcdef.part", 4.0).unwrap_err().starts_with("keep:verify short"));
  // No ffmpeg (fresh computer restoring a backup): the built-in decoder measures the same sound.
  std::fs::copy(dir.join("0123456789abcdef0123456789abcdef.part"), dir.join("0123456789abcdef0123456789abcdef.m4a")).unwrap();
  let nf = verify_with(&dir, "0123456789abcdef0123456789abcdef.m4a", 3.0, None).unwrap();
  assert!((nf.dur - 3.0).abs() < 0.1, "{}", nf.dur);
  assert_eq!(nf.sha256, v.sha256);
  assert!(verify_with(&dir, "0123456789abcdef0123456789abcdef.m4a", 4.0, None).unwrap_err().starts_with("keep:verify short"));
  let bad = dir.join("fedcba9876543210fedcba9876543210.part");
  assert!(run_cut(&ff, &cut_args(&src, 3, 2.0, 5.0, &bad), &bad).is_err(), "no such track");
  assert!(!bad.exists());
  std::fs::remove_dir_all(&dir).unwrap();
}
