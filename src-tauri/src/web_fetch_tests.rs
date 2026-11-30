// Unit & real-TCP SSRF / redirect / DNS-pinning tests for src-tauri/src/web_fetch.rs.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn http_resp(status: &str, extra_headers: &str, body: &[u8]) -> Vec<u8> {
  let mut out = format!(
    "HTTP/1.1 {status}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
    body.len()
  ).into_bytes();
  out.extend_from_slice(body);
  out
}

fn redirect_resp(status: &str, loc: &str) -> Vec<u8> {
  format!("HTTP/1.1 {status}\r\nLocation: {loc}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").into_bytes()
}

async fn spawn_http_server(
  handler: impl Fn(String) -> Vec<u8> + Send + Sync + 'static,
) -> (u16, tokio::task::JoinHandle<()>) {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let port = listener.local_addr().unwrap().port();
  let handler = Arc::new(handler);
  let handle = tokio::spawn(async move {
    loop {
      let Ok((mut sock, _)) = listener.accept().await else { break };
      let h = handler.clone();
      tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        let Ok(n) = sock.read(&mut buf).await else { return };
        let path = String::from_utf8_lossy(&buf[..n]).lines().next()
          .and_then(|l| l.split_whitespace().nth(1)).unwrap_or("/").to_string();
        let _ = sock.write_all(&h(path)).await;
        let _ = sock.flush().await;
      });
    }
  });
  (port, handle)
}

#[test]
fn blocks_all_non_public_ips_and_allows_public() {
  for s in [
    "127.0.0.1", "127.255.255.254", "10.0.0.1", "10.255.255.255",
    "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.255.255",
    "169.254.0.1", "169.254.169.254", "100.64.0.1", "100.127.255.254",
    "0.0.0.0", "0.1.2.3", "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::1", "::", "::127.0.0.1", "fc00::1", "fd12:3456:789a::1", "fe80::1", "febf::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:169.254.169.254",
    "::ffff:100.64.0.1", "::ffff:192.168.1.1", "::ffff:0.0.0.0",
    "2002:7f00:0001::1", "64:ff9b::127.0.0.1",
  ] {
    assert!(!is_public_ip(s.parse().unwrap()), "must block non-public IP: {s}");
  }
  for s in [
    "1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1",
    "172.15.255.255", "172.32.0.1", "2606:2800:220:1:248:1893:25c8:1946", "2001:4860:4860::8888",
  ] {
    assert!(is_public_ip(s.parse().unwrap()), "must allow public IP: {s}");
  }
}

#[test]
fn redirect_target_blocks_https_downgrade_and_resolves_relative() {
  let base = Url::parse("https://example.com/dir/page.html").unwrap();
  assert!(resolve_redirect_target(&base, "http://example.com/downgrade", true).is_err());
  assert!(resolve_redirect_target(&base, "file:///etc/passwd", true).is_err());
  assert!(resolve_redirect_target(&base, "https://user:pass@example.com/x", true).is_err());
  assert!(resolve_redirect_target(&base, "https://example.com:0/x", true).is_err());
  assert_eq!(
    resolve_redirect_target(&base, "sub/ok", true).unwrap().as_str(),
    "https://example.com/dir/sub/ok"
  );
  assert_eq!(
    resolve_redirect_target(&base, "//127.0.0.1/secret", true).unwrap().as_str(),
    "https://127.0.0.1/secret"
  );
}

#[tokio::test]
async fn public_command_rejects_bad_schemes_credentials_ports_and_private_ips() {
  for bad in [
    "http://example.com/article", "file:///etc/passwd", "data:text/html,<h1>hi</h1>",
    "ftp://example.com/a", "javascript:alert(1)", "https://user:pass@example.com/article",
    "https://example.com:0/article", "https://127.0.0.1/secret",
    "https://2130706433/secret", "https://0177.0.0.1/secret",
    "https://10.0.0.1/internal", "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/secret", "https://[::ffff:127.0.0.1]/secret", "https://[::ffff:7f00:1]/secret",
    "https://localhost/admin", "https://localhost./admin",
    "https://router.lan/admin", "https://nas.home.arpa/doc", "https://home.arpa/",
  ] {
    assert!(fetch_article_html(bad.into()).await.is_err(), "must reject: {bad}");
  }
}

#[tokio::test]
async fn dns_multi_ip_rejection_and_resolve_to_addrs_pinning() {
  // 1. Mixed [public, private] DNS result must be rejected BEFORE any TCP connect
  let forbidden_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let forbidden_port = forbidden_listener.local_addr().unwrap().port();
  let forbidden_hit = Arc::new(AtomicBool::new(false));
  let hit_flag = forbidden_hit.clone();
  let forbidden_srv = tokio::spawn(async move {
    if forbidden_listener.accept().await.is_ok() { hit_flag.store(true, Ordering::SeqCst); }
  });

  let mixed_cases: [Vec<SocketAddr>; 3] = [
    vec!["1.1.1.1:443".parse().unwrap(), SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), forbidden_port)],
    vec!["93.184.216.34:443".parse().unwrap(), "169.254.169.254:443".parse().unwrap()],
    vec!["[2606:2800:220:1:248:1893:25c8:1946]:443".parse().unwrap(), "[::ffff:10.0.0.1]:443".parse().unwrap()],
  ];
  for addrs in mixed_cases {
    let res = fetch_with_policy_and_resolver(
      "https://mixed-dns.example/article",
      &FetchPolicy::production(),
      move |_h, _p| { let a = addrs.clone(); async move { Ok(a) } },
    ).await;
    assert!(res.is_err(), "must reject mixed public+private DNS result");
    assert!(res.unwrap_err().contains("blocked non-public ip"));
  }
  assert!(!forbidden_hit.load(Ordering::SeqCst), "must never open TCP to private IP in mixed DNS");
  forbidden_srv.abort();

  // 2. Non-existent hostname pinned via resolve_to_addrs reaches our real local TCP listener
  let (port, srv) = spawn_http_server(|path| match path.as_str() {
    "/ok" => http_resp("200 OK", "Content-Type: text/html; charset=utf-8\r\n", b"<article>Pinned!</article>"),
    _ => http_resp("404 Not Found", "", b""),
  }).await;
  let policy = FetchPolicy {
    https_only: false, allow_loopback_ports: vec![port],
    max_redirects: 5, timeout: Duration::from_secs(5), max_body_bytes: MAX_BODY_BYTES,
  };
  let pinned = fetch_with_policy_and_resolver(
    &format!("http://pinned.test:{port}/ok"),
    &policy,
    move |host, p| async move {
      assert_eq!(host, "pinned.test");
      Ok(vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), p)])
    },
  ).await.unwrap();
  assert_eq!(pinned.final_url, format!("http://pinned.test:{port}/ok"));
  assert_eq!(pinned.html, "<article>Pinned!</article>");
  srv.abort();
}

#[tokio::test]
async fn real_tcp_redirect_hops_limit_and_ssrf_blocking() {
  let forbidden_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let forbidden_port = forbidden_listener.local_addr().unwrap().port();
  let forbidden_hit = Arc::new(AtomicBool::new(false));
  let hit_flag = forbidden_hit.clone();
  let forbidden_srv = tokio::spawn(async move {
    if forbidden_listener.accept().await.is_ok() { hit_flag.store(true, Ordering::SeqCst); }
  });

  let (port, srv) = spawn_http_server(move |path| match path.as_str() {
    "/r0" => redirect_resp("302 Found", "/r1"),
    "/r1" => redirect_resp("301 Moved", "/r2"),
    "/r2" => redirect_resp("307 Temp", "/r3"),
    "/r3" => redirect_resp("308 Perm", "/r4"),
    "/r4" => redirect_resp("303 See", "/ok"),
    "/ok" => http_resp("200 OK", "Content-Type: text/html; charset=utf-8\r\n", b"<article>Hi!</article>"),
    "/dir/start" => redirect_resp("302 Found", "sub/ok"),
    "/dir/sub/ok" => http_resp("200 OK", "Content-Type: text/html\r\n", b"<p>rel ok</p>"),
    "/too-many" => redirect_resp("302 Found", "/r0"),
    "/to-local" => redirect_resp("302 Found", &format!("http://127.0.0.1:{forbidden_port}/secret")),
    "/to-proto-rel" => redirect_resp("302 Found", &format!("//127.0.0.1:{forbidden_port}/secret")),
    "/to-meta" => redirect_resp("302 Found", "https://169.254.169.254/latest/meta-data/"),
    "/to-file" => redirect_resp("302 Found", "file:///etc/passwd"),
    "/to-creds" => redirect_resp("302 Found", "https://u:p@example.com/a"),
    _ => http_resp("404 Not Found", "", b""),
  }).await;

  let policy = FetchPolicy {
    https_only: false, allow_loopback_ports: vec![port],
    max_redirects: 5, timeout: Duration::from_secs(5), max_body_bytes: MAX_BODY_BYTES,
  };

  let ok = fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}/r0"), &policy, default_resolve).await.unwrap();
  assert_eq!(ok.final_url, format!("http://127.0.0.1:{port}/ok"));
  assert_eq!(ok.html, "<article>Hi!</article>");

  let rel = fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}/dir/start"), &policy, default_resolve).await.unwrap();
  assert_eq!(rel.final_url, format!("http://127.0.0.1:{port}/dir/sub/ok"));
  assert_eq!(rel.html, "<p>rel ok</p>");

  for p in ["/too-many", "/to-local", "/to-proto-rel", "/to-meta", "/to-file", "/to-creds"] {
    assert!(
      fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}{p}"), &policy, default_resolve).await.is_err(),
      "must block redirect at {p}"
    );
  }
  assert!(!forbidden_hit.load(Ordering::SeqCst), "must never connect to redirected private endpoint");

  srv.abort();
  forbidden_srv.abort();
}

#[tokio::test]
async fn real_tcp_enforces_body_cap_content_type_and_timeout() {
  let (port, srv) = spawn_http_server(|path| match path.as_str() {
    "/xhtml" => http_resp("200 OK", "Content-Type: application/xhtml+xml; charset=utf-8\r\n", b"<p>XHTML ok</p>"),
    "/pdf" => http_resp("200 OK", "Content-Type: application/pdf\r\n", b"%PDF"),
    "/bin" => http_resp("200 OK", "Content-Type: application/octet-stream\r\n", b"\x00\x01\x02\x03"),
    "/no-ct-bin" => http_resp("200 OK", "", b"\x00\x01\x02\x03"),
    "/empty-essence-bin" => http_resp("200 OK", "Content-Type: ; charset=utf-8\r\n", b"\x00\x01\x02\x03"),
    "/big-cl" => b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 6000000\r\nConnection: close\r\n\r\n".to_vec(),
    "/big" => {
      let mut r = b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n".to_vec();
      r.extend(std::iter::repeat(b'a').take(MAX_BODY_BYTES + 64));
      r
    }
    _ => http_resp("200 OK", "", b"<p>ok</p>"),
  }).await;

  let policy = FetchPolicy {
    https_only: false, allow_loopback_ports: vec![port],
    max_redirects: 5, timeout: Duration::from_secs(5), max_body_bytes: MAX_BODY_BYTES,
  };

  assert_eq!(fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}/xhtml"), &policy, default_resolve).await.unwrap().html, "<p>XHTML ok</p>");
  assert_eq!(fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}/plain"), &policy, default_resolve).await.unwrap().html, "<p>ok</p>");
  for p in ["/pdf", "/bin", "/no-ct-bin", "/empty-essence-bin", "/big-cl", "/big"] {
    assert!(
      fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}{p}"), &policy, default_resolve).await.is_err(),
      "must reject {p}"
    );
  }
  srv.abort();

  let stall_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let stall_port = stall_listener.local_addr().unwrap().port();
  let stall_srv = tokio::spawn(async move {
    let Ok((mut sock, _)) = stall_listener.accept().await else { return };
    let mut buf = [0u8; 1024];
    let _ = sock.read(&mut buf).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
  });
  let fast = FetchPolicy {
    https_only: false, allow_loopback_ports: vec![stall_port],
    max_redirects: 5, timeout: Duration::from_millis(250), max_body_bytes: MAX_BODY_BYTES,
  };
  assert!(fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{stall_port}/slow"), &fast, default_resolve).await.is_err());
  stall_srv.abort();
}

#[tokio::test]
async fn real_tcp_decodes_non_utf8_charset_header_and_meta() {
  // Shift_JIS bytes for "<p>日本語テスト</p>"
  let sjis_body: Vec<u8> = vec![
    b'<', b'p', b'>',
    0x93, 0xFA, 0x96, 0x7B, 0x8C, 0xEA, 0x83, 0x65, 0x83, 0x58, 0x83, 0x67,
    b'<', b'/', b'p', b'>',
  ];
  // GBK bytes for "<meta charset=\"gbk\"><p>中文测试</p>"
  let mut gbk_body = b"<meta charset=\"gbk\"><p>".to_vec();
  gbk_body.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4, 0xB2, 0xE2, 0xCA, 0xD4]);
  gbk_body.extend_from_slice(b"</p>");
  // ISO-8859-1 / Windows-1252 bytes for "<meta http-equiv=\"Content-Type\" content=\"text/html; charset=iso-8859-1\"><p>café</p>"
  let mut latin_body = b"<meta http-equiv=\"Content-Type\" content=\"text/html; charset=iso-8859-1\"><p>caf".to_vec();
  latin_body.push(0xE9);
  latin_body.extend_from_slice(b"</p>");

  let (port, srv) = spawn_http_server(move |path| match path.as_str() {
    "/sjis" => http_resp("200 OK", "Content-Type: text/html; charset=Shift_JIS\r\n", &sjis_body),
    "/gbk" => http_resp("200 OK", "Content-Type: text/html\r\n", &gbk_body),
    "/latin" => http_resp("200 OK", "Content-Type: text/html\r\n", &latin_body),
    _ => http_resp("404 Not Found", "", b""),
  }).await;

  let policy = FetchPolicy {
    https_only: false, allow_loopback_ports: vec![port],
    max_redirects: 5, timeout: Duration::from_secs(5), max_body_bytes: MAX_BODY_BYTES,
  };

  let sjis = fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}/sjis"), &policy, default_resolve).await.unwrap();
  assert_eq!(sjis.html, "<p>日本語テスト</p>", "B12: Shift_JIS via Content-Type charset");

  let gbk = fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}/gbk"), &policy, default_resolve).await.unwrap();
  assert!(gbk.html.contains("<p>中文测试</p>"), "B12: GBK via <meta charset>, got: {}", gbk.html);

  let latin = fetch_with_policy_and_resolver(&format!("http://127.0.0.1:{port}/latin"), &policy, default_resolve).await.unwrap();
  assert!(latin.html.contains("<p>café</p>"), "B12: ISO-8859-1 via http-equiv meta, got: {}", latin.html);

  srv.abort();
}
