// Speak-drill local ASR base model asset (`ggml-base-q5_1.bin`, ~60MB) & cancellable job registry.
// Independent of `whisper_setup::Tier` (never shown in import transcription choices) and never requires `vad.bin`.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(not(target_os = "android"))]
use tauri::Emitter;

#[cfg(not(target_os = "android"))]
use crate::whisper_setup::{self, fetch_cancellable, parts_dir, Asset};

#[cfg(not(target_os = "android"))]
pub(crate) const BASE_MODEL: Asset = Asset {
  name: "ggml-base-q5_1.bin",
  size: 59_707_625,
  sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
  urls: &[
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin",
    "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin",
  ],
};

#[cfg(not(target_os = "android"))]
const PROGRESS_EVENT: &str = "speak-base-model-progress";
const EARLY_ABORT_TTL: Duration = Duration::from_secs(30);
const MAX_EARLY_ABORTS: usize = 256;

#[cfg(not(target_os = "android"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LocalModelKind {
  Turbo,
  Small,
  Base,
}

#[cfg(not(target_os = "android"))]
impl LocalModelKind {
  pub(crate) fn name(self) -> &'static str {
    match self {
      Self::Turbo => "turbo",
      Self::Small => "small",
      Self::Base => "base",
    }
  }
  pub(crate) fn dtw(self) -> &'static str {
    match self {
      Self::Turbo => "large.v3.turbo",
      Self::Small => "small",
      Self::Base => "base",
    }
  }
}

#[cfg(not(target_os = "android"))]
pub(crate) struct BlindLocalParts {
  pub(crate) whisper: Option<PathBuf>,
  pub(crate) fallback: Option<PathBuf>,
  pub(crate) model: PathBuf,
  pub(crate) kind: LocalModelKind,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeakBaseModelStatus {
  pub ready: bool,
  pub active_model: Option<String>,
  pub base_installed: bool,
  pub binary_installed: bool,
  pub dir: String,
  pub bytes: u64,
}

// Race-free cancellation token that can cancel both async futures and a running child process.
pub(crate) struct JobCancel {
  tx: tokio::sync::watch::Sender<bool>,
  child: Mutex<Option<Arc<Mutex<Child>>>>,
}

impl JobCancel {
  pub(crate) fn new(cancelled: bool) -> Self {
    let (tx, _rx) = tokio::sync::watch::channel(cancelled);
    Self { tx, child: Mutex::new(None) }
  }
  pub(crate) fn cancel(&self) {
    let _ = self.tx.send_replace(true);
    let running = self.child.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(child) = running {
      crate::import_queue::kill(&child);
    }
  }
  pub(crate) fn is_cancelled(&self) -> bool {
    *self.tx.borrow()
  }
  pub(crate) fn subscribe(&self) -> tokio::sync::watch::Receiver<bool> {
    self.tx.subscribe()
  }
  pub(crate) async fn wait_cancelled(&self) {
    let mut rx = self.tx.subscribe();
    let _ = rx.wait_for(|&v| v).await;
  }
  pub(crate) fn watch_child(&self, child: &Arc<Mutex<Child>>) {
    let already = {
      let mut slot = self.child.lock().unwrap_or_else(|e| e.into_inner());
      let c = self.is_cancelled();
      if !c {
        *slot = Some(child.clone());
      }
      c
    };
    if already {
      crate::import_queue::kill(child);
    }
  }
  pub(crate) fn unwatch_child(&self) {
    *self.child.lock().unwrap_or_else(|e| e.into_inner()) = None;
  }
}

#[derive(Default)]
struct RegistryInner {
  active: HashMap<String, Arc<JobCancel>>,
  early_aborts: HashMap<String, Instant>,
}

pub(crate) struct JobRegistry {
  inner: Mutex<RegistryInner>,
}

impl JobRegistry {
  fn new() -> Self {
    Self { inner: Mutex::new(RegistryInner::default()) }
  }
  fn prune_early(early: &mut HashMap<String, Instant>, now: Instant, make_room: bool) {
    early.retain(|_, ts| now.saturating_duration_since(*ts) < EARLY_ABORT_TTL);
    let limit = if make_room { MAX_EARLY_ABORTS.saturating_sub(1) } else { MAX_EARLY_ABORTS };
    while early.len() > limit {
      if let Some(oldest) = early.iter().min_by_key(|(_, ts)| *ts).map(|(k, _)| k.clone()) {
        early.remove(&oldest);
      } else {
        break;
      }
    }
  }
  pub(crate) fn register(&'static self, id: String) -> JobGuard {
    let now = Instant::now();
    let (token, prev) = {
      let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
      Self::prune_early(&mut st.early_aborts, now, false);
      let early = st.early_aborts.remove(&id).is_some();
      let token = Arc::new(JobCancel::new(early));
      let prev = st.active.insert(id.clone(), token.clone());
      (token, prev)
    };
    if let Some(old) = prev {
      old.cancel();
    }
    JobGuard { registry: self, id, token }
  }
  pub(crate) fn cancel(&self, id: &str) {
    let token = {
      let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
      if let Some(tok) = st.active.get(id).cloned() {
        Some(tok)
      } else {
        let now = Instant::now();
        Self::prune_early(&mut st.early_aborts, now, true);
        st.early_aborts.insert(id.to_string(), now);
        None
      }
    };
    if let Some(tok) = token {
      tok.cancel();
    }
  }
  pub(crate) fn cancel_all(&self) {
    let tokens: Vec<Arc<JobCancel>> = {
      let st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
      st.active.values().cloned().collect()
    };
    for tok in tokens {
      tok.cancel();
    }
  }
}

pub(crate) struct JobGuard {
  registry: &'static JobRegistry,
  id: String,
  pub(crate) token: Arc<JobCancel>,
}

impl Drop for JobGuard {
  fn drop(&mut self) {
    let mut st = self.registry.inner.lock().unwrap_or_else(|e| e.into_inner());
    if st.active.get(&self.id).is_some_and(|cur| Arc::ptr_eq(cur, &self.token)) {
      st.active.remove(&self.id);
    }
  }
}

static SHADOW_JOBS: OnceLock<JobRegistry> = OnceLock::new();
pub(crate) fn shadow_jobs() -> &'static JobRegistry {
  SHADOW_JOBS.get_or_init(JobRegistry::new)
}

static BASE_INSTALL_JOBS: OnceLock<JobRegistry> = OnceLock::new();
fn base_install_jobs() -> &'static JobRegistry {
  BASE_INSTALL_JOBS.get_or_init(JobRegistry::new)
}

#[cfg(not(target_os = "android"))]
fn find_in(parts: &Path, cache: &Path, names: &[&str]) -> Option<PathBuf> {
  for name in names {
    let p = parts.join(name);
    if p.is_file() {
      return Some(p);
    }
  }
  for name in names {
    let p = cache.join(name);
    if p.is_file() {
      return Some(p);
    }
  }
  None
}

#[cfg(not(target_os = "android"))]
pub(crate) fn find_base_model_in(parts: &Path, cache: &Path) -> Option<PathBuf> {
  find_in(parts, cache, &[BASE_MODEL.name, "ggml-base.bin"])
}

#[cfg(not(target_os = "android"))]
pub(crate) fn find_base_model() -> Option<PathBuf> {
  let cache = crate::paths::home_dir().unwrap_or_default().join(".cache/whisper.cpp");
  find_base_model_in(&parts_dir(), &cache)
}

#[cfg(not(target_os = "android"))]
pub(crate) fn pick_blind_model_in(
  parts: &Path,
  cache: &Path,
  preferred: Option<&str>,
) -> Option<(PathBuf, LocalModelKind)> {
  let order: &[LocalModelKind] = match preferred.map(str::trim) {
    Some("base") => &[LocalModelKind::Base],
    Some("light") => &[LocalModelKind::Small, LocalModelKind::Turbo, LocalModelKind::Base],
    _ => &[LocalModelKind::Turbo, LocalModelKind::Small, LocalModelKind::Base],
  };
  for &kind in order {
    let found = match kind {
      LocalModelKind::Turbo => find_in(parts, cache, &["ggml-large-v3-turbo-q5_0.bin", "ggml-large-v3-turbo.bin"]),
      LocalModelKind::Small => find_in(parts, cache, &["ggml-small-q5_1.bin", "ggml-small.bin"]),
      LocalModelKind::Base => find_base_model_in(parts, cache),
    };
    if let Some(path) = found {
      return Some((path, kind));
    }
  }
  None
}

#[cfg(not(target_os = "android"))]
pub(crate) fn find_blind_local(preferred: Option<&str>, gpu: bool) -> Option<BlindLocalParts> {
  let cpu = whisper_setup::find_whisper();
  let (whisper, fallback) = if whisper_setup::wants_vulkan(gpu) {
    match (whisper_setup::find_vulkan(), cpu) {
      (Some(vk), cpu_opt) => (Some(vk), cpu_opt),
      (None, cpu_opt) => (cpu_opt, None),
    }
  } else {
    (cpu, None)
  };
  let has_server = crate::whisper_daemon::find_whisper_server_for(gpu).is_some();
  if whisper.is_none() && !has_server {
    return None;
  }
  let cache = crate::paths::home_dir().unwrap_or_default().join(".cache/whisper.cpp");
  let (model, kind) = pick_blind_model_in(&parts_dir(), &cache, preferred)?;
  Some(BlindLocalParts { whisper, fallback, model, kind })
}

#[cfg(not(target_os = "android"))]
fn missing_base_assets(gpu: bool) -> Vec<&'static Asset> {
  let mut todo = Vec::new();
  if whisper_setup::find_whisper().is_none() {
    todo.push(&whisper_setup::WHISPER_CLI);
  }
  #[cfg(windows)]
  if whisper_setup::wants_vulkan(gpu) && whisper_setup::find_vulkan().is_none() {
    todo.push(&whisper_setup::WHISPER_VULKAN);
  }
  #[cfg(not(windows))]
  let _ = gpu;
  if find_base_model().is_none() {
    todo.push(&BASE_MODEL);
  }
  todo
}

#[tauri::command]
pub fn speak_base_model_status(preferred: Option<String>, gpu: Option<bool>) -> SpeakBaseModelStatus {
  #[cfg(target_os = "android")]
  {
    let _ = (preferred, gpu);
    SpeakBaseModelStatus {
      ready: false,
      active_model: None,
      base_installed: false,
      binary_installed: false,
      dir: String::new(),
      bytes: 0,
    }
  }
  #[cfg(not(target_os = "android"))]
  {
    let gpu = gpu.unwrap_or(false);
    let binary_installed = whisper_setup::find_whisper().is_some()
      || (whisper_setup::wants_vulkan(gpu) && whisper_setup::find_vulkan().is_some())
      || crate::whisper_daemon::find_whisper_server_for(gpu).is_some();
    let base_installed = find_base_model().is_some();
    let active_model = find_blind_local(preferred.as_deref(), gpu).map(|p| p.kind.name().to_string());
    let bytes: u64 = missing_base_assets(gpu).iter().map(|a| a.size).sum();
    SpeakBaseModelStatus {
      ready: active_model.is_some(),
      active_model,
      base_installed,
      binary_installed,
      dir: parts_dir().to_string_lossy().into_owned(),
      bytes,
    }
  }
}

#[tauri::command]
pub async fn install_speak_base_model(
  #[allow(unused_variables)] app: tauri::AppHandle,
  job_id: Option<String>,
  gpu: Option<bool>,
) -> Result<(), String> {
  #[cfg(target_os = "android")]
  {
    let _ = (app, job_id, gpu);
    Err("speak_asr:desktop_only".into())
  }
  #[cfg(not(target_os = "android"))]
  {
    let id = job_id.unwrap_or_else(|| format!("base-{}", uuid::Uuid::new_v4().simple()));
    let guard = base_install_jobs().register(id);
    let token = guard.token.clone();
    let gpu = gpu.unwrap_or(false);
    let res = tauri::async_runtime::spawn_blocking(move || {
      let _guard = guard;
      if token.is_cancelled() {
        return Err("cancelled".into());
      }
      let _lock = whisper_setup::INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
      if token.is_cancelled() {
        return Err("cancelled".into());
      }
      let todo = missing_base_assets(gpu);
      if todo.is_empty() {
        let _ = app.emit(PROGRESS_EVENT, 100u32);
        return Ok(());
      }
      let dir = parts_dir();
      std::fs::create_dir_all(&dir).map_err(|e| format!("setup:{e}"))?;
      let total: u64 = todo.iter().map(|a| a.size).sum();
      let mut before = 0u64;
      let mut last = None;
      let rx = token.subscribe();
      for asset in todo {
        if token.is_cancelled() {
          return Err("cancelled".into());
        }
        tauri::async_runtime::block_on(fetch_cancellable(asset, &dir, Some(&rx), |got| {
          let pct = ((before + got) * 100 / total.max(1)).min(99) as u32;
          if last != Some(pct) {
            last = Some(pct);
            let _ = app.emit(PROGRESS_EVENT, pct);
          }
        }))?;
        before += asset.size;
      }
      if find_base_model().is_none() || (whisper_setup::find_whisper().is_none() && crate::whisper_daemon::find_whisper_server_for(gpu).is_none()) {
        return Err("setup:parts still missing after download".into());
      }
      let _ = app.emit(PROGRESS_EVENT, 100u32);
      Ok(())
    })
    .await
    .map_err(|e| format!("setup:{e}"))?;
    res
  }
}

#[tauri::command]
pub fn cancel_speak_base_model_install(job_id: Option<String>) {
  match job_id {
    Some(id) if !id.trim().is_empty() => base_install_jobs().cancel(id.trim()),
    _ => base_install_jobs().cancel_all(),
  }
}

#[tauri::command]
pub fn shadow_cancel(job_id: String) {
  let id = job_id.trim();
  if !id.is_empty() {
    shadow_jobs().cancel(id);
  }
}

#[cfg(all(test, not(target_os = "android")))]
#[path = "speak_asr_tests.rs"]
mod tests;
