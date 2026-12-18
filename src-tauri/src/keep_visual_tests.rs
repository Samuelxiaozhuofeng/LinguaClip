// keep_visual.rs: picture-track detection (cover art is not a picture), recipes, and real stills / clips from a
// generated test video with a real ffmpeg (skipped when there is none): reuse by name, a sound-only source fails.
use super::*;
use crate::keep_audio::describe;

#[test]
fn cover_art_is_not_a_picture() {
  assert!(has_video("  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720, 30 fps"));
  assert!(!has_video("  Stream #0:0: Audio: mp3, 44100 Hz, stereo\n  Stream #0:1: Video: mjpeg (Baseline), 600x600 (attached pic)"));
  assert!(!has_video("  Stream #0:0(eng): Audio: aac (LC), 48000 Hz, stereo"));
}

#[test]
fn recipes() {
  let a = visual_args("shot", Path::new("/s.mp4"), 0, 12.5, 12.5, Path::new("/o.part")).unwrap();
  assert_eq!(&a[5..8], ["-ss", "12.500", "-i"]);
  assert!(a.windows(2).any(|w| w == ["-frames:v", "1"]) && a.windows(2).any(|w| w == ["-f", "mjpeg"]));
  let l = visual_args("low", Path::new("/s.mp4"), 1, 2.0, 5.0, Path::new("/o.part")).unwrap();
  assert!(l.windows(2).any(|w| w == ["-t", "3.000"]) && l.windows(2).any(|w| w == ["-map", "0:a:1"]) && l.windows(2).any(|w| w == ["-crf", "28"]));
  let f = visual_args("full", Path::new("/s.mp4"), 0, 2.0, 5.0, Path::new("/o.part")).unwrap();
  assert!(f.windows(2).any(|w| w == ["-crf", "20"]));
  assert!(visual_args("gif", Path::new("/s"), 0, 0.0, 1.0, Path::new("/o")).is_err());
}

fn tmp(tag: &str) -> PathBuf {
  let d = std::env::temp_dir().join(format!("lc-keep-visual-{tag}-{}", std::process::id()));
  let _ = std::fs::remove_dir_all(&d);
  std::fs::create_dir_all(&d).unwrap();
  d
}

#[test]
fn makes_stills_and_clips_with_real_ffmpeg() {
  let Some(ff) = crate::convert::find() else { return };
  let dir = tmp("make");
  let src = dir.join("src.mp4");
  let ok = crate::paths::command(&ff)
    .args(["-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=25:duration=8", "-f", "lavfi", "-i", "sine=f=440:d=8", "-c:v", "libx264", "-c:a", "aac", "-shortest"])
    .arg(&src)
    .status()
    .map(|s| s.success())
    .unwrap_or(false);
  assert!(ok);
  let key = "ab".repeat(32);
  let shot = make_in(&dir, &ff, &src, "shot", 0, 3.0, 3.0, &key).unwrap();
  assert_eq!(shot.file, format!("{}.jpg", &key[..32]));
  assert!(!shot.reused && shot.bytes > 1000);
  assert!(make_in(&dir, &ff, &src, "shot", 0, 3.0, 3.0, &key).unwrap().reused, "same key = reuse");
  let low = make_in(&dir, &ff, &src, "low", 0, 2.0, 5.0, &"cd".repeat(32)).unwrap();
  assert!(low.file.ends_with(".mp4"));
  let desc = describe(&ff, &dir.join(&low.file)).unwrap();
  assert!(desc.contains("x480") && desc.contains("Audio: aac"), "{desc}");
  let full = make_in(&dir, &ff, &src, "full", 0, 2.0, 5.0, &"ef".repeat(32)).unwrap();
  assert!(describe(&ff, &dir.join(&full.file)).unwrap().contains("1280x720"));
  // No picture track: fails and leaves nothing behind.
  let snd = dir.join("snd.m4a");
  assert!(crate::paths::command(&ff).args(["-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=3", "-c:a", "aac"]).arg(&snd).status().unwrap().success());
  assert!(!has_video(&describe(&ff, &snd).unwrap()));
  assert!(make_in(&dir, &ff, &snd, "shot", 0, 1.0, 1.0, &"12".repeat(32)).is_err());
  assert!(!std::fs::read_dir(&dir).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().ends_with(".part")));
  assert!(make_in(&dir, &ff, &src, "shot", 0, 1.0, 1.0, "nothex").is_err());
  std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn edges_with_real_ffmpeg() {
  let Some(ff) = crate::convert::find() else { return };
  let dir = tmp("edges");
  let gen = |args: &[&str], out: &Path| {
    assert!(crate::paths::command(&ff).args(["-hide_banner", "-v", "error", "-y"]).args(args).arg(out).status().unwrap().success());
  };
  // Portrait: the long edge is the height.
  let tall = dir.join("tall.mp4");
  gen(&["-f", "lavfi", "-i", "testsrc=size=1080x1920:rate=25:duration=3", "-f", "lavfi", "-i", "sine=d=3", "-c:v", "libx264", "-c:a", "aac", "-shortest"], &tall);
  let s = make_in(&dir, &ff, &tall, "shot", 0, 1.0, 1.0, &"a1".repeat(32)).unwrap();
  assert!(describe(&ff, &dir.join(&s.file)).unwrap().contains("540x960"));
  // Asked past the picture's end (sound runs longer): the last frame.
  let short = dir.join("short.mp4");
  gen(&["-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=2", "-f", "lavfi", "-i", "sine=d=4", "-c:v", "libx264", "-c:a", "aac"], &short);
  assert!(make_in(&dir, &ff, &short, "shot", 0, 3.5, 3.5, &"b2".repeat(32)).unwrap().bytes > 500);
  // A damaged file under the plan's name is made again, not reused.
  let key = "c3".repeat(32);
  std::fs::write(dir.join(format!("{}.mp4", &key[..32])), b"not a video").unwrap();
  let again = make_in(&dir, &ff, &short, "low", 0, 0.5, 1.5, &key).unwrap();
  assert!(!again.reused && again.bytes > 1000);
  assert!(make_in(&dir, &ff, &short, "low", 0, 0.5, 1.5, &key).unwrap().reused);
  // A JPEG cut short after its header is surely bad: made again. One that can't be read is not knowable: left alone, the call fails.
  let jkey = "e5".repeat(32);
  let jpath = dir.join(format!("{}.jpg", &jkey[..32]));
  std::fs::write(&jpath, [0xFF, 0xD8, 0xFF, 0xE0]).unwrap();
  let remade = make_in(&dir, &ff, &short, "shot", 0, 1.0, 1.0, &jkey).unwrap();
  assert!(!remade.reused && remade.bytes > 500);
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    let ukey = "f6".repeat(32);
    let upath = dir.join(format!("{}.jpg", &ukey[..32]));
    std::fs::write(&upath, b"keep me").unwrap();
    std::fs::set_permissions(&upath, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(&upath).is_err() {
      assert!(make_in(&dir, &ff, &short, "shot", 0, 1.0, 1.0, &ukey).is_err(), "unreadable: not replaced");
      std::fs::set_permissions(&upath, std::fs::Permissions::from_mode(0o644)).unwrap();
      assert_eq!(std::fs::read(&upath).unwrap(), b"keep me");
    }
    std::fs::set_permissions(&upath, std::fs::Permissions::from_mode(0o644)).unwrap();
  }
  // Sound running 30 s past the picture: the minute-back window still finds the last frame.
  let long = dir.join("long.mp4");
  gen(&["-f", "lavfi", "-i", "testsrc=size=160x120:rate=25:duration=2", "-f", "lavfi", "-i", "sine=d=32", "-c:v", "libx264", "-c:a", "aac"], &long);
  assert!(make_in(&dir, &ff, &long, "shot", 0, 30.0, 30.0, &"a7".repeat(32)).unwrap().bytes > 300);
  // Cover art next to the real picture (and a 4:4:4 source the JPEG encoder takes only once converted): the still is the real one.
  let cover = dir.join("cover.png");
  gen(&["-f", "lavfi", "-i", "color=red:size=64x64", "-frames:v", "1"], &cover);
  let both = dir.join("both.mp4");
  let made = crate::paths::command(&ff)
    .args(["-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=2", "-i"])
    .arg(&cover)
    .args(["-map", "1", "-map", "0", "-c:v:0", "png", "-disposition:v:0", "attached_pic", "-c:v:1", "libx264", "-disposition:v:1", "0"])
    .arg(&both)
    .output()
    .unwrap();
  let desc = describe(&ff, &both).unwrap_or_default();
  if made.status.success() && has_video(&desc) {
    let b = make_in(&dir, &ff, &both, "shot", 0, 1.0, 1.0, &"d4".repeat(32)).unwrap();
    assert!(describe(&ff, &dir.join(&b.file)).unwrap().contains("320x240"));
  }
  std::fs::remove_dir_all(&dir).unwrap();
}
