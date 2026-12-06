// 云端转录服务商通用数据结构、HTTP 客户端配置、multipart 组包与请求分发（Groq / 百炼 / 自定义 OpenAI 兼容）。
use std::path::Path;
use std::time::Duration;

use tauri_plugin_http::reqwest;

#[derive(Clone, Copy)]
pub(crate) enum Provider {
  Groq,
  Bailian,
}

impl Provider {
  // macOS compresses each piece to AAC (~32–36kbps → ~14–16MB an hour);
  // Android compresses in Kotlin MediaCodec and uploads via `transcribe_prepared_pieces`.
  // Elsewhere pieces go up as plain wav (32KB/s). Groq's free tier takes 25MB
  // an upload (11 minutes of wav); Bailian takes 1GB, so an hour is plenty.
  pub(super) fn piece_secs(self) -> u64 {
    match self {
      Self::Groq if cfg!(target_os = "macos") => 60 * 60,
      Self::Groq => 11 * 60,
      Self::Bailian => 60 * 60,
    }
  }
}

// A provider's answer in one shape: its lines (seconds, punctuated text) and
// its words (seconds; spelling may lack punctuation, see subtitle::punctuate()).
#[derive(serde::Serialize, serde::Deserialize, Default)]
pub(crate) struct Resp {
  #[serde(default)]
  pub(crate) segments: Vec<Seg>,
  #[serde(default)]
  pub(crate) words: Vec<RawWord>,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct Seg {
  pub(crate) start: f64,
  pub(crate) end: f64,
  pub(crate) text: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct RawWord {
  pub(crate) word: String,
  pub(crate) start: f64,
  pub(crate) end: f64,
}

// multipart/form-data by hand (reqwest is built without its multipart feature).
pub(crate) fn form_body(boundary: &str, fields: &[(&str, &str)], (file, name, mime): (&[u8], &str, &str)) -> Vec<u8> {
  let mut body = Vec::with_capacity(file.len() + 2048);
  for (k, v) in fields {
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").as_bytes());
  }
  body.extend_from_slice(
    format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes(),
  );
  body.extend_from_slice(file);
  body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
  body
}

pub(super) fn build_http_client(base_url: Option<&str>) -> Result<reqwest::Client, String> {
  let is_loopback = base_url.is_some_and(|u| {
    let l = u.trim().to_ascii_lowercase();
    l.starts_with("http://127.0.0.1") || l.starts_with("http://localhost") || l.starts_with("http://[::1]")
  });
  let mut builder = reqwest::Client::builder()
    .connect_timeout(Duration::from_secs(15))
    // A 16MB upload on a slow line; generous, but not forever. (Bailian's
    // wait for its queue is polled, not held open, so this covers it too.)
    .timeout(Duration::from_secs(10 * 60));
  if is_loopback {
    builder = builder.no_proxy();
  }
  builder.build().map_err(|e| format!("cloud:network:{e}"))
}

pub(super) fn send_cloud_piece(
  client: &reqwest::Client,
  provider_kind: &str,
  api_key: &str,
  base_url: Option<&str>,
  model: Option<&str>,
  lang: &str,
  piece_path: &Path,
) -> Result<Resp, String> {
  let bytes = std::fs::read(piece_path).map_err(|e| format!("extract:{e}"))?;
  let path_str = piece_path.to_string_lossy();
  let (fname, mime) = if path_str.ends_with(".wav") {
    ("audio.wav", "audio/wav")
  } else if path_str.ends_with(".mp3") {
    ("audio.mp3", "audio/mpeg")
  } else {
    ("audio.m4a", "audio/mp4")
  };
  crate::cloud_pieces::until_cancelled(async {
    match provider_kind {
      "groq" => crate::groq::send(client, api_key, lang, (bytes, fname, mime)).await,
      "bailian" => crate::bailian::send(client, api_key, lang, (bytes, fname, mime)).await,
      "custom" => {
        let raw_url = base_url
          .filter(|s| !s.trim().is_empty())
          .ok_or_else(|| "cloud:missing-url".to_string())?
          .trim()
          .trim_end_matches('/');
        let url = if raw_url.ends_with("/transcriptions") {
          raw_url.to_string()
        } else {
          format!("{raw_url}/audio/transcriptions")
        };
        let mdl = model.filter(|s| !s.trim().is_empty()).unwrap_or("whisper-1");
        crate::groq::send_to(client, &url, mdl.trim(), api_key, lang, (bytes, fname, mime)).await
      }
      _ => Err("bad-engine".into()),
    }
  })
}
