// Downloads one `Asset` (whisper-cli, models, yt-dlp, dictionaries…) into a
// folder: tries each URL in turn, resumes a `.part` file, gives up on a stalled
// connection after 30s, verifies size + sha256, unpacks zips and marks the
// whisper binaries executable. Split out of whisper_setup.rs (same behaviour).
use std::io::Write;
use std::path::Path;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri_plugin_http::reqwest;

use crate::whisper_setup::Asset;

const STALL: Duration = Duration::from_secs(30);

#[cfg(unix)]
fn is_unix_whisper_bin(name: &str) -> bool {
  name == crate::whisper_setup::WHISPER_CLI.name || name == "whisper-server"
}

#[cfg(unix)]
fn chmod_exec(path: &Path) -> Result<(), String> {
  use std::os::unix::fs::PermissionsExt;
  std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
    .map_err(|e| format!("setup:{e}"))
}

pub(crate) async fn fetch(asset: &Asset, dir: &Path, on_bytes: impl FnMut(u64)) -> Result<(), String> {
  fetch_cancellable(asset, dir, None, on_bytes).await
}

pub(crate) async fn fetch_cancellable(
  asset: &Asset,
  dir: &Path,
  cancel: Option<&tokio::sync::watch::Receiver<bool>>,
  mut on_bytes: impl FnMut(u64),
) -> Result<(), String> {
  if cancel.is_some_and(|rx| *rx.borrow()) {
    return Err("cancelled".into());
  }
  let part = dir.join(format!("{}.part", asset.name));
  let mut builder = reqwest::Client::builder().connect_timeout(Duration::from_secs(15));
  if asset.urls.iter().all(|u| u.starts_with("http://127.0.0.1")) {
    builder = builder.no_proxy();
  }
  let client = builder.build().map_err(|e| format!("setup:{e}"))?;
  let mut last_err = String::new();
  for url in asset.urls {
    if cancel.is_some_and(|rx| *rx.borrow()) {
      return Err("cancelled".into());
    }
    match fetch_from(&client, url, &part, asset.size, cancel, &mut on_bytes).await {
      Ok(()) if verified(&part, asset) => {
        last_err.clear();
        break;
      }
      Ok(()) => {
        // A corrupt file would never resume into a good one: drop it and let
        // the next URL start from zero.
        let _ = std::fs::remove_file(&part);
        last_err = format!("{} checksum mismatch", asset.name);
      }
      Err(e) if e == "cancelled" => return Err(e),
      Err(e) => last_err = e,
    }
  }
  if !last_err.is_empty() {
    return Err(format!("setup:{last_err}"));
  }
  #[cfg(unix)]
  if is_unix_whisper_bin(asset.name) {
    chmod_exec(&part)?;
  }
  let done = dir.join(asset.name);
  std::fs::rename(&part, &done).map_err(|e| format!("setup:{e}"))?;
  if asset.name.ends_with(".zip") {
    unzip(&done, dir)?;
    let _ = std::fs::remove_file(&done);
    #[cfg(unix)]
    for rel in ["whisper-cli", "whisper-server", "Release/whisper-cli", "Release/whisper-server"] {
      let bin = dir.join(rel);
      if bin.is_file() {
        chmod_exec(&bin)?;
      }
    }
  }
  Ok(())
}

// Windows 10+ ships bsdtar, which reads zip files; macOS has ditto.
fn unzip(zip: &Path, dir: &Path) -> Result<(), String> {
  #[cfg(windows)]
  let mut cmd = {
    let root = std::env::var_os("SystemRoot").map(std::path::PathBuf::from).unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
    let mut c = crate::paths::command(root.join(r"System32\tar.exe"));
    c.arg("-xf").arg(zip).arg("-C").arg(dir);
    c
  };
  #[cfg(not(windows))]
  let mut cmd = {
    let mut c = crate::paths::command("/usr/bin/ditto");
    c.args(["-x", "-k"]).arg(zip).arg(dir);
    c
  };
  let out = cmd
    .output()
    .map_err(|e| format!("setup:unzip {e}"))?;
  if !out.status.success() {
    return Err(format!("setup:unzip {}", String::from_utf8_lossy(&out.stderr).trim()));
  }
  Ok(())
}

fn verified(path: &Path, asset: &Asset) -> bool {
  let Ok(mut file) = std::fs::File::open(path) else { return false };
  let mut hasher = Sha256::new();
  let Ok(len) = std::io::copy(&mut file, &mut hasher) else { return false };
  let digest: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
  len == asset.size && digest == asset.sha256
}

async fn wait_or_cancel<T>(
  cancel: Option<&tokio::sync::watch::Receiver<bool>>,
  dur: Duration,
  fut: impl std::future::Future<Output = T>,
) -> Result<T, &'static str> {
  if let Some(rx) = cancel {
    if *rx.borrow() {
      return Err("cancelled");
    }
    let mut rx = rx.clone();
    tokio::select! {
      biased;
      _ = rx.wait_for(|&v| v) => Err("cancelled"),
      res = tokio::time::timeout(dur, fut) => res.map_err(|_| "timeout"),
    }
  } else {
    tokio::time::timeout(dur, fut).await.map_err(|_| "timeout")
  }
}

// Resumes from whatever `part` already holds. A stalled connection (no answer or
// no bytes for 30s) counts as a failure so the next URL gets its turn.
async fn fetch_from(
  client: &reqwest::Client,
  url: &str,
  part: &Path,
  size: u64,
  cancel: Option<&tokio::sync::watch::Receiver<bool>>,
  on_bytes: &mut impl FnMut(u64),
) -> Result<(), String> {
  if cancel.is_some_and(|rx| *rx.borrow()) {
    return Err("cancelled".into());
  }
  let mut have = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
  if have > size {
    let _ = std::fs::remove_file(part);
    have = 0;
  }
  if have == size {
    return Ok(());
  }
  let mut req = client.get(url);
  if have > 0 {
    req = req.header("Range", format!("bytes={have}-"));
  }
  let mut res = wait_or_cancel(cancel, STALL, req.send())
    .await
    .map_err(|kind| if kind == "cancelled" { "cancelled".to_string() } else { "no response".to_string() })?
    .map_err(|e| e.to_string())?;
  let status = res.status().as_u16();
  let append = match status {
    206 => true,
    200 => false,
    _ => return Err(format!("HTTP {status}")),
  };
  if !append {
    have = 0;
  }
  let mut file = std::fs::OpenOptions::new()
    .create(true)
    .write(true)
    .append(append)
    .truncate(!append)
    .open(part)
    .map_err(|e| e.to_string())?;
  on_bytes(have);
  loop {
    let chunk = wait_or_cancel(cancel, STALL, res.chunk())
      .await
      .map_err(|kind| if kind == "cancelled" { "cancelled".to_string() } else { "download stalled".to_string() })?
      .map_err(|e| e.to_string())?;
    let Some(chunk) = chunk else { break };
    file.write_all(&chunk).map_err(|e| e.to_string())?;
    have += chunk.len() as u64;
    on_bytes(have);
  }
  if have != size {
    return Err(format!("incomplete: {have}/{size} bytes"));
  }
  Ok(())
}
