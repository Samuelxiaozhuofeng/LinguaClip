// Unit tests for src-tauri/src/speak_asr.rs (base model asset, no-VAD lookup, cancel registry, resumable cancel).
use super::*;
use crate::whisper_setup::Tier;

#[test]
fn base_model_asset_is_real_and_isolated_from_import_tiers() {
  assert_eq!(BASE_MODEL.name, "ggml-base-q5_1.bin");
  assert_eq!(BASE_MODEL.size, 59_707_625);
  assert_eq!(BASE_MODEL.sha256.len(), 64);
  assert_eq!(BASE_MODEL.urls.len(), 2);
  assert!(BASE_MODEL.urls[0].starts_with("https://huggingface.co/ggerganov/whisper.cpp/"));
  assert!(BASE_MODEL.urls[1].starts_with("https://hf-mirror.com/ggerganov/whisper.cpp/"));
  // Must NEVER appear in import transcription's Tier options.
  assert!(Tier::parse("base").is_err());
  assert!(Tier::parse("standard").is_ok());
  assert!(Tier::parse("light").is_ok());
}

#[test]
fn blind_model_priority_works_without_vad() {
  let dir = std::env::temp_dir().join(format!("lc-speak-base-{}", uuid::Uuid::new_v4()));
  let parts = dir.join("parts");
  let cache = dir.join("cache");
  std::fs::create_dir_all(&parts).unwrap();
  std::fs::create_dir_all(&cache).unwrap();

  // Nothing installed
  assert!(pick_blind_model_in(&parts, &cache, Some("standard")).is_none());

  // Only base installed (NO vad.bin!) -> found cleanly
  let base_path = parts.join(BASE_MODEL.name);
  std::fs::write(&base_path, b"base").unwrap();
  assert_eq!(
    pick_blind_model_in(&parts, &cache, Some("standard")),
    Some((base_path.clone(), LocalModelKind::Base))
  );
  assert_eq!(
    pick_blind_model_in(&parts, &cache, Some("light")),
    Some((base_path.clone(), LocalModelKind::Base))
  );

  // Small installed -> preferred over base
  let small_path = parts.join("ggml-small-q5_1.bin");
  std::fs::write(&small_path, b"small").unwrap();
  assert_eq!(
    pick_blind_model_in(&parts, &cache, Some("standard")),
    Some((small_path.clone(), LocalModelKind::Small))
  );
  assert_eq!(
    pick_blind_model_in(&parts, &cache, Some("base")),
    Some((base_path.clone(), LocalModelKind::Base))
  );

  // Turbo installed -> standard picks turbo, light picks small
  let turbo_path = cache.join("ggml-large-v3-turbo.bin");
  std::fs::write(&turbo_path, b"turbo").unwrap();
  assert_eq!(
    pick_blind_model_in(&parts, &cache, Some("standard")),
    Some((turbo_path.clone(), LocalModelKind::Turbo))
  );
  assert_eq!(
    pick_blind_model_in(&parts, &cache, Some("light")),
    Some((small_path.clone(), LocalModelKind::Small))
  );

  let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn job_registry_handles_early_abort_and_kills_child() {
  // 1. Early cancel before register -> immediately cancelled
  let early_id = format!("early-{}", uuid::Uuid::new_v4().simple());
  shadow_cancel(early_id.clone());
  let guard = shadow_jobs().register(early_id);
  assert!(guard.token.is_cancelled());
  drop(guard);

  // 2. Active child process gets killed promptly on shadow_cancel
  #[cfg(unix)]
  {
    let id = format!("kill-{}", uuid::Uuid::new_v4().simple());
    let guard = shadow_jobs().register(id.clone());
    let mut cmd = std::process::Command::new("sleep");
    cmd.arg("30");
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let child = Arc::new(Mutex::new(cmd.spawn().expect("spawn sleep")));
    guard.token.watch_child(&child);
    let started = Instant::now();
    shadow_cancel(id);
    let status = child.lock().unwrap().wait().expect("wait killed child");
    assert!(!status.success());
    assert!(started.elapsed() < Duration::from_secs(3));
    guard.token.unwatch_child();
    drop(guard);
  }
}

#[test]
fn fetch_cancellable_stops_immediately_and_keeps_part_for_resume() {
  use std::io::Write;
  let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
  let port = listener.local_addr().unwrap().port();
  let srv = std::thread::spawn(move || {
    if let Ok((mut stream, _)) = listener.accept() {
      let mut buf = [0u8; 512];
      let _ = std::io::Read::read(&mut stream, &mut buf);
      let hdr = "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n";
      let _ = stream.write_all(hdr.as_bytes());
      let _ = stream.write_all(b"0123456789");
      let _ = stream.flush();
      std::thread::sleep(Duration::from_secs(3));
    }
  });

  let dir = std::env::temp_dir().join(format!("lc-fetch-cancel-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&dir).unwrap();
  let url: &'static str = Box::leak(format!("http://127.0.0.1:{port}/base.bin").into_boxed_str());
  let urls: &'static [&'static str] = Box::leak(vec![url].into_boxed_slice());
  let asset = Asset {
    name: "test-base.bin",
    size: 1000,
    sha256: "0000000000000000000000000000000000000000000000000000000000000000",
    urls,
  };
  let (tx, rx) = tokio::sync::watch::channel(false);
  let rt = tokio::runtime::Runtime::new().unwrap();
  let started = Instant::now();
  let err = rt.block_on(fetch_cancellable(&asset, &dir, Some(&rx), |got| {
    if got >= 10 {
      let _ = tx.send_replace(true);
    }
  }));
  assert_eq!(err, Err("cancelled".into()));
  assert!(started.elapsed() < Duration::from_secs(2));
  let part = dir.join("test-base.bin.part");
  assert!(part.is_file(), "partial file must remain for resume");
  assert_eq!(std::fs::read(&part).unwrap(), b"0123456789");
  let _ = std::fs::remove_dir_all(&dir);
  let _ = srv.join();
}
