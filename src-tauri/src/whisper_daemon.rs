// Optional desktop local whisper-server daemon (B2.3):
// Strictly loopback-only (`127.0.0.1:0`, NEVER `0.0.0.0`), reuses already-installed
// Whisper `.bin` model from `whisper_setup` / `speak_asr`, auto-terminates after 5 minutes idle,
// and gracefully reports unavailable when `whisper-server` is not installed.
use std::time::Duration;

pub const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
pub(crate) const STARTUP_WAIT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
  pub available: bool,
  pub running: bool,
  pub endpoint: Option<String>,
  pub model: Option<String>,
  pub server_path: Option<String>,
  pub idle_timeout_secs: u64,
}

#[cfg(not(target_os = "android"))]
pub(crate) enum DaemonOutcome {
  Words(Vec<crate::import::Word>),
  Unavailable,
  Cancelled,
}

#[cfg(not(target_os = "android"))]
#[path = "whisper_daemon_pid.rs"]
mod pid;

#[cfg(not(target_os = "android"))]
#[path = "whisper_daemon_http.rs"]
mod http;

#[cfg(not(target_os = "android"))]
mod desktop {
  pub(crate) use super::http::post_inference_to_endpoint_cancellable;
  #[cfg(test)]
  pub(crate) use super::http::{parse_inference_json, post_inference_to_endpoint};
  use super::pid::{
    cleanup_stale_pid_file_with, default_pid_file, is_pid_alive, is_whisper_server_pid,
    remove_pid_file_if_matches, terminate_pid, write_pid_file,
  };
  pub(crate) use super::pid::cleanup_stale_on_startup;
  use super::{DaemonOutcome, DaemonStatus, IDLE_TIMEOUT, STARTUP_WAIT};
  use crate::speak_asr::JobCancel;
  use crate::whisper_setup::{self, Tier};
  use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
  use std::path::{Path, PathBuf};
  use std::process::{Child, Stdio};
  use std::sync::{Mutex, OnceLock};
  use std::time::{Duration, Instant};

  const LOOPBACK_HOST: &str = "127.0.0.1";
  const WATCHDOG_POLL: Duration = Duration::from_secs(10);

  #[derive(Debug, Clone, Copy, PartialEq, Eq)]
  pub(crate) enum ReadyState {
    Ready,
    TimedOutOrDead,
    Cancelled,
  }

  pub(crate) fn validate_bind_addr(addr: &SocketAddr) -> Result<(), String> {
    match addr.ip() {
      IpAddr::V4(ip) if ip == Ipv4Addr::LOCALHOST => Ok(()),
      other => Err(format!("whisper_daemon:refused non-loopback bind {other}")),
    }
  }

  pub(crate) fn reserve_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
      .map_err(|e| format!("whisper_daemon:bind {e}"))?;
    let local = listener.local_addr().map_err(|e| format!("whisper_daemon:addr {e}"))?;
    validate_bind_addr(&local)?;
    let port = local.port();
    if port == 0 {
      return Err("whisper_daemon:ephemeral port zero".into());
    }
    drop(listener);
    Ok(port)
  }

  pub(crate) fn is_idle_expired(last_used: Instant, now: Instant, timeout: Duration) -> bool {
    now.checked_duration_since(last_used).is_some_and(|d| d >= timeout)
  }

  pub(crate) fn default_threads() -> usize {
    std::thread::available_parallelism().map_or(4, |n| n.get())
  }

  pub(crate) fn build_server_args(model: &Path, port: u16) -> Vec<String> {
    vec![
      "-t".into(), default_threads().to_string(),
      "-m".into(), model.to_string_lossy().into_owned(),
      "--host".into(), LOOPBACK_HOST.into(),
      "--port".into(), port.to_string(),
    ]
  }

  pub(crate) fn is_vulkan_binary(path: &Path) -> bool {
    path.parent().and_then(Path::file_name).is_some_and(|d| d == "vulkan")
  }

  pub(crate) fn server_candidates(parts: &Path, exe: &str, use_vulkan: bool) -> Vec<PathBuf> {
    if use_vulkan {
      vec![parts.join("vulkan").join(exe), parts.join(exe), parts.join("Release").join(exe)]
    } else {
      vec![parts.join(exe), parts.join("Release").join(exe)]
    }
  }

  pub(crate) fn find_whisper_server_for(gpu: bool) -> Option<PathBuf> {
    let exe = if cfg!(windows) { "whisper-server.exe" } else { "whisper-server" };
    let parts = whisper_setup::parts_dir();
    server_candidates(&parts, exe, whisper_setup::wants_vulkan(gpu))
      .into_iter()
      .find(|p| p.is_file())
      .or_else(|| crate::import::find_bin("whisper-server").ok())
  }

  pub(crate) fn find_installed_model(model: Option<&str>) -> Option<PathBuf> {
    if model.map(str::trim) == Some("base") {
      return crate::speak_asr::find_base_model();
    }
    let tier = model.and_then(|m| Tier::parse(m).ok()).unwrap_or(Tier::Standard);
    if let Some(p) = whisper_setup::find_model(tier) {
      return Some(p);
    }
    let parts_dir = whisper_setup::parts_dir();
    let cache_dir = crate::paths::home_dir().unwrap_or_default().join(".cache/whisper.cpp");
    let names: &[&str] = match tier {
      Tier::Standard => &["ggml-large-v3-turbo-q5_0.bin", "ggml-large-v3-turbo.bin"],
      Tier::Light => &["ggml-small-q5_1.bin", "ggml-small.bin"],
    };
    for name in names {
      for dir in [&parts_dir, &cache_dir] {
        let p = dir.join(name);
        if p.is_file() { return Some(p); }
      }
    }
    None
  }

  pub(crate) struct RunningDaemon {
    child: Child,
    port: u16,
    model: PathBuf,
    server: PathBuf,
    vk_device: Option<String>,
    pid_file: Option<PathBuf>,
    started_at: Instant,
    ready: bool,
    last_used: Instant,
    idle_timeout: Duration,
    generation: u64,
  }

  impl RunningDaemon {
    #[cfg(test)]
    pub(crate) fn new_for_test(child: Child, port: u16, last_used: Instant, idle_timeout: Duration, generation: u64) -> Self {
      Self {
        child, port, model: PathBuf::from("test-model.bin"), server: PathBuf::from("whisper-server"),
        vk_device: None, pid_file: None, started_at: last_used, ready: false, last_used, idle_timeout, generation,
      }
    }
    fn is_alive(&mut self) -> bool { matches!(self.child.try_wait(), Ok(None)) }
    fn endpoint(&self) -> String { format!("http://{LOOPBACK_HOST}:{}", self.port) }
    fn to_status(&self) -> DaemonStatus {
      DaemonStatus {
        available: true, running: true, endpoint: Some(self.endpoint()),
        model: Some(self.model.to_string_lossy().into_owned()),
        server_path: Some(self.server.to_string_lossy().into_owned()),
        idle_timeout_secs: self.idle_timeout.as_secs(),
      }
    }
  }

  impl Drop for RunningDaemon {
    fn drop(&mut self) {
      let pid = self.child.id();
      let _ = self.child.kill();
      let _ = self.child.wait();
      if let Some(pid_path) = self.pid_file.as_deref() {
        remove_pid_file_if_matches(pid_path, pid);
      }
    }
  }

  #[derive(Default)]
  pub(crate) struct DaemonManager {
    running: Option<RunningDaemon>,
    generation: u64,
    pid_file_override: Option<PathBuf>,
  }

  impl DaemonManager {
    fn pid_file(&self) -> PathBuf {
      self.pid_file_override.clone().unwrap_or_else(default_pid_file)
    }
    #[cfg(test)]
    pub(crate) fn with_pid_file_for_test(pid_file: PathBuf) -> Self {
      Self { running: None, generation: 0, pid_file_override: Some(pid_file) }
    }
    pub(crate) fn reap_if_idle(&mut self, now: Instant) -> bool {
      let dead = self.running.as_mut().is_some_and(|d| !d.is_alive() || is_idle_expired(d.last_used, now, d.idle_timeout));
      if dead { self.running = None; }
      dead
    }

    pub(crate) fn stop(&mut self) { self.running = None; }

    pub(crate) fn status(&mut self, model: Option<&str>, gpu: bool) -> DaemonStatus {
      self.reap_if_idle(Instant::now());
      if let Some(d) = self.running.as_ref() {
        return d.to_status();
      }
      let server = find_whisper_server_for(gpu);
      let model = find_installed_model(model);
      DaemonStatus {
        available: server.is_some() && model.is_some(),
        running: false,
        endpoint: None,
        model: model.map(|p| p.to_string_lossy().into_owned()),
        server_path: server.map(|p| p.to_string_lossy().into_owned()),
        idle_timeout_secs: IDLE_TIMEOUT.as_secs(),
      }
    }

    pub(crate) fn start_with_paths(
      &mut self,
      server: Option<PathBuf>,
      model: Option<PathBuf>,
      idle_timeout: Duration,
    ) -> Result<(DaemonStatus, Option<u64>), String> {
      let now = Instant::now();
      self.reap_if_idle(now);
      let Some(server) = server.filter(|p| p.is_file()) else { return Err("missing:whisper-server".into()); };
      let Some(model) = model.filter(|p| p.is_file()) else { return Err("missing:model".into()); };
      let vk_device = if is_vulkan_binary(&server) { crate::gpus::visible_device() } else { None };
      if let Some(d) = self.running.as_mut() {
        if d.model == model && d.server == server && d.vk_device == vk_device && d.is_alive() {
          d.last_used = now;
          return Ok((d.to_status(), None));
        }
        self.running = None;
      }

      let pid_path = self.pid_file();
      let _ = cleanup_stale_pid_file_with(&pid_path, std::process::id(), is_pid_alive, is_whisper_server_pid, terminate_pid);

      let port = reserve_loopback_port()?;
      let mut cmd = crate::paths::command(&server);
      cmd.args(build_server_args(&model, port))
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
      if let Some(ref dev) = vk_device {
        cmd.env("GGML_VK_VISIBLE_DEVICES", dev);
      }
      let child = cmd.spawn().map_err(|e| format!("whisper_daemon:spawn {e}"))?;
      write_pid_file(&pid_path, child.id());
      self.generation = self.generation.wrapping_add(1).max(1);
      let gen = self.generation;
      let daemon = RunningDaemon {
        child, port, model, server, vk_device, pid_file: Some(pid_path),
        started_at: now, ready: false, last_used: now, idle_timeout, generation: gen,
      };
      let status = daemon.to_status();
      self.running = Some(daemon);
      Ok((status, Some(gen)))
    }

    #[cfg(test)]
    pub(crate) fn attach_for_test(&mut self, daemon: RunningDaemon) { self.running = Some(daemon); }
    #[cfg(test)]
    pub(crate) fn is_running_for_test(&self) -> bool { self.running.is_some() }
    #[cfg(test)]
    pub(crate) fn running_port_and_gen_for_test(&self) -> Option<(u16, u64)> {
      self.running.as_ref().map(|d| (d.port, d.generation))
    }
  }

  static MANAGER: OnceLock<Mutex<DaemonManager>> = OnceLock::new();
  fn manager() -> &'static Mutex<DaemonManager> { MANAGER.get_or_init(|| Mutex::new(DaemonManager::default())) }

  fn spawn_watchdog(generation: u64) {
    let _ = std::thread::Builder::new().name("whisper-daemon-idle".into()).spawn(move || loop {
      std::thread::sleep(WATCHDOG_POLL);
      let mut guard = manager().lock().unwrap_or_else(|e| e.into_inner());
      if !guard.running.as_ref().is_some_and(|d| d.generation == generation) || guard.reap_if_idle(Instant::now()) {
        break;
      }
    });
  }

  pub fn status(model: Option<String>, gpu: bool) -> DaemonStatus {
    manager().lock().unwrap_or_else(|e| e.into_inner()).status(model.as_deref(), gpu)
  }

  pub fn start(model: Option<String>, gpu: bool, gpu_name: Option<String>) -> Result<DaemonStatus, String> {
    if gpu {
      crate::gpus::set_choice(gpu_name);
    }
    let (status, gen_opt) = manager()
      .lock().unwrap_or_else(|e| e.into_inner())
      .start_with_paths(find_whisper_server_for(gpu), find_installed_model(model.as_deref()), IDLE_TIMEOUT)?;
    if let Some(gen) = gen_opt { spawn_watchdog(gen); }
    Ok(status)
  }

  pub fn stop() -> DaemonStatus {
    let mut guard = manager().lock().unwrap_or_else(|e| e.into_inner());
    guard.stop();
    guard.status(None, false)
  }

  pub fn shutdown_on_exit() {
    if let Some(m) = MANAGER.get() {
      m.lock().unwrap_or_else(|e| e.into_inner()).stop();
    }
  }

  // Waits up to `max_wait` for loopback port readiness; kills the child process on timeout.
  pub(crate) fn wait_loopback_ready_in(
    mgr: &Mutex<DaemonManager>,
    port: u16,
    generation: u64,
    max_wait: Duration,
    cancel: Option<&JobCancel>,
  ) -> ReadyState {
    let (deadline, addr) = (Instant::now() + max_wait, SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port));
    loop {
      if cancel.is_some_and(|c| c.is_cancelled()) {
        return ReadyState::Cancelled;
      }
      if TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok() {
        let mut guard = mgr.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(d) = guard.running.as_mut().filter(|d| d.generation == generation) {
          d.ready = true;
        }
        return ReadyState::Ready;
      }
      let alive = mgr.lock().unwrap_or_else(|e| e.into_inner())
        .running.as_mut().is_some_and(|d| d.generation == generation && d.port == port && d.is_alive());
      if !alive {
        let mut guard = mgr.lock().unwrap_or_else(|e| e.into_inner());
        if guard.running.as_ref().is_some_and(|d| d.generation == generation) {
          guard.stop();
        }
        return ReadyState::TimedOutOrDead;
      }
      if Instant::now() >= deadline {
        // Startup timed out: kill the hung child so it does not linger in the background.
        let mut guard = mgr.lock().unwrap_or_else(|e| e.into_inner());
        if guard.running.as_ref().is_some_and(|d| d.generation == generation) {
          guard.stop();
        }
        return ReadyState::TimedOutOrDead;
      }
      std::thread::sleep(Duration::from_millis(50));
    }
  }

  pub(crate) fn try_transcribe_wav_cancellable(
    model_path: &Path,
    wav_path: &Path,
    language: Option<&str>,
    gpu: bool,
    cancel: Option<&JobCancel>,
  ) -> DaemonOutcome {
    if cancel.is_some_and(|c| c.is_cancelled()) { return DaemonOutcome::Cancelled; }
    let Some(server) = find_whisper_server_for(gpu) else { return DaemonOutcome::Unavailable; };
    if !model_path.is_file() || !wav_path.is_file() { return DaemonOutcome::Unavailable; }
    let (endpoint, port, generation, already_ready, started_at) = {
      let mut guard = manager().lock().unwrap_or_else(|e| e.into_inner());
      let Ok((status, gen_opt)) = guard.start_with_paths(Some(server), Some(model_path.to_path_buf()), IDLE_TIMEOUT) else {
        return DaemonOutcome::Unavailable;
      };
      let Some(d) = guard.running.as_ref() else { return DaemonOutcome::Unavailable; };
      let (port, generation, ready, started_at) = (d.port, d.generation, d.ready, d.started_at);
      if let Some(gen) = gen_opt { spawn_watchdog(gen); }
      let Some(endpoint) = status.endpoint else { return DaemonOutcome::Unavailable; };
      (endpoint, port, generation, ready && gen_opt.is_none(), started_at)
    };
    if !already_ready {
      let remaining = STARTUP_WAIT.saturating_sub(started_at.elapsed());
      match wait_loopback_ready_in(manager(), port, generation, remaining, cancel) {
        ReadyState::Ready => {}
        ReadyState::Cancelled => return DaemonOutcome::Cancelled,
        ReadyState::TimedOutOrDead => return DaemonOutcome::Unavailable,
      }
    }
    let Ok(wav_bytes) = std::fs::read(wav_path) else { return DaemonOutcome::Unavailable; };
    match post_inference_to_endpoint_cancellable(&endpoint, &wav_bytes, language, cancel) {
      Err(()) => DaemonOutcome::Cancelled,
      Ok(None) => DaemonOutcome::Unavailable,
      Ok(Some(words)) => {
        if let Some(d) = manager().lock().unwrap_or_else(|e| e.into_inner()).running.as_mut() {
          d.last_used = Instant::now();
        }
        DaemonOutcome::Words(words)
      }
    }
  }
}

#[cfg(not(target_os = "android"))]
pub fn shutdown_on_exit() { desktop::shutdown_on_exit(); }
#[cfg(target_os = "android")]
pub fn shutdown_on_exit() {}

#[cfg(not(target_os = "android"))]
pub fn cleanup_stale_on_startup() { desktop::cleanup_stale_on_startup(); }
#[cfg(target_os = "android")]
pub fn cleanup_stale_on_startup() {}

#[cfg(not(target_os = "android"))]
pub(crate) fn find_whisper_server_for(gpu: bool) -> Option<std::path::PathBuf> {
  desktop::find_whisper_server_for(gpu)
}

#[cfg(not(target_os = "android"))]
pub(crate) fn try_transcribe_wav_cancellable(
  model_path: &std::path::Path,
  wav_path: &std::path::Path,
  language: Option<&str>,
  gpu: bool,
  cancel: Option<&crate::speak_asr::JobCancel>,
) -> DaemonOutcome {
  desktop::try_transcribe_wav_cancellable(model_path, wav_path, language, gpu, cancel)
}

#[cfg(all(test, not(target_os = "android")))]
pub(crate) fn try_transcribe_wav(model_path: &std::path::Path, wav_path: &std::path::Path, language: Option<&str>) -> Option<Vec<crate::import::Word>> {
  match desktop::try_transcribe_wav_cancellable(model_path, wav_path, language, false, None) {
    DaemonOutcome::Words(w) => Some(w),
    DaemonOutcome::Unavailable | DaemonOutcome::Cancelled => None,
  }
}
#[cfg(all(test, not(target_os = "android")))]
pub(crate) fn parse_inference_json_for_test(body: &str) -> Option<Vec<crate::import::Word>> {
  desktop::parse_inference_json(body)
}
#[cfg(all(test, not(target_os = "android")))]
pub(crate) fn post_inference_for_test(endpoint: &str, wav_bytes: &[u8], language: Option<&str>) -> Option<Vec<crate::import::Word>> {
  desktop::post_inference_to_endpoint(endpoint, wav_bytes, language)
}

#[cfg(target_os = "android")]
fn android_unavailable() -> DaemonStatus {
  DaemonStatus { available: false, running: false, endpoint: None, model: None, server_path: None, idle_timeout_secs: IDLE_TIMEOUT.as_secs() }
}

#[tauri::command]
pub fn whisper_daemon_status(model: Option<String>, gpu: Option<bool>) -> DaemonStatus {
  #[cfg(not(target_os = "android"))]
  { desktop::status(model, gpu.unwrap_or(false)) }
  #[cfg(target_os = "android")]
  { let _ = (model, gpu); android_unavailable() }
}

#[tauri::command]
pub fn whisper_daemon_start(model: Option<String>, gpu: Option<bool>, gpu_name: Option<String>) -> Result<DaemonStatus, String> {
  #[cfg(not(target_os = "android"))]
  { desktop::start(model, gpu.unwrap_or(false), gpu_name) }
  #[cfg(target_os = "android")]
  { let _ = (model, gpu, gpu_name); Err("whisper_daemon:desktop_only".into()) }
}

#[tauri::command]
pub fn whisper_daemon_stop() -> DaemonStatus {
  #[cfg(not(target_os = "android"))]
  { desktop::stop() }
  #[cfg(target_os = "android")]
  { android_unavailable() }
}

#[cfg(all(test, not(target_os = "android")))]
#[path = "whisper_daemon_tests.rs"]
mod tests;
