// YouTube playlists (docs/youtube.md「播放清单」): read the videos of one list with
// `yt-dlp --flat-playlist`, and tell video URLs from list / channel URLs.

use tauri::Url;

use crate::paths::command;

use super::download::yt_login_dir;
use super::probe::is_youtube_url;
use super::process::{augmented_path, tail_chars};

// A regular list: read at most this many. A Mix (RD…) never ends: the first 50.
const LIST_MAX: u32 = 500;
const MIX_MAX: u32 = 50;

fn valid_video_id(id: &str) -> bool {
  id.len() == 11 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_list_id(id: &str) -> bool {
  (2..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn yt_url(source: &str) -> Option<Url> {
  if !is_youtube_url(source) {
    return None;
  }
  Url::parse(source.trim()).ok()
}

// The video a YouTube URL points at (watch?v=, youtu.be/, shorts/, live/, embed/, v/).
// Must accept the same shapes as utils/ytUrl.ts.
pub(super) fn youtube_video_id(source: &str) -> Option<String> {
  let u = yt_url(source)?;
  let host = u.host_str()?.to_ascii_lowercase();
  let mut seg = u.path_segments()?.filter(|s| !s.is_empty());
  let id = if host == "youtu.be" || host == "www.youtu.be" {
    seg.next().map(str::to_string)
  } else {
    match seg.next() {
      Some("watch") => u.query_pairs().find(|(k, _)| k == "v").map(|(_, v)| v.into_owned()),
      Some("shorts" | "live" | "embed" | "v") => seg.next().map(str::to_string),
      _ => None,
    }
  }?;
  valid_video_id(&id).then_some(id)
}

// A YouTube URL that names no video (a list, a channel, the home page) must never be
// handed to the download: `--no-playlist` does not stop a bare list URL.
pub(super) fn is_youtube_non_video(source: &str) -> bool {
  is_youtube_url(source) && youtube_video_id(source).is_none()
}

// What yt-dlp is asked to read: rebuilt from the checked ids, never the pasted text.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct ListTarget {
  pub url: String,
  pub mix: bool,
}

pub(super) fn list_target(source: &str) -> Option<ListTarget> {
  let u = yt_url(source)?;
  let list = u.query_pairs().find(|(k, _)| k == "list").map(|(_, v)| v.into_owned())?;
  if !valid_list_id(&list) {
    return None;
  }
  let mix = list.starts_with("RD");
  if mix {
    // A Mix only opens from a video in it: the one in the URL, else the one its id is made of.
    let v = youtube_video_id(source).or_else(|| list.get(2..).filter(|s| valid_video_id(s)).map(str::to_string))?;
    return Some(ListTarget { url: format!("https://www.youtube.com/watch?v={v}&list={list}"), mix });
  }
  Some(ListTarget { url: format!("https://www.youtube.com/playlist?list={list}"), mix })
}

#[derive(Debug, serde::Serialize)]
pub struct PlaylistVideo {
  id: String,
  title: String,
  duration: Option<u32>,
  channel: Option<String>,
}

#[derive(Debug, serde::Serialize)]
pub struct PlaylistInfo {
  id: String,
  title: String,
  channel: Option<String>,
  count: usize, // videos in the list as YouTube counts them (may exceed `videos`)
  mix: bool,
  truncated: bool, // stopped at the cap
  videos: Vec<PlaylistVideo>,
}

fn str_of(v: &serde_json::Value, key: &str) -> Option<String> {
  v.get(key).and_then(|x| x.as_str()).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

pub(super) fn parse_playlist(json: &serde_json::Value, mix: bool, cap: u32) -> Result<PlaylistInfo, String> {
  let entries = json.get("entries").and_then(|e| e.as_array()).ok_or("playlist:no entries")?;
  let videos: Vec<PlaylistVideo> = entries
    .iter()
    .filter_map(|e| {
      let id = str_of(e, "id").filter(|id| valid_video_id(id))?;
      let title = str_of(e, "title")?;
      // Kept in the list by YouTube, but nothing to watch or download.
      if title == "[Private video]" || title == "[Deleted video]" {
        return None;
      }
      let duration = e.get("duration").and_then(|d| d.as_f64()).filter(|d| *d > 0.0).map(|d| d.round() as u32);
      let channel = str_of(e, "channel").or_else(|| str_of(e, "uploader"));
      Some(PlaylistVideo { id, title, duration, channel })
    })
    .collect();
  let listed = json.get("playlist_count").and_then(|c| c.as_u64()).map(|c| c as usize);
  let count = listed.unwrap_or(videos.len()).max(videos.len());
  let truncated = mix || entries.len() >= cap as usize && listed.is_none_or(|c| c > entries.len());
  Ok(PlaylistInfo {
    id: str_of(json, "id").unwrap_or_default(),
    title: str_of(json, "title").unwrap_or_default(),
    channel: str_of(json, "channel").or_else(|| str_of(json, "uploader")),
    count: if mix { videos.len() } else { count },
    mix,
    truncated,
    videos,
  })
}

pub(super) fn read_playlist_blocking(url: String) -> Result<PlaylistInfo, String> {
  let target = list_target(&url).ok_or_else(|| "playlist:not a playlist".to_string())?;
  let _yt_lock = crate::yt_tools::yt_dlp_lock();
  let yt = crate::yt_tools::find_yt_dlp().ok_or_else(|| "missing:yt-dlp".to_string())?;
  let cookies = crate::yt_cookies::prepare(&yt_login_dir()?).map_err(|e| format!("playlist:{e}"))?;
  let cap = if target.mix { MIX_MAX } else { LIST_MAX };
  let mut cmd = command(&yt);
  cmd.env("PATH", augmented_path());
  cmd.args(cookies.args());
  cmd.args(crate::yt_tools::js_runtime_args());
  // `--simulate` on the command line beats a `--no-simulate` in the user's own yt-dlp config: reading
  // a list never downloads, even when yt-dlp falls back to a single video.
  cmd.args(["--encoding", "utf-8", "--socket-timeout", "15", "--flat-playlist", "-J", "--simulate", "--yes-playlist"]);
  cmd.arg("--playlist-end").arg(cap.to_string());
  cmd.args(["--", &target.url]);
  let output = cmd.output().map_err(|e| format!("playlist:{e}"))?;
  drop(cookies);
  if !output.status.success() {
    let err = String::from_utf8_lossy(&output.stderr);
    return Err(format!("playlist:{}", tail_chars(&err, 300)));
  }
  let json: serde_json::Value = serde_json::from_slice(&output.stdout).map_err(|e| format!("playlist:{e}"))?;
  parse_playlist(&json, target.mix, cap)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn video_ids_from_every_youtube_video_url_shape() {
    for (url, id) in [
      ("https://www.youtube.com/watch?v=ybfyLfI5Ml0", "ybfyLfI5Ml0"),
      ("https://www.youtube.com/watch?v=ybfyLfI5Ml0&list=PLQGxDRfENoxJ_cdraefXK67ozp8LxI_Ar&index=2", "ybfyLfI5Ml0"),
      ("https://m.youtube.com/watch?list=PLx&v=ybfyLfI5Ml0", "ybfyLfI5Ml0"),
      ("https://youtu.be/ybfyLfI5Ml0?si=abc", "ybfyLfI5Ml0"),
      ("https://www.youtube.com/shorts/ybfyLfI5Ml0", "ybfyLfI5Ml0"),
      ("https://www.youtube.com/live/ybfyLfI5Ml0?feature=share", "ybfyLfI5Ml0"),
      ("https://www.youtube.com/v/ybfyLfI5Ml0", "ybfyLfI5Ml0"),
      ("https://www.youtube.com/watch/?v=ybfyLfI5Ml0", "ybfyLfI5Ml0"),
      ("https://music.youtube.com/watch?v=ybfyLfI5Ml0", "ybfyLfI5Ml0"),
      ("https://www.youtube.com/embed/ybfyLfI5Ml0?start=3", "ybfyLfI5Ml0"),
    ] {
      assert_eq!(youtube_video_id(url).as_deref(), Some(id), "{url}");
      assert!(!is_youtube_non_video(url), "{url}");
    }
  }

  #[test]
  fn list_and_channel_urls_are_not_videos() {
    for url in [
      "https://www.youtube.com/playlist?list=PLQGxDRfENoxJ_cdraefXK67ozp8LxI_Ar",
      "https://www.youtube.com/@EasySpanish/videos",
      "https://www.youtube.com/",
      "https://www.youtube.com/watch?v=short",
    ] {
      assert!(is_youtube_non_video(url), "{url}");
    }
    // Not YouTube at all: not this guard's business.
    assert!(!is_youtube_non_video("https://vimeo.com/123456789"));
    assert!(!is_youtube_non_video("https://www.bilibili.com/video/BV1xx411c7mD"));
  }

  #[test]
  fn list_target_rebuilds_the_url_from_checked_ids() {
    assert_eq!(
      list_target("https://www.youtube.com/playlist?list=PLQGxDRfENoxJ_cdraefXK67ozp8LxI_Ar&si=x"),
      Some(ListTarget { url: "https://www.youtube.com/playlist?list=PLQGxDRfENoxJ_cdraefXK67ozp8LxI_Ar".into(), mix: false })
    );
    assert_eq!(
      list_target("https://www.youtube.com/watch?v=ybfyLfI5Ml0&list=PLabc"),
      Some(ListTarget { url: "https://www.youtube.com/playlist?list=PLabc".into(), mix: false })
    );
    assert_eq!(
      list_target("https://www.youtube.com/watch?v=fcYeXCacyrk&list=RDybfyLfI5Ml0&start_radio=1"),
      Some(ListTarget { url: "https://www.youtube.com/watch?v=fcYeXCacyrk&list=RDybfyLfI5Ml0".into(), mix: true })
    );
    assert_eq!(
      list_target("https://www.youtube.com/playlist?list=RDybfyLfI5Ml0"),
      Some(ListTarget { url: "https://www.youtube.com/watch?v=ybfyLfI5Ml0&list=RDybfyLfI5Ml0".into(), mix: true })
    );
    for bad in [
      "https://www.youtube.com/playlist?list=PL%22%20--exec",
      "https://www.youtube.com/watch?v=ybfyLfI5Ml0",
      "https://evil.com/playlist?list=PLabc",
      "https://www.youtube.com/playlist?list=RDCLAKshort", // a Mix with no video to open it from
      "not a url",
    ] {
      assert_eq!(list_target(bad), None, "{bad}");
    }
  }

  #[test]
  fn parse_playlist_drops_private_videos_and_marks_the_cap() {
    let json = serde_json::json!({
      "id": "PLx", "title": "Spanish B1", "channel": "Easy Spanish", "playlist_count": 88,
      "entries": [
        { "id": "ybfyLfI5Ml0", "title": "How Do You Start Your Day?", "duration": 722.0, "channel": "Easy Spanish" },
        { "id": "aaaaaaaaaaa", "title": "[Private video]", "duration": null },
        { "id": "bbbbbbbbbbb", "title": "[Deleted video]" },
        { "id": "bad", "title": "broken id" },
        { "id": "fcYeXCacyrk", "title": "Coffee or Tea?", "uploader": "Easy Spanish" }
      ]
    });
    let info = parse_playlist(&json, false, 500).unwrap();
    assert_eq!(info.videos.len(), 2);
    assert_eq!(info.videos[0].duration, Some(722));
    assert_eq!(info.videos[1].channel.as_deref(), Some("Easy Spanish"));
    assert_eq!(info.count, 88);
    assert!(!info.truncated);
    // As many entries as the cap and YouTube says there are more: stopped early.
    let full = serde_json::json!({ "playlist_count": 900, "entries": (0..3).map(|i| serde_json::json!({ "id": format!("ybfyLfI5Ml{i}"), "title": "t" })).collect::<Vec<_>>() });
    assert!(parse_playlist(&full, false, 3).unwrap().truncated);
    let mix = parse_playlist(&full, true, 3).unwrap();
    assert!(mix.truncated && mix.mix && mix.count == 3);
    assert!(parse_playlist(&serde_json::json!({}), false, 500).is_err());
  }
}
