// Video site downloads via yt-dlp and Chrome profile login helper for YouTube.

use std::path::{Path, PathBuf};
use tauri::AppHandle;

use crate::paths::{command, own_dir as movies_dir};

use super::pipeline::{emit, ImportProgress};
use super::probe::{download_format_selector, is_youtube_url};
use super::process::{augmented_path, run_streaming};

// A Chrome profile we own. Chrome's real profile dir is shielded by macOS app-data
// protection (yt-dlp just reports "could not find cookies database"), but a dir of
// ours is readable, so the user signs in once here.
pub(super) fn yt_login_dir() -> Result<PathBuf, String> {
  Ok(movies_dir()?.join(".yt-login"))
}

fn parse_download_pct(line: &str) -> Option<u32> {
  let idx = line.rfind("[download]")?;
  let after = &line[idx..];
  let pct_idx = after.find('%')?;
  let before = after[..pct_idx].trim_end();
  let num = before.split_whitespace().last()?;
  let v: f32 = num.parse().ok()?;
  Some(v.clamp(0.0, 100.0).round() as u32)
}

fn looks_like_video_path(line: &str) -> bool {
  let t = line.trim();
  let lower = t.to_ascii_lowercase();
  let ok_ext = lower.ends_with(".mp4") || lower.ends_with(".mov") || lower.ends_with(".m4v");
  ok_ext && Path::new(t).is_absolute()
}

fn build_download_args(
  url: &str,
  template: &Path,
  quality: u32,
  is_yt: bool,
  cookie_args: &[String],
  runtime: &[String],
  ffmpeg: Option<&Path>,
) -> Vec<String> {
  let mut args: Vec<String> = cookie_args.to_vec();
  args.extend(runtime.iter().cloned());
  // Windows writes a pipe in the ANSI code page: a CJK title or user name would come
  // back as a path that does not exist. The path line we parse must be UTF-8.
  args.push("--encoding".into());
  args.push("utf-8".into());
  if let Some(ffmpeg) = ffmpeg {
    args.push("--ffmpeg-location".into());
    args.push(ffmpeg.to_string_lossy().into_owned());
  }
  // The codec belongs in the filter, not only in `-S`: `-S` merely sorts, so a clip
  // with no H.264 at this height would still download as VP9/AV1, which this Mac's
  // player cannot show — and the file then sits on disk with no way to delete it from
  // the app. Non-YouTube sites (Bilibili / TED / Vimeo) fall back safely to mp4/best.
  args.push("-f".into());
  args.push(download_format_selector(quality, is_yt));
  // A watch URL copied out of a playlist carries `list=`; without this yt-dlp would
  // fetch the whole playlist while the size we showed was for one video.
  args.push("--no-playlist".into());
  args.push("-S".into());
  args.push("vcodec:h264,res:1080,acodec:m4a".into());
  args.push("--merge-output-format".into());
  args.push("mp4".into());
  // Single-stream fallbacks on non-YouTube sites (e.g. flv/webm) bypass `--merge-output-format`,
  // so remux into mp4 as well; yt-dlp skips this when the file is already mp4.
  args.push("--remux-video".into());
  args.push("mp4".into());
  args.push("-o".into());
  args.push(template.to_string_lossy().into_owned());
  args.push("--print".into());
  args.push("after_move:filepath".into());
  args.push("--no-simulate".into());
  args.push("--newline".into());
  // `--print` puts yt-dlp in quiet mode, which swallows the `[download] xx%` lines;
  // `--progress` brings them back without losing the filepath line we parse below.
  args.push("--progress".into());
  args.push("--".into());
  args.push(url.trim().into());
  args
}

fn download_error(err_tail: &str, fallback: &str) -> String {
  let detail = err_tail.trim();
  if detail.is_empty() {
    format!("download:{fallback}")
  } else {
    format!("download:{detail}")
  }
}

fn resolve_download_output(code: i32, last_path: Option<&str>, err_tail: &str) -> Result<PathBuf, String> {
  if code != 0 {
    return Err(download_error(err_tail, &format!("yt-dlp exited with status {code}")));
  }
  let Some(path) = last_path else {
    return Err(download_error(err_tail, "downloaded video was not an mp4 file or could not be located"));
  };
  let pb = PathBuf::from(path);
  let ext = pb
    .extension()
    .and_then(|e| e.to_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  if ext != "mp4" {
    let msg = if ext.is_empty() {
      "downloaded file is not an mp4".to_string()
    } else {
      format!("downloaded file is .{ext}, expected .mp4")
    };
    return Err(download_error(err_tail, &msg));
  }
  if !pb.is_file() {
    return Err(download_error(err_tail, "downloaded mp4 file is missing on disk"));
  }
  Ok(pb)
}

pub(super) fn download_video(
  app: &AppHandle,
  id: &str,
  url: &str,
  dir: &Path,
  quality: u32,
) -> Result<PathBuf, String> {
  let _yt_lock = crate::yt_tools::yt_dlp_lock();
  let yt_dlp = crate::yt_tools::find_yt_dlp().ok_or_else(|| "missing:yt-dlp".to_string())?;
  emit(app, ImportProgress::stage(id, "download", Some(0)));
  let template = dir.join("%(title).80s [%(id)s].%(ext)s");
  let is_yt = is_youtube_url(url);
  let runtime = crate::yt_tools::js_runtime_args();
  // Only attach YouTube Chrome cookies for YouTube URLs; never send YouTube cookies to third-party sites.
  let cookies = if is_yt {
    let login_dir = yt_login_dir()?;
    Some(crate::yt_cookies::prepare(&login_dir).map_err(|e| format!("download:{e}"))?)
  } else {
    None
  };
  let cookie_args: Vec<String> = cookies.as_ref().map(|c| c.args().to_vec()).unwrap_or_default();
  let ffmpeg = crate::convert::find();
  let args = build_download_args(url, &template, quality, is_yt, &cookie_args, &runtime, ffmpeg.as_deref());

  let mut cmd = command(&yt_dlp);
  cmd.args(&args);
  cmd.current_dir(dir);
  cmd.env("PATH", augmented_path());

  let mut last_path: Option<String> = None;
  let mut shown_pct: u32 = 0;
  let (code, err_tail) = run_streaming(cmd, |line| {
    if looks_like_video_path(line) {
      last_path = Some(line.trim().to_string());
    }
    if let Some(pct) = parse_download_pct(line) {
      // Video and audio are fetched as two passes that each count 0->100, so report a
      // running max or the bar would snap back to zero partway through. Capped at 99
      // because "download done" is the stage change, and the audio pass is a rounding
      // error next to the video one.
      let pct = pct.min(99);
      if pct > shown_pct {
        shown_pct = pct;
        emit(app, ImportProgress::stage(id, "download", Some(pct)));
      }
    }
  })
  .map_err(|e| format!("download:{e}"))?;
  drop(cookies);

  resolve_download_output(code, last_path.as_deref(), &err_tail)
}

pub(super) fn open_youtube_login_impl() -> Result<(), String> {
  const CHROME: &str = "Google Chrome";
  if !Path::new("/Applications/Google Chrome.app").is_dir() {
    return Err("missing:Google Chrome".into());
  }
  let dir = yt_login_dir()?;
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
  // `-n` forces a second Chrome instance, so the user's own windows and session
  // are untouched; the sign-in lands in our profile dir only.
  let status = command("open")
    .args(["-na", CHROME, "--args"])
    .arg(format!("--user-data-dir={}", dir.to_string_lossy()))
    .args([
      "--no-first-run",
      "--no-default-browser-check",
      "https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/",
    ])
    .status()
    .map_err(|e| format!("login:{e}"))?;
  if !status.success() {
    return Err("login:could not launch Google Chrome".into());
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::import::probe::probe_sizes_blocking;

  #[test]
  fn login_marker_needs_a_real_sign_in() {
    // A just-launched Chrome profile has a cookie DB but no account cookies.
    assert!(!crate::yt_cookies::db_shows_login(b""));
    assert!(!crate::yt_cookies::db_shows_login(b"SQLite format 3\0cookiesVISITOR_INFO1_LIVEYSCPREF"));
    // Signing in adds LOGIN_INFO; names are plain bytes even though values are not.
    assert!(crate::yt_cookies::db_shows_login(b"SQLite format 3\0cookies\x01LOGIN_INFO\x7f\x80junk"));
    assert!(crate::yt_cookies::db_shows_login(b"LOGIN_INFO"));
  }

  // cargo test --manifest-path src-tauri/Cargo.toml -- --ignored live_yt_probe_and_download --nocapture
  #[test]
  #[ignore]
  fn live_yt_probe_and_download() {
    let url = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
    let sizes = probe_sizes_blocking(url.into()).expect("probe_sizes_blocking");
    eprintln!("probe sizes: {sizes:?}");
    assert!(sizes.h1080.is_some() || sizes.h720.is_some() || sizes.h480.is_some());

    let _yt_lock = crate::yt_tools::yt_dlp_lock();
    let yt = crate::yt_tools::find_yt_dlp().unwrap();
    let login_dir = yt_login_dir().unwrap();
    let runtime = crate::yt_tools::js_runtime_args();
    let cookies = crate::yt_cookies::prepare(&login_dir).unwrap();
    let temp_dir = cookies.args().get(1).and_then(|p| Path::new(p).parent().map(Path::to_path_buf));
    assert!(temp_dir.as_ref().is_some_and(|d| d.is_dir()), "expected temp cookie dir");

    let out_dir = std::env::temp_dir().join(format!("yt-live-dl-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&out_dir).unwrap();
    let template = out_dir.join("%(title).80s [%(id)s].%(ext)s");
    let mut cmd = command(&yt);
    cmd.env("PATH", augmented_path()).current_dir(&out_dir);
    cmd.args(cookies.args()).args(&runtime);
    if let Some(ffmpeg) = crate::convert::find() {
      cmd.arg("--ffmpeg-location").arg(ffmpeg);
    }
    cmd.args([
      "-f", "bv*[height<=480][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<=480][vcodec^=avc1]",
      "--no-playlist", "-S", "vcodec:h264,res:1080,acodec:m4a",
      "--merge-output-format", "mp4", "-o", &template.to_string_lossy(),
      "--print", "after_move:filepath", "--no-simulate", "--newline", "--progress", "--", url,
    ]);
    let (code, err) = run_streaming(cmd, |_| {}).unwrap();
    drop(cookies);
    assert!(temp_dir.as_ref().is_none_or(|d| !d.exists()), "temp cookie dir must be cleaned up");
    assert_eq!(code, 0, "yt-dlp failed: {err}");
    let mp4 = std::fs::read_dir(&out_dir).unwrap().filter_map(|e| e.ok()).map(|e| e.path())
      .find(|p| p.extension().and_then(|x| x.to_str()) == Some("mp4")).expect("mp4 output");
    let len = std::fs::metadata(&mp4).unwrap().len();
    eprintln!("downloaded mp4 bytes={len}");
    assert!(len > 10_000);
    let _ = std::fs::remove_dir_all(&out_dir);
  }

  #[test]
  fn looks_like_video_path_handles_platform_absolute_paths() {
    #[cfg(unix)]
    {
      assert!(looks_like_video_path("/Users/me/Movies/LinguaClip/Clip [abc].mp4"));
      assert!(looks_like_video_path("  /tmp/video.MOV  "));
      assert!(looks_like_video_path("/tmp/video.m4v"));
      assert!(!looks_like_video_path("relative/video.mp4"));
      assert!(!looks_like_video_path("/tmp/video.webm"));
      assert!(!looks_like_video_path("[download] 100% of /tmp/video.mp4"));
    }
    #[cfg(windows)]
    {
      assert!(looks_like_video_path(r"C:\Users\me\Videos\LinguaClip\Clip [abc].mp4"));
      assert!(looks_like_video_path(r"  D:\clips\video.MOV  "));
      assert!(looks_like_video_path(r"C:\clips\video.m4v"));
      assert!(!looks_like_video_path(r"relative\video.mp4"));
      assert!(!looks_like_video_path(r"C:\clips\video.webm"));
      assert!(!looks_like_video_path(r"[download] 100% of C:\clips\video.mp4"));
    }
  }

  #[test]
  fn download_pct_parses_real_yt_dlp_progress_lines() {
    // Captured from `yt-dlp --newline --progress` with the flags download_video uses.
    assert_eq!(parse_download_pct("[download]   0.0% of  461.80MiB at    3.95KiB/s ETA 33:15:06"), Some(0));
    assert_eq!(parse_download_pct("[download]   5.9% of  461.80MiB at    8.01MiB/s ETA 00:54"), Some(6));
    assert_eq!(parse_download_pct("[download]  83.2% of  614.43KiB at    1.01MiB/s ETA 00:00"), Some(83));
    assert_eq!(parse_download_pct("[download] 100% of  614.43KiB in 00:00:01 at 595.76KiB/s"), Some(100));
    // The filepath line yt-dlp prints last must not look like progress.
    assert_eq!(parse_download_pct("/Users/me/Movies/LinguaClip/Clip [abc].mp4"), None);
  }

  #[test]
  fn download_args_request_remux_to_mp4_for_single_stream_containers() {
    let args = build_download_args(
      "https://www.bilibili.com/video/BV1xx411c7mD",
      Path::new("/tmp/%(title).80s [%(id)s].%(ext)s"),
      720,
      false,
      &[],
      &[],
      None,
    );
    let has_remux = args.windows(2).any(|w| w[0] == "--remux-video" && w[1] == "mp4");
    assert!(has_remux, "expected --remux-video mp4 in yt-dlp args: {args:?}");
  }

  #[test]
  fn resolve_download_output_reports_readable_error_when_stderr_empty() {
    let dir = std::env::temp_dir().join(format!("dl-out-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mp4 = dir.join("ok.mp4");
    std::fs::write(&mp4, b"mp4").unwrap();
    let mov = dir.join("clip.mov");
    std::fs::write(&mov, b"mov").unwrap();

    // Success with valid mp4 file on disk.
    assert_eq!(resolve_download_output(0, Some(mp4.to_str().unwrap()), "").unwrap(), mp4);

    // Non-mp4 single stream printed nothing recognized (last_path = None) with empty stderr.
    let err_missing_path = resolve_download_output(0, None, "").unwrap_err();
    assert!(err_missing_path.starts_with("download:"));
    assert!(!err_missing_path["download:".len()..].trim().is_empty(), "empty detail: {err_missing_path:?}");

    // Recognized path with non-mp4 extension and empty stderr.
    let err_non_mp4 = resolve_download_output(0, Some(mov.to_str().unwrap()), "").unwrap_err();
    assert!(err_non_mp4.starts_with("download:"));
    assert!(!err_non_mp4["download:".len()..].trim().is_empty(), "empty detail: {err_non_mp4:?}");

    // Missing mp4 on disk with empty stderr.
    let gone = dir.join("missing.mp4");
    let err_missing_file = resolve_download_output(0, Some(gone.to_str().unwrap()), "").unwrap_err();
    assert!(err_missing_file.starts_with("download:"));
    assert!(!err_missing_file["download:".len()..].trim().is_empty(), "empty detail: {err_missing_file:?}");

    // Non-zero exit with empty stderr vs real stderr.
    let err_code = resolve_download_output(1, None, "   ").unwrap_err();
    assert!(err_code.starts_with("download:"));
    assert!(!err_code["download:".len()..].trim().is_empty(), "empty detail: {err_code:?}");
    assert_eq!(resolve_download_output(1, None, "ERROR: Private video").unwrap_err(), "download:ERROR: Private video");

    let _ = std::fs::remove_dir_all(&dir);
  }
}
