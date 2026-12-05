// Gzip helpers and atomic/streaming WebDAV transfer primitives (docs/sync.md).
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};
use tauri_plugin_http::reqwest::{self, Method};

use crate::cache::valid_id;
use crate::picture::valid_picture_name;
use crate::sync_webdav::{build_client, map_http_error, net_err, Endpoint};

pub(crate) const MAX_PICTURE_BYTES: u64 = 20 * 1024 * 1024;

/// MOVE refusals that a plain overwrite-PUT can still satisfy. 409/412: Jianguoyun ignores
/// `Overwrite: T` and answers 409 DuplicateName once the target exists (every sync after the first).
fn move_falls_back_to_put(status: u16) -> bool {
  matches!(status, 400 | 403 | 405 | 409 | 412 | 501)
}

fn header_etag(res: &reqwest::Response) -> Option<String> {
  res
    .headers()
    .get(reqwest::header::ETAG)
    .and_then(|v| v.to_str().ok())
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty())
}

pub(crate) fn gzip_compress(data: &[u8]) -> Result<Vec<u8>, String> {
  let mut enc = GzEncoder::new(Vec::new(), Compression::default());
  enc.write_all(data).map_err(|e| format!("sync:corrupt:gzip:{e}"))?;
  enc.finish().map_err(|e| format!("sync:corrupt:gzip:{e}"))
}

pub(crate) fn gzip_decompress_utf8(data: &[u8], max_out: u64) -> Result<String, String> {
  let mut out = Vec::new();
  (&mut GzDecoder::new(data))
    .take(max_out + 1)
    .read_to_end(&mut out)
    .map_err(|e| format!("sync:corrupt:gzip:{e}"))?;
  if out.len() as u64 > max_out {
    return Err("sync:corrupt:too_large".into());
  }
  String::from_utf8(out).map_err(|e| format!("sync:corrupt:utf8:{e}"))
}

pub(crate) async fn get_checked(
  client: &reqwest::Client,
  ep: &Endpoint,
  rel_path: &str,
  max_bytes: u64,
) -> Result<reqwest::Response, String> {
  let res = ep.auth(client.get(ep.file_url(rel_path))).send().await.map_err(net_err)?;
  let status = res.status().as_u16();
  if !(200..=299).contains(&status) {
    return Err(map_http_error(status, &res.text().await.unwrap_or_default()));
  }
  if res.content_length().is_some_and(|n| n > max_bytes) {
    return Err("sync:corrupt:too_large".into());
  }
  Ok(res)
}

pub(crate) async fn put_bytes_atomic(
  client: &reqwest::Client,
  ep: &Endpoint,
  rel_path: &str,
  bytes: Vec<u8>,
  content_type: &str,
) -> Result<Option<String>, String> {
  let target_url = ep.file_url(rel_path);
  let tmp_url = format!("{target_url}.tmp");
  let put_res = ep
    .auth(client.put(&tmp_url))
    .header(reqwest::header::CONTENT_TYPE, content_type)
    .body(bytes.clone())
    .send()
    .await
    .map_err(net_err)?;
  let (put_status, put_etag) = (put_res.status().as_u16(), header_etag(&put_res));
  if !(200..=299).contains(&put_status) {
    return Err(map_http_error(put_status, &put_res.text().await.unwrap_or_default()));
  }
  let move_res = ep
    .auth(client.request(Method::from_bytes(b"MOVE").expect("MOVE"), &tmp_url))
    .header("Destination", &target_url)
    .header("Overwrite", "T")
    .send()
    .await
    .map_err(net_err)?;
  let (move_status, move_etag) = (move_res.status().as_u16(), header_etag(&move_res));
  if (200..=299).contains(&move_status) {
    return Ok(move_etag.or(put_etag));
  }
  if move_falls_back_to_put(move_status) {
    let direct = ep
      .auth(client.put(&target_url))
      .header(reqwest::header::CONTENT_TYPE, content_type)
      .body(bytes)
      .send()
      .await
      .map_err(net_err)?;
    let (d_status, d_etag) = (direct.status().as_u16(), header_etag(&direct));
    let _ = ep.auth(client.delete(&tmp_url)).send().await;
    if (200..=299).contains(&d_status) {
      return Ok(d_etag);
    }
    return Err(map_http_error(d_status, &direct.text().await.unwrap_or_default()));
  }
  let body = move_res.text().await.unwrap_or_default();
  let _ = ep.auth(client.delete(&tmp_url)).send().await;
  Err(map_http_error(move_status, &body))
}

pub(crate) async fn ensure_subdir(client: &reqwest::Client, ep: &Endpoint, subpath: &str) -> Result<(), String> {
  let mkcol = Method::from_bytes(b"MKCOL").expect("MKCOL");
  let res = ep.auth(client.request(mkcol, ep.dir_url(subpath))).send().await.map_err(net_err)?;
  let status = res.status().as_u16();
  if matches!(status, 200 | 201 | 204 | 301 | 405) {
    Ok(())
  } else {
    Err(map_http_error(status, &res.text().await.unwrap_or_default()))
  }
}

pub(crate) async fn put_file_atomic(
  client: &reqwest::Client,
  ep: &Endpoint,
  rel_path: &str,
  file_path: &Path,
  content_type: &str,
) -> Result<Option<String>, String> {
  let file_len = tokio::fs::metadata(file_path).await.map_err(|e| format!("sync:io:{e}"))?.len();
  let put_timeout = Duration::from_secs(120u64.saturating_add(file_len / 16_384));
  let op_timeout = Duration::from_secs(60);
  let target_url = ep.file_url(rel_path);
  let tmp_url = format!("{target_url}.tmp");
  let file = tokio::fs::File::open(file_path).await.map_err(|e| format!("sync:io:{e}"))?;
  let put_res = match ep
    .auth(client.put(&tmp_url))
    .timeout(put_timeout)
    .header(reqwest::header::CONTENT_TYPE, content_type)
    .header(reqwest::header::CONTENT_LENGTH, file_len)
    .body(reqwest::Body::from(file))
    .send()
    .await
  {
    Ok(r) => r,
    Err(e) => {
      let _ = ep.auth(client.delete(&tmp_url)).timeout(op_timeout).send().await;
      return Err(net_err(e));
    }
  };
  let (put_status, put_etag) = (put_res.status().as_u16(), header_etag(&put_res));
  if !(200..=299).contains(&put_status) {
    let body = put_res.text().await.unwrap_or_default();
    let _ = ep.auth(client.delete(&tmp_url)).timeout(op_timeout).send().await;
    return Err(map_http_error(put_status, &body));
  }
  let move_res = match ep
    .auth(client.request(Method::from_bytes(b"MOVE").expect("MOVE"), &tmp_url))
    .timeout(op_timeout)
    .header("Destination", &target_url)
    .header("Overwrite", "T")
    .send()
    .await
  {
    Ok(r) => r,
    Err(e) => {
      let _ = ep.auth(client.delete(&tmp_url)).timeout(op_timeout).send().await;
      return Err(net_err(e));
    }
  };
  let (move_status, move_etag) = (move_res.status().as_u16(), header_etag(&move_res));
  if (200..=299).contains(&move_status) {
    return Ok(move_etag.or(put_etag));
  }
  if move_falls_back_to_put(move_status) {
    let file2 = match tokio::fs::File::open(file_path).await {
      Ok(f) => f,
      Err(e) => {
        let _ = ep.auth(client.delete(&tmp_url)).timeout(op_timeout).send().await;
        return Err(format!("sync:io:{e}"));
      }
    };
    let direct = match ep
      .auth(client.put(&target_url))
      .timeout(put_timeout)
      .header(reqwest::header::CONTENT_TYPE, content_type)
      .header(reqwest::header::CONTENT_LENGTH, file_len)
      .body(reqwest::Body::from(file2))
      .send()
      .await
    {
      Ok(r) => r,
      Err(e) => {
        let _ = ep.auth(client.delete(&tmp_url)).timeout(op_timeout).send().await;
        return Err(net_err(e));
      }
    };
    let (d_status, d_etag) = (direct.status().as_u16(), header_etag(&direct));
    let _ = ep.auth(client.delete(&tmp_url)).timeout(op_timeout).send().await;
    if (200..=299).contains(&d_status) {
      return Ok(d_etag);
    }
    return Err(map_http_error(d_status, &direct.text().await.unwrap_or_default()));
  }
  let body = move_res.text().await.unwrap_or_default();
  let _ = ep.auth(client.delete(&tmp_url)).timeout(op_timeout).send().await;
  Err(map_http_error(move_status, &body))
}

pub(crate) async fn download_to_file_limited(
  client: &reqwest::Client,
  ep: &Endpoint,
  rel_path: &str,
  dest: &Path,
  max_bytes: u64,
) -> Result<u64, String> {
  let mut res = get_checked(client, ep, rel_path, max_bytes).await?;
  let mut file = std::fs::File::create(dest).map_err(|e| format!("sync:io:{e}"))?;
  let mut total = 0u64;
  while let Some(chunk) = res.chunk().await.map_err(net_err)? {
    total = total.saturating_add(chunk.len() as u64);
    if total > max_bytes {
      return Err("sync:corrupt:too_large".into());
    }
    file.write_all(&chunk).map_err(|e| format!("sync:io:{e}"))?;
  }
  file.sync_all().map_err(|e| format!("sync:io:{e}"))?;
  Ok(total)
}

pub(crate) async fn download_to_file_sha256(
  client: &reqwest::Client,
  ep: &Endpoint,
  rel_path: &str,
  dest: &Path,
  max_bytes: u64,
) -> Result<(u64, String), String> {
  use tokio::io::AsyncWriteExt;
  let mut res = get_checked(client, ep, rel_path, max_bytes).await?;
  let mut file = tokio::fs::File::create(dest).await.map_err(|e| format!("sync:io:{e}"))?;
  let mut hasher = Sha256::new();
  let mut total = 0u64;
  while let Some(chunk) = res.chunk().await.map_err(net_err)? {
    total = total.saturating_add(chunk.len() as u64);
    if total > max_bytes {
      return Err("sync:corrupt:too_large".into());
    }
    hasher.update(&chunk);
    file.write_all(&chunk).await.map_err(|e| format!("sync:io:{e}"))?;
  }
  file.flush().await.map_err(|e| format!("sync:io:{e}"))?;
  file.sync_all().await.map_err(|e| format!("sync:io:{e}"))?;
  let hex: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
  Ok((total, hex))
}

pub(crate) async fn upload_picture_in(
  own: &Path,
  ep: &Endpoint,
  rel_path: &str,
  image_name: &str,
) -> Result<Option<String>, String> {
  if !valid_picture_name(image_name) {
    return Err(format!("sync:invalid_path:{image_name}"));
  }
  let Some(rest) = rel_path.strip_prefix("pictures/") else {
    return Err(format!("sync:invalid_path:{rel_path}"));
  };
  let Some((dev_id, target_name)) = rest.split_once('/') else {
    return Err(format!("sync:invalid_path:{rel_path}"));
  };
  if !valid_id(dev_id) || target_name != image_name {
    return Err(format!("sync:invalid_path:{rel_path}"));
  }
  let src = own.join("images").join(image_name);
  let bytes = tokio::fs::read(&src).await.map_err(|e| format!("sync:io:{e}"))?;
  if bytes.is_empty() || bytes.len() as u64 > MAX_PICTURE_BYTES {
    return Err("sync:corrupt:too_large".into());
  }
  let client = build_client(ep.is_local, 60)?;
  match put_bytes_atomic(&client, ep, rel_path, bytes.clone(), "image/jpeg").await {
    Err(ref e) if e == "sync:notfound" || e.starts_with("sync:http:409:") => {
      ensure_subdir(&client, ep, "pictures").await?;
      ensure_subdir(&client, ep, &format!("pictures/{dev_id}")).await?;
      put_bytes_atomic(&client, ep, rel_path, bytes, "image/jpeg").await
    }
    res => res,
  }
}

pub(crate) async fn get_bytes_b64(ep: &Endpoint, rel_path: &str, max_bytes: u64) -> Result<String, String> {
  let client = build_client(ep.is_local, 60)?;
  let mut res = get_checked(&client, ep, rel_path, max_bytes).await?;
  let mut buf = Vec::new();
  while let Some(chunk) = res.chunk().await.map_err(net_err)? {
    if (buf.len() as u64).saturating_add(chunk.len() as u64) > max_bytes {
      return Err("sync:corrupt:too_large".into());
    }
    buf.extend_from_slice(&chunk);
  }
  Ok(B64.encode(&buf))
}
