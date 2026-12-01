// Unit tests for src-tauri/src/whisper_daemon.rs (loopback bind, idle reap, orphan PID cleanup).
use super::desktop::*;
use super::pid::*;
use super::*;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

#[test]
fn loopback_bind_validation_rejects_non_loopback() {
  assert!(validate_bind_addr(&SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).is_ok());
  assert!(validate_bind_addr(&SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 8123)).is_ok());
  assert!(validate_bind_addr(&SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 8123)).is_err());
  assert!(validate_bind_addr(&SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10)), 8123)).is_err());
  assert!(validate_bind_addr(&SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 8123)).is_err());

  let port = reserve_loopback_port().expect("ephemeral loopback port");
  assert!(port > 0);
  let args = build_server_args(Path::new("/tmp/ggml-small.bin"), port);
  assert!(args.contains(&"127.0.0.1".to_string()));
  assert!(!args.contains(&"0.0.0.0".to_string()));
  assert!(args.contains(&port.to_string()));
  let t_pos = args.iter().position(|a| a == "-t").expect("must pass -t threads");
  let threads: usize = args.get(t_pos + 1).expect("thread count after -t").parse().expect("numeric thread count");
  assert!(threads >= 1, "thread count must be positive");
}

#[test]
fn server_candidates_prioritize_vulkan_only_when_enabled() {
  let parts = Path::new("/tmp/whisper-parts");
  let vk = server_candidates(parts, "whisper-server.exe", true);
  assert_eq!(vk[0], parts.join("vulkan").join("whisper-server.exe"));
  assert!(is_vulkan_binary(&vk[0]));
  assert!(!is_vulkan_binary(&vk[1]));
  assert!(!is_vulkan_binary(&vk[2]));

  let cpu = server_candidates(parts, "whisper-server.exe", false);
  assert!(cpu.iter().all(|p| !is_vulkan_binary(p)), "CPU mode must not pick vulkan/ binary");
  assert_eq!(cpu[0], parts.join("whisper-server.exe"));
  assert_eq!(cpu[1], parts.join("Release").join("whisper-server.exe"));

  assert!(
    STARTUP_WAIT >= Duration::from_secs(12) && STARTUP_WAIT <= Duration::from_secs(15),
    "STARTUP_WAIT must be 12-15s, got {:?}",
    STARTUP_WAIT
  );
}

#[test]
fn idle_timeout_expiration_logic_and_reap() {
  assert_eq!(IDLE_TIMEOUT, Duration::from_secs(300));
  let base = Instant::now();
  assert!(!is_idle_expired(base, base + Duration::from_secs(299), IDLE_TIMEOUT));
  assert!(is_idle_expired(base, base + Duration::from_secs(300), IDLE_TIMEOUT));
  assert!(is_idle_expired(base, base + Duration::from_secs(420), IDLE_TIMEOUT));
  assert!(!is_idle_expired(base + Duration::from_secs(10), base, IDLE_TIMEOUT));

  #[cfg(unix)]
  {
    let child = std::process::Command::new("sleep").arg("60").spawn().expect("spawn dummy sleep child");
    let mut mgr = DaemonManager::default();
    mgr.attach_for_test(RunningDaemon::new_for_test(child, 45678, base, Duration::from_secs(300), 1));
    assert!(!mgr.reap_if_idle(base + Duration::from_secs(299)));
    assert!(mgr.is_running_for_test());
    assert!(mgr.reap_if_idle(base + Duration::from_secs(300)));
    assert!(!mgr.is_running_for_test());
  }
}

#[test]
fn missing_binary_and_model_fallback_gracefully() {
  let dir = std::env::temp_dir().join(format!("lc-wdaemon-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  let fake_model = dir.join("ggml-small.bin");
  let fake_bin = dir.join("whisper-server");
  std::fs::write(&fake_model, b"model").unwrap();
  std::fs::write(&fake_bin, b"bin").unwrap();

  let mut mgr = DaemonManager::with_pid_file_for_test(dir.join("whisper-daemon.pid"));
  assert_eq!(mgr.start_with_paths(None, Some(fake_model.clone()), IDLE_TIMEOUT).unwrap_err(), "missing:whisper-server");
  assert_eq!(mgr.start_with_paths(Some(dir.join("absent")), Some(fake_model), IDLE_TIMEOUT).unwrap_err(), "missing:whisper-server");
  assert_eq!(mgr.start_with_paths(Some(fake_bin), None, IDLE_TIMEOUT).unwrap_err(), "missing:model");
  assert_eq!(mgr.start_with_paths(Some(PathBuf::from("/nonexistent/bin")), None, IDLE_TIMEOUT).unwrap_err(), "missing:whisper-server");
  let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn status_and_stop_commands_work_cleanly() {
  let s = whisper_daemon_status(Some("standard".into()), None);
  assert_eq!(s.idle_timeout_secs, 300);
  assert!(!s.running);
  assert_eq!(s.endpoint, None);
  let stopped = whisper_daemon_stop();
  assert!(!stopped.running);
  assert_eq!(stopped.endpoint, None);
}

#[test]
fn process_identity_check_and_stale_pid_cleanup_only_kills_verified_whisper_server() {
  assert!(matches_whisper_server_name("whisper-server"));
  assert!(matches_whisper_server_name("/opt/homebrew/bin/whisper-server"));
  assert!(matches_whisper_server_name(r"C:\Users\me\AppData\Local\com.linguaclip.app\whisper\Release\whisper-server.exe"));
  assert!(matches_whisper_server_name("WHISPER-SERVER.EXE"));
  assert!(!matches_whisper_server_name("/usr/bin/grep"));
  assert!(!matches_whisper_server_name("chrome.exe"));
  assert!(!matches_whisper_server_name(""));

  let csv = "\"whisper-server.exe\",\"12345\",\"Console\",\"1\",\"512,000 K\"\r\n";
  assert_eq!(parse_tasklist_csv_image(csv), Some("whisper-server.exe"));
  assert_eq!(parse_tasklist_csv_image("INFO: No tasks are running which match the specified criteria.\r\n"), None);

  let dir = std::env::temp_dir().join(format!("lc-wdaemon-stale-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  let pid_file = dir.join("whisper-daemon.pid");

  // 1. Verified whisper-server PID -> terminated and pid file removed.
  write_pid_file(&pid_file, 999_001);
  let killed_pid = AtomicU32::new(0);
  let killed = cleanup_stale_pid_file_with(&pid_file, std::process::id(), |_| false, |p| p == 999_001, |p| killed_pid.store(p, Ordering::SeqCst));
  assert!(killed);
  assert_eq!(killed_pid.load(Ordering::SeqCst), 999_001);
  assert!(!pid_file.exists());

  // 2. Recycled PID belonging to a different process -> NOT terminated, pid file still cleaned.
  write_pid_file(&pid_file, 999_002);
  let killed_pid2 = AtomicU32::new(0);
  let killed2 = cleanup_stale_pid_file_with(&pid_file, std::process::id(), |_| false, |_| false, |p| killed_pid2.store(p, Ordering::SeqCst));
  assert!(!killed2);
  assert_eq!(killed_pid2.load(Ordering::SeqCst), 0);
  assert!(!pid_file.exists());

  // 3. Current process PID -> NEVER terminated.
  write_pid_file(&pid_file, std::process::id());
  let killed_self = AtomicU32::new(0);
  let killed3 = cleanup_stale_pid_file_with(&pid_file, std::process::id(), |_| false, |_| true, |p| killed_self.store(p, Ordering::SeqCst));
  assert!(!killed3);
  assert_eq!(killed_self.load(Ordering::SeqCst), 0);
  assert!(!pid_file.exists());

  let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn spawning_daemon_records_pid_file_and_cleans_up_on_stop() {
  let dir = std::env::temp_dir().join(format!("lc-wdaemon-pid-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  let fake_model = dir.join("ggml-small.bin");
  let fake_bin = dir.join("whisper-server");
  let pid_file = dir.join("whisper-daemon.pid");
  std::fs::write(&fake_model, b"model").unwrap();
  std::fs::write(&fake_bin, b"#!/bin/sh\nsleep 30\n").unwrap();
  use std::os::unix::fs::PermissionsExt;
  std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

  let mut mgr = DaemonManager::with_pid_file_for_test(pid_file.clone());
  let (st, _gen) = mgr.start_with_paths(Some(fake_bin), Some(fake_model), IDLE_TIMEOUT).expect("spawn fake server");
  assert!(st.running);
  assert!(pid_file.is_file(), "B10: pid file must be written on daemon spawn");
  let recorded = parse_pid_file(&std::fs::read_to_string(&pid_file).unwrap()).expect("parse pid file");
  assert!(recorded.server_pid > 0);
  assert_eq!(recorded.owner_pid, Some(std::process::id()));
  mgr.stop();
  assert!(!pid_file.exists(), "B10: pid file must be removed on clean stop");

  // Also verify real orphan termination on Unix using a dummy sleep child.
  let mut orphan = std::process::Command::new("sleep").arg("30").spawn().expect("spawn orphan sleep");
  let orphan_pid = orphan.id();
  write_pid_file(&pid_file, orphan_pid);
  let reaped = cleanup_stale_pid_file_with(
    &pid_file,
    std::process::id(),
    |_| false,
    |p| unix_pid_comm(p).is_some_and(|c| c.rsplit('/').next() == Some("sleep")),
    terminate_pid,
  );
  assert!(reaped, "B10: verified orphan process must be terminated");
  assert!(!pid_file.exists(), "B10: stale pid file must be deleted");
  let _ = orphan.wait();
  assert!(unix_pid_comm(orphan_pid).is_none(), "B10: orphan process must no longer be running");

  let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pid_file_records_owner_pid_and_protects_live_sibling_instance() {
  let dir = std::env::temp_dir().join(format!("lc-wdaemon-owner-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  let pid_file = dir.join("whisper-daemon.pid");

  // 1. write_pid_file records both server_pid and current App owner_pid.
  write_pid_file(&pid_file, 999_100);
  let raw = std::fs::read_to_string(&pid_file).unwrap();
  let tokens: Vec<&str> = raw.split_whitespace().collect();
  assert_eq!(tokens.len(), 2, "pid file must record both server pid and owner app pid, got: {raw:?}");
  assert_eq!(tokens[0], "999100");
  assert_eq!(tokens[1], std::process::id().to_string());
  assert_eq!(
    parse_pid_file(&raw),
    Some(PidFileRecord { server_pid: 999_100, owner_pid: Some(std::process::id()) }),
  );
  // remove_pid_file_if_matches works with the two-PID format.
  remove_pid_file_if_matches(&pid_file, 999_999);
  assert!(pid_file.exists());
  remove_pid_file_if_matches(&pid_file, 999_100);
  assert!(!pid_file.exists());

  // 2. Live sibling App instance (owner_pid != current_pid and alive): MUST NOT kill server or remove pid file.
  write_pid_file_with_owner(&pid_file, 999_101, 888_001);
  let checked_target = AtomicU32::new(0);
  let killed_sibling = AtomicU32::new(0);
  let res_live = cleanup_stale_pid_file_with(
    &pid_file,
    777_002,
    |owner| owner == 888_001,
    |p| { checked_target.store(p, Ordering::SeqCst); true },
    |p| killed_sibling.store(p, Ordering::SeqCst),
  );
  assert!(!res_live, "live sibling instance's daemon must NOT be killed");
  assert_eq!(checked_target.load(Ordering::SeqCst), 0, "must short-circuit before probing server pid");
  assert_eq!(killed_sibling.load(Ordering::SeqCst), 0);
  assert!(pid_file.exists(), "pid file owned by live sibling instance must NOT be removed");

  // 3. Dead sibling App instance (owner_pid != current_pid and NOT alive): cleans up orphan server + removes pid file.
  let killed_orphan = AtomicU32::new(0);
  let res_dead = cleanup_stale_pid_file_with(
    &pid_file,
    777_002,
    |_| false,
    |p| p == 999_101,
    |p| killed_orphan.store(p, Ordering::SeqCst),
  );
  assert!(res_dead, "orphan server from crashed sibling instance must be cleaned up");
  assert_eq!(killed_orphan.load(Ordering::SeqCst), 999_101);
  assert!(!pid_file.exists());

  // 4. Same App instance (owner_pid == current_pid): still cleans up stale server even though owner is alive.
  write_pid_file_with_owner(&pid_file, 999_102, 777_002);
  let killed_same = AtomicU32::new(0);
  let res_same = cleanup_stale_pid_file_with(
    &pid_file,
    777_002,
    |_| true,
    |p| p == 999_102,
    |p| killed_same.store(p, Ordering::SeqCst),
  );
  assert!(res_same);
  assert_eq!(killed_same.load(Ordering::SeqCst), 999_102);
  assert!(!pid_file.exists());

  // 5. Legacy single-number PID file format remains backward compatible.
  std::fs::write(&pid_file, "999103\n").unwrap();
  assert_eq!(parse_pid_file("999103\n"), Some(PidFileRecord { server_pid: 999_103, owner_pid: None }));
  let killed_legacy = AtomicU32::new(0);
  let res_legacy = cleanup_stale_pid_file_with(
    &pid_file,
    777_002,
    |_| true,
    |p| p == 999_103,
    |p| killed_legacy.store(p, Ordering::SeqCst),
  );
  assert!(res_legacy, "legacy single-PID file must still be cleaned up");
  assert_eq!(killed_legacy.load(Ordering::SeqCst), 999_103);
  assert!(!pid_file.exists());

  // Verify real is_pid_alive check on current process (never spawns or kills anything).
  assert!(is_pid_alive(std::process::id()));
  assert!(!is_pid_alive(0));

  let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn startup_timeout_kills_hung_daemon_and_removes_pid_file() {
  let dir = std::env::temp_dir().join(format!("lc-wdaemon-timeout-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  let fake_model = dir.join("ggml-base-q5_1.bin");
  let fake_bin = dir.join("whisper-server");
  let pid_file = dir.join("whisper-daemon.pid");
  std::fs::write(&fake_model, b"model").unwrap();
  std::fs::write(&fake_bin, b"#!/bin/sh\nsleep 30\n").unwrap();
  use std::os::unix::fs::PermissionsExt;
  std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

  let mgr = std::sync::Mutex::new(DaemonManager::with_pid_file_for_test(pid_file.clone()));
  let (port, gen) = {
    let mut guard = mgr.lock().unwrap();
    let (_st, _) = guard.start_with_paths(Some(fake_bin), Some(fake_model), IDLE_TIMEOUT).unwrap();
    guard.running_port_and_gen_for_test().unwrap()
  };
  let recorded = parse_pid_file(&std::fs::read_to_string(&pid_file).unwrap()).unwrap();
  let state = wait_loopback_ready_in(&mgr, port, gen, Duration::from_millis(160), None);
  assert_eq!(state, ReadyState::TimedOutOrDead);
  assert!(!mgr.lock().unwrap().is_running_for_test(), "timed-out daemon must be cleared");
  assert!(!pid_file.exists(), "pid file must be removed after timeout kill");
  assert!(!is_pid_alive(recorded.server_pid), "hung child process must be killed on startup timeout");
  let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn daemon_http_inference_aborts_promptly_on_cancel() {
  let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
  let port = listener.local_addr().unwrap().port();
  let srv = std::thread::spawn(move || {
    if let Ok((_stream, _)) = listener.accept() {
      std::thread::sleep(Duration::from_secs(3));
    }
  });
  let cancel = std::sync::Arc::new(crate::speak_asr::JobCancel::new(false));
  let cancel_bg = cancel.clone();
  std::thread::spawn(move || {
    std::thread::sleep(Duration::from_millis(120));
    cancel_bg.cancel();
  });
  let started = Instant::now();
  let res = post_inference_to_endpoint_cancellable(
    &format!("http://127.0.0.1:{port}"),
    b"RIFFdemo",
    Some("en"),
    Some(&cancel),
  );
  assert!(res.is_err(), "must return Cancelled error when aborted mid-request");
  assert!(started.elapsed() < Duration::from_secs(2), "cancel must abort promptly");
  let _ = srv.join();
}
