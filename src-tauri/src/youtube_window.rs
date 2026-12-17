// The in-app YouTube window (docs/youtube.md): youtube.com as is, plus one pill in the
// corner of video pages (youtube_pill.js). The window is in no capability, so the page
// can call no command; the pill speaks by navigating to https://linguaclip.invalid/…,
// which on_navigation cancels and hands to `bridge::command`. A pick goes to the main
// window as a "youtube-pick" event; the main window creates the record, runs the import
// and answers with youtube_pick_done, which the pill shows. Desktop only; on Android the
// command just says so.
#![cfg_attr(mobile, allow(dead_code, unused_imports, unused_variables))]

mod bridge;
mod pill;
#[cfg(test)]
mod tests;

use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

pub use pill::{LangOption, PillText};

use bridge::{clear_pick, command, pick_done, tell};
use pill::{is_google, is_local, valid_error_kind, valid_id, CMD_HOST, HOME, LABEL, START};

// Async: creating a window from a synchronous command deadlocks on Windows.
#[tauri::command]
pub async fn open_youtube_window(
  app: AppHandle,
  lang: String,
  langs: Vec<LangOption>,
  text: PillText,
  video: Option<String>,
  list: Option<String>,
) -> Result<(), String> {
  #[cfg(mobile)]
  return Err("unsupported".into());
  #[cfg(desktop)]
  open_desktop(app, lang, langs, text, first_page(video.as_deref(), list.as_deref())?)
}

// Where the window goes: YouTube's home, or one video (a playlist's 「预览」), built from
// checked ids only so the main window can never steer it anywhere else.
fn first_page(video: Option<&str>, list: Option<&str>) -> Result<Url, String> {
  let Some(v) = video else { return Url::parse(HOME).map_err(|e| e.to_string()) };
  if !valid_id(v) {
    return Err("bad video id".into());
  }
  let list = list.filter(|l| (2..=64).contains(&l.len()) && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
  let url = match list {
    Some(l) => format!("https://www.youtube.com/watch?v={v}&list={l}"),
    None => format!("https://www.youtube.com/watch?v={v}"),
  };
  Url::parse(&url).map_err(|e| e.to_string())
}

#[cfg(desktop)]
fn open_desktop(app: AppHandle, lang: String, langs: Vec<LangOption>, text: PillText, page: Url) -> Result<(), String> {
  if let Some(w) = app.get_webview_window(LABEL) {
    // Already open: a preview goes to its video; the plain entry leaves the page as it is.
    if page.as_str() != HOME {
      w.navigate(page).map_err(|e| e.to_string())?;
    }
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    return Ok(());
  }
  if langs.is_empty() {
    return Err("no languages".into());
  }
  let nonce = uuid::Uuid::new_v4().simple().to_string();
  let script = pill::build_pill_script(&nonce, &lang, &langs, &text)?;
  bridge::reset_session(nonce);

  let nav_app = app.clone();
  let win_app = app.clone();
  // Tauri lets the window's first origin read the asset protocol (every file the app may
  // play). Start on an address no page can ever have: not youtube.com, and not about:blank
  // either (on a Mac its origin is "null", which any sandboxed iframe also has).
  // on_navigation cancels it; then we go to YouTube.
  let blank = Url::parse(START).map_err(|e| e.to_string())?;
  #[allow(unused_mut)]
  let mut builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(blank))
    .title("YouTube · LinguaClip")
    .inner_size(1200.0, 800.0)
    .min_inner_size(640.0, 480.0)
    .initialization_script(script)
    .on_navigation(move |url| {
      if url.host_str() == Some(CMD_HOST) {
        let app = nav_app.clone();
        let url = url.clone();
        std::thread::spawn(move || command(&app, &url));
        return false;
      }
      !is_local(url)
    })
    .on_new_window(move |url, _features| {
      let app = win_app.clone();
      // Off the callback: it runs inside the webview's own event handler.
      std::thread::spawn(move || {
        if is_google(&url) {
          if let Some(w) = app.get_webview_window(LABEL) {
            let _ = w.navigate(url);
          }
        } else if !is_local(&url) && matches!(url.scheme(), "https" | "http") {
          let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
        }
      });
      tauri::webview::NewWindowResponse::Deny
    });
  // Its own cookies and storage, apart from the main window's.
  #[cfg(target_os = "macos")]
  {
    builder = builder.data_store_identifier(*b"linguaclip-ytweb");
  }
  #[cfg(windows)]
  {
    builder = builder.data_directory(crate::whisper_setup::parts_dir().with_file_name("youtube-web"));
  }
  let window = builder.build().map_err(|e| e.to_string())?;
  window.navigate(page).map_err(|e| e.to_string())?;
  crate::yt_update::maybe_update();
  Ok(())
}

// Closing the main window takes this one with it: a pick needs the main window.
pub fn close_with_main(app: &AppHandle) {
  #[cfg(desktop)]
  if let Some(w) = app.get_webview_window(LABEL) {
    let _ = w.close();
  }
}

// The main window's answer to a "youtube-pick": the card is saved (ok) or it is not.
#[tauri::command]
pub fn youtube_pick_done(app: AppHandle, id: String, ok: bool) {
  if valid_id(&id) {
    pick_done(&app, &id, ok);
  }
}

// The main window reports a download/login error for a picked video back to the pill.
#[tauri::command]
pub fn youtube_pick_error(app: AppHandle, id: String, kind: String, detail: Option<String>) {
  if !valid_id(&id) || !valid_error_kind(&kind) {
    return;
  }
  clear_pick(&id);
  tell(&app, serde_json::json!({ "kind": kind, "v": id, "detail": detail.unwrap_or_default() }));
}
