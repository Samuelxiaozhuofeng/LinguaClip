// YouTube window floating pill config, script injection, and URL/parameter validation (docs/youtube.md).
use serde::{Deserialize, Serialize};
use tauri::Url;

pub(super) const LABEL: &str = "youtube";
pub(super) const CMD_HOST: &str = "linguaclip.invalid";
pub(super) const HOME: &str = "https://www.youtube.com/";
pub(super) const START: &str = "https://linguaclip.invalid/";
// What the add-video dialog offers (utils/importLangs.ts); anything else is dropped.
pub(super) const LANGS: &[&str] = &["en", "es", "ja", "zh", "fr", "de", "ko", "no", "auto"];

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PillText {
  practice: String,
  lang_hint: String,
  confirm_title: String,
  confirm_body: String,
  install: String,
  not_now: String,
  installing: String,
  failed: String,
  retry: String,
  adding: String,
  added: String,
  not_added: String,
  try_again: String,
  back_home: String,
  need_login_title: String,
  need_login_body: String,
  login_btn: String,
  login_opened_body: String,
  no_chrome_body: String,
  win_login_title: String,
  win_login_body: String,
  download_failed_title: String,
  retrying: String,
  dismiss: String,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct LangOption {
  code: String,
  label: String,
}

#[derive(Serialize)]
struct PillConfig<'a> {
  nonce: &'a str,
  lang: &'a str,
  langs: &'a [LangOption],
  text: &'a PillText,
}

#[cfg(desktop)]
pub(super) fn build_pill_script(
  nonce: &str,
  lang: &str,
  langs: &[LangOption],
  text: &PillText,
) -> Result<String, String> {
  let config = serde_json::to_string(&PillConfig { nonce, lang, langs, text }).map_err(|e| e.to_string())?;
  Ok(include_str!("../youtube_pill.js").replace("__LC_CONFIG__", &config))
}

// Any local origin would be treated as our own page and handed every command.
pub(super) fn is_local(url: &Url) -> bool {
  match url.scheme() {
    "http" | "https" | "ws" | "wss" => {
      let host = url.host_str().unwrap_or("").trim_end_matches('.').to_ascii_lowercase();
      host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host == "127.0.0.1"
        || host == "0.0.0.0"
        || host == "[::1]"
        || host == "::1"
    }
    "about" | "blob" | "data" | "javascript" => false,
    _ => true, // tauri:, ipc:, asset:, file:, our own schemes, anything unknown
  }
}

pub(super) fn is_google(url: &Url) -> bool {
  if url.scheme() != "https" {
    return false;
  }
  let host = url.host_str().unwrap_or("").to_ascii_lowercase();
  ["youtube.com", "youtu.be", "google.com"]
    .iter()
    .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

pub(super) fn valid_id(id: &str) -> bool {
  id.len() == 11 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(super) fn valid_error_kind(kind: &str) -> bool {
  matches!(kind, "needLogin" | "winLogin" | "dlError")
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn login_reply(id: &str, result: Result<(), String>) -> serde_json::Value {
  match result {
    Ok(()) => serde_json::json!({ "kind": "loginOpened", "v": id }),
    Err(e) if e.contains("missing:") => serde_json::json!({ "kind": "noChrome", "v": id }),
    Err(e) => serde_json::json!({ "kind": "dlError", "v": id, "detail": e }),
  }
}

pub(super) fn param(url: &Url, key: &str) -> Option<String> {
  url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

#[cfg(test)]
mod tests {
  #[test]
  fn pill_script_supports_dark_color_scheme() {
    let script = include_str!("../youtube_pill.js");
    let (_, dark_part) = script
      .split_once("@media (prefers-color-scheme: dark)")
      .expect("youtube_pill.js must define @media (prefers-color-scheme: dark)");
    assert!(dark_part.contains("color-scheme: dark"), "dark block must set color-scheme: dark");
    assert!(dark_part.contains("#2F2C2A"), "dark pill surface must use #2F2C2A");
    assert!(dark_part.contains("#EDEBE9"), "dark pill text must use #EDEBE9");
    assert!(dark_part.contains("#252321"), "dark pill controls/bar must use #252321");
  }
}
