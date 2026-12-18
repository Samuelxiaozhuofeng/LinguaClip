// Zero-CORS WebDAV transport for Desktop + Android sync (docs/sync.md).
// Handles URL safety, path whitelisting, endpoint construction, and Tauri commands;
// XML/PROPFIND parsing lives in sync_webdav_xml.rs and gzip/transfer I/O in sync_webdav_io.rs.
use std::net::IpAddr;
use std::time::Duration;

#[cfg(test)]
use sha2::{Digest, Sha256};
use tauri_plugin_http::reqwest::{self, Method, Url};

use crate::cache::{valid_id, valid_kind};
use crate::clips::safe_name;
use crate::paths::own_dir;
use crate::picture::valid_picture_name;

pub(crate) use crate::sync_webdav_io::{
  download_to_file_limited, download_to_file_sha256, ensure_subdir, get_bytes_b64, get_checked, gzip_compress,
  gzip_decompress_utf8, put_bytes_atomic, put_file_atomic, upload_picture_in, MAX_PICTURE_BYTES,
};
pub(crate) use crate::sync_webdav_xml::{encode_path_segment, first_text, parse_propfind, percent_decode};

const UA: &str = "LinguaClip-Sync/1.0";
const MAX_GZ_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_VOCAB_GZ_BYTES: u64 = 8 * 1024 * 1024;
const SYNC_SUBDIRS: [&str; 7] = ["devices", "subs", "caches", "clip-packs", "audio", "vocab", "pictures"];
const PROPFIND_BODY: &str = concat!(
  r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:">"#,
  r#"<d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/></d:prop></d:propfind>"#,
);

fn default_root_dir() -> String {
  "LinguaClip".to_string()
}

pub(crate) fn net_err(e: impl std::fmt::Display) -> String {
  format!("sync:network:{e}")
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfig {
  pub url: String,
  pub username: String,
  pub password: String,
  #[serde(default = "default_root_dir")]
  pub root_dir: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavTestResult {
  pub ok: bool,
  pub remote_root: String,
  pub existing_devices: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
  pub name: String,
  pub etag: Option<String>,
  pub size: Option<u64>,
}

pub(crate) struct Endpoint {
  origin: String,
  base_segments: Vec<String>,
  root_segments: Vec<String>,
  username: String,
  password: String,
  pub(crate) is_local: bool,
}

impl Endpoint {
  pub(crate) fn from_config(cfg: &WebDavConfig) -> Result<Self, String> {
    let (url, is_local) = validate_url(&cfg.url)?;
    let root_segments = sanitize_root_dir(&cfg.root_dir)?;
    let host = url.host_str().ok_or("sync:insecure_url")?;
    let origin = match url.port() {
      Some(port) => format!("{}://{host}:{port}", url.scheme()),
      None => format!("{}://{host}", url.scheme()),
    };
    let base_segments = url.path().split('/').filter(|s| !s.is_empty()).map(percent_decode).collect();
    Ok(Self {
      origin,
      base_segments,
      root_segments,
      username: cfg.username.clone(),
      password: cfg.password.clone(),
      is_local,
    })
  }

  fn build_url(&self, segments: &[String], trailing_slash: bool) -> String {
    let mut out = self.origin.clone();
    for seg in segments {
      out.push('/');
      out.push_str(&encode_path_segment(seg));
    }
    if trailing_slash || segments.is_empty() {
      out.push('/');
    }
    out
  }

  fn sync_root_segments(&self) -> Vec<String> {
    let mut segs = self.base_segments.clone();
    segs.extend(self.root_segments.iter().cloned());
    segs.push("LinguaClipSync".to_string());
    segs
  }

  pub(crate) fn remote_root_url(&self) -> String {
    self.build_url(&self.sync_root_segments(), true)
  }

  pub(crate) fn dir_url(&self, subpath: &str) -> String {
    let mut segs = self.sync_root_segments();
    segs.extend(subpath.split('/').filter(|s| !s.is_empty()).map(str::to_string));
    self.build_url(&segs, true)
  }

  fn decoded_dir_path(&self, subpath: &str) -> String {
    let mut segs = self.sync_root_segments();
    segs.extend(subpath.split('/').filter(|s| !s.is_empty()).map(str::to_string));
    format!("/{}", segs.join("/"))
  }

  pub(crate) fn file_url(&self, rel_path: &str) -> String {
    let mut segs = self.sync_root_segments();
    segs.extend(rel_path.split('/').map(str::to_string));
    self.build_url(&segs, false)
  }

  fn mkcol_urls(&self) -> Vec<String> {
    let (mut urls, mut cur) = (Vec::new(), self.base_segments.clone());
    for seg in self.root_segments.iter().cloned().chain(std::iter::once("LinguaClipSync".to_string())) {
      cur.push(seg);
      urls.push(self.build_url(&cur, true));
    }
    for sub in SYNC_SUBDIRS {
      let mut s = cur.clone();
      s.push(sub.to_string());
      urls.push(self.build_url(&s, true));
    }
    urls
  }

  pub(crate) fn auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    if self.username.is_empty() && self.password.is_empty() {
      req
    } else {
      req.basic_auth(&self.username, Some(&self.password))
    }
  }
}

fn is_local_or_private_host(host: &str) -> bool {
  let stripped = host.trim_start_matches('[').trim_end_matches(']');
  if let Ok(ip) = stripped.parse::<IpAddr>() {
    return match ip {
      IpAddr::V4(v4) => {
        let [a, b, ..] = v4.octets();
        v4.is_loopback() || v4.is_private() || v4.is_link_local() || (a == 100 && (64..=127).contains(&b))
      }
      IpAddr::V6(v6) => {
        let s0 = v6.segments()[0];
        v6.is_loopback() || (s0 & 0xfe00) == 0xfc00 || (s0 & 0xffc0) == 0xfe80
      }
    };
  }
  let lower = host.to_ascii_lowercase();
  lower == "localhost"
    || (lower.len() > 6 && lower.ends_with(".local") && !lower.starts_with('.'))
    || (lower.len() > 4 && lower.ends_with(".lan") && !lower.starts_with('.'))
    || (lower.len() > 7 && lower.ends_with(".ts.net") && !lower.starts_with('.'))
}

pub(crate) fn validate_url(raw: &str) -> Result<(Url, bool), String> {
  let url = Url::parse(raw.trim()).map_err(|_| "sync:insecure_url".to_string())?;
  let host = url.host_str().filter(|h| !h.is_empty()).ok_or("sync:insecure_url")?;
  if url.query().is_some() || url.fragment().is_some() {
    return Err("sync:insecure_url".into());
  }
  let is_local = is_local_or_private_host(host);
  match url.scheme() {
    "https" => Ok((url, is_local)),
    "http" if is_local => Ok((url, true)),
    _ => Err("sync:insecure_url".into()),
  }
}

pub(crate) fn sanitize_root_dir(raw: &str) -> Result<Vec<String>, String> {
  let trimmed = raw.trim().trim_matches('/');
  if trimmed.is_empty() {
    return Ok(vec![default_root_dir()]);
  }
  let mut segs = Vec::new();
  for seg in trimmed.split('/') {
    let bad = seg.is_empty()
      || seg == "."
      || seg == ".."
      || seg.len() > 128
      || seg.chars().any(|c| c.is_control() || matches!(c, '\\' | '?' | '#' | ':' | '*' | '"' | '<' | '>' | '|'));
    if bad {
      return Err(format!("sync:invalid_path:{raw}"));
    }
    segs.push(seg.to_string());
  }
  Ok(segs)
}

pub(crate) fn valid_sha256_hex(s: &str) -> bool {
  s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn validate_rel_path(rel_path: &str) -> Result<(), String> {
  if rel_path.is_empty()
    || rel_path.starts_with('/')
    || rel_path.contains('\\')
    || rel_path.contains("..")
    || rel_path.chars().any(|c| c.is_control())
  {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  let ok = match rel_path.split_once('/') {
    Some(("devices", rest)) => rest.strip_suffix(".json.gz").is_some_and(valid_id),
    Some(("subs", rest)) => rest.strip_suffix(".srt.gz").is_some_and(valid_sha256_hex),
    Some(("caches", rest)) => rest
      .strip_suffix(".json.gz")
      .and_then(|s| s.split_once('.'))
      .is_some_and(|(id, kind)| valid_id(id) && valid_kind(kind) && kind != "words" && kind != "topics" && kind != "phrasework"),
    Some(("clip-packs", rest)) => rest.strip_suffix(".zip").is_some_and(|name| {
      !name.is_empty()
        && name.len() <= 196
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && safe_name(rest).is_ok()
    }),
    Some(("audio", rest)) => rest.strip_suffix(".m4a").is_some_and(|s| {
      let mut count = 0usize;
      s.split("__").all(|p| {
        count += 1;
        count <= 3 && valid_id(p)
      }) && (count == 2 || count == 3)
    }),
    Some(("vocab", rest)) => rest.strip_suffix(".json.gz").is_some_and(valid_sha256_hex),
    Some(("pictures", rest)) => {
      rest.strip_suffix(".json.gz").is_some_and(valid_id)
        || rest.split_once('/').is_some_and(|(dev, img)| valid_id(dev) && valid_picture_name(img))
    }
    // Kept original sound to the phone (docs/keep-audio.md §8): manifest, phone ops, immutable segments.
    Some(("keep", rest)) => {
      rest.strip_suffix(".ops.json.gz").is_some_and(valid_id)
        || rest.strip_suffix(".json.gz").is_some_and(valid_id)
        || rest.split_once('/').is_some_and(|(dev, f)| valid_id(dev) && crate::keep_audio::name_ok(f, "m4a"))
    }
    _ => false,
  };
  ok.then_some(()).ok_or_else(|| format!("sync:invalid_path:{rel_path}"))
}

fn gz_limit_for(rel_path: &str) -> u64 {
  if rel_path.starts_with("vocab/") {
    MAX_VOCAB_GZ_BYTES
  } else {
    MAX_GZ_BYTES
  }
}

pub(crate) fn build_client(is_local: bool, timeout_secs: u64) -> Result<reqwest::Client, String> {
  let mut b = reqwest::Client::builder()
    .user_agent(UA)
    .redirect(reqwest::redirect::Policy::none())
    .connect_timeout(Duration::from_secs(15))
    .timeout(Duration::from_secs(timeout_secs));
  if is_local {
    b = b.no_proxy();
  }
  b.build().map_err(net_err)
}

pub(crate) fn build_stream_client(is_local: bool, read_timeout_secs: u64) -> Result<reqwest::Client, String> {
  let mut b = reqwest::Client::builder()
    .user_agent(UA)
    .redirect(reqwest::redirect::Policy::none())
    .connect_timeout(Duration::from_secs(15))
    .read_timeout(Duration::from_secs(read_timeout_secs));
  if is_local {
    b = b.no_proxy();
  }
  b.build().map_err(net_err)
}

pub(crate) fn build_upload_client(is_local: bool) -> Result<reqwest::Client, String> {
  let mut b = reqwest::Client::builder()
    .user_agent(UA)
    .redirect(reqwest::redirect::Policy::none())
    .connect_timeout(Duration::from_secs(15));
  if is_local {
    b = b.no_proxy();
  }
  b.build().map_err(net_err)
}

pub(crate) fn map_http_error(status: u16, body: &str) -> String {
  match status {
    401 | 403 => "sync:auth".into(),
    404 => "sync:notfound".into(),
    429 | 503 => "sync:ratelimit".into(),
    _ => {
      // Jianguoyun wraps the real reason in <s:exception>/<s:message>; surface it instead of the XML prologue.
      if let Some(ex) = first_text(body, "exception") {
        let msg: String = first_text(body, "message").unwrap_or_default().chars().take(100).collect();
        return format!("sync:http:{status}:{ex} {msg}").trim_end().to_string();
      }
      let head: String = body.chars().map(|c| if c == '\r' || c == '\n' { ' ' } else { c }).take(120).collect();
      format!("sync:http:{status}:{}", head.trim())
    }
  }
}

async fn propfind_dir(client: &reqwest::Client, ep: &Endpoint, subpath: &str) -> Result<Vec<RemoteEntry>, String> {
  let res = ep
    .auth(client.request(Method::from_bytes(b"PROPFIND").expect("PROPFIND"), ep.dir_url(subpath)))
    .header("Depth", "1")
    .header(reqwest::header::CONTENT_TYPE, "application/xml; charset=utf-8")
    .body(PROPFIND_BODY)
    .send()
    .await
    .map_err(net_err)?;
  let status = res.status().as_u16();
  let body = res.text().await.map_err(net_err)?;
  if status != 200 && status != 207 {
    return Err(map_http_error(status, &body));
  }
  Ok(parse_propfind(&body, &ep.decoded_dir_path(subpath)))
}

#[tauri::command]
pub async fn sync_webdav_test(config: WebDavConfig) -> Result<WebDavTestResult, String> {
  let ep = Endpoint::from_config(&config)?;
  let client = build_client(ep.is_local, 60)?;
  let mkcol = Method::from_bytes(b"MKCOL").expect("MKCOL");
  for url in ep.mkcol_urls() {
    let res = ep.auth(client.request(mkcol.clone(), &url)).send().await.map_err(net_err)?;
    let status = res.status().as_u16();
    if !matches!(status, 200 | 201 | 204 | 301 | 405) {
      return Err(map_http_error(status, &res.text().await.unwrap_or_default()));
    }
  }
  let entries = propfind_dir(&client, &ep, "devices").await?;
  let existing_devices = entries.iter().filter(|e| e.name.ends_with(".json.gz")).count();
  Ok(WebDavTestResult { ok: true, remote_root: ep.remote_root_url(), existing_devices })
}

pub(crate) fn valid_list_subpath(subpath: &str) -> bool {
  SYNC_SUBDIRS.contains(&subpath)
    || subpath.strip_prefix("pictures/").is_some_and(valid_id)
    || subpath == "keep"
    || subpath.strip_prefix("keep/").is_some_and(valid_id)
}

#[tauri::command]
pub async fn sync_webdav_list(config: WebDavConfig, subpath: String) -> Result<Vec<RemoteEntry>, String> {
  let ep = Endpoint::from_config(&config)?;
  if !valid_list_subpath(&subpath) {
    return Err(format!("sync:invalid_path:{subpath}"));
  }
  propfind_dir(&build_client(ep.is_local, 60)?, &ep, &subpath).await
}

#[tauri::command]
pub async fn sync_webdav_get_gz(config: WebDavConfig, rel_path: String) -> Result<String, String> {
  let ep = Endpoint::from_config(&config)?;
  validate_rel_path(&rel_path)?;
  if !rel_path.ends_with(".gz") {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  let max_bytes = gz_limit_for(&rel_path);
  let mut res = get_checked(&build_client(ep.is_local, 60)?, &ep, &rel_path, max_bytes).await?;
  let mut buf = Vec::new();
  while let Some(chunk) = res.chunk().await.map_err(net_err)? {
    if (buf.len() as u64).saturating_add(chunk.len() as u64) > max_bytes {
      return Err("sync:corrupt:too_large".into());
    }
    buf.extend_from_slice(&chunk);
  }
  gzip_decompress_utf8(&buf, max_bytes)
}

#[tauri::command]
pub async fn sync_webdav_put_gz(config: WebDavConfig, rel_path: String, content: String) -> Result<Option<String>, String> {
  let ep = Endpoint::from_config(&config)?;
  validate_rel_path(&rel_path)?;
  if !rel_path.ends_with(".gz") {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  let max_bytes = gz_limit_for(&rel_path);
  if content.len() as u64 > max_bytes {
    return Err("sync:corrupt:too_large".into());
  }
  let compressed = gzip_compress(content.as_bytes())?;
  if compressed.len() as u64 > max_bytes {
    return Err("sync:corrupt:too_large".into());
  }
  let client = build_client(ep.is_local, 60)?;
  let lazy_dir = if rel_path.starts_with("vocab/") {
    Some("vocab")
  } else if rel_path.starts_with("pictures/") {
    Some("pictures")
  } else if rel_path.starts_with("keep/") {
    Some("keep")
  } else {
    None
  };
  if let Some(dir) = lazy_dir {
    match put_bytes_atomic(&client, &ep, &rel_path, compressed.clone(), "application/gzip").await {
      Err(ref e) if e == "sync:notfound" || e.starts_with("sync:http:409:") => {
        ensure_subdir(&client, &ep, dir).await?;
        put_bytes_atomic(&client, &ep, &rel_path, compressed, "application/gzip").await
      }
      res => res,
    }
  } else {
    put_bytes_atomic(&client, &ep, &rel_path, compressed, "application/gzip").await
  }
}

#[tauri::command]
pub async fn sync_upload_picture(
  config: WebDavConfig,
  rel_path: String,
  image_name: String,
) -> Result<Option<String>, String> {
  let ep = Endpoint::from_config(&config)?;
  validate_rel_path(&rel_path)?;
  upload_picture_in(&own_dir()?, &ep, &rel_path, &image_name).await
}

#[tauri::command]
pub async fn sync_webdav_get_bytes(config: WebDavConfig, rel_path: String) -> Result<String, String> {
  let ep = Endpoint::from_config(&config)?;
  validate_rel_path(&rel_path)?;
  if !rel_path.starts_with("pictures/") || !rel_path.ends_with(".jpg") {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  get_bytes_b64(&ep, &rel_path, MAX_PICTURE_BYTES).await
}

#[tauri::command]
pub async fn sync_webdav_delete(config: WebDavConfig, rel_path: String) -> Result<(), String> {
  let ep = Endpoint::from_config(&config)?;
  validate_rel_path(&rel_path)?;
  let res = ep.auth(build_client(ep.is_local, 60)?.delete(ep.file_url(&rel_path))).send().await.map_err(net_err)?;
  let status = res.status().as_u16();
  if (200..=299).contains(&status) || status == 404 {
    Ok(())
  } else {
    Err(map_http_error(status, &res.text().await.unwrap_or_default()))
  }
}

#[cfg(test)]
#[path = "sync_webdav_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "sync_packs_tests.rs"]
mod sync_packs_tests;
