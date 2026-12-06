// YouTube window session dedup state, tool installation, and pill-to-main command bridge.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Url};

use super::pill::{param, valid_id, LABEL, LANGS};

// The same video clicked again within this long counts once.
const REPICK: Duration = Duration::from_secs(10);

#[derive(Serialize, Clone)]
struct Pick {
  id: String,
  url: String,
  lang: String,
}

pub(super) struct Session {
  pub(super) nonce: String,
  // Video id -> when it was handed over and whether the main window saved it: one
  // click, one card. Kept when the window is reopened (only the nonce changes).
  pub(super) picks: HashMap<String, (Instant, bool)>,
}

#[derive(Debug, PartialEq)]
pub(super) enum PickState {
  Fresh,
  Pending,
  Saved,
}

pub(super) static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static INSTALLING: AtomicBool = AtomicBool::new(false);
static INSTALL_PCT: AtomicU32 = AtomicU32::new(0);

#[cfg(desktop)]
pub(super) fn reset_session(nonce: String) {
  let mut session = SESSION.lock().unwrap_or_else(|e| e.into_inner());
  let picks = session.take().map(|s| s.picks).unwrap_or_default();
  *session = Some(Session { nonce, picks });
}

// One of the pill's commands. Anything not carrying this window's nonce is dropped.
pub(super) fn command(app: &AppHandle, url: &Url) {
  let nonce = param(url, "n").unwrap_or_default();
  let ok = SESSION.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|s| s.nonce == nonce);
  if !ok {
    return;
  }
  match url.path() {
    "/home" => show_main(app),
    path @ ("/pick" | "/install") => {
      let id = param(url, "v").unwrap_or_default();
      let lang = param(url, "lang").unwrap_or_default();
      if !valid_id(&id) || !LANGS.contains(&lang.as_str()) {
        return;
      }
      if INSTALLING.load(Ordering::SeqCst) {
        // A download started earlier (maybe before the window was reopened) is still going.
        tell(app, serde_json::json!({ "kind": "installing", "pct": INSTALL_PCT.load(Ordering::SeqCst), "v": id }));
      } else if path == "/install" || crate::yt_tools::ready() {
        install_then_pick(app, &id, &lang);
      } else {
        let mb = crate::yt_tools::missing_bytes().div_ceil(1_000_000);
        tell(app, serde_json::json!({ "kind": "confirm", "mb": mb, "v": id }));
      }
    }
    "/login" => {
      let id = param(url, "v").unwrap_or_default();
      if !valid_id(&id) {
        return;
      }
      #[cfg(target_os = "macos")]
      {
        tell(app, super::pill::login_reply(&id, crate::import::open_youtube_login()));
      }
      #[cfg(not(target_os = "macos"))]
      {
        tell(app, serde_json::json!({ "kind": "winLogin", "v": id }));
      }
    }
    "/retry" => {
      let id = param(url, "v").unwrap_or_default();
      if !valid_id(&id) {
        return;
      }
      clear_pick(&id);
      tell(app, serde_json::json!({ "kind": "retrying", "v": id }));
      if app.emit_to("main", "youtube-retry", serde_json::json!({ "id": id })).is_err() {
        tell(app, serde_json::json!({ "kind": "notAdded", "v": id }));
      }
    }
    _ => {}
  }
}

// Downloads whatever parts are missing (nothing, usually), then hands the video over.
// The pill says "added" only once the main window has saved the card (youtube_pick_done).
fn install_then_pick(app: &AppHandle, id: &str, lang: &str) {
  if INSTALLING.swap(true, Ordering::SeqCst) {
    return;
  }
  INSTALL_PCT.store(0, Ordering::SeqCst);
  let result = if crate::yt_tools::ready() {
    Ok(())
  } else {
    tell(app, serde_json::json!({ "kind": "installing", "pct": 0, "v": id }));
    let mut last = 0;
    crate::yt_tools::ensure(|pct| {
      if pct != last {
        last = pct;
        INSTALL_PCT.store(pct, Ordering::SeqCst);
        tell(app, serde_json::json!({ "kind": "installing", "pct": pct, "v": id }));
      }
    })
  };
  INSTALLING.store(false, Ordering::SeqCst);
  if let Err(e) = result {
    log::error!("youtube tools: {e}");
    tell(app, serde_json::json!({ "kind": "failed", "v": id }));
    return;
  }
  match fresh_pick(id) {
    PickState::Fresh => {}
    PickState::Pending => return tell(app, serde_json::json!({ "kind": "adding", "v": id })),
    PickState::Saved => return tell(app, serde_json::json!({ "kind": "added", "v": id })),
  }
  tell(app, serde_json::json!({ "kind": "adding", "v": id }));
  let pick = Pick { id: id.to_string(), url: format!("https://www.youtube.com/watch?v={id}"), lang: lang.to_string() };
  if app.emit_to("main", "youtube-pick", pick).is_err() {
    pick_done(app, id, false);
  }
}

pub(super) fn clear_pick(id: &str) {
  if let Some(s) = SESSION.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
    s.picks.remove(id);
  }
}

pub(super) fn record_pick_done(id: &str, ok: bool) {
  if let Some(s) = SESSION.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
    if ok {
      // Insert (not just get_mut): after an error/retry cleared the slot, a successful
      // retry must re-arm the 10s duplicate-click guard.
      s.picks.insert(id.to_string(), (Instant::now(), true));
    } else {
      // Not saved: the next click must try again, not be taken for a double click.
      s.picks.remove(id);
    }
  }
}

pub(super) fn pick_done(app: &AppHandle, id: &str, ok: bool) {
  record_pick_done(id, ok);
  tell(app, serde_json::json!({ "kind": if ok { "added" } else { "notAdded" }, "v": id }));
}

pub(super) fn fresh_pick(id: &str) -> PickState {
  let mut guard = SESSION.lock().unwrap_or_else(|e| e.into_inner());
  let Some(s) = guard.as_mut() else { return PickState::Pending };
  let now = Instant::now();
  s.picks.retain(|_, (at, _)| now.duration_since(*at) < REPICK);
  match s.picks.get(id) {
    Some((_, true)) => PickState::Saved,
    Some((_, false)) => PickState::Pending,
    None => {
      s.picks.insert(id.to_string(), (now, false));
      PickState::Fresh
    }
  }
}

fn current_nonce() -> String {
  SESSION.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|s| s.nonce.clone()).unwrap_or_default()
}

// Answers the pill: an event only a listener knowing the nonce is waiting for. The nonce
// is read now, not when the work started: the window may have been reopened since.
pub(super) fn tell(app: &AppHandle, detail: serde_json::Value) {
  let nonce = current_nonce();
  if nonce.is_empty() {
    return;
  }
  if let Some(w) = app.get_webview_window(LABEL) {
    let _ = w.eval(format!("window.dispatchEvent(new CustomEvent('lc-{nonce}', {{ detail: {detail} }}))"));
  }
}

fn show_main(app: &AppHandle) {
  #[cfg(desktop)]
  if let Some(w) = app.get_webview_window("main") {
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
  }
}
