// SSRF-safe HTTPS article HTML fetcher (docs/route-b-roadmap.md B1.1 §3).
// Never auto-follows redirects; unconditionally disables HTTP proxies so OS/env proxies
// cannot bypass resolve_to_addrs pinning; validates scheme, credentials, port, and every
// DNS-resolved public IP before EVERY hop; streams up to 5 MB within 15s total.
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::{Duration, Instant};

use tauri_plugin_http::reqwest::{
  self,
  header::{ACCEPT, CONTENT_TYPE, LOCATION},
  Url,
};

const MAX_REDIRECTS: usize = 5;
const TOTAL_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_BODY_BYTES: usize = 5 * 1024 * 1024;
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedArticle {
  pub final_url: String,
  pub html: String,
}

struct FetchPolicy {
  https_only: bool,
  #[cfg(test)]
  allow_loopback_ports: Vec<u16>,
  max_redirects: usize,
  timeout: Duration,
  max_body_bytes: usize,
}

impl FetchPolicy {
  fn production() -> Self {
    Self {
      https_only: true,
      #[cfg(test)]
      allow_loopback_ports: Vec::new(),
      max_redirects: MAX_REDIRECTS,
      timeout: TOTAL_TIMEOUT,
      max_body_bytes: MAX_BODY_BYTES,
    }
  }
}

fn is_public_ipv4(v4: Ipv4Addr) -> bool {
  let [a, b, c, _] = v4.octets();
  !(a == 0 // 0.0.0.0/8 ("this network" / unspecified)
    || a == 10 // 10.0.0.0/8 (RFC 1918)
    || (a == 100 && (64..=127).contains(&b)) // 100.64.0.0/10 (CGNAT)
    || a == 127 // 127.0.0.0/8 (loopback)
    || (a == 169 && b == 254) // 169.254.0.0/16 (link-local / cloud metadata)
    || (a == 172 && (16..=31).contains(&b)) // 172.16.0.0/12 (RFC 1918)
    || (a == 192 && b == 0 && (c == 0 || c == 2)) // IETF protocol / TEST-NET-1
    || (a == 192 && b == 88 && c == 99) // 6to4 relay anycast
    || (a == 192 && b == 168) // 192.168.0.0/16 (RFC 1918)
    || (a == 198 && (b == 18 || b == 19)) // 198.18.0.0/15 benchmarking
    || (a == 198 && b == 51 && c == 100) // TEST-NET-2
    || (a == 203 && b == 0 && c == 113) // TEST-NET-3
    || a >= 224) // multicast 224/4, reserved 240/4, broadcast 255.255.255.255
}

fn is_public_ipv6(v6: Ipv6Addr) -> bool {
  if let Some(v4) = v6.to_ipv4_mapped() {
    return is_public_ipv4(v4);
  }
  let s = v6.segments();
  // NAT64 well-known prefix 64:ff9b::/96 embeds IPv4 in the final 32 bits.
  if s[0] == 0x0064 && s[1] == 0xff9b && s[2..6] == [0, 0, 0, 0] {
    return is_public_ipv4(Ipv4Addr::from(((s[6] as u32) << 16) | (s[7] as u32)));
  }
  // 6to4 2002::/16 embeds IPv4 in segments 1..=2.
  if s[0] == 0x2002 {
    return is_public_ipv4(Ipv4Addr::from(((s[1] as u32) << 16) | (s[2] as u32)));
  }
  if v6.is_unspecified()
    || v6.is_loopback()
    || v6.is_multicast()
    || (s[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
    || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
    || (s[0] & 0xffc0) == 0xfec0 // deprecated site-local fec0::/10
    || (s[0] == 0x0100 && s[1..4] == [0, 0, 0]) // discard-only 100::/64
    || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation 2001:db8::/32
    || (s[0] == 0x2001 && s[1] == 0x0000) // Teredo 2001::/32
    || (s[0] == 0x2001 && s[1] == 0x0002 && s[2] == 0) // benchmarking 2001:2::/48
    || (s[0] == 0x2001 && (s[1] & 0xfff0) == 0x0010) // ORCHID
    || (s[0] == 0x2001 && (s[1] & 0xfff0) == 0x0020) // ORCHIDv2
  {
    return false;
  }
  (s[0] & 0xe000) == 0x2000 // Global Unicast 2000::/3
}

pub(crate) fn is_public_ip(ip: IpAddr) -> bool {
  match ip {
    IpAddr::V4(v4) => is_public_ipv4(v4),
    IpAddr::V6(v6) => is_public_ipv6(v6),
  }
}

fn is_addr_allowed(addr: SocketAddr, policy: &FetchPolicy) -> bool {
  if is_public_ip(addr.ip()) { return true; }
  #[cfg(test)]
  if addr.ip().is_loopback() && policy.allow_loopback_ports.contains(&addr.port()) {
    return true;
  }
  #[cfg(not(test))]
  let _ = policy;
  false
}

fn is_local_hostname(host: &str) -> bool {
  let l = host.trim_end_matches('.').to_ascii_lowercase();
  l == "localhost"
    || l == "home.arpa"
    || l.ends_with(".localhost")
    || l.ends_with(".local")
    || l.ends_with(".internal")
    || l.ends_with(".lan")
    || l.ends_with(".home.arpa")
}

fn validate_url(raw: &str, https_only: bool) -> Result<Url, String> {
  let url = Url::parse(raw.trim()).map_err(|e| format!("invalid url: {e}"))?;
  let scheme_ok = if https_only { url.scheme() == "https" } else { matches!(url.scheme(), "https" | "http") };
  if !scheme_ok { return Err("only https urls are allowed".into()); }
  if !url.username().is_empty() || url.password().is_some() {
    return Err("url credentials are not allowed".into());
  }
  if url.port() == Some(0) {
    return Err("invalid url: port 0 not allowed".into());
  }
  if url.host_str().filter(|h| !h.is_empty()).is_none() {
    return Err("invalid url: missing host".into());
  }
  Ok(url)
}

fn resolve_redirect_target(current: &Url, location: &str, https_only: bool) -> Result<Url, String> {
  let next = current.join(location).map_err(|e| format!("invalid redirect: {e}"))?;
  validate_url(next.as_str(), https_only)
}

async fn default_resolve(host: String, port: u16) -> Result<Vec<SocketAddr>, String> {
  tokio::net::lookup_host((host.as_str(), port))
    .await
    .map(|iter| iter.collect())
    .map_err(|e| format!("dns lookup failed: {e}"))
}

async fn resolve_and_verify_with<R, RFut>(
  url: &Url,
  policy: &FetchPolicy,
  remaining: Duration,
  resolver: &mut R,
) -> Result<(Option<String>, Vec<SocketAddr>), String>
where
  R: FnMut(String, u16) -> RFut,
  RFut: Future<Output = Result<Vec<SocketAddr>, String>>,
{
  let host_raw = url.host_str().filter(|h| !h.is_empty()).ok_or("invalid url: missing host")?;
  let port = url.port_or_known_default().ok_or("invalid url: missing port")?;
  if port == 0 { return Err("invalid url: port 0 not allowed".into()); }
  let host = host_raw.trim_start_matches('[').trim_end_matches(']');

  if let Ok(ip) = host.parse::<IpAddr>() {
    let addr = SocketAddr::new(ip, port);
    if !is_addr_allowed(addr, policy) { return Err(format!("blocked non-public ip: {ip}")); }
    return Ok((None, vec![addr]));
  }
  if is_local_hostname(host) { return Err(format!("blocked local hostname: {host}")); }

  let addrs = tokio::time::timeout(remaining, resolver(host.to_string(), port))
    .await
    .map_err(|_| "timeout".to_string())??;
  if addrs.is_empty() { return Err("dns returned no addresses".into()); }
  for addr in &addrs {
    if !is_addr_allowed(*addr, policy) {
      return Err(format!("blocked non-public ip: {}", addr.ip()));
    }
  }
  Ok((Some(host.to_string()), addrs))
}

fn parse_mime_essence(ct: Option<&str>) -> String {
  ct.and_then(|raw| raw.split(';').next()).unwrap_or("").trim().to_ascii_lowercase()
}

fn is_allowed_mime_essence(essence: &str) -> bool {
  essence.is_empty() || matches!(essence, "text/html" | "application/xhtml+xml" | "text/plain")
}

fn parse_charset_from_ct(ct: Option<&str>) -> Option<String> {
  let raw = ct?;
  for param in raw.split(';').skip(1) {
    let Some((k, v)) = param.split_once('=') else { continue };
    if k.trim().eq_ignore_ascii_case("charset") {
      let val = v.trim().trim_matches(|c| c == '"' || c == '\'').trim();
      if !val.is_empty() { return Some(val.to_string()); }
    }
  }
  None
}

fn sniff_meta_charset(head_bytes: &[u8]) -> Option<String> {
  let head = String::from_utf8_lossy(head_bytes);
  let lower = head.to_ascii_lowercase();
  let mut offset = 0;
  while let Some(pos) = lower[offset..].find("<meta") {
    let tag_start = offset + pos;
    let Some(rel_end) = lower[tag_start..].find('>') else { break };
    let tag = &head[tag_start..tag_start + rel_end];
    let tag_low = &lower[tag_start..tag_start + rel_end];
    if let Some(cs_pos) = tag_low.find("charset") {
      let after = tag[cs_pos + "charset".len()..].trim_start();
      if let Some(rest) = after.strip_prefix('=') {
        let rest = rest.trim_start();
        let val = if let Some(q) = rest.chars().next().filter(|&c| c == '"' || c == '\'') {
          rest[1..].split(q).next().unwrap_or("")
        } else {
          rest.split(|c: char| c.is_ascii_whitespace() || c == ';' || c == '"' || c == '\'' || c == '/').next().unwrap_or("")
        }.trim();
        if !val.is_empty() { return Some(val.to_string()); }
      }
    }
    offset = tag_start + rel_end + 1;
  }
  None
}

fn decode_html_bytes(ct: Option<&str>, body: &[u8]) -> String {
  if let Some((enc, bom_len)) = encoding_rs::Encoding::for_bom(body) {
    let (decoded, _) = enc.decode_without_bom_handling(&body[bom_len..]);
    return decoded.into_owned();
  }
  let enc = parse_charset_from_ct(ct)
    .and_then(|label| encoding_rs::Encoding::for_label(label.as_bytes()))
    .or_else(|| {
      let sniff_len = body.len().min(4096);
      sniff_meta_charset(&body[..sniff_len])
        .and_then(|label| encoding_rs::Encoding::for_label(label.as_bytes()))
    });
  let mut html = match enc {
    Some(e) if e != encoding_rs::UTF_8 => e.decode_without_bom_handling(body).0.into_owned(),
    _ => String::from_utf8(body.to_vec())
      .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
  };
  if html.starts_with('\u{FEFF}') { html.remove(0); }
  html
}

async fn fetch_with_policy_and_resolver<R, RFut>(
  raw_url: &str,
  policy: &FetchPolicy,
  mut resolver: R,
) -> Result<FetchedArticle, String>
where
  R: FnMut(String, u16) -> RFut,
  RFut: Future<Output = Result<Vec<SocketAddr>, String>>,
{
  let deadline = Instant::now() + policy.timeout;
  let mut current_url = validate_url(raw_url, policy.https_only)?;

  for hop in 0..=policy.max_redirects {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() { return Err("timeout".into()); }
    let (pin_domain, addrs) = resolve_and_verify_with(&current_url, policy, remaining, &mut resolver).await?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() { return Err("timeout".into()); }

    // Unconditionally disable proxies so an OS/env HTTP CONNECT proxy can never bypass resolve_to_addrs pinning.
    let mut builder = reqwest::Client::builder()
      .user_agent(USER_AGENT)
      .no_proxy()
      .redirect(reqwest::redirect::Policy::none())
      .connect_timeout(remaining)
      .timeout(remaining);
    if let Some(domain) = pin_domain {
      builder = builder.resolve_to_addrs(&domain, &addrs);
    }
    let client = builder.build().map_err(|e| format!("http client: {e}"))?;

    let mut res = tokio::time::timeout(
      remaining,
      client.get(current_url.clone()).header(ACCEPT, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1").send(),
    ).await.map_err(|_| "timeout".to_string())?.map_err(|e| format!("network: {e}"))?;

    let status = res.status().as_u16();
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
      if hop == policy.max_redirects { return Err("too many redirects".into()); }
      let loc = res.headers().get(LOCATION).and_then(|v| v.to_str().ok()).ok_or("redirect missing location")?;
      current_url = resolve_redirect_target(&current_url, loc, policy.https_only)?;
      continue;
    }
    if !(200..300).contains(&status) { return Err(format!("HTTP {status}")); }

    let ct_owned = res.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string);
    let essence = parse_mime_essence(ct_owned.as_deref());
    if !is_allowed_mime_essence(&essence) {
      return Err(format!("unsupported content-type: {}", ct_owned.as_deref().unwrap_or("")));
    }
    if res.content_length().is_some_and(|n| n > policy.max_body_bytes as u64) {
      return Err("response too large".into());
    }

    let mut body = Vec::new();
    loop {
      let remaining = deadline.saturating_duration_since(Instant::now());
      if remaining.is_zero() { return Err("timeout".into()); }
      let chunk = tokio::time::timeout(remaining, res.chunk())
        .await.map_err(|_| "timeout".to_string())?
        .map_err(|e| format!("read body: {e}"))?;
      let Some(chunk) = chunk else { break };
      if body.len().saturating_add(chunk.len()) > policy.max_body_bytes {
        return Err("response too large".into());
      }
      body.extend_from_slice(&chunk);
    }
    if essence.is_empty() && body.iter().take(512).any(|&b| b == 0) {
      return Err("binary response rejected".into());
    }
    let html = decode_html_bytes(ct_owned.as_deref(), &body);
    return Ok(FetchedArticle { final_url: current_url.to_string(), html });
  }
  Err("too many redirects".into())
}

#[tauri::command]
pub async fn fetch_article_html(url: String) -> Result<FetchedArticle, String> {
  fetch_with_policy_and_resolver(&url, &FetchPolicy::production(), default_resolve).await
}

#[cfg(test)]
#[path = "web_fetch_tests.rs"]
mod tests;
