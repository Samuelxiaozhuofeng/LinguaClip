// Unit tests for src-tauri/src/shadow.rs (WAV validation, cloud parsing, cancellation, daemon roundtrip).
use super::*;
use crate::cloud_asr::{RawWord, Seg};

fn make_pcm_wav(sample_rate: u32, channels: u16, bits: u16, pcm: &[u8], extra_chunk: Option<(&[u8; 4], &[u8])>) -> Vec<u8> {
  let mut chunks = Vec::new();
  chunks.extend_from_slice(b"fmt ");
  chunks.extend_from_slice(&16u32.to_le_bytes());
  chunks.extend_from_slice(&1u16.to_le_bytes()); // PCM
  chunks.extend_from_slice(&channels.to_le_bytes());
  chunks.extend_from_slice(&sample_rate.to_le_bytes());
  let block_align = channels * (bits / 8);
  let byte_rate = sample_rate * (block_align as u32);
  chunks.extend_from_slice(&byte_rate.to_le_bytes());
  chunks.extend_from_slice(&block_align.to_le_bytes());
  chunks.extend_from_slice(&bits.to_le_bytes());
  if let Some((tag, body)) = extra_chunk {
    chunks.extend_from_slice(tag);
    chunks.extend_from_slice(&(body.len() as u32).to_le_bytes());
    chunks.extend_from_slice(body);
    if body.len() % 2 == 1 {
      chunks.push(0);
    }
  }
  chunks.extend_from_slice(b"data");
  chunks.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
  chunks.extend_from_slice(pcm);

  let mut wav = Vec::with_capacity(12 + chunks.len());
  wav.extend_from_slice(b"RIFF");
  wav.extend_from_slice(&((4 + chunks.len()) as u32).to_le_bytes());
  wav.extend_from_slice(b"WAVE");
  wav.extend_from_slice(&chunks);
  wav
}

#[test]
fn shadow_validate_valid_16k_wav() {
  let wav = make_pcm_wav(16_000, 1, 16, &[0u8; 3200], None);
  let info = validate_wav_bytes(&wav).expect("valid 16kHz PCM WAV should pass");
  assert_eq!(info.sample_rate, 16_000);
  assert_eq!(info.channels, 1);
  assert_eq!(info.bits_per_sample, 16);
  assert_eq!(info.data_bytes, 3200);
}

#[test]
fn shadow_validate_wav_with_extra_chunk() {
  let wav = make_pcm_wav(16_000, 1, 16, &[1u8; 640], Some((b"FLLR", b"pad")));
  let info = validate_wav_bytes(&wav).expect("WAV with extra FLLR chunk should pass");
  assert_eq!(info.data_bytes, 640);
}

#[test]
fn shadow_rejects_bad_and_oversized_wav() {
  assert_eq!(validate_wav_bytes(&[]), Err("shadow:bad_wav".into()));
  assert_eq!(validate_wav_bytes(&[0u8; 100]), Err("shadow:bad_wav".into()));
  let empty_data = make_pcm_wav(16_000, 1, 16, &[], None);
  assert_eq!(validate_wav_bytes(&empty_data), Err("shadow:bad_wav".into()));
  let too_big = vec![0u8; MAX_WAV_BYTES + 1];
  assert_eq!(validate_wav_bytes(&too_big), Err("shadow:too_large".into()));
}

#[test]
fn shadow_parses_cloud_blind_asr_payload() {
  let resp = Resp {
    segments: vec![
      Seg { start: 0.0, end: 1.2, text: " Hello world ".into() },
      Seg { start: 1.3, end: 2.0, text: "   ".into() },
    ],
    words: vec![
      RawWord { word: " Hello ".into(), start: 0.1, end: 0.5 },
      RawWord { word: "   ".into(), start: 0.5, end: 0.6 },
      RawWord { word: "world".into(), start: 0.7, end: 0.6 },
    ],
  };
  let out = transcript_from_cloud_resp(&resp);
  assert_eq!(out.text, "Hello world");
  assert_eq!(out.words.len(), 2);
  assert_eq!(out.words[0], ShadowWord { word: "Hello".into(), start: 0.1, end: 0.5 });
  assert_eq!(out.words[1], ShadowWord { word: "world".into(), start: 0.7, end: 0.7 });
}

#[test]
fn shadow_resolves_custom_asr_url() {
  assert_eq!(
    resolve_custom_asr_url("https://api.example.com/v1/"),
    Ok("https://api.example.com/v1/audio/transcriptions".into())
  );
  assert_eq!(
    resolve_custom_asr_url("https://api.example.com/v1/audio/transcriptions"),
    Ok("https://api.example.com/v1/audio/transcriptions".into())
  );
  assert_eq!(resolve_custom_asr_url("   "), Err("cloud:missing-url".into()));
}

#[cfg(not(target_os = "android"))]
#[test]
fn shadow_maps_local_whisper_words() {
  let words = vec![
    Word { w: "hello".into(), from: 100, to: 450 },
    Word { w: "there".into(), from: 500, to: 900 },
  ];
  let out = transcript_from_local_words(&words);
  assert_eq!(out.text, "hello there");
  assert_eq!(out.words.len(), 2);
  assert!((out.words[0].start - 0.1).abs() < 1e-6);
  assert!((out.words[0].end - 0.45).abs() < 1e-6);
  assert_eq!(out.words[1].word, "there");
}

#[cfg(not(target_os = "android"))]
#[test]
fn shadow_daemon_unavailable_and_verbose_json_parsing() {
  use std::path::Path;
  // (a) Missing binary / model / wav returns None cleanly without panicking (transparent fallback)
  assert!(crate::whisper_daemon::try_transcribe_wav(Path::new("/nonexistent/model.bin"), Path::new("/nonexistent/clip.wav"), Some("en")).is_none());

  // (b) Realistic whisper-server verbose_json with per-segment words[] + special token filtering
  let nested = r#"{"task":"transcribe","language":"english","duration":1.8,"text":" Hello world.",
    "segments":[{"id":0,"start":0.0,"end":1.8,"text":" Hello world.",
      "words":[{"word":" [_BEG_]","start":0.0,"end":0.0},{"word":" Hello","start":0.12,"end":0.56},{"word":" world.","start":0.62,"end":1.15}]}]}"#;
  let words = crate::whisper_daemon::parse_inference_json_for_test(nested).expect("nested segment words");
  let tr = transcript_from_local_words(&words);
  assert_eq!(tr.text, "Hello world.");
  assert_eq!(tr.words.len(), 2);
  assert!((tr.words[0].start - 0.12).abs() < 1e-6 && (tr.words[0].end - 0.56).abs() < 1e-6);
  assert!((tr.words[1].start - 0.62).abs() < 1e-6 && (tr.words[1].end - 1.15).abs() < 1e-6);

  // (c) Segment-only fallback when words[] is omitted + error / malformed rejection
  let seg_only = r#"{"text":"Good morning","segments":[{"start":1.0,"end":2.0,"text":"Good morning"}]}"#;
  let seg_words = crate::whisper_daemon::parse_inference_json_for_test(seg_only).expect("segment fallback");
  assert_eq!(seg_words.len(), 2);
  assert_eq!((seg_words[0].w.as_str(), seg_words[0].from, seg_words[0].to), ("Good", 1000, 1500));
  assert_eq!((seg_words[1].w.as_str(), seg_words[1].from, seg_words[1].to), ("morning", 1500, 2000));
  assert_eq!(crate::whisper_daemon::parse_inference_json_for_test(r#"{"text":"","segments":[]}"#).unwrap().len(), 0);
  assert!(crate::whisper_daemon::parse_inference_json_for_test(r#"{"error":"busy"}"#).is_none());
  assert!(crate::whisper_daemon::parse_inference_json_for_test(r#"{"status":"ok"}"#).is_none());
  assert!(crate::whisper_daemon::parse_inference_json_for_test("not-json").is_none());
}

#[cfg(not(target_os = "android"))]
#[test]
fn shadow_daemon_loopback_inference_http_roundtrip() {
  use std::io::{Read, Write};
  let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
  let port = listener.local_addr().unwrap().port();
  let srv = std::thread::spawn(move || {
    let (mut stream, _) = listener.accept().unwrap();
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buf = vec![0u8; 8192];
    let n = stream.read(&mut buf).unwrap_or(0);
    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
    let body = r#"{"text":"hi there","words":[{"word":"hi","start":0.1,"end":0.3},{"word":"there","start":0.4,"end":0.8}]}"#;
    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
    let _ = stream.write_all(resp.as_bytes());
    req
  });
  let words = crate::whisper_daemon::post_inference_for_test(&format!("http://127.0.0.1:{port}"), b"RIFFdemo", Some("en")).expect("loopback inference");
  let raw_req = srv.join().unwrap();
  assert!(raw_req.starts_with("POST /inference HTTP/"));
  assert!(raw_req.contains("name=\"response_format\"\r\n\r\nverbose_json"));
  assert!(raw_req.contains("name=\"language\"\r\n\r\nen"));
  let tr = transcript_from_local_words(&words);
  assert_eq!(tr.text, "hi there");
  assert_eq!(tr.words.len(), 2);
}

#[test]
fn shadow_cancel_aborts_inflight_cloud_http_request() {
  let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
  let port = listener.local_addr().unwrap().port();
  let srv = std::thread::spawn(move || {
    if let Ok((_stream, _)) = listener.accept() {
      std::thread::sleep(Duration::from_secs(3));
    }
  });
  let wav = make_pcm_wav(16_000, 1, 16, &[0u8; 3200], None);
  let job_id = format!("cloud-cancel-{}", uuid::Uuid::new_v4().simple());
  let cancel_id = job_id.clone();
  let rt = tokio::runtime::Runtime::new().unwrap();
  let started = std::time::Instant::now();
  let res = rt.block_on(async move {
    let canceler = tokio::spawn(async move {
      tokio::time::sleep(Duration::from_millis(120)).await;
      crate::speak_asr::shadow_cancel(cancel_id);
    });
    let out = shadow_transcribe(
      wav,
      "en".into(),
      "custom".into(),
      Some("sk-test-key".into()),
      Some(format!("http://127.0.0.1:{port}/v1")),
      Some("whisper-1".into()),
      None,
      None,
      Some(job_id),
    )
    .await;
    let _ = canceler.await;
    out
  });
  assert_eq!(res, Err("cancelled".into()));
  assert!(started.elapsed() < Duration::from_secs(2), "cloud cancel must abort HTTP request promptly");
  let _ = srv.join();
}
