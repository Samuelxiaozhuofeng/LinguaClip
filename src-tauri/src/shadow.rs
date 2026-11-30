// Blind-ASR transcription for three-step shadowing (B1.4): validates 16kHz PCM WAV payload
// and runs cloud (Groq / Bailian / custom OpenAI-compatible) or desktop local Whisper
// WITHOUT any prompt so missed words are genuinely surfaced.
use std::time::Duration;

use tauri_plugin_http::reqwest;

use crate::cloud_asr::Resp;
#[cfg(not(target_os = "android"))]
use crate::import::Word;

pub(crate) const MAX_WAV_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShadowWord {
  pub word: String,
  pub start: f64,
  pub end: f64,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShadowTranscript {
  pub text: String,
  pub words: Vec<ShadowWord>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ValidWavInfo {
  pub(crate) channels: u16,
  pub(crate) sample_rate: u32,
  pub(crate) bits_per_sample: u16,
  pub(crate) data_bytes: usize,
}

pub(crate) fn validate_wav_bytes(bytes: &[u8]) -> Result<ValidWavInfo, String> {
  if bytes.len() > MAX_WAV_BYTES {
    return Err("shadow:too_large".into());
  }
  if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
    return Err("shadow:bad_wav".into());
  }
  let mut pos = 12usize;
  let mut fmt: Option<(u16, u32, u16)> = None;
  let mut data_bytes: Option<usize> = None;

  while pos + 8 <= bytes.len() {
    let id = &bytes[pos..pos + 4];
    let size = u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]) as usize;
    let body_start = pos + 8;
    let body_end = body_start.checked_add(size).ok_or_else(|| "shadow:bad_wav".to_string())?;
    if body_end > bytes.len() {
      return Err("shadow:bad_wav".into());
    }
    if id == b"fmt " && size >= 16 {
      let audio_format = u16::from_le_bytes([bytes[body_start], bytes[body_start + 1]]);
      let channels = u16::from_le_bytes([bytes[body_start + 2], bytes[body_start + 3]]);
      let sample_rate = u32::from_le_bytes([
        bytes[body_start + 4],
        bytes[body_start + 5],
        bytes[body_start + 6],
        bytes[body_start + 7],
      ]);
      let bits_per_sample = u16::from_le_bytes([bytes[body_start + 14], bytes[body_start + 15]]);
      if audio_format != 1 || channels == 0 || sample_rate < 8000 || bits_per_sample < 8 {
        return Err("shadow:bad_wav".into());
      }
      fmt = Some((channels, sample_rate, bits_per_sample));
    } else if id == b"data" {
      data_bytes = Some(size);
    }
    let padded = size.saturating_add(size & 1);
    pos = body_start.saturating_add(padded);
  }

  let (channels, sample_rate, bits_per_sample) = fmt.ok_or_else(|| "shadow:bad_wav".to_string())?;
  let data_bytes = data_bytes.filter(|&n| n > 0).ok_or_else(|| "shadow:bad_wav".to_string())?;
  Ok(ValidWavInfo {
    channels,
    sample_rate,
    bits_per_sample,
    data_bytes,
  })
}

pub(crate) fn resolve_custom_asr_url(raw: &str) -> Result<String, String> {
  let trimmed = raw.trim().trim_end_matches('/');
  if trimmed.is_empty() {
    return Err("cloud:missing-url".into());
  }
  if trimmed.ends_with("/transcriptions") {
    Ok(trimmed.to_string())
  } else {
    Ok(format!("{trimmed}/audio/transcriptions"))
  }
}

pub(crate) fn transcript_from_cloud_resp(resp: &Resp) -> ShadowTranscript {
  let words: Vec<ShadowWord> = resp
    .words
    .iter()
    .filter_map(|w| {
      let word = w.word.trim();
      if word.is_empty() {
        return None;
      }
      let start = if w.start.is_finite() { w.start.max(0.0) } else { 0.0 };
      let end = if w.end.is_finite() { w.end.max(start) } else { start };
      Some(ShadowWord {
        word: word.to_string(),
        start,
        end,
      })
    })
    .collect();

  let seg_text = resp
    .segments
    .iter()
    .map(|s| s.text.trim())
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join(" ");

  let text = if !seg_text.is_empty() {
    seg_text
  } else {
    words.iter().map(|w| w.word.as_str()).collect::<Vec<_>>().join(" ")
  };
  ShadowTranscript { text, words }
}

#[cfg(not(target_os = "android"))]
pub(crate) fn transcript_from_local_words(words: &[Word]) -> ShadowTranscript {
  let mapped: Vec<ShadowWord> = words
    .iter()
    .filter_map(|w| {
      let word = w.w.trim();
      if word.is_empty() {
        return None;
      }
      let start = (w.from as f64) / 1000.0;
      let end = (w.to.max(w.from) as f64) / 1000.0;
      Some(ShadowWord {
        word: word.to_string(),
        start,
        end,
      })
    })
    .collect();
  let text = mapped.iter().map(|w| w.word.as_str()).collect::<Vec<_>>().join(" ");
  ShadowTranscript { text, words: mapped }
}

fn validate_lang(lang: &str) -> Result<String, String> {
  let t = lang.trim();
  if t.is_empty() {
    return Ok("auto".into());
  }
  if matches!(t, "en" | "es" | "ja" | "zh" | "fr" | "de" | "ko" | "no" | "auto") {
    Ok(t.to_string())
  } else {
    Err("bad-lang".into())
  }
}

fn build_http_client(base_url: Option<&str>) -> Result<reqwest::Client, String> {
  let is_loopback = base_url.is_some_and(|u| {
    let l = u.trim().to_ascii_lowercase();
    l.starts_with("http://127.0.0.1") || l.starts_with("http://localhost") || l.starts_with("http://[::1]")
  });
  let mut builder = reqwest::Client::builder()
    .connect_timeout(Duration::from_secs(15))
    .timeout(Duration::from_secs(45));
  if is_loopback {
    builder = builder.no_proxy();
  }
  builder.build().map_err(|e| format!("cloud:network:{e}"))
}

#[cfg(not(target_os = "android"))]
fn run_local_blind_whisper(
  wav_bytes: Vec<u8>,
  lang: String,
  model: Option<String>,
) -> Result<ShadowTranscript, String> {
  let primary = match model.as_deref().unwrap_or("standard") {
    "light" => crate::whisper_setup::Tier::Light,
    _ => crate::whisper_setup::Tier::Standard,
  };
  let fallback = match primary {
    crate::whisper_setup::Tier::Standard => crate::whisper_setup::Tier::Light,
    crate::whisper_setup::Tier::Light => crate::whisper_setup::Tier::Standard,
  };
  let (parts, tier) = crate::whisper_setup::find(primary, false)
    .map(|p| (p, primary))
    .or_else(|| crate::whisper_setup::find(fallback, false).map(|p| (p, fallback)))
    .ok_or_else(|| "shadow:whisper_missing".to_string())?;

  let tag = format!("lc-shadow-{}", uuid::Uuid::new_v4().simple());
  let tmp_dir = std::env::temp_dir();
  let wav_path = tmp_dir.join(format!("{tag}.wav"));
  let stem = tmp_dir.join(&tag);
  let json_path = stem.with_extension("json");
  let srt_path = stem.with_extension("srt");

  std::fs::write(&wav_path, &wav_bytes).map_err(|e| format!("transcribe:{e}"))?;
  let run_res = (|| {
    // Opportunistically reuse warm loopback whisper-server daemon when installed;
    // returns None silently when absent or on any daemon error and falls back to whisper-cli.
    if let Some(words) = crate::whisper_daemon::try_transcribe_wav(
      &parts.model,
      &wav_path,
      Some(lang.as_str()),
    ) {
      return Ok(transcript_from_local_words(&words));
    }
    // Blind ASR: no prompt, no VAD (short 2-5s shadowing utterances must not be dropped).
    let (_, clock) = crate::import::run_whisper(
      &mut |_| {},
      &parts.whisper,
      &parts.model,
      None,
      &[],
      tier.dtw(),
      &lang,
      &wav_path,
      &stem,
    )?;
    let (words, _) = crate::import::read_words(&json_path, Some(&clock))?;
    Ok(transcript_from_local_words(&words))
  })();

  let _ = std::fs::remove_file(&wav_path);
  let _ = std::fs::remove_file(&json_path);
  let _ = std::fs::remove_file(&srt_path);
  run_res
}

#[tauri::command]
pub async fn shadow_transcribe(
  wav_bytes: Vec<u8>,
  lang: String,
  engine: String,
  api_key: Option<String>,
  api_url: Option<String>,
  model: Option<String>,
) -> Result<ShadowTranscript, String> {
  let _info = validate_wav_bytes(&wav_bytes)?;
  let lang = validate_lang(&lang)?;

  match engine.trim() {
    "groq" => {
      let key = api_key.unwrap_or_default();
      let key = key.trim();
      if key.is_empty() {
        return Err("cloud:key".into());
      }
      let client = build_http_client(None)?;
      let resp = crate::groq::send(&client, key, &lang, (wav_bytes, "shadow.wav", "audio/wav")).await?;
      Ok(transcript_from_cloud_resp(&resp))
    }
    "bailian" => {
      let key = api_key.unwrap_or_default();
      let key = key.trim();
      if key.is_empty() {
        return Err("cloud:key".into());
      }
      let client = build_http_client(None)?;
      let resp = crate::bailian::send(&client, key, &lang, (wav_bytes, "shadow.wav", "audio/wav")).await?;
      Ok(transcript_from_cloud_resp(&resp))
    }
    "custom" => {
      let key = api_key.unwrap_or_default();
      let key = key.trim();
      if key.is_empty() {
        return Err("cloud:key".into());
      }
      let raw_url = api_url.as_deref().unwrap_or("");
      let url = resolve_custom_asr_url(raw_url)?;
      let mdl = model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("whisper-1");
      let client = build_http_client(Some(&url))?;
      let resp = crate::groq::send_to(&client, &url, mdl, key, &lang, (wav_bytes, "shadow.wav", "audio/wav")).await?;
      Ok(transcript_from_cloud_resp(&resp))
    }
    "local" => {
      #[cfg(target_os = "android")]
      {
        let _ = model;
        Err("shadow:local_unsupported".into())
      }
      #[cfg(not(target_os = "android"))]
      {
        tauri::async_runtime::spawn_blocking(move || run_local_blind_whisper(wav_bytes, lang, model))
          .await
          .map_err(|e| format!("transcribe:{e}"))?
      }
    }
    _ => Err("bad-engine".into()),
  }
}

#[cfg(test)]
mod tests {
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
}
