use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use super::*;
use crate::sync_packs::{
  read_merge_pack_at, read_merge_pack_picture_at, write_merge_pack_full_in, write_merge_pack_in,
  write_merge_pack_with_vocab_in, MergePackContents,
};

const SHA_A: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn temp_dir(tag: &str) -> PathBuf {
  let d = std::env::temp_dir().join(format!("lc-vocab-pack-{tag}-{}", uuid::Uuid::new_v4()));
  fs::create_dir_all(d.join("clips")).unwrap();
  fs::create_dir_all(d.join("tmp")).unwrap();
  d
}

fn sha256_hex(data: &[u8]) -> String {
  Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Default)]
struct VocabDavState {
  dirs: HashSet<String>,
  files: HashMap<String, Vec<u8>>,
  missing_vocab_status: Option<u16>,
  log: Vec<(String, String)>,
}

struct VocabMockDav {
  url: String,
  state: Arc<Mutex<VocabDavState>>,
  handle: tokio::task::JoinHandle<()>,
}

impl Drop for VocabMockDav {
  fn drop(&mut self) {
    self.handle.abort();
  }
}

async fn start_vocab_dav(missing_vocab_status: Option<u16>) -> VocabMockDav {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let port = listener.local_addr().unwrap().port();
  let state = Arc::new(Mutex::new(VocabDavState { missing_vocab_status, ..Default::default() }));
  let st = state.clone();
  let handle = tokio::spawn(async move {
    loop {
      let Ok((mut s, _)) = listener.accept().await else { break };
      let st = st.clone();
      tokio::spawn(async move {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 8192];
        let end = loop {
          let Ok(n) = s.read(&mut tmp).await else { return };
          if n == 0 { return; }
          buf.extend_from_slice(&tmp[..n]);
          if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break p; }
        };
        let head = String::from_utf8_lossy(&buf[..end]).into_owned();
        let mut lines = head.split("\r\n");
        let first = lines.next().unwrap_or("");
        let mut parts = first.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = percent_decode(parts.next().unwrap_or(""));
        let mut hdrs = HashMap::new();
        for l in lines {
          if let Some((k, v)) = l.split_once(':') {
            hdrs.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
          }
        }
        let clen = hdrs.get("content-length").and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
        let mut body = buf[end + 4..].to_vec();
        while body.len() < clen {
          let Ok(n) = s.read(&mut tmp).await else { break };
          if n == 0 { break; }
          body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(clen);

        let (status, resp_body) = {
          let mut g = st.lock().unwrap();
          g.log.push((method.clone(), path.clone()));
          match method.as_str() {
            "MKCOL" => {
              g.dirs.insert(path.trim_end_matches('/').to_string());
              (201, vec![])
            }
            "PUT" => {
              let vocab_dir = "/dav/LinguaClip/LinguaClipSync/vocab";
              if let Some(code) = g.missing_vocab_status {
                if path.starts_with(&format!("{vocab_dir}/")) && !g.dirs.contains(vocab_dir) {
                  (code, b"missing parent vocab dir".to_vec())
                } else {
                  g.files.insert(path.clone(), body);
                  (201, vec![])
                }
              } else {
                g.files.insert(path.clone(), body);
                (201, vec![])
              }
            }
            "MOVE" => {
              let dest = hdrs
                .get("destination")
                .and_then(|d| Url::parse(d).ok().map(|u| percent_decode(u.path())))
                .unwrap_or_default();
              if let Some(data) = g.files.remove(&path) {
                g.files.insert(dest, data);
                (204, vec![])
              } else {
                (404, vec![])
              }
            }
            "GET" => match g.files.get(&path) {
              Some(d) => (200, d.clone()),
              None => (404, b"not found".to_vec()),
            },
            "PROPFIND" => {
              let dir = path.trim_end_matches('/');
              let prefix = format!("{dir}/");
              let mut xml = format!(r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">"#);
              for (p, data) in &g.files {
                if let Some(name) = p.strip_prefix(&prefix) {
                  if !name.contains('/') {
                    xml.push_str(&format!(
                      r#"<d:response><d:href>{dir}/{name}</d:href><d:propstat><d:prop><d:getcontentlength>{}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"#,
                      data.len()
                    ));
                  }
                }
              }
              xml.push_str("</d:multistatus>");
              (207, xml.into_bytes())
            }
            _ => (405, vec![]),
          }
        };
        let resp = format!("HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", resp_body.len());
        let _ = s.write_all(resp.as_bytes()).await;
        let _ = s.write_all(&resp_body).await;
      });
    }
  });
  VocabMockDav { url: format!("http://127.0.0.1:{port}/dav/"), state, handle }
}

fn cfg(url: &str) -> WebDavConfig {
  WebDavConfig { url: url.into(), username: "u".into(), password: "p".into(), root_dir: "LinguaClip".into() }
}

#[test]
fn vocab_rel_path_and_mkcol_urls_support_vocab() {
  let good = format!("vocab/{SHA_A}.json.gz");
  assert!(validate_rel_path(&good).is_ok(), "vocab/<64-hex>.json.gz must be accepted");

  for bad in [
    "vocab/../devices/a.json.gz",
    "vocab/not-hex.json.gz",
    &format!("vocab/{}.json.gz", SHA_A.to_uppercase()),
    &format!("vocab/{SHA_A}.srt.gz"),
    &format!("vocab/{SHA_A}.json"),
    &format!("vocab/sub/{SHA_A}.json.gz"),
    "vocab/.json.gz",
  ] {
    assert!(validate_rel_path(bad).is_err(), "expected invalid vocab path: {bad}");
  }

  let ep = Endpoint::from_config(&cfg("https://dav.example.com/dav/")).unwrap();
  let urls = ep.mkcol_urls();
  assert!(urls.iter().any(|u| u.ends_with("/LinguaClipSync/vocab/")), "mkcol_urls must include vocab/, got: {urls:?}");
  assert_eq!(SYNC_SUBDIRS.len(), 7);
  assert!(SYNC_SUBDIRS.contains(&"vocab"));
  assert!(SYNC_SUBDIRS.contains(&"pictures"));
}

#[tokio::test]
async fn vocab_webdav_roundtrip_lazy_mkcol_and_8mib_limit() {
  let srv = start_vocab_dav(Some(409)).await;
  let c = cfg(&srv.url);
  let body = r#"{"eat":[3,100,"dev1",2,100,"dev1"]}"#;
  let hash = sha256_hex(body.as_bytes());
  let rel = format!("vocab/{hash}.json.gz");

  // 1a) Upgraded 0.11.0 server answering 409 for missing vocab/ -> auto-MKCOLs vocab/ and succeeds.
  sync_webdav_put_gz(c.clone(), rel.clone(), body.into()).await.unwrap();
  assert_eq!(sync_webdav_get_gz(c.clone(), rel.clone()).await.unwrap(), body);
  let listed = sync_webdav_list(c.clone(), "vocab".into()).await.unwrap();
  assert_eq!(listed.len(), 1);
  assert_eq!(listed[0].name, format!("{hash}.json.gz"));

  // 1b) Upgraded server answering 404 for missing vocab/ -> also auto-MKCOLs vocab/ and succeeds.
  let srv404 = start_vocab_dav(Some(404)).await;
  let c404 = cfg(&srv404.url);
  sync_webdav_put_gz(c404.clone(), rel.clone(), body.into()).await.unwrap();
  assert_eq!(sync_webdav_get_gz(c404, rel.clone()).await.unwrap(), body);
  assert!(srv404.state.lock().unwrap().dirs.contains("/dav/LinguaClip/LinguaClipSync/vocab"));

  // 2) PUT > 8 MiB on vocab/ rejected BEFORE any network call.
  srv.state.lock().unwrap().log.clear();
  let over_8m = "a".repeat((MAX_VOCAB_GZ_BYTES + 1) as usize);
  let put_err = sync_webdav_put_gz(c.clone(), rel.clone(), over_8m).await.unwrap_err();
  assert_eq!(put_err, "sync:corrupt:too_large");
  assert!(srv.state.lock().unwrap().log.is_empty(), "oversized vocab PUT must not hit network");

  // 3) GET decompressed > 8 MiB (gzip bomb) rejected with sync:corrupt:too_large.
  let bomb_gz = gzip_compress(&vec![b'x'; (MAX_VOCAB_GZ_BYTES + 1) as usize]).unwrap();
  assert!((bomb_gz.len() as u64) < 64 * 1024, "sanity: bomb compresses tiny");
  let key = format!("/dav/LinguaClip/LinguaClipSync/{rel}");
  srv.state.lock().unwrap().files.insert(key.clone(), bomb_gz);
  assert_eq!(sync_webdav_get_gz(c.clone(), rel.clone()).await.unwrap_err(), "sync:corrupt:too_large");

  // 4) GET compressed > 8 MiB rejected via Content-Length check.
  srv.state.lock().unwrap().files.insert(key, vec![0u8; (MAX_VOCAB_GZ_BYTES + 1) as usize]);
  assert_eq!(sync_webdav_get_gz(c.clone(), rel).await.unwrap_err(), "sync:corrupt:too_large");

  // 5) Non-vocab path (devices/) still permits > 8 MiB (up to 32 MiB cap).
  let dev_rel = "devices/550e8400-e29b-41d4-a716-446655440000.json.gz".to_string();
  let big_dev = format!(r#"{{"pad":"{}"}}"#, "z".repeat(9 * 1024 * 1024));
  sync_webdav_put_gz(c.clone(), dev_rel.clone(), big_dev.clone()).await.unwrap();
  assert_eq!(sync_webdav_get_gz(c, dev_rel).await.unwrap().len(), big_dev.len());
}

#[test]
fn merge_pack_vocab_zip_roundtrip_and_limits() {
  let own = temp_dir("mp-vocab");
  fs::write(own.join("clips/c1.m4a"), b"audio-1").unwrap();
  let snap = r#"{"v":1,"videos":[],"vocabBase":{"ja":"h"}}"#;
  let v_ja = r#"{"食べる":[3,100,"d1",2,100,"d1"]}"#.to_string();
  let h_ja = sha256_hex(v_ja.as_bytes());
  let v_en = r#"{"house":[3,200,"d1",0,0,""]}"#.to_string();
  let h_en = sha256_hex(v_en.as_bytes());

  // Roundtrip with duplicate hash deduped.
  let vocab_in = vec![(h_ja.clone(), v_ja.clone()), (h_ja.clone(), v_ja.clone()), (h_en.clone(), v_en.clone())];
  let out = write_merge_pack_with_vocab_in(&own, None, snap, &[], &["c1.m4a".into()], Some(&vocab_in)).unwrap();
  let read = read_merge_pack_at(&PathBuf::from(&out)).unwrap();
  assert_eq!(read.snapshot_json, snap);
  assert_eq!(read.clip_names, vec!["c1.m4a".to_string()]);
  assert_eq!(read.vocab, vec![(h_ja.clone(), v_ja), (h_en, v_en)]);

  // Old 5-arg write (no vocab/) reads cleanly with empty vocab vec.
  let old_out = write_merge_pack_in(&own, None, snap, &[], &[]).unwrap();
  assert!(read_merge_pack_at(&PathBuf::from(&old_out)).unwrap().vocab.is_empty());

  // Old JSON payload without vocab field deserializes via #[serde(default)].
  let parsed: MergePackContents = serde_json::from_str(r#"{"snapshotJson":"{}","subs":[],"clipNames":[]}"#).unwrap();
  assert!(parsed.vocab.is_empty());

  // Write rejects invalid hash, single > 8 MiB entry, and > 64 MiB total without leaving .tmp files.
  let bad_dest = own.join("tmp/bad.zip");
  let err_bad_hash = write_merge_pack_with_vocab_in(&own, Some(bad_dest.to_string_lossy().into()), snap, &[], &[], Some(&[("not-hex".into(), "{}".into())])).unwrap_err();
  assert!(err_bad_hash.starts_with("sync:invalid_path:vocab/"));
  assert!(!bad_dest.with_file_name("bad.zip.tmp").exists());

  let huge = "a".repeat((MAX_VOCAB_GZ_BYTES + 1) as usize);
  let err_huge = write_merge_pack_with_vocab_in(&own, Some(bad_dest.to_string_lossy().into()), snap, &[], &[], Some(&[(h_ja, huge)])).unwrap_err();
  assert_eq!(err_huge, "sync:corrupt:vocab_too_large");
  assert!(!bad_dest.with_file_name("bad.zip.tmp").exists());

  // 9 valid entries of 7.5 MiB each (67.5 MiB total > 64 MiB write cap) rejected cleanly.
  let total_entries: Vec<(String, String)> = (0..9u8)
    .map(|i| {
      let body = format!("{i}{}", "x".repeat(7_500_000));
      let hash = sha256_hex(body.as_bytes());
      (hash, body)
    })
    .collect();
  let err_total = write_merge_pack_with_vocab_in(&own, Some(bad_dest.to_string_lossy().into()), snap, &[], &[], Some(&total_entries)).unwrap_err();
  assert_eq!(err_total, "sync:corrupt:vocab_too_large");
  assert!(!bad_dest.with_file_name("bad.zip.tmp").exists());

  let _ = fs::remove_dir_all(&own);
}

#[test]
fn read_merge_pack_rejects_tampered_vocab_sha256_and_oversized_bomb() {
  let dir = temp_dir("tamper");
  let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

  // 1) Tampered SHA-256 hash mismatch must fail with sync:corrupt:sha256.
  let zip_path = dir.join("tampered.zip");
  let real_json = r#"{"eat":[3,100,"dev1",2,100,"dev1"]}"#;
  let real_hash = sha256_hex(real_json.as_bytes());
  let tampered_gz = gzip_compress(br#"{"eat":[0,999,"evil",0,999,"evil"]}"#).unwrap();
  {
    let mut z = ZipWriter::new(File::create(&zip_path).unwrap());
    z.start_file("sync.json", stored).unwrap();
    z.write_all(br#"{"v":1,"videos":[]}"#).unwrap();
    z.start_file("vocab/invalid-name.json.gz", stored).unwrap();
    z.write_all(b"ignored").unwrap();
    z.start_file(format!("vocab/{real_hash}.json.gz"), stored).unwrap();
    z.write_all(&tampered_gz).unwrap();
    z.finish().unwrap();
  }
  assert_eq!(read_merge_pack_at(&zip_path).unwrap_err(), "sync:corrupt:sha256");

  // 2) Gzip bomb (> 8 MiB decompressed) inside vocab/ must fail with sync:corrupt:too_large.
  let bomb_path = dir.join("bomb.zip");
  let bomb_raw = vec![b'a'; (MAX_VOCAB_GZ_BYTES + 1) as usize];
  let bomb_hash = sha256_hex(&bomb_raw);
  let bomb_gz = gzip_compress(&bomb_raw).unwrap();
  {
    let mut z = ZipWriter::new(File::create(&bomb_path).unwrap());
    z.start_file("sync.json", stored).unwrap();
    z.write_all(br#"{"v":1,"videos":[]}"#).unwrap();
    z.start_file(format!("vocab/{bomb_hash}.json.gz"), stored).unwrap();
    z.write_all(&bomb_gz).unwrap();
    z.finish().unwrap();
  }
  assert_eq!(read_merge_pack_at(&bomb_path).unwrap_err(), "sync:corrupt:too_large");

  let _ = fs::remove_dir_all(&dir);
}

#[test]
fn merge_pack_pictures_zip_roundtrip_and_invalid_entries_skipped() {
  use base64::engine::general_purpose::STANDARD as B64;
  use base64::Engine as _;

  let own = temp_dir("mp-pics");
  fs::create_dir_all(own.join("images")).unwrap();
  let pic_name = "0123456789abcdef0123456789abcdef.jpg".to_string();
  let jpg_bytes = b"\xff\xd8\xff\xe0fake-jpeg-data".to_vec();
  fs::write(own.join("images").join(&pic_name), &jpg_bytes).unwrap();

  let snap = r#"{"v":1,"videos":[],"cards":[]}"#;
  let dev_id = "550e8400-e29b-41d4-a716-446655440000".to_string();
  let manifest_json = format!(r#"{{"v":1,"at":1000,"scenes":[{{"id":"img-en-1","name":"Kitchen","lang":"en","level":"daily","image":"{pic_name}","rev":1,"items":[]}}]}}"#);

  let out = write_merge_pack_full_in(
    &own,
    None,
    snap,
    &[],
    &[],
    None,
    Some(&(dev_id.clone(), manifest_json.clone())),
    Some(&[pic_name.clone(), pic_name.clone()]),
  )
  .unwrap();

  let read = read_merge_pack_at(&PathBuf::from(&out)).unwrap();
  assert_eq!(read.picture_manifests, vec![(dev_id.clone(), manifest_json)]);
  assert_eq!(read.picture_image_names, vec![pic_name.clone()]);
  assert_eq!(
    read_merge_pack_picture_at(&PathBuf::from(&out), &pic_name).unwrap(),
    Some(B64.encode(&jpg_bytes))
  );

  // Invalid picture filename rejected at write time without leaving .tmp
  let bad_dest = own.join("tmp/bad-pic.zip");
  assert!(
    write_merge_pack_full_in(
      &own,
      Some(bad_dest.to_string_lossy().into()),
      snap,
      &[],
      &[],
      None,
      None,
      Some(&["../evil.jpg".into()]),
    )
    .is_err()
  );
  assert!(!bad_dest.with_file_name("bad-pic.zip.tmp").exists());

  // Unrecognized entries under pictures/ are safely ignored on read
  let extra_zip = own.join("tmp/extra.zip");
  let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
  {
    let mut z = ZipWriter::new(File::create(&extra_zip).unwrap());
    z.start_file("sync.json", stored).unwrap();
    z.write_all(snap.as_bytes()).unwrap();
    z.start_file("pictures/not-a-valid-image.png", stored).unwrap();
    z.write_all(b"ignored").unwrap();
    z.start_file("pictures/../escape.jpg", stored).unwrap();
    z.write_all(b"ignored").unwrap();
    z.start_file("pictures/sub/nested.json", stored).unwrap();
    z.write_all(b"{}").unwrap();
    z.finish().unwrap();
  }
  let read_extra = read_merge_pack_at(&extra_zip).unwrap();
  assert!(read_extra.picture_manifests.is_empty());
  assert!(read_extra.picture_image_names.is_empty());

  let _ = fs::remove_dir_all(&own);
}

#[test]
fn read_merge_pack_preview_does_not_read_picture_bytes() {
  use base64::engine::general_purpose::STANDARD as B64;
  use base64::Engine as _;

  let own = temp_dir("mp-lazy-pic");
  let zip_path = own.join("tmp/lazy.zip");
  let snap = r#"{"v":1,"videos":[],"cards":[]}"#;
  let dev_id = "550e8400-e29b-41d4-a716-446655440000";
  let good_pic = "0123456789abcdef0123456789abcdef.jpg";
  let corrupt_pic = "fedcba9876543210fedcba9876543210.jpg";
  let missing_pic = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg";
  let good_bytes = b"\xff\xd8\xff\xe0good-jpeg-bytes".to_vec();
  let marker = b"CORRUPT_PIC_PAYLOAD_BYTES_123456";
  let manifest_json = format!(
    r#"{{"v":1,"at":1000,"scenes":[{{"id":"img-en-1","name":"A","lang":"en","level":"daily","image":"{good_pic}","rev":1,"items":[]}},{{"id":"img-en-2","name":"B","lang":"en","level":"daily","image":"{corrupt_pic}","rev":1,"items":[]}}]}}"#
  );
  let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
  {
    let mut z = ZipWriter::new(File::create(&zip_path).unwrap());
    z.start_file("sync.json", stored).unwrap();
    z.write_all(snap.as_bytes()).unwrap();
    z.start_file(format!("pictures/{dev_id}.json"), stored).unwrap();
    z.write_all(manifest_json.as_bytes()).unwrap();
    z.start_file(format!("pictures/{good_pic}"), stored).unwrap();
    z.write_all(&good_bytes).unwrap();
    z.start_file(format!("pictures/{corrupt_pic}"), stored).unwrap();
    z.write_all(marker).unwrap();
    z.finish().unwrap();
  }
  // Corrupt the stored payload bytes in-place so reading the entry triggers a CRC-32 checksum error.
  let mut raw = fs::read(&zip_path).unwrap();
  let pos = raw.windows(marker.len()).position(|w| w == marker).expect("marker in zip");
  raw[pos] ^= 0xff;
  fs::write(&zip_path, &raw).unwrap();

  // Preview MUST succeed and list BOTH picture names without reading/decompressing picture bytes.
  let preview = read_merge_pack_at(&zip_path).unwrap();
  assert_eq!(preview.picture_manifests.len(), 1);
  assert_eq!(preview.picture_image_names, vec![good_pic.to_string(), corrupt_pic.to_string()]);

  // On-demand single-image read loads only the requested picture.
  assert_eq!(
    read_merge_pack_picture_at(&zip_path, good_pic).unwrap(),
    Some(B64.encode(&good_bytes))
  );
  assert!(
    read_merge_pack_picture_at(&zip_path, corrupt_pic).is_err(),
    "reading the corrupted picture entry must fail CRC check"
  );
  assert_eq!(read_merge_pack_picture_at(&zip_path, missing_pic).unwrap(), None);
  assert!(read_merge_pack_picture_at(&zip_path, "../escape.jpg").is_err());

  let _ = fs::remove_dir_all(&own);
}
