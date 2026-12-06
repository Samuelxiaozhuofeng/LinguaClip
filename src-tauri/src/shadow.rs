// Blind-ASR transcription for shadowing (B1.4) & speak-drill: validates 16kHz PCM WAV payload
// and runs cloud (Groq / Bailian / custom OpenAI-compatible) or desktop local Whisper
// WITHOUT any prompt so missed words are genuinely surfaced. Supports real cancellation & GPU passthrough.
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tauri_plugin_http::reqwest;

use crate::cloud_asr::Resp;
#[cfg(not(target_os = "android"))]
use crate::import::Word;
use crate::speak_asr::{shadow_jobs, JobCancel};

pub(crate) const MAX_WAV_BYTES: usize = 4 * 1024 * 1024;

#[cfg(not(target_os = "android"))]
static LOCAL_ASR_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

#[cfg(not(target_os = "android"))]
fn local_asr_lock() -> &'static tokio::sync::Mutex<()> {
  LOCAL_ASR_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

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

// Han, kana and CJK / full-width punctuation: written without spaces between
// words. Hangul is left out on purpose: Korean puts spaces between words, and
// read_words already merges a Korean word's sub-word tokens into one Word.
fn is_cjk_char(c: char) -> bool {
  matches!(
    c,
    '\u{3001}'..='\u{30FF}'
      | '\u{31F0}'..='\u{31FF}'
      | '\u{3400}'..='\u{4DBF}'
      | '\u{4E00}'..='\u{9FFF}'
      | '\u{F900}'..='\u{FAFF}'
      | '\u{FF01}'..='\u{FF9F}'
  )
}

pub(crate) fn join_transcript_parts<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
  let mut out = String::new();
  for raw in parts {
    let part = raw.trim();
    if part.is_empty() {
      continue;
    }
    if let (Some(prev), Some(next)) = (out.chars().last(), part.chars().next()) {
      if !is_cjk_char(prev) && !is_cjk_char(next) {
        out.push(' ');
      }
    }
    out.push_str(part);
  }
  out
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

  let seg_text = join_transcript_parts(resp.segments.iter().map(|s| s.text.as_str()));

  let text = if !seg_text.is_empty() {
    seg_text
  } else {
    join_transcript_parts(words.iter().map(|w| w.word.as_str()))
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
  let text = join_transcript_parts(mapped.iter().map(|w| w.word.as_str()));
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

async fn run_with_cancel<T>(
  token: &JobCancel,
  fut: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
  if token.is_cancelled() {
    return Err("cancelled".into());
  }
  tokio::select! {
    biased;
    _ = token.wait_cancelled() => Err("cancelled".into()),
    res = fut => res,
  }
}

#[cfg(not(target_os = "android"))]
fn run_local_blind_whisper(
  wav_bytes: Vec<u8>,
  lang: String,
  model: Option<String>,
  gpu: bool,
  token: Arc<JobCancel>,
) -> Result<ShadowTranscript, String> {
  if token.is_cancelled() {
    return Err("cancelled".into());
  }
  let parts = crate::speak_asr::find_blind_local(model.as_deref(), gpu)
    .ok_or_else(|| "shadow:whisper_missing".to_string())?;

  let tag = format!("lc-shadow-{}", uuid::Uuid::new_v4().simple());
  let tmp_dir = std::env::temp_dir();
  let wav_path = tmp_dir.join(format!("{tag}.wav"));
  let stem = tmp_dir.join(&tag);
  let json_path = stem.with_extension("json");
  let srt_path = stem.with_extension("srt");

  std::fs::write(&wav_path, &wav_bytes).map_err(|e| format!("transcribe:{e}"))?;
  let run_res = (|| {
    // Reuse warm loopback whisper-server daemon when installed (lazy start, 5-min idle stop).
    match crate::whisper_daemon::try_transcribe_wav_cancellable(
      &parts.model,
      &wav_path,
      Some(lang.as_str()),
      gpu,
      Some(&token),
    ) {
      crate::whisper_daemon::DaemonOutcome::Words(words) => {
        return Ok(transcript_from_local_words(&words));
      }
      crate::whisper_daemon::DaemonOutcome::Cancelled => {
        return Err("cancelled".into());
      }
      crate::whisper_daemon::DaemonOutcome::Unavailable => {}
    }
    if token.is_cancelled() {
      return Err("cancelled".into());
    }
    let whisper = parts.whisper.as_deref().ok_or_else(|| "shadow:whisper_missing".to_string())?;
    // Blind ASR: no prompt, no VAD (short utterances must not be dropped).
    let cli_res = crate::import::run_whisper_cancellable(
      &mut |_| {},
      whisper,
      &parts.model,
      None,
      &[],
      parts.kind.dtw(),
      &lang,
      &wav_path,
      &stem,
      Some(&token),
    );
    let (_, clock) = match (cli_res, parts.fallback.as_deref()) {
      (Ok(ok), _) => ok,
      (Err(e), _) if e == "cancelled" || token.is_cancelled() => return Err("cancelled".into()),
      (Err(_), Some(cpu_bin)) => crate::import::run_whisper_cancellable(
        &mut |_| {},
        cpu_bin,
        &parts.model,
        None,
        &[],
        parts.kind.dtw(),
        &lang,
        &wav_path,
        &stem,
        Some(&token),
      )?,
      (Err(e), None) => return Err(e),
    };
    let (words, _) = crate::import::read_words(&json_path, Some(&clock))?;
    Ok(transcript_from_local_words(&words))
  })();

  let _ = std::fs::remove_file(&wav_path);
  let _ = std::fs::remove_file(&json_path);
  let _ = std::fs::remove_file(&srt_path);
  run_res
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn shadow_transcribe(
  wav_bytes: Vec<u8>,
  lang: String,
  engine: String,
  api_key: Option<String>,
  api_url: Option<String>,
  model: Option<String>,
  gpu: Option<bool>,
  gpu_name: Option<String>,
  job_id: Option<String>,
) -> Result<ShadowTranscript, String> {
  let _info = validate_wav_bytes(&wav_bytes)?;
  let lang = validate_lang(&lang)?;
  let id = job_id
    .as_deref()
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .map(str::to_string)
    .unwrap_or_else(|| format!("shadow-{}", uuid::Uuid::new_v4().simple()));
  let guard = shadow_jobs().register(id);
  let token = guard.token.clone();

  match engine.trim() {
    "groq" => {
      let key = api_key.unwrap_or_default();
      let key = key.trim();
      if key.is_empty() {
        return Err("cloud:key".into());
      }
      let client = build_http_client(None)?;
      let resp = run_with_cancel(&token, crate::groq::send(&client, key, &lang, (wav_bytes, "shadow.wav", "audio/wav"))).await?;
      Ok(transcript_from_cloud_resp(&resp))
    }
    "bailian" => {
      let key = api_key.unwrap_or_default();
      let key = key.trim();
      if key.is_empty() {
        return Err("cloud:key".into());
      }
      let client = build_http_client(None)?;
      let resp = run_with_cancel(&token, crate::bailian::send(&client, key, &lang, (wav_bytes, "shadow.wav", "audio/wav"))).await?;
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
      let resp = run_with_cancel(
        &token,
        crate::groq::send_to(&client, &url, mdl, key, &lang, (wav_bytes, "shadow.wav", "audio/wav")),
      )
      .await?;
      Ok(transcript_from_cloud_resp(&resp))
    }
    "local" => {
      #[cfg(target_os = "android")]
      {
        let _ = (model, gpu, gpu_name);
        Err("shadow:local_unsupported".into())
      }
      #[cfg(not(target_os = "android"))]
      {
        let use_gpu = gpu.unwrap_or(false);
        // Serialize local ASR so at most 1 whisper execution runs on CPU/GPU at once.
        let _local_turn = tokio::select! {
          biased;
          _ = token.wait_cancelled() => return Err("cancelled".into()),
          lock_guard = local_asr_lock().lock() => lock_guard,
        };
        if token.is_cancelled() {
          return Err("cancelled".into());
        }
        if use_gpu {
          crate::gpus::set_choice(gpu_name);
        }
        tauri::async_runtime::spawn_blocking(move || run_local_blind_whisper(wav_bytes, lang, model, use_gpu, token))
          .await
          .map_err(|e| format!("transcribe:{e}"))?
      }
    }
    _ => Err("bad-engine".into()),
  }
}

#[cfg(test)]
#[path = "shadow_tests.rs"]
mod tests;

#[cfg(test)]
mod cjk_join_tests {
  use super::*;
  use crate::cloud_asr::{RawWord, Seg};

  #[cfg(not(target_os = "android"))]
  fn mk_words(items: &[&str]) -> Vec<Word> {
    items.iter().enumerate().map(|(i, w)| Word { w: (*w).into(), from: (i as u32) * 200, to: (i as u32) * 200 + 180 }).collect()
  }

  fn mk_raw_words(items: &[&str]) -> Vec<RawWord> {
    items.iter().enumerate().map(|(i, w)| RawWord { word: (*w).into(), start: (i as f64) * 0.3, end: (i as f64) * 0.3 + 0.25 }).collect()
  }

  #[cfg(not(target_os = "android"))]
  #[test]
  fn local_words_join_chinese_without_spaces() {
    assert_eq!(transcript_from_local_words(&mk_words(&["我", "今", "天", "很", "开", "心"])).text, "我今天很开心");
    assert_eq!(transcript_from_local_words(&mk_words(&["今天", "，", "天气", "真好", "。"])).text, "今天，天气真好。");
  }

  #[cfg(not(target_os = "android"))]
  #[test]
  fn local_words_join_japanese_without_spaces() {
    assert_eq!(transcript_from_local_words(&mk_words(&["今日", "は", "いい", "天気", "です", "。"])).text, "今日はいい天気です。");
    assert_eq!(transcript_from_local_words(&mk_words(&["コーヒー", "を", "飲み", "ます"])).text, "コーヒーを飲みます");
  }

  // Korean is written with spaces between words: read_words already merges a
  // word's sub-word tokens, so separate words (local or cloud) keep their space.
  #[test]
  fn korean_words_and_segments_keep_spaces() {
    let seg_resp = Resp {
      segments: vec![
        Seg { start: 0.0, end: 1.0, text: "저는 학교에".into() },
        Seg { start: 1.0, end: 2.0, text: "갑니다".into() },
      ],
      words: vec![],
    };
    assert_eq!(transcript_from_cloud_resp(&seg_resp).text, "저는 학교에 갑니다");
    let word_only_ko = Resp { segments: vec![], words: mk_raw_words(&["저는", "학생입니다"]) };
    assert_eq!(transcript_from_cloud_resp(&word_only_ko).text, "저는 학생입니다");
  }

  #[cfg(not(target_os = "android"))]
  #[test]
  fn local_words_korean_keep_spaces() {
    assert_eq!(transcript_from_local_words(&mk_words(&["저는", "학생입니다"])).text, "저는 학생입니다");
  }

  #[cfg(not(target_os = "android"))]
  #[test]
  fn local_words_join_english_and_mixed_cjk_latin() {
    assert_eq!(transcript_from_local_words(&mk_words(&["Hello", "world.", "Nice", "to", "meet", "you."])).text, "Hello world. Nice to meet you.");
    assert_eq!(transcript_from_local_words(&mk_words(&["我", "用", "iPhone", "看", "YouTube", "video", "。"])).text, "我用iPhone看YouTube video。");
    assert_eq!(transcript_from_local_words(&mk_words(&["我喜欢", "Rust", "和", "TypeScript", "语言"])).text, "我喜欢Rust和TypeScript语言");
  }

  #[test]
  fn cloud_resp_joins_cjk_segments_and_words_without_spaces() {
    let seg_resp = Resp {
      segments: vec![
        Seg { start: 0.0, end: 1.0, text: "今天天气".into() },
        Seg { start: 1.0, end: 2.0, text: "真好".into() },
      ],
      words: vec![],
    };
    assert_eq!(transcript_from_cloud_resp(&seg_resp).text, "今天天气真好");

    let word_only_ja = Resp { segments: vec![], words: mk_raw_words(&["今日", "は", "晴れ"]) };
    assert_eq!(transcript_from_cloud_resp(&word_only_ja).text, "今日は晴れ");

    let word_only_mixed = Resp { segments: vec![], words: mk_raw_words(&["学", "English", "now"]) };
    assert_eq!(transcript_from_cloud_resp(&word_only_mixed).text, "学English now");
  }
}
