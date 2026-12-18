// sync_keep_audio.rs against a tiny in-process WebDAV (PUT / MOVE / GET / MKCOL with parent folders enforced):
// path whitelist, traversal refused, upload → download round trip (missing parent folders made on the way),
// hash mismatch and failed decode refused without touching a good copy, no .part left behind.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;
use crate::sync_webdav::{percent_decode, valid_list_subpath};

const DEV: &str = "550e8400-e29b-41d4-a716-446655440000";

#[derive(Default)]
struct Dav {
  dirs: HashSet<String>,
  files: HashMap<String, Vec<u8>>,
}

fn sha_hex(b: &[u8]) -> String {
  Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

fn parent(path: &str) -> String {
  path.trim_end_matches('/').rsplit_once('/').map(|(p, _)| p.to_string()).unwrap_or_default()
}

async fn serve(state: Arc<Mutex<Dav>>, root: String) -> String {
  let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
  let addr = listener.local_addr().unwrap();
  state.lock().unwrap().dirs.insert(root);
  tokio::spawn(async move {
    loop {
      let Ok((mut s, _)) = listener.accept().await else { break };
      let st = state.clone();
      tokio::spawn(async move {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 8192];
        let (head_end, len) = loop {
          let n = s.read(&mut tmp).await.unwrap_or(0);
          if n == 0 {
            return;
          }
          buf.extend_from_slice(&tmp[..n]);
          if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..i]).to_string();
            let len = head
              .lines()
              .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
              .unwrap_or(0);
            break (i + 4, len);
          }
        };
        while buf.len() < head_end + len {
          let n = s.read(&mut tmp).await.unwrap_or(0);
          if n == 0 {
            break;
          }
          buf.extend_from_slice(&tmp[..n]);
        }
        let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
        let body = buf[head_end..].to_vec();
        let mut first = head.lines().next().unwrap_or("").split(' ');
        let method = first.next().unwrap_or("").to_string();
        let path = percent_decode(first.next().unwrap_or(""));
        let dest = head.lines().find_map(|l| {
          let (k, v) = l.split_once(':')?;
          k.eq_ignore_ascii_case("destination").then(|| v.trim().to_string())
        });
        let (code, out) = {
          let mut g = st.lock().unwrap();
          match method.as_str() {
            "MKCOL" => {
              let p = path.trim_end_matches('/').to_string();
              if !g.dirs.contains(&parent(&p)) {
                (409, vec![])
              } else if g.dirs.insert(p) {
                (201, vec![])
              } else {
                (405, vec![])
              }
            }
            "PUT" if !g.dirs.contains(&parent(&path)) => (409, vec![]),
            "PUT" => {
              g.files.insert(path.clone(), body);
              (201, vec![])
            }
            "MOVE" => {
              let to = dest.map(|d| percent_decode(&d[d.find("/dav").unwrap_or(0)..])).unwrap_or_default();
              match g.files.remove(&path) {
                Some(b) => {
                  g.files.insert(to, b);
                  (204, vec![])
                }
                None => (404, vec![]),
              }
            }
            "GET" => match g.files.get(&path) {
              Some(b) => (200, b.clone()),
              None => (404, vec![]),
            },
            "DELETE" => {
              g.files.remove(&path);
              (204, vec![])
            }
            _ => (405, vec![]),
          }
        };
        let resp = format!("HTTP/1.1 {code} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", out.len());
        let _ = s.write_all(resp.as_bytes()).await;
        let _ = s.write_all(&out).await;
      });
    }
  });
  format!("http://127.0.0.1:{}/dav/", addr.port())
}

fn cfg(url: &str) -> WebDavConfig {
  WebDavConfig { url: url.into(), username: "u".into(), password: "p".into(), root_dir: "LinguaClip".into() }
}

fn temp_dir(tag: &str) -> PathBuf {
  let d = std::env::temp_dir().join(format!("lc-keep-sync-{tag}-{}", uuid::Uuid::new_v4()));
  std::fs::create_dir_all(&d).unwrap();
  d
}

fn ok_check(_: &Path) -> Result<f64, String> {
  Ok(10.0)
}
fn bad_check(_: &Path) -> Result<f64, String> {
  Err("keep:decode invalid".into())
}
fn short_check(_: &Path) -> Result<f64, String> {
  Ok(1.0)
}

#[test]
fn keep_paths_whitelisted_and_traversal_refused() {
  let seg = "0123456789abcdef0123456789abcdef.m4a";
  for good in [format!("keep/{DEV}.json.gz"), format!("keep/{DEV}.ops.json.gz"), format!("keep/{DEV}/{seg}")] {
    assert!(validate_rel_path(&good).is_ok(), "{good}");
  }
  for bad in [
    format!("keep/{DEV}/../devices/{DEV}.json.gz"),
    format!("keep/{DEV}/0123456789ABCDEF0123456789abcdef.m4a"),
    format!("keep/{DEV}/{seg}/x"),
    format!("keep/{seg}"),
    format!("keep/{DEV}.ops.json"),
    format!("keep/{DEV}/short.m4a"),
    "keep/x.y.json.gz".to_string(),
    "keep/.json.gz".to_string(),
  ] {
    assert!(validate_rel_path(&bad).is_err(), "{bad}");
  }
  assert!(valid_list_subpath("keep"));
  assert!(valid_list_subpath(&format!("keep/{DEV}")));
  assert!(!valid_list_subpath("keep/../devices"));
  assert!(!valid_list_subpath("keep/a/b"));
  assert_eq!(split_seg_rel(&format!("keep/{DEV}/{seg}")), Some((DEV, seg)));
}

#[tokio::test]
async fn upload_download_round_trip_and_refusals() {
  let state = Arc::new(Mutex::new(Dav::default()));
  let url = serve(state.clone(), "/dav/LinguaClip/LinguaClipSync".into()).await;
  {
    let mut g = state.lock().unwrap();
    g.dirs.insert("/dav".into());
    g.dirs.insert("/dav/LinguaClip".into());
  }
  let ep = Endpoint::from_config(&cfg(&url)).unwrap();
  let desk = temp_dir("desk");
  let phone = temp_dir("phone");
  let body: Vec<u8> = (0..200_000u32).map(|i| (i * 7 % 251) as u8).collect();
  let sum = sha_hex(&body);
  let name = format!("{}.m4a", &sum[..32]);
  std::fs::write(desk.join(&name), &body).unwrap();
  let rel = format!("keep/{DEV}/{name}");

  // Upload makes keep/ and keep/<dev>/ on the way (first PUT answers 409).
  upload_keep_in(&desk, &ep, &rel, &name).await.unwrap();
  assert_eq!(state.lock().unwrap().files.get(&format!("/dav/LinguaClip/LinguaClipSync/{rel}")), Some(&body));
  // Name must match the path; only kept-audio's whitelisted names; no links.
  assert!(upload_keep_in(&desk, &ep, &rel, "ffffffffffffffffffffffffffffffff.m4a").await.is_err());
  assert!(upload_keep_in(&desk, &ep, &format!("keep/{DEV}/../{name}"), &name).await.is_err());
  #[cfg(unix)]
  {
    let link = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.m4a";
    std::os::unix::fs::symlink(desk.join(&name), desk.join(link)).unwrap();
    assert_eq!(upload_keep_in(&desk, &ep, &format!("keep/{DEV}/{link}"), link).await.unwrap_err(), "keep:not_file");
  }

  // Download: hash + check pass → published under its name, no .part left.
  assert_eq!(download_keep_in(&phone, &ep, &rel, &name, &sum, 0.0, ok_check).await.unwrap(), body.len() as u64);
  assert_eq!(std::fs::read(phone.join(&name)).unwrap(), body);
  let parts = |d: &Path| std::fs::read_dir(d).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".part")).count();
  assert_eq!(parts(&phone), 0);

  // Wrong content on the server: refused, good copy untouched, no .part.
  state.lock().unwrap().files.insert(format!("/dav/LinguaClip/LinguaClipSync/{rel}"), b"tampered".to_vec());
  assert_eq!(download_keep_in(&phone, &ep, &rel, &name, &sum, 0.0, ok_check).await.unwrap_err(), "sync:corrupt:sha256");
  assert_eq!(std::fs::read(phone.join(&name)).unwrap(), body);
  assert_eq!(parts(&phone), 0);

  // Right bytes that do not decode: refused, good copy untouched.
  state.lock().unwrap().files.insert(format!("/dav/LinguaClip/LinguaClipSync/{rel}"), body.clone());
  std::fs::write(phone.join(&name), b"damaged-local").unwrap();
  assert!(download_keep_in(&phone, &ep, &rel, &name, &sum, 0.0, bad_check).await.unwrap_err().starts_with("keep:decode"));
  assert_eq!(std::fs::read(phone.join(&name)).unwrap(), b"damaged-local");
  // Decodes but shorter than the declared range: refused, local copy untouched, no .part.
  let short = download_keep_in(&phone, &ep, &rel, &name, &sum, 2.5, short_check).await.unwrap_err();
  assert!(short.starts_with("keep:decode short"), "{short}");
  assert_eq!(std::fs::read(phone.join(&name)).unwrap(), b"damaged-local");
  assert_eq!(parts(&phone), 0);
  // Long enough (within the 50 ms slack) passes.
  download_keep_in(&phone, &ep, &rel, &name, &sum, 10.04, ok_check).await.unwrap();
  std::fs::write(phone.join(&name), b"damaged-local").unwrap();
  // …and a good download replaces the damaged local copy.
  download_keep_in(&phone, &ep, &rel, &name, &sum, 0.0, ok_check).await.unwrap();
  assert_eq!(std::fs::read(phone.join(&name)).unwrap(), body);
  // A local copy that can't be read is never taken for damaged: the download stops, the copy stays.
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(phone.join(&name), b"unreadable-local").unwrap();
    std::fs::set_permissions(phone.join(&name), std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(phone.join(&name)).is_err() {
      assert!(download_keep_in(&phone, &ep, &rel, &name, &sum, 0.0, ok_check).await.unwrap_err().starts_with("keep:read"));
    }
    std::fs::set_permissions(phone.join(&name), std::fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(std::fs::read(phone.join(&name)).unwrap(), b"unreadable-local");
    assert_eq!(parts(&phone), 0);
    download_keep_in(&phone, &ep, &rel, &name, &sum, 0.0, ok_check).await.unwrap();
  }

  // Name / hash mismatch refused before any request; missing remote = notfound.
  assert_eq!(download_keep_in(&phone, &ep, &rel, &name, &"0".repeat(64), 0.0, ok_check).await.unwrap_err(), "sync:corrupt:sha256");
  let other = "abcdefabcdefabcdefabcdefabcdefab";
  let missing = format!("keep/{DEV}/{other}.m4a");
  let fake_sum = format!("{other}{}", "0".repeat(32));
  assert_eq!(download_keep_in(&phone, &ep, &missing, &format!("{other}.m4a"), &fake_sum, 0.0, ok_check).await.unwrap_err(), "sync:notfound");
  assert_eq!(parts(&phone), 0);

  // A file that is not audio does not pass the real decode check.
  std::fs::write(phone.join("junk.bin"), b"not audio at all").unwrap();
  assert!(decodes_whole(&phone.join("junk.bin")).is_err());

  let _ = std::fs::remove_dir_all(&desk);
  let _ = std::fs::remove_dir_all(&phone);
}
