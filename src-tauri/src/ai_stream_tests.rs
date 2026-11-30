// Unit & live-TCP concurrency tests for src-tauri/src/ai_stream.rs.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn parse_chunks(chunks: &[&[u8]]) -> Vec<StreamEvent> {
  let mut p = SseParser::new();
  let mut out = Vec::new();
  for c in chunks { p.push_bytes(c, &mut |ev| out.push(ev)); }
  p.finish(&mut |ev| out.push(ev));
  out
}

fn collect_text(evs: &[StreamEvent]) -> String {
  evs.iter().filter_map(|e| match e { StreamEvent::Delta { text } => Some(text.as_str()), _ => None }).collect()
}

async fn run_tcp(id: &str, raw_chunks: Vec<Vec<u8>>, delay: Duration) -> Vec<StreamEvent> {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap();
  let srv = tokio::spawn(async move {
    let (mut sock, _) = listener.accept().await.unwrap();
    let mut buf = [0u8; 2048];
    let _ = sock.read(&mut buf).await;
    for c in raw_chunks {
      let _ = sock.write_all(&c).await;
      let _ = sock.flush().await;
      if !delay.is_zero() { tokio::time::sleep(delay).await; }
    }
  });
  let mut evs = Vec::new();
  stream_request(id.into(), format!("http://{addr}/v1/chat/completions"), HashMap::new(), "{}".into(), |ev| evs.push(ev)).await.unwrap();
  let _ = srv.await;
  evs
}

#[test]
fn utf8_multibyte_split_across_chunks() {
  let full = "data: {\"choices\":[{\"delta\":{\"content\":\"你好、世界🚀日本語\"}}]}\r\n\r\ndata: [DONE]\r\n\r\n";
  let evs = parse_chunks(&full.as_bytes().chunks(2).collect::<Vec<_>>());
  assert_eq!(collect_text(&evs), "你好、世界🚀日本語");
  assert_eq!(evs.last(), Some(&StreamEvent::Done));
}

#[test]
fn openai_claude_gemini_glued_and_plain_json() {
  let oai = parse_chunks(&[
    b": keep-alive\r\ndata: {\"choices\":[{\"delta\":",
    b"{\"content\":\"Hi\"}}]}\r\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":4}}\ndata: [DONE]\n",
  ]);
  assert_eq!(collect_text(&oai), "Hi");
  assert!(oai.contains(&StreamEvent::Usage { input: 10, output: 4 }));

  let claude = parse_chunks(&[
    b"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":30}}}\n\n",
    b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Bon\"}}\n\n",
    b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"jour\"}}\n\n",
    b"event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":7}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
  ]);
  assert_eq!(collect_text(&claude), "Bonjour");
  assert!(claude.contains(&StreamEvent::Usage { input: 30, output: 7 }));

  let gemini = parse_chunks(&[
    b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Gem\"},{\"text\":\"ini\"}]}}],\"usageMetadata\":{\"promptTokenCount\":9,\"candidatesTokenCount\":5}}\n\n",
  ]);
  assert_eq!(collect_text(&gemini), "Gemini");
  assert!(gemini.contains(&StreamEvent::Usage { input: 9, output: 5 }));

  let glued = parse_chunks(&[
    br#"data: {"choices":[{"delta":{"content":"a}b\"c"}}]}{"choices":[{"delta":{"content":"{ok}"}}]}"#,
    b"\ndata: [DONE]\n",
  ]);
  assert_eq!(collect_text(&glued), "a}b\"c{ok}");

  let plain = parse_chunks(&[
    b"{\n  \"choices\": [{\"message\": {\"content\": \"Plain reply\"}}],\n  \"usage\": {\"prompt_tokens\": 6, \"completion_tokens\": 2}\n}",
  ]);
  assert_eq!(collect_text(&plain), "Plain reply");
  assert!(plain.contains(&StreamEvent::Usage { input: 6, output: 2 }) && plain.last() == Some(&StreamEvent::Done));

  let claude_plain = parse_chunks(&[
    br#"{"type":"message","content":[{"type":"text","text":"Claude plain"}],"usage":{"input_tokens":5,"output_tokens":3}}"#,
  ]);
  assert_eq!(collect_text(&claude_plain), "Claude plain");
  assert!(claude_plain.contains(&StreamEvent::Usage { input: 5, output: 3 }));

  // choices[0] containing both delta.content and message.content emits delta only (no duplication)
  let both = parse_chunks(&[
    br#"data: {"choices":[{"delta":{"content":"only-delta"},"message":{"content":"dup-msg"}}]}"#,
    b"\ndata: [DONE]\n",
  ]);
  assert_eq!(collect_text(&both), "only-delta");

  // Multi-line HTML error clears plain_buf and stops accumulating
  let mut p = SseParser::new();
  let mut html_evs = Vec::new();
  p.push_bytes(b"<html>\n<body>502 Bad Gateway</body>\n</html>\n", &mut |e| html_evs.push(e));
  assert!(p.plain_buf.is_empty() && p.plain_failed, "invalid plain text must stop accumulating");
  p.finish(&mut |e| html_evs.push(e));
  assert!(matches!(html_evs.last(), Some(StreamEvent::Error { code, .. }) if code == "http_fallback"));

  // A3: Corrupt SSE frame followed by [DONE] or EOF is never masked as Done
  let pre_corrupt_done = parse_chunks(&[b"data: {broken\n\ndata: [DONE]\n"]);
  assert!(matches!(pre_corrupt_done.last(), Some(StreamEvent::Error { code, .. }) if code == "http_fallback"), "{pre_corrupt_done:?}");

  let post_corrupt_done = parse_chunks(&[
    b"data: {\"choices\":[{\"delta\":{\"content\":\"Partial\"}}]}\n\n",
    b"data: {broken\n\ndata: [DONE]\n",
  ]);
  assert_eq!(collect_text(&post_corrupt_done), "Partial");
  assert!(matches!(post_corrupt_done.last(), Some(StreamEvent::Error { code, .. }) if code == "http_fallback"), "{post_corrupt_done:?}");

  let post_corrupt_eof = parse_chunks(&[
    b"data: {\"choices\":[{\"delta\":{\"content\":\"Half\"}}]}\n\n",
    b"data: {broken\n",
  ]);
  assert_eq!(collect_text(&post_corrupt_eof), "Half");
  assert!(matches!(post_corrupt_eof.last(), Some(StreamEvent::Error { code, .. }) if code == "http_fallback"), "{post_corrupt_eof:?}");

  // A corrupt frame before the first token stops at once: no later text leaks out, caller falls back.
  let pre_corrupt_then_text = parse_chunks(&[b"data: {\"choices\":}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"suffix\"}}]}\n\ndata: [DONE]\n"]);
  assert_eq!(collect_text(&pre_corrupt_then_text), "");
  assert!(matches!(pre_corrupt_then_text.last(), Some(StreamEvent::Error { code, .. }) if code == "http_fallback"), "{pre_corrupt_then_text:?}");

  // Unknown SSE fields and non-JSON heartbeats never flag a complete answer as interrupted.
  let noisy = parse_chunks(&[b"x-trace-id: xyz\ndata: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\ndata: ping\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}\n\ndata: [DONE]\n"]);
  assert_eq!(collect_text(&noisy), "Hi!");
  assert_eq!(noisy.last(), Some(&StreamEvent::Done), "{noisy:?}");

  // Only heartbeats / unknown frames and no text → still an error, so the caller falls back.
  let no_text = parse_chunks(&[b"data: ping\n\ndata: {\"object\":\"vendor.meta\"}\n\ndata: [DONE]\n"]);
  assert!(matches!(no_text.last(), Some(StreamEvent::Error { code, .. }) if code == "http_fallback"), "{no_text:?}");
}

#[test]
fn validates_url_schemes() {
  for ok in [
    "https://api.openai.com/v1/chat/completions",
    "http://127.0.0.1:11434/v1/chat/completions",
    "http://localhost:8080/v1/chat/completions",
    "http://192.168.1.5:8080/v1/chat/completions",
  ] {
    assert!(validate_url(ok).is_ok(), "{ok}");
  }
  for bad in [
    "http://api.openai.com/v1/chat/completions",
    "file:///etc/passwd",
    "ftp://example.com/a",
    "http://.local/v1",
  ] {
    assert!(validate_url(bad).is_err(), "{bad}");
  }
}

#[tokio::test]
async fn real_tcp_statuses_utf8_and_plain_json() {
  for status in [400u16, 405, 501, 401] {
    let body = format!("{{\"error\":\"status {status}\"}}");
    let raw = format!("HTTP/1.1 {status} Err\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    let evs = run_tcp(&format!("req-st-{status}"), vec![raw.into_bytes()], Duration::ZERO).await;
    let expected = if matches!(status, 400 | 405 | 501) { "http_fallback" } else { "http" };
    assert!(matches!(evs.last(), Some(StreamEvent::Error { code, status: Some(st), .. }) if code == expected && *st == status), "{evs:?}");
  }

  let mut chunks = vec![b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n".to_vec()];
  chunks.extend("data: {\"choices\":[{\"delta\":{\"content\":\"测试🚀\"}}]}\n\ndata: [DONE]\n\n".as_bytes().chunks(3).map(|c| c.to_vec()));
  let evs = run_tcp("req-tcp-utf8", chunks, Duration::from_millis(2)).await;
  assert_eq!(collect_text(&evs), "测试🚀");
  assert_eq!(evs.last(), Some(&StreamEvent::Done));

  let body = r#"{"choices":[{"message":{"content":"gateway plain"}}],"usage":{"prompt_tokens":4,"completion_tokens":3}}"#;
  let raw = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
  let evs = run_tcp("req-tcp-json", vec![raw.into_bytes()], Duration::ZERO).await;
  assert_eq!(collect_text(&evs), "gateway plain");
  assert!(evs.contains(&StreamEvent::Usage { input: 4, output: 3 }) && evs.last() == Some(&StreamEvent::Done));
}

#[tokio::test]
async fn real_tcp_abort_and_duplicate_request_id() {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap();
  let srv = tokio::spawn(async move {
    let (mut sock, _) = listener.accept().await.unwrap();
    let mut buf = [0u8; 2048];
    let _ = sock.read(&mut buf).await;
    let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"First\"}}]}\n\n").await;
    let _ = sock.flush().await;
    tokio::time::sleep(Duration::from_secs(30)).await;
  });
  let (req_id, (tx, rx)) = ("req-abort-live".to_string(), tokio::sync::oneshot::channel::<()>());
  let (abort_id, mut tx_opt) = (req_id.clone(), Some(tx));
  let aborter = tokio::spawn(async move { let _ = rx.await; let _ = ai_chat_abort(abort_id).await; });
  let (mut evs, started) = (Vec::new(), Instant::now());
  stream_request(req_id.clone(), format!("http://{addr}/v1/chat/completions"), HashMap::new(), "{}".into(), |ev| {
    if matches!(ev, StreamEvent::Delta { .. }) { if let Some(t) = tx_opt.take() { let _ = t.send(()); } }
    evs.push(ev);
  }).await.unwrap();
  let _ = aborter.await;
  srv.abort();
  assert!(started.elapsed() < Duration::from_secs(2));
  assert_eq!(collect_text(&evs), "First");
  assert!(matches!(evs.last(), Some(StreamEvent::Error { code, .. }) if code == "aborted"), "{evs:?}");
  assert!(!state_lock().lock().unwrap().active.contains_key(&req_id));

  let (g1, g2) = (register_active("dup-1".into()), register_active("dup-1".into()));
  assert!(g1.token.is_cancelled() && !g2.token.is_cancelled());
  drop(g1);
  assert!(state_lock().lock().unwrap().active.contains_key("dup-1"));
  drop(g2);
  assert!(!state_lock().lock().unwrap().active.contains_key("dup-1"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_and_early_abort_and_no_redirect() {
  // 1. Multi-thread CancelToken stress test (zero lost wakeups across 120 races)
  for _ in 0..120 {
    let tok = Arc::new(CancelToken::new(false));
    let t_wait = tok.clone();
    let t_cancel = tok.clone();
    let waiter = tokio::spawn(async move { t_wait.wait_cancelled().await; });
    let canceller = tokio::spawn(async move { t_cancel.cancel(); });
    tokio::time::timeout(Duration::from_secs(2), async move {
      waiter.await.unwrap();
      canceller.await.unwrap();
    }).await.expect("CancelToken::wait_cancelled must never lose wakeup");
  }

  // 2. Early abort: ai_chat_abort(id) BEFORE stream_request(id) cancels immediately without connecting
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap();
  let connected = Arc::new(AtomicBool::new(false));
  let conn_flag = connected.clone();
  let srv = tokio::spawn(async move {
    if listener.accept().await.is_ok() { conn_flag.store(true, Ordering::SeqCst); }
  });
  let early_id = "early-abort-id-1".to_string();
  ai_chat_abort(early_id.clone()).await.unwrap();
  let mut early_evs = Vec::new();
  stream_request(early_id.clone(), format!("http://{addr}/v1/chat/completions"), HashMap::new(), "{}".into(), |e| early_evs.push(e)).await.unwrap();
  srv.abort();
  assert!(!connected.load(Ordering::SeqCst), "early-aborted request must never open TCP connection");
  assert_eq!(early_evs.len(), 1);
  assert!(matches!(&early_evs[0], StreamEvent::Error { code, .. } if code == "aborted"));
  assert!(!state_lock().lock().unwrap().early_aborts.contains_key(&early_id));

  // 3. Concurrent multi-thread abort during live TCP stream (never hangs, exactly one terminal event)
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap();
  let srv = tokio::spawn(async move {
    let (mut sock, _) = listener.accept().await.unwrap();
    let mut buf = [0u8; 2048];
    let _ = sock.read(&mut buf).await;
    let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"mt\"}}]}\n\n").await;
    let _ = sock.flush().await;
    tokio::time::sleep(Duration::from_secs(30)).await;
  });
  let mt_id = "mt-concurrent-abort".to_string();
  let mt_id_abort = mt_id.clone();
  let aborter = tokio::spawn(async move {
    tokio::time::sleep(Duration::from_millis(15)).await;
    ai_chat_abort(mt_id_abort).await.unwrap();
  });
  let mut mt_evs = Vec::new();
  tokio::time::timeout(
    Duration::from_secs(3),
    stream_request(mt_id.clone(), format!("http://{addr}/v1/chat/completions"), HashMap::new(), "{}".into(), |e| mt_evs.push(e)),
  ).await.expect("multi-thread abort must complete promptly").unwrap();
  aborter.await.unwrap();
  srv.abort();
  let terminals = mt_evs.iter().filter(|e| matches!(e, StreamEvent::Done | StreamEvent::Error { .. })).count();
  assert_eq!(terminals, 1, "must emit exactly one terminal event: {mt_evs:?}");
  assert!(matches!(mt_evs.last(), Some(StreamEvent::Error { code, .. }) if code == "aborted"), "{mt_evs:?}");

  // 4. HTTP 302 redirect is NOT followed (prevents Authorization header leakage)
  let raw_302 = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/evil\r\nContent-Length: 8\r\nConnection: close\r\n\r\nredirect";
  let evs_302 = run_tcp("req-302", vec![raw_302.as_bytes().to_vec()], Duration::ZERO).await;
  assert!(matches!(evs_302.last(), Some(StreamEvent::Error { code, status: Some(302), .. }) if code == "http"), "{evs_302:?}");

  // 5. Early-abort map stays bounded at MAX_EARLY_ABORTS
  for i in 0..(MAX_EARLY_ABORTS + 20) {
    ai_chat_abort(format!("cap-test-{i}")).await.unwrap();
  }
  {
    let mut st = state_lock().lock().unwrap();
    assert!(st.early_aborts.len() <= MAX_EARLY_ABORTS, "early_aborts must stay bounded");
    st.early_aborts.retain(|k, _| !k.starts_with("cap-test-"));
  }
}

#[tokio::test]
async fn real_tcp_reasoning_frames_emit_throttled_activity() {
  // Reasoning-only frames for ~2.5 s, then the answer: the front end must hear "still alive" (Activity)
  // before any visible text, and at most one Activity per ACTIVITY_EVERY.
  let mut chunks = vec![b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n".to_vec()];
  for _ in 0..5 { chunks.push(b"data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"...\"}}]}\n\n".to_vec()); }
  chunks.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"Answer\"}}]}\n\ndata: [DONE]\n\n".to_vec());
  let evs = run_tcp("req-tcp-activity", chunks, Duration::from_millis(500)).await;
  assert_eq!(collect_text(&evs), "Answer");
  let first_text = evs.iter().position(|e| matches!(e, StreamEvent::Delta { .. })).unwrap();
  let activity = evs.iter().filter(|e| **e == StreamEvent::Activity).count();
  assert!(evs[..first_text].contains(&StreamEvent::Activity), "{evs:?}");
  assert!((1..=2).contains(&activity), "throttled to one per 2 s: {evs:?}");
  assert_eq!(evs.last(), Some(&StreamEvent::Done));
}
