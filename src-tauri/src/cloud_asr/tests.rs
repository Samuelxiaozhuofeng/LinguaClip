// 云端转录模块单元测试：标点对齐、静音切段、WAV 解析、预分片上传与断点续传计划。
use std::path::Path;

use crate::import::Word;

use super::audio::cut_points;
use super::subtitle::punctuate;
use super::*;

fn resp(segs: &[&str], words: &[(&str, f64, f64)]) -> Resp {
  Resp {
    segments: segs.iter().map(|t| Seg { start: 0.0, end: 1.0, text: t.to_string() }).collect(),
    words: words.iter().map(|&(w, s, e)| RawWord { word: w.into(), start: s, end: e }).collect(),
  }
}

fn texts(w: &[Word]) -> Vec<&str> {
  w.iter().map(|w| w.w.as_str()).collect()
}

#[test]
fn punctuation_comes_back_from_the_text() {
  let r = resp(
    &[" ¿Qué tal? Muy bien,", " gracias."],
    &[("Qué", 0.0, 0.2), ("tal", 0.2, 0.4), ("Muy", 0.5, 0.6), ("bien", 0.6, 0.8), ("gracias", 1.0, 1.4)],
  );
  let w = punctuate(&r, 10_000);
  assert_eq!(texts(&w), ["¿Qué", "tal?", "Muy", "bien,", "gracias."]);
  assert_eq!((w[0].from, w[4].to), (10_000, 11_400));
}

#[test]
fn contractions_and_split_entries_stay_one_word() {
  let r = resp(&[" I don't know."], &[("I", 0.0, 0.1), ("don", 0.1, 0.2), ("'t", 0.2, 0.3), ("know", 0.3, 0.6)]);
  assert_eq!(texts(&punctuate(&r, 0)), ["I", "don't", "know."]);
}

#[test]
fn cjk_entries_stay_separate_words() {
  let r = resp(
    &["今天天气很好。", "我们走吧！"],
    &[("今天", 0.0, 0.3), ("天气", 0.3, 0.6), ("很好", 0.6, 0.9), ("我们", 1.0, 1.2), ("走吧", 1.2, 1.5)],
  );
  let w = punctuate(&r, 0);
  assert_eq!(texts(&w), ["今天", "天气", "很好。", "我们", "走吧！"]);
  assert_eq!((w[4].from, w[4].to), (1200, 1500));
}

#[test]
fn unknown_word_is_kept_not_dropped() {
  let r = resp(&[" Hello world."], &[("Hello", 0.0, 0.5), ("zzz", 0.5, 0.6), ("world", 0.6, 1.0)]);
  assert_eq!(texts(&punctuate(&r, 0)), ["Hello", "zzz", "world."]);
}

#[test]
fn cuts_land_in_the_quiet_and_tails_merge() {
  // 25 "seconds" of loud noise (RATE samples each) with a silent 50ms at 10.2s.
  let total = 25 * RATE;
  let quiet_at = 10 * RATE + RATE / 5;
  let sample = |i: u64| if (quiet_at..quiet_at + RATE / 20).contains(&i) { 0 } else { 1000 };
  let cuts = cut_points(total, 10 * RATE, 3 * RATE, |from, len| (from..from + len).map(sample).collect());
  assert_eq!(cuts[0], 0);
  assert!(cuts[1].abs_diff(quiet_at + RATE / 40) < RATE / 20, "{cuts:?}");
  assert_eq!(*cuts.last().unwrap(), total);
  assert_eq!(cuts.len(), 4);
  // 21s with 10s pieces: the 1s tail joins the second piece.
  let cuts = cut_points(21 * RATE, 10 * RATE, 0, |_, _| Vec::new());
  assert_eq!(cuts, [0, 10 * RATE, 21 * RATE]);
  // Short audio: one piece.
  assert_eq!(cut_points(5 * RATE, 10 * RATE, 3 * RATE, |_, _| Vec::new()), [0, 5 * RATE]);
}

#[test]
fn wav_data_skips_extra_chunks() {
  let dir = std::env::temp_dir().join(format!("lc-wav-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  let video = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/speech.m4v");
  let wav = dir.join("s.wav");
  crate::import::extract_wav(&video, &wav, |_| {}).unwrap();
  let (at, n) = wav_data(&wav).unwrap();
  let len = std::fs::metadata(&wav).unwrap().len();
  assert_eq!(at + n * 2, len);
  assert!(n > RATE * 3, "{n} samples");
  let cuts = plan_cuts(&wav, 60 * 60).unwrap();
  assert_eq!(cuts.len(), 1);
  assert_eq!(cuts[0].from_sample, 0);
  assert_eq!(cuts[0].to_sample, n);
  assert_eq!(cuts[0].offset_ms, 0);
  std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn prepared_pieces_multipart_roundtrip() {
  use std::io::{Read as _, Write as _};
  use std::net::TcpListener;

  let listener = TcpListener::bind("127.0.0.1:0").unwrap();
  let addr = listener.local_addr().unwrap();
  let srv = std::thread::spawn(move || {
    let (mut stream, _) = listener.accept().unwrap();
    let mut buf = vec![0u8; 16 * 1024];
    let n = stream.read(&mut buf).unwrap();
    let req = String::from_utf8_lossy(&buf[..n]);
    assert!(req.starts_with("POST /v1/audio/transcriptions HTTP/1.1"), "{req}");
    assert!(req.contains("authorization: Bearer test-key") || req.contains("Authorization: Bearer test-key"));
    let body = r#"{"segments":[{"start":0.0,"end":1.5,"text":"Hello Android."}],"words":[{"word":"Hello","start":0.0,"end":0.6},{"word":"Android","start":0.7,"end":1.5}]}"#;
    let resp = format!(
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
      body.len(),
      body
    );
    stream.write_all(resp.as_bytes()).unwrap();
  });

  let dir = std::env::temp_dir().join(format!("lc-prep-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  let piece = dir.join("p0.m4a");
  std::fs::write(&piece, b"fake-m4a-payload").unwrap();
  let stem = dir.join("ep1");
  let (srt, words) = transcribe_prepared_pieces(
    "custom",
    "test-key",
    Some(&format!("http://{addr}/v1")),
    Some("whisper-1"),
    "en",
    &[PreparedPiece { path: piece.to_string_lossy().into_owned(), offset_ms: 1000 }],
    &stem,
  )
  .unwrap();
  srv.join().unwrap();
  assert!(srt.contains("Hello Android."), "{srt}");
  assert_eq!(words.len(), 2);
  assert_eq!((words[0].w.as_str(), words[0].from), ("Hello", 1000));
  assert_eq!((words[1].w.as_str(), words[1].to), ("Android.", 2500));
  std::fs::remove_dir_all(&dir).unwrap();
}

fn write_silent_wav(path: &Path, secs: u64) {
  let samples = secs * RATE;
  let data_bytes = (samples * 2) as u32;
  let mut buf = Vec::with_capacity(44 + data_bytes as usize);
  buf.extend_from_slice(b"RIFF");
  buf.extend_from_slice(&(36 + data_bytes).to_le_bytes());
  buf.extend_from_slice(b"WAVEfmt ");
  buf.extend_from_slice(&16u32.to_le_bytes());
  buf.extend_from_slice(&1u16.to_le_bytes());
  buf.extend_from_slice(&1u16.to_le_bytes());
  buf.extend_from_slice(&(RATE as u32).to_le_bytes());
  buf.extend_from_slice(&((RATE * 2) as u32).to_le_bytes());
  buf.extend_from_slice(&2u16.to_le_bytes());
  buf.extend_from_slice(&16u16.to_le_bytes());
  buf.extend_from_slice(b"data");
  buf.extend_from_slice(&data_bytes.to_le_bytes());
  buf.resize(44 + data_bytes as usize, 0);
  std::fs::write(path, buf).unwrap();
}

#[test]
fn resumable_plan_skips_done_switches_provider_invalidates_lang_and_collapses() {
  use std::io::{Read as _, Write as _};
  use std::net::TcpListener;
  use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
  };

  let dir = std::env::temp_dir().join(format!("lc-resume-{}", uuid::Uuid::new_v4()));
  let tmp_dir = dir.join("tmp");
  let own_dir = dir.join("own");
  std::fs::create_dir_all(&tmp_dir).unwrap();
  std::fs::create_dir_all(&own_dir).unwrap();
  let media = dir.join("ep.m4a");
  std::fs::write(&media, b"fake-media-bytes").unwrap();
  let wav = tmp_dir.join("job1.wav");
  // 130 seconds with 60s pieces => 2 pieces ([0..60s], [60s..130s] or 3 pieces).
  write_silent_wav(&wav, 130);

  let plan1 = plan_or_load("job1", &media, &wav, "zh", 60, &tmp_dir).unwrap();
  assert!(plan1.pieces.len() >= 2, "{:?}", plan1.pieces);
  assert!(plan1.done_indices.is_empty());

  // Mock HTTP server returning piece responses:
  // - Piece 0 ends mid-CJK sentence ("今天我们去")
  // - Piece 1 starts with continuation ("公园散步。") plus a 4x repeated loop line to verify repeat_fix collapse
  let req_count = Arc::new(AtomicUsize::new(0));
  let req_count_srv = req_count.clone();
  let listener = TcpListener::bind("127.0.0.1:0").unwrap();
  let addr = listener.local_addr().unwrap();
  let total_pieces = plan1.pieces.len();
  let srv = std::thread::spawn(move || {
    for i in 0..total_pieces {
      let (mut stream, _) = listener.accept().unwrap();
      let mut buf = vec![0u8; 16 * 1024];
      let _ = stream.read(&mut buf).unwrap();
      req_count_srv.fetch_add(1, Ordering::SeqCst);
      let body = if i == 0 {
        r#"{"segments":[{"start":0.0,"end":2.0,"text":"你好。"},{"start":57.0,"end":59.95,"text":"今天我们去"}],"words":[{"word":"你好","start":0.0,"end":2.0},{"word":"今天","start":57.0,"end":58.0},{"word":"我们","start":58.0,"end":59.0},{"word":"去","start":59.0,"end":59.95}]}"#
      } else if i == 1 {
        r#"{"segments":[{"start":0.05,"end":2.0,"text":"公园散步。"},{"start":3.0,"end":4.0,"text":"重复的句子。"},{"start":4.0,"end":5.0,"text":"重复的句子。"},{"start":5.0,"end":6.0,"text":"重复的句子。"},{"start":6.0,"end":7.0,"text":"重复的句子。"}],"words":[{"word":"公园","start":0.05,"end":1.0},{"word":"散步","start":1.0,"end":2.0},{"word":"重复的句子","start":3.0,"end":4.0},{"word":"重复的句子","start":4.0,"end":5.0},{"word":"重复的句子","start":5.0,"end":6.0},{"word":"重复的句子","start":6.0,"end":7.0}]}"#
      } else {
        r#"{"segments":[{"start":0.5,"end":1.5,"text":"结束了。"}],"words":[{"word":"结束","start":0.5,"end":1.0},{"word":"了","start":1.0,"end":1.5}]}"#
      };
      let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
      );
      stream.write_all(resp.as_bytes()).unwrap();
    }
  });

  let piece_file = tmp_dir.join("piece.m4a");
  std::fs::write(&piece_file, b"fake-aac").unwrap();
  let base = format!("http://{addr}/v1");

  // 1. Transcribe piece 0.
  let sent0 = transcribe_single_piece(
    "job1",
    &plan1.plan_id,
    0,
    &piece_file,
    plan1.pieces[0].offset_ms,
    "custom",
    "k1",
    Some(&base),
    Some("whisper-1"),
    "zh",
    &tmp_dir,
  )
  .unwrap();
  assert!(sent0);
  assert_eq!(req_count.load(Ordering::SeqCst), 1);

  // 2. Reload plan: same lang & wav -> reuses plan_id and reports piece 0 done.
  let plan_reloaded = plan_or_load("job1", &media, &wav, "zh", 60, &tmp_dir).unwrap();
  assert_eq!(plan_reloaded.plan_id, plan1.plan_id);
  assert_eq!(plan_reloaded.done_indices, vec![0]);

  // 3. Calling transcribe_single_piece for piece 0 again (even after switching provider to "groq") MUST skip without HTTP.
  let skipped0 = transcribe_single_piece(
    "job1",
    &plan_reloaded.plan_id,
    0,
    &piece_file,
    plan1.pieces[0].offset_ms,
    "groq",
    "other-key",
    None,
    None,
    "zh",
    &tmp_dir,
  )
  .unwrap();
  assert!(!skipped0);
  assert_eq!(req_count.load(Ordering::SeqCst), 1);

  // 4. Transcribe remaining pieces.
  for p in &plan_reloaded.pieces[1..] {
    let sent = transcribe_single_piece(
      "job1",
      &plan_reloaded.plan_id,
      p.index,
      &piece_file,
      p.offset_ms,
      "custom",
      "k2",
      Some(&base),
      Some("whisper-1"),
      "zh",
      &tmp_dir,
    )
    .unwrap();
    assert!(sent);
  }
  srv.join().unwrap();
  assert_eq!(req_count.load(Ordering::SeqCst), total_pieces);

  // 5. Finalize: CJK seam joined ("今天我们去公园散步。"), 4x repeated line collapsed to 1 copy, files atomically written.
  let (srt, words) = finalize_plan("job1", &tmp_dir, &own_dir).unwrap();
  assert!(srt.contains("今天我们去公园散步。"), "CJK seam not joined:\n{srt}");
  assert_eq!(srt.matches("重复的句子。").count(), 1, "repeat_fix collapse failed:\n{srt}");
  assert!(!words.is_empty());
  assert_eq!(std::fs::read_to_string(own_dir.join("job1.srt")).unwrap(), srt);
  assert!(own_dir.join("job1.words.json").is_file());

  // 6. Changing language invalidates plan and wipes old piece caches.
  let plan_en = plan_or_load("job1", &media, &wav, "en", 60, &tmp_dir).unwrap();
  assert_ne!(plan_en.plan_id, plan1.plan_id);
  assert!(plan_en.done_indices.is_empty());
  assert!(!tmp_dir.join("job1.piece.0.json").exists());

  std::fs::remove_dir_all(&dir).unwrap();
}
