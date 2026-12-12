use super::*;
use crate::import::whisper::extract_with;
use std::cell::Cell;
use std::path::PathBuf;

fn mp4_box(ty: &[u8; 4], body: &[u8]) -> Vec<u8> {
  let mut b = ((body.len() + 8) as u32).to_be_bytes().to_vec();
  b.extend_from_slice(ty);
  b.extend_from_slice(body);
  b
}

fn mdia(handler: &[u8; 4], scale: u32, dur: u32) -> Vec<u8> {
  let mut mdhd = vec![0u8; 12];
  mdhd.extend_from_slice(&scale.to_be_bytes());
  mdhd.extend_from_slice(&dur.to_be_bytes());
  mdhd.extend_from_slice(&[0u8; 4]);
  let mut hdlr = vec![0u8; 8];
  hdlr.extend_from_slice(handler);
  hdlr.extend_from_slice(&[0u8; 13]);
  mp4_box(b"mdia", &[mp4_box(b"mdhd", &mdhd), mp4_box(b"hdlr", &hdlr)].concat())
}

fn trak(handler: &[u8; 4], scale: u32, dur: u32) -> Vec<u8> {
  mp4_box(b"trak", &mdia(handler, scale, dur))
}

// A sound track with an edit list: (segment ms on the movie clock, media_time, rate).
fn edited_trak(scale: u32, dur: u32, edits: &[(u32, i32, i16)]) -> Vec<u8> {
  let mut elst = vec![0u8; 4];
  elst.extend_from_slice(&(edits.len() as u32).to_be_bytes());
  for &(seg, media, rate) in edits {
    elst.extend_from_slice(&seg.to_be_bytes());
    elst.extend_from_slice(&media.to_be_bytes());
    elst.extend_from_slice(&rate.to_be_bytes());
    elst.extend_from_slice(&0i16.to_be_bytes());
  }
  let edts = mp4_box(b"edts", &mp4_box(b"elst", &elst));
  mp4_box(b"trak", &[edts, mdia(b"soun", scale, dur)].concat())
}

// An mp4 with these tracks, movie clock 1000/s, moov after mdat like some downloads.
fn mp4_with(dir: &Path, traks: &[Vec<u8>]) -> PathBuf {
  let mut mvhd = vec![0u8; 12];
  mvhd.extend_from_slice(&1000u32.to_be_bytes());
  mvhd.resize(100, 0);
  let moov = [vec![mp4_box(b"mvhd", &mvhd)], traks.to_vec()].concat().concat();
  let file = [mp4_box(b"ftyp", b"isom\0\0\0\0"), mp4_box(b"mdat", &[0u8; 64]), mp4_box(b"moov", &moov)].concat();
  let p = dir.join("v.mp4");
  std::fs::write(&p, file).unwrap();
  p
}

// Sound track `secs` long (video track a bit longer), with the timescale yt-dlp writes.
fn fake_mp4(dir: &Path, secs: u32) -> PathBuf {
  mp4_with(dir, &[trak(b"vide", 12288, (secs + 1) * 12288), trak(b"soun", 44100, secs * 44100)])
}

fn write_wav(p: &Path, secs: f64) {
  let bytes = (secs * 16000.0) as u32 * 2;
  let mut w = b"RIFF".to_vec();
  w.extend_from_slice(&(36 + bytes).to_le_bytes());
  w.extend_from_slice(b"WAVEfmt ");
  w.extend_from_slice(&16u32.to_le_bytes());
  w.extend_from_slice(&[1, 0, 1, 0]);
  w.extend_from_slice(&16000u32.to_le_bytes());
  w.extend_from_slice(&32000u32.to_le_bytes());
  w.extend_from_slice(&[2, 0, 16, 0]);
  w.extend_from_slice(b"data");
  w.extend_from_slice(&bytes.to_le_bytes());
  w.resize(w.len() + bytes as usize, 0);
  std::fs::write(p, w).unwrap();
}

fn tmp() -> PathBuf {
  let d = std::env::temp_dir().join(format!("lc-audiolen-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&d).unwrap();
  d
}

#[test]
fn reads_sound_track_length() {
  let d = tmp();
  let v = fake_mp4(&d, 1058);
  assert_eq!(audio_secs(&v), Some(1058.0));
  std::fs::write(d.join("x.mp3"), b"ID3\x03\0\0\0\0\0\0junk").unwrap();
  assert_eq!(audio_secs(&d.join("x.mp3")), None);
  let _ = std::fs::remove_dir_all(d);
}

// afconvert exits 0 with only the first 11.7 s: ffmpeg must redo it.
#[test]
fn short_native_audio_falls_back_to_ffmpeg() {
  let d = tmp();
  let (v, wav) = (fake_mp4(&d, 1058), d.join("a.wav"));
  let ffmpeg_ran = Cell::new(false);
  let res = extract_with(&v, &wav, || Ok(write_wav(&wav, 11.7)), || {
    ffmpeg_ran.set(true);
    Ok(write_wav(&wav, 1057.9))
  });
  let got = crate::cloud_asr::wav_data(&wav).map(|(_, n)| n as f64 / 16000.0);
  let _ = std::fs::remove_dir_all(d);
  assert!(res.is_ok(), "{res:?}");
  assert!(ffmpeg_ran.get(), "a cut-short wav must go to ffmpeg");
  assert!((got.unwrap() - 1057.9).abs() < 0.1);
}

#[test]
fn short_audio_from_both_is_an_error() {
  let d = tmp();
  let (v, wav) = (fake_mp4(&d, 1058), d.join("a.wav"));
  let res = extract_with(&v, &wav, || Ok(write_wav(&wav, 11.7)), || Ok(write_wav(&wav, 11.7)));
  let _ = std::fs::remove_dir_all(d);
  let err = res.expect_err("a cut-short wav must not be transcribed");
  assert!(err.starts_with("extract:"), "{err}");
}

#[test]
fn full_native_audio_skips_ffmpeg() {
  let d = tmp();
  let (v, wav) = (fake_mp4(&d, 1058), d.join("a.wav"));
  // Encoder priming: a fraction of a second short is still whole.
  let res = extract_with(&v, &wav, || Ok(write_wav(&wav, 1057.5)), || panic!("ffmpeg must not run"));
  let _ = std::fs::remove_dir_all(d);
  assert!(res.is_ok(), "{res:?}");
}

// A trimmed clip (QuickTime / iPhone trim, ffmpeg -ss -t -c copy) keeps the
// whole media; the edit list says only 6 s of it plays, and that is all any
// extractor gives back.
#[test]
fn trimmed_clip_is_not_cut_short() {
  let d = tmp();
  let v = mp4_with(&d, &[edited_trak(44100, 1058 * 44100, &[(6000, 44100 * 30, 1)])]);
  assert_eq!(audio_secs(&v), Some(6.0));
  let wav = d.join("a.wav");
  let res = extract_with(&v, &wav, || Ok(write_wav(&wav, 6.0)), || panic!("ffmpeg must not run"));
  let _ = std::fs::remove_dir_all(d);
  assert!(res.is_ok(), "{res:?}");
}

// yt-dlp's AAC priming edit (start 1024 samples in) still catches the 11.7 s cut.
#[test]
fn priming_edit_still_catches_cut() {
  let d = tmp();
  let v = mp4_with(&d, &[edited_trak(44100, 1058 * 44100, &[(1057_977, 1024, 1)])]);
  assert!((audio_secs(&v).unwrap() - 1057.977).abs() < 0.01);
  let wav = d.join("a.wav");
  let res = extract_with(&v, &wav, || Ok(write_wav(&wav, 11.7)), || Ok(write_wav(&wav, 11.7)));
  let _ = std::fs::remove_dir_all(d);
  assert!(res.is_err());
}

// Edits we do not follow (empty start, other playback rates) = no check at all.
#[test]
fn odd_edit_lists_are_not_checked() {
  let d = tmp();
  let v = mp4_with(&d, &[edited_trak(44100, 1058 * 44100, &[(6000, 0, 2)])]);
  assert_eq!(audio_secs(&v), None);
  let v = mp4_with(&d, &[edited_trak(44100, 1058 * 44100, &[(2000, -1, 1), (6000, 0, 1)])]);
  assert_eq!(audio_secs(&v), Some(6.0), "an empty edit (-1) is a gap, not audio");
  let _ = std::fs::remove_dir_all(d);
}

// Two sound tracks (a 20 s Opus first, the 6 s AAC default second): we cannot
// tell which one the extractor reads, so there is nothing to check against.
#[test]
fn several_sound_tracks_are_not_checked() {
  let d = tmp();
  let v = mp4_with(&d, &[trak(b"soun", 48000, 20 * 48000), trak(b"soun", 44100, 6 * 44100)]);
  assert_eq!(audio_secs(&v), None);
  let wav = d.join("a.wav");
  let res = extract_with(&v, &wav, || Ok(write_wav(&wav, 6.0)), || panic!("ffmpeg must not run"));
  let _ = std::fs::remove_dir_all(d);
  assert!(res.is_ok(), "{res:?}");
}

// A 64-bit box size near u64::MAX after the first box must not overflow.
#[test]
fn huge_box_size_does_not_panic() {
  let d = tmp();
  let mut file = mp4_box(b"ftyp", b"isom\0\0\0\0");
  file.extend_from_slice(&1u32.to_be_bytes());
  file.extend_from_slice(b"mdat");
  file.extend_from_slice(&(u64::MAX - 4).to_be_bytes());
  file.extend_from_slice(&[0u8; 32]);
  let p = d.join("v.mp4");
  std::fs::write(&p, file).unwrap();
  assert_eq!(audio_secs(&p), None);
  let _ = std::fs::remove_dir_all(d);
}

// Real-file check, run by hand (the wav goes to a temp folder, removed after):
// LC_EXTRACT_VIDEO=/copy/of/video.mp4 cargo test real_video_extracts_whole -- --ignored --nocapture
#[test]
#[ignore]
fn real_video_extracts_whole() {
  let v = PathBuf::from(std::env::var("LC_EXTRACT_VIDEO").expect("LC_EXTRACT_VIDEO"));
  let d = tmp();
  let wav = d.join("check.wav");
  let res = crate::import::extract_wav(&v, &wav, |_| {});
  let got = crate::cloud_asr::wav_data(&wav).map(|(_, n)| n as f64 / 16000.0);
  let _ = std::fs::remove_dir_all(&d);
  res.unwrap();
  println!("video sound track {:?}s, extracted wav {:.3}s", audio_secs(&v), got.unwrap());
  // What the native reader alone gives, and whether the check catches it.
  let d = tmp();
  let wav = d.join("native.wav");
  let native = super::super::whisper::native_extract(v.to_str().unwrap(), wav.to_str().unwrap());
  let native_secs = crate::cloud_asr::wav_data(&wav).map(|(_, n)| n as f64 / 16000.0).ok();
  let checked = native.and_then(|()| check_complete(&v, &wav));
  let _ = std::fs::remove_dir_all(&d);
  println!("native reader alone {native_secs:?}s -> check: {checked:?}");
}
