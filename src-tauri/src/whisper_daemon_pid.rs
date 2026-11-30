// Orphan `whisper-server` PID-file persistence, OS process identity verification, and stale cleanup.
use std::path::{Path, PathBuf};
use std::time::Duration;

const PID_FILE_NAME: &str = "whisper-daemon.pid";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PidFileRecord {
  pub(crate) server_pid: u32,
  pub(crate) owner_pid: Option<u32>,
}

pub(crate) fn parse_pid_file(text: &str) -> Option<PidFileRecord> {
  let mut parts = text.split_whitespace();
  let server_pid = parts.next()?.parse::<u32>().ok()?;
  if server_pid == 0 { return None; }
  let owner_pid = parts.next().and_then(|raw| raw.parse::<u32>().ok()).filter(|&p| p > 0);
  Some(PidFileRecord { server_pid, owner_pid })
}

pub(crate) fn default_pid_file() -> PathBuf {
  crate::whisper_setup::parts_dir().join(PID_FILE_NAME)
}

pub(crate) fn matches_whisper_server_name(raw: &str) -> bool {
  let trimmed = raw.trim().trim_matches('"');
  if trimmed.is_empty() { return false; }
  let base = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
  base.eq_ignore_ascii_case("whisper-server") || base.eq_ignore_ascii_case("whisper-server.exe")
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn parse_tasklist_csv_image(output: &str) -> Option<&str> {
  let line = output.lines().map(str::trim).find(|l| l.starts_with('"'))?;
  let rest = line.strip_prefix('"')?;
  let end = rest.find('"')?;
  Some(&rest[..end])
}

#[cfg(unix)]
pub(crate) fn unix_pid_comm(pid: u32) -> Option<String> {
  let out = crate::paths::command("ps")
    .args(["-p", &pid.to_string(), "-o", "comm="])
    .output()
    .ok()?;
  if !out.status.success() { return None; }
  let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
  (!s.is_empty()).then_some(s)
}

#[cfg(windows)]
pub(crate) fn windows_pid_image(pid: u32) -> Option<String> {
  let out = crate::paths::command("tasklist")
    .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
    .output()
    .ok()?;
  if !out.status.success() { return None; }
  let text = String::from_utf8_lossy(&out.stdout);
  parse_tasklist_csv_image(&text).map(str::to_string)
}

pub(crate) fn is_pid_alive(pid: u32) -> bool {
  if pid == 0 { return false; }
  if pid == std::process::id() { return true; }
  #[cfg(unix)]
  {
    return unix_pid_comm(pid).is_some();
  }
  #[cfg(windows)]
  {
    return windows_pid_image(pid).is_some();
  }
  #[cfg(not(any(unix, windows)))]
  {
    let _ = pid;
    false
  }
}

pub(crate) fn is_whisper_server_pid(pid: u32) -> bool {
  if pid == 0 || pid == std::process::id() { return false; }
  #[cfg(unix)]
  {
    return unix_pid_comm(pid).is_some_and(|comm| matches_whisper_server_name(&comm));
  }
  #[cfg(windows)]
  {
    return windows_pid_image(pid).is_some_and(|img| matches_whisper_server_name(&img));
  }
  #[cfg(not(any(unix, windows)))]
  {
    let _ = pid;
    false
  }
}

pub(crate) fn terminate_pid(pid: u32) {
  if pid == 0 || pid == std::process::id() { return; }
  #[cfg(unix)]
  {
    let _ = crate::paths::command("kill").args(["-TERM", &pid.to_string()]).output();
    for _ in 0..5 {
      if unix_pid_comm(pid).is_none() { return; }
      std::thread::sleep(Duration::from_millis(40));
    }
    if is_whisper_server_pid(pid) {
      let _ = crate::paths::command("kill").args(["-KILL", &pid.to_string()]).output();
    }
  }
  #[cfg(windows)]
  {
    let _ = crate::paths::command("taskkill").args(["/PID", &pid.to_string(), "/F"]).output();
  }
}

pub(crate) fn write_pid_file_with_owner(pid_path: &Path, server_pid: u32, owner_pid: u32) {
  if let Some(parent) = pid_path.parent() {
    let _ = std::fs::create_dir_all(parent);
  }
  let _ = std::fs::write(pid_path, format!("{server_pid} {owner_pid}\n"));
}

pub(crate) fn write_pid_file(pid_path: &Path, pid: u32) {
  write_pid_file_with_owner(pid_path, pid, std::process::id());
}

pub(crate) fn remove_pid_file_if_matches(pid_path: &Path, expected_pid: u32) {
  if let Ok(text) = std::fs::read_to_string(pid_path) {
    if parse_pid_file(&text).is_some_and(|r| r.server_pid == expected_pid) {
      let _ = std::fs::remove_file(pid_path);
    }
  }
}

pub(crate) fn cleanup_stale_pid_file_with(
  pid_path: &Path,
  current_pid: u32,
  is_owner_alive: impl Fn(u32) -> bool,
  is_target: impl Fn(u32) -> bool,
  terminate: impl Fn(u32),
) -> bool {
  let Ok(text) = std::fs::read_to_string(pid_path) else { return false; };
  let mut killed = false;
  if let Some(rec) = parse_pid_file(&text) {
    if let Some(owner_pid) = rec.owner_pid {
      if owner_pid != current_pid && is_owner_alive(owner_pid) {
        return false;
      }
    }
    if rec.server_pid > 0 && rec.server_pid != current_pid && is_target(rec.server_pid) {
      terminate(rec.server_pid);
      killed = true;
    }
  }
  let _ = std::fs::remove_file(pid_path);
  killed
}

pub(crate) fn cleanup_stale_on_startup() {
  let _ = cleanup_stale_pid_file_with(
    &default_pid_file(),
    std::process::id(),
    is_pid_alive,
    is_whisper_server_pid,
    terminate_pid,
  );
}
