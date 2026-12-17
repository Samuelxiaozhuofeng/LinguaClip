// Unit tests for YouTube window URL checks, pick deduplication, and pill reply mapping.
use std::collections::HashMap;
use std::sync::Mutex;

use tauri::Url;

use super::bridge::{clear_pick, fresh_pick, record_pick_done, PickState, Session, SESSION};
use super::pill::{is_google, is_local, login_reply, valid_error_kind, valid_id, CMD_HOST, START};

#[test]
fn local_origins_are_refused() {
  for u in [
    "http://localhost:3000/",
    "http://tauri.localhost/",
    "tauri://localhost/",
    "ipc://localhost/x",
    "asset://localhost/a",
    "file:///etc/passwd",
    "http://127.0.0.1:1430/",
    "http://[::1]/",
    "linguaclip://pick",
  ] {
    assert!(is_local(&Url::parse(u).unwrap()), "{u}");
  }
  for u in ["https://www.youtube.com/watch?v=abc", "https://accounts.google.com/", "about:blank", "blob:https://www.youtube.com/x"] {
    assert!(!is_local(&Url::parse(u).unwrap()), "{u}");
  }
}

#[test]
fn google_hosts_stay_in_the_window() {
  assert!(is_google(&Url::parse("https://m.youtube.com/watch?v=x").unwrap()));
  assert!(is_google(&Url::parse("https://youtu.be/x").unwrap()));
  assert!(is_google(&Url::parse("https://accounts.google.com/").unwrap()));
  assert!(!is_google(&Url::parse("https://notyoutube.com/").unwrap()));
  assert!(!is_google(&Url::parse("http://www.youtube.com/").unwrap()));
}

static TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn one_pick_per_video_and_failed_picks_can_retry() {
  let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  use PickState::*;
  *SESSION.lock().unwrap() = Some(Session { nonce: "n".into(), picks: HashMap::new() });
  assert_eq!(fresh_pick("aaaaaaaaaaa"), Fresh);
  // Clicked again before the main window answered: still "adding", not "added".
  assert_eq!(fresh_pick("aaaaaaaaaaa"), Pending);
  // Another video in between does not let the first one through again.
  assert_eq!(fresh_pick("bbbbbbbbbbb"), Fresh);
  assert_eq!(fresh_pick("aaaaaaaaaaa"), Pending);
  let mark = |id: &str, ok: bool| {
    let mut g = SESSION.lock().unwrap();
    let s = g.as_mut().unwrap();
    if ok { s.picks.get_mut(id).unwrap().1 = true } else { s.picks.remove(id); }
  };
  mark("bbbbbbbbbbb", true);
  assert_eq!(fresh_pick("bbbbbbbbbbb"), Saved);
  // A pick the main window could not save is forgotten.
  mark("aaaaaaaaaaa", false);
  assert_eq!(fresh_pick("aaaaaaaaaaa"), Fresh);
}

#[test]
fn clear_pick_allows_immediate_retry_and_done_rearms_guard() {
  let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
  *SESSION.lock().unwrap() = Some(Session { nonce: "n".into(), picks: HashMap::new() });
  assert_eq!(fresh_pick("ccccccccccc"), PickState::Fresh);
  assert_eq!(fresh_pick("ccccccccccc"), PickState::Pending);
  clear_pick("ccccccccccc");
  // Retry succeeds without going through fresh_pick again -> must re-arm the 10s Saved guard.
  record_pick_done("ccccccccccc", true);
  assert_eq!(fresh_pick("ccccccccccc"), PickState::Saved);
  clear_pick("ccccccccccc");
  assert_eq!(fresh_pick("ccccccccccc"), PickState::Fresh);
}

#[test]
fn error_kinds_are_whitelisted() {
  for ok in ["needLogin", "winLogin", "dlError"] {
    assert!(valid_error_kind(ok), "{ok}");
  }
  for bad in ["", "added", "confirm", "loginOpened", "noChrome", "retrying", "script"] {
    assert!(!valid_error_kind(bad), "{bad}");
  }
}

#[test]
fn login_reply_maps_ok_missing_chrome_and_other_errors() {
  let id = "dQw4w9WgXcQ";
  assert_eq!(login_reply(id, Ok(())), serde_json::json!({ "kind": "loginOpened", "v": id }));
  assert_eq!(
    login_reply(id, Err("missing:Google Chrome".into())),
    serde_json::json!({ "kind": "noChrome", "v": id })
  );
  assert_eq!(
    login_reply(id, Err("login:could not launch".into())),
    serde_json::json!({ "kind": "dlError", "v": id, "detail": "login:could not launch" })
  );
}

#[test]
fn start_address_is_never_a_page_origin() {
  // Tauri's asset protocol answers this window with the start URL's origin.
  let u = Url::parse(START).unwrap();
  assert_eq!(u.host_str(), Some(CMD_HOST));
  assert_eq!(u.scheme(), "https");
}

#[test]
fn video_ids_are_checked() {
  assert!(valid_id("dQw4w9WgXcQ"));
  assert!(valid_id("a-b_c-d_e-f"));
  assert!(!valid_id("short"));
  assert!(!valid_id("dQw4w9WgXc&"));
  assert!(!valid_id("dQw4w9WgXcQQ"));
}

#[test]
fn preview_page_is_built_from_checked_ids_only() {
  use super::first_page;
  assert_eq!(first_page(None, None).unwrap().as_str(), "https://www.youtube.com/");
  assert_eq!(
    first_page(Some("ybfyLfI5Ml0"), Some("PLQGxDRfENoxJ_cdraefXK67ozp8LxI_Ar")).unwrap().as_str(),
    "https://www.youtube.com/watch?v=ybfyLfI5Ml0&list=PLQGxDRfENoxJ_cdraefXK67ozp8LxI_Ar"
  );
  // A list id that is not one is dropped; a bad video id is refused outright.
  assert_eq!(first_page(Some("ybfyLfI5Ml0"), Some("x&v=evil")).unwrap().as_str(), "https://www.youtube.com/watch?v=ybfyLfI5Ml0");
  assert!(first_page(Some("../../etc"), None).is_err());
  assert!(first_page(Some("http://localhost/"), None).is_err());
}
