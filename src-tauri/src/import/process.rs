// Subprocess execution with streaming output, cancellation, and helper tool PATH lookup.

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use crate::paths::home_dir;

pub(crate) fn tail_chars(s: &str, max: usize) -> String {
  let count = s.chars().count();
  if count <= max {
    return s.to_string();
  }
  s.chars().skip(count - max).collect()
}

// Finder-launched apps get a bare PATH; helper tools may still come from these dirs.
fn tool_dirs() -> Vec<PathBuf> {
  let home = home_dir().unwrap_or_default();
  let mut dirs: Vec<PathBuf> = vec![
    PathBuf::from("/opt/homebrew/bin"),
    home.join(".local/bin"),
    PathBuf::from("/usr/local/bin"),
  ];
  if let Some(path) = std::env::var_os("PATH") {
    dirs.extend(std::env::split_paths(&path));
  }
  dirs
}

pub(super) fn augmented_path() -> std::ffi::OsString {
  std::env::join_paths(tool_dirs()).unwrap_or_default()
}

pub(crate) fn find_bin(name: &str) -> Result<PathBuf, String> {
  for dir in tool_dirs() {
    let candidate = dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
    if candidate.is_file() {
      return Ok(candidate);
    }
  }
  Err(format!("missing:{name}"))
}

pub(crate) fn run_streaming(cmd: Command, on_line: impl FnMut(&str)) -> Result<(i32, String), String> {
  run_streaming_cancellable(
    cmd,
    on_line,
    |child| crate::import_queue::watch(child),
    || crate::import_queue::unwatch(),
    || crate::import_queue::check().is_err(),
  )
}

pub(crate) fn run_streaming_cancellable(
  mut cmd: Command,
  mut on_line: impl FnMut(&str),
  on_watch: impl FnOnce(&Arc<Mutex<std::process::Child>>),
  on_unwatch: impl FnOnce(),
  is_cancelled: impl Fn() -> bool,
) -> Result<(i32, String), String> {
  if is_cancelled() {
    return Err(crate::import_queue::CANCELLED.into());
  }
  cmd.stdout(Stdio::piped());
  cmd.stderr(Stdio::piped());
  // Its own process group, so a cancel also stops helpers it starts (a
  // single-file yt-dlp unpacks itself and runs as a child that holds our pipes).
  #[cfg(unix)]
  std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
  let mut child = cmd.spawn().map_err(|e| e.to_string())?;
  let stdout = child.stdout.take().ok_or_else(|| "no stdout".to_string())?;
  let stderr = child.stderr.take().ok_or_else(|| "no stderr".to_string())?;
  // Register child so cancellation kills it immediately.
  let child = Arc::new(Mutex::new(child));
  on_watch(&child);
  let (tx, rx) = mpsc::channel::<(bool, String)>();
  let tx_out = tx.clone();
  thread::spawn(move || {
    for line in BufReader::new(stdout).lines().flatten() {
      let _ = tx_out.send((false, line));
    }
  });
  thread::spawn(move || {
    for line in BufReader::new(stderr).lines().flatten() {
      let _ = tx.send((true, line));
    }
  });
  let mut err_acc = String::new();
  loop {
    match rx.recv_timeout(Duration::from_millis(100)) {
      Ok((is_err, line)) => {
        on_line(&line);
        if is_err {
          err_acc.push_str(&line);
          err_acc.push('\n');
        }
        if is_cancelled() {
          crate::import_queue::kill(&child);
          break;
        }
      }
      // Cancelled: don't wait for whatever still holds the pipes.
      Err(RecvTimeoutError::Timeout) if is_cancelled() => {
        crate::import_queue::kill(&child);
        break;
      }
      Err(RecvTimeoutError::Timeout) => {}
      Err(RecvTimeoutError::Disconnected) => break,
    }
  }
  // Polled, never held across a wait, so cancel can't block on this lock.
  let status = loop {
    match child.lock().unwrap_or_else(PoisonError::into_inner).try_wait() {
      Ok(Some(status)) => break Ok(status),
      Ok(None) => {}
      Err(e) => break Err(e),
    }
    thread::sleep(Duration::from_millis(50));
  };
  on_unwatch();
  let code = status.map_err(|e| e.to_string())?.code().unwrap_or(-1);
  // yt-dlp puts the useful part at the start of its last "ERROR:" line, so keep
  // the head of that line; other tools get the plain tail.
  let summary = match err_acc.rfind("ERROR:") {
    Some(i) => err_acc[i..].lines().next().unwrap_or("").chars().take(300).collect(),
    None => tail_chars(&err_acc, 300),
  };
  Ok((code, summary))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn yt_dlp_error_tail_keeps_the_head_of_the_last_error_line() {
    assert_eq!(tail_chars("abcdef", 3), "def");
    assert_eq!(tail_chars("ab", 5), "ab");
  }
}
