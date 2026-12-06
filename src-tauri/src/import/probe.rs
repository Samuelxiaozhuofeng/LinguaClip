// Video site URL validation, yt-dlp quality size probing, and format selection helpers.

use crate::paths::command;

use super::download::yt_login_dir;
use super::process::{augmented_path, tail_chars};

pub(super) fn is_url(source: &str) -> bool {
  let lower = source.trim().to_ascii_lowercase();
  lower.starts_with("https://") || lower.starts_with("http://")
}

fn extract_http_host(source: &str) -> Option<String> {
  let t = source.trim();
  let rest = if t.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("https://")) {
    &t[8..]
  } else if t.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("http://")) {
    &t[7..]
  } else {
    return None;
  };
  let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
  if authority.is_empty()
    || authority.contains('\\')
    || authority.contains('@')
    || authority.chars().any(|c| c.is_whitespace() || c.is_control())
  {
    return None;
  }
  let (host_raw, port_opt) = match authority.rsplit_once(':') {
    Some((h, p)) if !h.contains('[') => (h, Some(p)),
    _ => (authority, None),
  };
  if let Some(p) = port_opt {
    if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
      return None;
    }
  }
  let lower = host_raw.to_ascii_lowercase();
  let host = lower.strip_prefix("www.").unwrap_or(&lower);
  if host.is_empty() { None } else { Some(host.to_string()) }
}

fn matches_domain(host: &str, domain: &str) -> bool {
  host == domain || host.ends_with(&format!(".{domain}"))
}

pub(super) fn is_youtube_url(source: &str) -> bool {
  let Some(host) = extract_http_host(source) else { return false };
  matches_domain(&host, "youtube.com") || host == "youtu.be"
}

pub(crate) fn is_supported_video_url(source: &str) -> bool {
  let Some(host) = extract_http_host(source) else { return false };
  matches_domain(&host, "youtube.com")
    || host == "youtu.be"
    || matches_domain(&host, "bilibili.com")
    || host == "b23.tv"
    || matches_domain(&host, "ted.com")
    || matches_domain(&host, "vimeo.com")
}

pub(super) fn is_video_site_import(source: &str, name: Option<&str>) -> bool {
  name.is_none() && is_url(source) && is_supported_video_url(source)
}

pub(super) fn download_format_selector(quality: u32, is_yt: bool) -> String {
  if is_yt {
    format!("bv*[height<={quality}][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<={quality}][vcodec^=avc1]")
  } else {
    format!(
      "bv*[height<={quality}][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<={quality}][vcodec^=avc1]/bv*[height<={quality}][ext=mp4]+ba[ext=m4a]/b[height<={quality}][ext=mp4]/bv*[height<={quality}]+ba/b[height<={quality}]"
    )
  }
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct QualitySizes {
  #[serde(rename = "1080")]
  pub(super) h1080: Option<u64>,
  #[serde(rename = "720")]
  pub(super) h720: Option<u64>,
  #[serde(rename = "480")]
  pub(super) h480: Option<u64>,
}

fn json_u64(v: &serde_json::Value) -> Option<u64> {
  v.as_u64()
    .or_else(|| v.as_i64().and_then(|n| u64::try_from(n).ok()))
    .or_else(|| {
      v.as_f64().and_then(|n| {
        if n.is_finite() && n > 0.0 {
          Some(n.round() as u64)
        } else {
          None
        }
      })
    })
}

fn format_height(fmt: &serde_json::Value) -> Option<u32> {
  fmt.get("height").and_then(json_u64).and_then(|n| u32::try_from(n).ok())
}

fn format_bytes(fmt: &serde_json::Value) -> Option<u64> {
  fmt
    .get("filesize")
    .and_then(json_u64)
    .or_else(|| fmt.get("filesize_approx").and_then(json_u64))
    .filter(|&n| n > 0)
}

fn is_h264(fmt: &serde_json::Value) -> bool {
  let c = fmt
    .get("vcodec")
    .and_then(|v| v.as_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  c.contains("avc1") || c.contains("h264")
}

fn is_m4a_audio(fmt: &serde_json::Value) -> bool {
  let vcodec = fmt.get("vcodec").and_then(|v| v.as_str()).unwrap_or("none");
  if vcodec != "none" && !vcodec.is_empty() {
    return false;
  }
  let ext = fmt.get("ext").and_then(|v| v.as_str()).unwrap_or("");
  let acodec = fmt
    .get("acodec")
    .and_then(|v| v.as_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  ext.eq_ignore_ascii_case("m4a") || acodec.starts_with("mp4a")
}

fn best_m4a_bytes(formats: &[serde_json::Value]) -> Option<u64> {
  formats
    .iter()
    .filter(|f| is_m4a_audio(f))
    .max_by_key(|f| {
      let abr = f.get("abr").and_then(json_u64).unwrap_or(0);
      let tbr = f.get("tbr").and_then(json_u64).unwrap_or(0);
      (abr.max(tbr), format_bytes(f).unwrap_or(0))
    })
    .and_then(format_bytes)
}

fn video_bytes_for_cap(formats: &[serde_json::Value], cap: u32) -> Option<u64> {
  formats
    .iter()
    .filter(|f| is_h264(f) && format_height(f).is_some_and(|h| h <= cap))
    .max_by_key(|f| (format_height(f).unwrap_or(0), format_bytes(f).unwrap_or(0)))
    .and_then(format_bytes)
}

fn parse_quality_sizes(json: &serde_json::Value) -> QualitySizes {
  let empty: Vec<serde_json::Value> = Vec::new();
  let formats = json
    .get("formats")
    .and_then(|v| v.as_array())
    .unwrap_or(&empty);
  let audio = best_m4a_bytes(formats);
  let pair = |cap: u32| match (video_bytes_for_cap(formats, cap), audio) {
    (Some(v), Some(a)) => Some(v.saturating_add(a)),
    _ => None,
  };
  QualitySizes {
    h1080: pair(1080),
    h720: pair(720),
    h480: pair(480),
  }
}

pub(super) fn probe_sizes_blocking(url: String) -> Result<QualitySizes, String> {
  let url = url.trim().to_string();
  if !is_supported_video_url(&url) {
    return Err("download:not a supported video URL".into());
  }
  let _yt_lock = crate::yt_tools::yt_dlp_lock();
  let yt = crate::yt_tools::find_yt_dlp().ok_or_else(|| "missing:yt-dlp".to_string())?;
  let runtime = crate::yt_tools::js_runtime_args();
  let cookies = if is_youtube_url(&url) {
    let login_dir = yt_login_dir()?;
    Some(crate::yt_cookies::prepare(&login_dir).map_err(|e| format!("probe:{e}"))?)
  } else {
    None
  };
  let mut cmd = command(&yt);
  cmd.env("PATH", augmented_path());
  if let Some(c) = cookies.as_ref() {
    cmd.args(c.args());
  }
  cmd.args(&runtime);
  if let Some(ffmpeg) = crate::convert::find() {
    cmd.arg("--ffmpeg-location").arg(ffmpeg);
  }
  // Without a socket timeout a stalled connection leaves the dropdown on "checking…"
  // for good, and every re-typed URL would start another yt-dlp that never exits.
  cmd.args(["--encoding", "utf-8", "--socket-timeout", "15", "-J", "--no-playlist", "--", &url]);
  let output = cmd.output().map_err(|e| format!("probe:{e}"))?;
  drop(cookies);
  if !output.status.success() {
    let err = String::from_utf8_lossy(&output.stderr);
    return Err(format!("probe:{}", tail_chars(&err, 300)));
  }
  let json: serde_json::Value =
    serde_json::from_slice(&output.stdout).map_err(|e| format!("probe:{e}"))?;
  Ok(parse_quality_sizes(&json))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn quality_size_uses_h264_m4a_filesize_approx_and_missing() {
    let json = serde_json::json!({
      "formats": [
        { "format_id": "137", "vcodec": "avc1.640028", "acodec": "none", "height": 1080 },
        { "format_id": "136", "vcodec": "avc1.4d401f", "acodec": "none", "height": 720, "filesize": 200000000 },
        { "format_id": "135", "vcodec": "avc1.4d401e", "acodec": "none", "height": 480, "filesize_approx": 100000000 },
        { "format_id": "248", "vcodec": "vp9", "acodec": "none", "height": 1080, "filesize": 999999999 },
        { "format_id": "140", "vcodec": "none", "acodec": "mp4a.40.2", "ext": "m4a", "abr": 128, "filesize": 10000000 },
        { "format_id": "139", "vcodec": "none", "acodec": "mp4a.40.5", "ext": "m4a", "abr": 48, "filesize": 5000000 },
        { "format_id": "251", "vcodec": "none", "acodec": "opus", "ext": "webm", "abr": 160, "filesize": 8000000 }
      ]
    });
    let sizes = parse_quality_sizes(&json);
    assert_eq!(sizes.h1080, None, "1080 avc1 has no filesize so the tier is missing");
    assert_eq!(sizes.h720, Some(210000000));
    assert_eq!(sizes.h480, Some(110000000));
  }

  #[test]
  fn supported_video_url_whitelist_allows_four_sites_and_rejects_others() {
    for ok in [
      "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      "HTTPS://WWW.YOUTUBE.COM/watch?v=jNQXAC9IVRw",
      "https://m.youtube.com/watch?v=jNQXAC9IVRw",
      "https://youtu.be/jNQXAC9IVRw",
      "https://www.bilibili.com/video/BV1xx411c7mD",
      "HTTPS://WWW.BILIBILI.COM/video/BV1xx411c7mD",
      "https://m.bilibili.com/video/BV1xx411c7mD",
      "https://b23.tv/abc123",
      "HTTPS://WWW.b23.tv/abc123",
      "https://www.ted.com/talks/some_talk",
      "https://embed.ted.com/talks/some_talk",
      "https://vimeo.com/123456789",
      "https://player.vimeo.com/video/123456789",
    ] {
      assert!(is_supported_video_url(ok), "expected allowed: {ok}");
    }
    for bad in [
      "https://example.com/video.mp4",
      "https://notyoutube.com/watch?v=abc",
      "https://evilbilibili.com/video/BV1",
      "https://youtube.com@evil.com/watch?v=abc",
      "http://127.0.0.1:8080/watch",
      "http://192.168.1.1/video",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "",
    ] {
      assert!(!is_supported_video_url(bad), "expected rejected: {bad}");
    }
    // YouTube-only helper must stay strict so YouTube cookies never go to Bilibili/TED/Vimeo.
    assert!(is_youtube_url("https://www.youtube.com/watch?v=jNQXAC9IVRw"));
    assert!(is_youtube_url("https://youtu.be/jNQXAC9IVRw"));
    assert!(!is_youtube_url("https://www.bilibili.com/video/BV1xx411c7mD"));
    assert!(!is_youtube_url("https://www.ted.com/talks/some_talk"));
    assert!(!is_youtube_url("https://vimeo.com/123456789"));
  }

  #[test]
  fn extract_http_host_handles_non_ascii_and_blocks_backslash_bypass() {
    // Non-ASCII inputs whose 7th or 8th byte lands inside a multi-byte UTF-8 char must never panic.
    for non_ascii in [
      "中文视频链接",
      "中视频",
      "日本語テスト動画",
      "a中文b视频链接",
      "https://中文.example.com/watch",
    ] {
      assert!(!is_supported_video_url(non_ascii), "must reject without panic: {non_ascii}");
      assert!(!is_youtube_url(non_ascii), "must reject without panic: {non_ascii}");
    }
    // Backslashes in authority must not bypass the host whitelist.
    for bypass in [
      r"https://evil.com\.youtube.com/watch?v=jNQXAC9IVRw",
      r"https://evil.com\.bilibili.com/video/BV1xx411c7mD",
      r"https://evil.com\youtube.com/watch?v=jNQXAC9IVRw",
      r"https://youtube.com\@evil.com/watch?v=jNQXAC9IVRw",
      r"https://evil.com:80\.youtube.com/watch?v=jNQXAC9IVRw",
    ] {
      assert!(!is_supported_video_url(bypass), "expected backslash bypass rejected: {bypass}");
      assert!(!is_youtube_url(bypass), "expected backslash bypass rejected for yt: {bypass}");
    }
    // A backslash only in the path/query (after the host separator) does not affect the host.
    assert!(is_supported_video_url(r"https://www.youtube.com/watch?v=jNQXAC9IVRw&x=a\b"));
  }

  #[test]
  fn download_format_selector_uses_safe_fallback_for_non_youtube() {
    let yt = download_format_selector(1080, true);
    let other = download_format_selector(720, false);
    assert_eq!(yt, "bv*[height<=1080][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<=1080][vcodec^=avc1]");
    assert!(other.starts_with("bv*[height<=720][vcodec^=avc1]+ba[acodec^=mp4a]"));
    assert!(other.contains("[ext=mp4]"));
    assert!(other.ends_with("/b[height<=720]"));
  }

  #[test]
  fn podcast_episode_on_video_site_domain_is_not_treated_as_video_site() {
    assert!(!is_video_site_import("https://www.ted.com/talks/audio.mp3", Some("TED Radio Hour")));
    assert!(!is_video_site_import("https://vimeo.com/12345.mp3", Some("Vimeo Podcast")));
    assert!(!is_video_site_import("https://www.bilibili.com/audio/au123", Some("Bili Podcast")));
    assert!(is_video_site_import("https://www.ted.com/talks/some_talk", None));
    assert!(is_video_site_import("https://vimeo.com/123456789", None));
    assert!(is_video_site_import("https://www.bilibili.com/video/BV1xx411c7mD", None));
  }
}
