// Percent-encoding/decoding and lightweight WebDAV PROPFIND/error XML parsing (docs/sync.md).
use tauri_plugin_http::reqwest::Url;

use crate::sync_webdav::RemoteEntry;

pub(crate) fn encode_path_segment(seg: &str) -> String {
  let mut out = String::with_capacity(seg.len());
  for b in seg.bytes() {
    if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
      out.push(b as char);
    } else {
      out.push_str(&format!("%{b:02X}"));
    }
  }
  out
}

pub(crate) fn percent_decode(input: &str) -> String {
  let hex = |b: u8| match b {
    b'0'..=b'9' => Some(b - b'0'),
    b'a'..=b'f' => Some(b - b'a' + 10),
    b'A'..=b'F' => Some(b - b'A' + 10),
    _ => None,
  };
  let bytes = input.as_bytes();
  let (mut out, mut i) = (Vec::with_capacity(bytes.len()), 0);
  while i < bytes.len() {
    if bytes[i] == b'%' && i + 2 < bytes.len() {
      if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
        out.push((hi << 4) | lo);
        i += 3;
        continue;
      }
    }
    out.push(bytes[i]);
    i += 1;
  }
  String::from_utf8_lossy(&out).into_owned()
}

fn unescape_xml(s: &str) -> String {
  s.replace("&amp;", "&")
    .replace("&lt;", "<")
    .replace("&gt;", ">")
    .replace("&quot;", "\"")
    .replace("&apos;", "'")
}

fn strip_xml_comments(xml: &str) -> String {
  let (mut out, mut rest) = (String::with_capacity(xml.len()), xml);
  while let Some(start) = rest.find("<!--") {
    out.push_str(&rest[..start]);
    match rest[start + 4..].find("-->") {
      Some(end) => rest = &rest[start + 4 + end + 3..],
      None => return out,
    }
  }
  out.push_str(rest);
  out
}

fn tag_local_eq(tag_name: &str, want: &str) -> bool {
  tag_name.rsplit_once(':').map_or(tag_name, |(_, l)| l).eq_ignore_ascii_case(want)
}

fn next_tag(xml: &str, from: usize) -> Option<(usize, usize, &str)> {
  let lt = from + xml[from..].find('<')?;
  let (b, mut i, mut quote) = (xml.as_bytes(), lt + 1, None);
  while i < b.len() {
    match quote {
      Some(q) if b[i] == q => quote = None,
      Some(_) => {}
      None if b[i] == b'"' || b[i] == b'\'' => quote = Some(b[i]),
      None if b[i] == b'>' => return Some((lt, i, xml[lt + 1..i].trim())),
      _ => {}
    }
    i += 1;
  }
  None
}

fn extract_blocks<'a>(xml: &'a str, local_name: &str) -> Vec<&'a str> {
  let (mut out, mut i) = (Vec::new(), 0);
  while let Some((_, gt, inner)) = next_tag(xml, i) {
    i = gt + 1;
    if inner.is_empty() || inner.starts_with(['?', '!', '/']) || inner.ends_with('/') {
      continue;
    }
    if !tag_local_eq(inner.split_whitespace().next().unwrap_or(""), local_name) {
      continue;
    }
    let (body_start, mut depth, mut j) = (gt + 1, 1usize, gt + 1);
    while let Some((c_lt, c_gt, c_inner)) = next_tag(xml, j) {
      j = c_gt + 1;
      if let Some(end_name) = c_inner.strip_prefix('/') {
        if tag_local_eq(end_name.trim(), local_name) {
          depth -= 1;
          if depth == 0 {
            out.push(&xml[body_start..c_lt]);
            i = c_gt + 1;
            break;
          }
        }
      } else if !c_inner.starts_with(['?', '!']) && !c_inner.ends_with('/') {
        if tag_local_eq(c_inner.split_whitespace().next().unwrap_or(""), local_name) {
          depth += 1;
        }
      }
    }
  }
  out
}

fn has_tag(xml: &str, local_name: &str) -> bool {
  let mut i = 0;
  while let Some((_, gt, inner)) = next_tag(xml, i) {
    i = gt + 1;
    if !inner.is_empty() && !inner.starts_with(['?', '!', '/']) {
      if tag_local_eq(inner.trim_end_matches('/').split_whitespace().next().unwrap_or(""), local_name) {
        return true;
      }
    }
  }
  false
}

pub(crate) fn first_text(xml: &str, local_name: &str) -> Option<String> {
  extract_blocks(xml, local_name).into_iter().find_map(|block| {
    let t = block.trim();
    let raw = t
      .strip_prefix("<![CDATA[")
      .and_then(|s| s.strip_suffix("]]>"))
      .map(str::to_string)
      .unwrap_or_else(|| unescape_xml(t));
    let val = raw.trim().to_string();
    (!val.is_empty()).then_some(val)
  })
}

pub(crate) fn parse_propfind(xml: &str, expected_dir_path: &str) -> Vec<RemoteEntry> {
  let clean = strip_xml_comments(xml);
  let base = expected_dir_path.trim_end_matches('/');
  let prefix = if base.is_empty() { "/".to_string() } else { format!("{base}/") };
  let mut entries = Vec::new();
  for resp in extract_blocks(&clean, "response") {
    let Some(href_raw) = first_text(resp, "href") else { continue };
    let path_part = if href_raw.starts_with("http://") || href_raw.starts_with("https://") {
      Url::parse(&href_raw).map(|u| u.path().to_string()).unwrap_or(href_raw)
    } else {
      href_raw.split(['?', '#']).next().unwrap_or("").to_string()
    };
    let mut decoded = percent_decode(&path_part);
    if !decoded.starts_with('/') {
      decoded.insert(0, '/');
    }
    let trimmed = decoded.trim_end_matches('/');
    if trimmed == base || extract_blocks(resp, "resourcetype").iter().any(|rt| has_tag(rt, "collection")) {
      continue;
    }
    let Some(rel) = trimmed.strip_prefix(&prefix) else { continue };
    if rel.is_empty() || rel.contains('/') {
      continue;
    }
    let propstats = extract_blocks(resp, "propstat");
    let ok_blocks: Vec<&str> = propstats
      .iter()
      .copied()
      .filter(|ps| first_text(ps, "status").is_none_or(|st| st.contains(" 200 ")))
      .collect();
    let search = if ok_blocks.is_empty() { vec![resp] } else { ok_blocks };
    let etag = search.iter().find_map(|b| first_text(b, "getetag"));
    let size = search.iter().find_map(|b| first_text(b, "getcontentlength")).and_then(|s| s.parse().ok());
    entries.push(RemoteEntry { name: rel.to_string(), etag, size });
  }
  entries
}
