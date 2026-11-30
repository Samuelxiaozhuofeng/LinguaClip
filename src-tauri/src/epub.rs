// EPUB 2/3 archive parser: container.xml -> OPF metadata/manifest/spine -> NAV/NCX TOC -> XHTML text & atomic cover extraction.
use std::{borrow::Cow, collections::HashMap, fs::{self, File}, io::{Read, Write}, path::Path};

use serde::{Deserialize, Serialize};
use zip::ZipArchive;

use crate::{cache, paths, sync_webdav_xml};

const MAX_EPUB_FILE_BYTES: u64 = 200 * 1024 * 1024;
pub(crate) const MAX_XML_ENTRY_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const MAX_COVER_BYTES: u64 = 10 * 1024 * 1024;
pub(crate) const MAX_TOTAL_DECOMPRESSED: u64 = 100 * 1024 * 1024;
pub(crate) const MAX_SPINE_CHAPTERS: usize = 500;
const MAX_ZIP_ENTRIES: usize = 50_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubChapter {
  pub title: String,
  pub paragraphs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubBook {
  pub title: String,
  pub author: Option<String>,
  pub lang: Option<String>,
  pub cover_path: Option<String>,
  pub chapters: Vec<EpubChapter>,
}

struct BoundedZip { archive: ZipArchive<File>, total_read: u64 }

impl BoundedZip {
  fn open(path: &Path) -> Result<Self, String> {
    let file = File::open(path).map_err(|_| "epub:not_found".to_string())?;
    let meta = file.metadata().map_err(|e| format!("epub:open:{e}"))?;
    if !meta.is_file() { return Err("epub:not_a_file".into()); }
    if meta.len() > MAX_EPUB_FILE_BYTES { return Err("epub:file_too_large".into()); }
    let archive = ZipArchive::new(file).map_err(|e| format!("epub:bad_zip:{e}"))?;
    if archive.len() > MAX_ZIP_ENTRIES { return Err("epub:too_many_entries".into()); }
    Ok(Self { archive, total_read: 0 })
  }
  fn read_bytes(&mut self, name: &str, max_entry: u64) -> Result<Option<Vec<u8>>, String> {
    let mut entry = match self.archive.by_name(name) {
      Ok(e) if e.is_file() => e,
      Ok(_) | Err(zip::result::ZipError::FileNotFound) => return Ok(None),
      Err(e) => return Err(format!("epub:zip_entry:{e}")),
    };
    if entry.size() > max_entry { return Err("epub:entry_too_large".into()); }
    if self.total_read.saturating_add(entry.size()) > MAX_TOTAL_DECOMPRESSED { return Err("epub:total_too_large".into()); }
    let read_cap = max_entry.min(MAX_TOTAL_DECOMPRESSED.saturating_sub(self.total_read));
    let mut buf = Vec::with_capacity(entry.size().min(read_cap).min(1024 * 1024) as usize);
    (&mut entry).take(read_cap + 1).read_to_end(&mut buf).map_err(|e| format!("epub:read:{e}"))?;
    if buf.len() as u64 > max_entry { return Err("epub:entry_too_large".into()); }
    self.total_read = self.total_read.saturating_add(buf.len() as u64);
    if self.total_read > MAX_TOTAL_DECOMPRESSED { return Err("epub:total_too_large".into()); }
    Ok(Some(buf))
  }
  fn read_with_alt(&mut self, p: &str, alt: Option<&str>, max: u64) -> Result<Option<Vec<u8>>, String> {
    if let Some(b) = self.read_bytes(p, max)? { return Ok(Some(b)); }
    alt.filter(|a| *a != p).map_or(Ok(None), |a| self.read_bytes(a, max))
  }
  fn read_text(&mut self, p: &str, alt: Option<&str>) -> Result<Option<String>, String> {
    Ok(self.read_with_alt(p, alt, MAX_XML_ENTRY_BYTES)?.map(|b| {
      let s = String::from_utf8_lossy(&b);
      s.strip_prefix('\u{feff}').unwrap_or(&s).to_string()
    }))
  }
}

fn parent_dir(p: &str) -> &str { p.rsplit_once('/').map_or("", |(d, _)| d) }
fn local_name(raw: &str) -> &str { raw.rsplit_once(':').map_or(raw, |(_, l)| l) }
fn normalize_ws(s: &str) -> String { s.split_whitespace().collect::<Vec<_>>().join(" ") }
fn is_remote_url(h: &str) -> bool {
  let l = h.trim_start().to_ascii_lowercase();
  ["http://", "https://", "mailto:", "data:"].iter().any(|p| l.starts_with(p))
}

fn normalize_segments(base_dir: &str, path_str: &str) -> Result<String, String> {
  if path_str.is_empty() || path_str.starts_with('/') || path_str.as_bytes().get(1) == Some(&b':')
    || path_str.contains(['\\', '\0']) || path_str.contains("://")
  {
    return Err("epub:invalid_path".into());
  }
  let mut parts: Vec<&str> = base_dir.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
  for seg in path_str.split('/') {
    match seg {
      "" | "." => {}
      ".." => { parts.pop().ok_or("epub:invalid_path")?; }
      s => parts.push(s),
    }
  }
  if parts.is_empty() || parts[0].as_bytes().get(1) == Some(&b':') { return Err("epub:invalid_path".into()); }
  Ok(parts.join("/"))
}
pub(crate) fn resolve_zip_path(base_dir: &str, raw_href: &str) -> Result<String, String> {
  let stripped = raw_href.split(['#', '?']).next().unwrap_or("").trim();
  if stripped.is_empty() { return Err("epub:invalid_path".into()); }
  normalize_segments(base_dir, &sync_webdav_xml::percent_decode(stripped))
}
fn resolve_toc_href(base_dir: &str, href: &str) -> Result<Option<String>, String> {
  let t = href.trim();
  if t.is_empty() || t.starts_with('#') || is_remote_url(t) { Ok(None) } else { resolve_zip_path(base_dir, t).map(Some) }
}

fn decode_entities(s: &str) -> Cow<'_, str> {
  if !s.contains('&') { return Cow::Borrowed(s); }
  let (mut out, mut i) = (String::with_capacity(s.len()), 0);
  while let Some(rel) = s[i..].find('&') {
    let amp = i + rel;
    out.push_str(&s[i..amp]);
    if let Some(semi) = s[amp + 1..].find(';').filter(|&r| r > 0 && r <= 16) {
      let name = &s[amp + 1..amp + 1 + semi];
      if let Some(c) = name.strip_prefix("#x").or_else(|| name.strip_prefix("#X"))
        .and_then(|h| u32::from_str_radix(h, 16).ok())
        .or_else(|| name.strip_prefix('#').and_then(|d| d.parse::<u32>().ok()))
        .and_then(char::from_u32).filter(|&c| c != '\0')
      {
        out.push(c); i = amp + 2 + semi; continue;
      }
      if let Some(r) = match name {
        "amp" => Some("&"), "lt" => Some("<"), "gt" => Some(">"), "quot" => Some("\""), "apos" => Some("'"),
        "nbsp" | "ensp" | "emsp" | "thinsp" => Some(" "), "shy" => Some(""), "mdash" => Some("—"), "ndash" => Some("–"),
        "hellip" => Some("…"), "lsquo" => Some("‘"), "rsquo" => Some("’"), "ldquo" => Some("“"), "rdquo" => Some("”"),
        "laquo" => Some("«"), "raquo" => Some("»"), "copy" => Some("©"), "reg" => Some("®"), "trade" => Some("™"),
        "times" => Some("×"), "middot" => Some("·"), "bull" => Some("•"), _ => None,
      } {
        out.push_str(r); i = amp + 2 + semi; continue;
      }
    }
    out.push('&'); i = amp + 1;
  }
  out.push_str(&s[i..]);
  Cow::Owned(out)
}

enum XmlTok<'a> { Start { lc: String, attrs: &'a str, self_close: bool }, End(String), Text(Cow<'a, str>) }
struct XmlScanner<'a> { src: &'a str, pos: usize, skip: Vec<String> }

fn scan_until_gt(b: &[u8], mut i: usize, brackets: bool) -> Option<usize> {
  let (mut q, mut d) = (None::<u8>, 0usize);
  while i < b.len() {
    match q {
      Some(c) if b[i] == c => q = None,
      None if b[i] == b'"' || b[i] == b'\'' => q = Some(b[i]),
      None if brackets && b[i] == b'[' => d += 1,
      None if brackets && b[i] == b']' => d = d.saturating_sub(1),
      None if b[i] == b'>' && d == 0 => return Some(i),
      _ => {}
    }
    i += 1;
  }
  None
}

impl<'a> XmlScanner<'a> {
  fn new(src: &'a str) -> Self { Self { src, pos: 0, skip: Vec::new() } }
  fn skip_raw_tag(&mut self, tag: &str) {
    let (b, tb, mut i) = (self.src.as_bytes(), tag.as_bytes(), self.pos);
    while let Some(rel) = self.src[i..].find("</") {
      let a = i + rel + 2;
      if b.get(a..a + tb.len()).is_some_and(|s| s.eq_ignore_ascii_case(tb)) {
        let tail = &b[a + tb.len()..];
        if let Some(k) = tail.iter().position(|c| !c.is_ascii_whitespace()).filter(|&k| tail[k] == b'>') {
          self.pos = a + tb.len() + k + 1; return;
        }
      }
      i = a;
    }
    self.pos = self.src.len();
  }
  fn raw_tok(&mut self) -> Option<XmlTok<'a>> {
    let b = self.src.as_bytes();
    while self.pos < b.len() {
      if b[self.pos] != b'<' {
        let end = self.src[self.pos..].find('<').map_or(b.len(), |r| self.pos + r);
        let s = &self.src[self.pos..end]; self.pos = end;
        return Some(XmlTok::Text(decode_entities(s)));
      }
      let rest = &self.src[self.pos..];
      if rest.starts_with("<!--") { self.pos = rest[4..].find("-->").map_or(b.len(), |r| self.pos + 7 + r); continue; }
      if rest.starts_with("<![CDATA[") {
        let s = self.pos + 9;
        let (e, n) = rest[9..].find("]]>").map_or((b.len(), b.len()), |r| (s + r, s + r + 3));
        self.pos = n; return Some(XmlTok::Text(Cow::Borrowed(&self.src[s..e])));
      }
      if rest.starts_with("<?") { self.pos = rest[2..].find("?>").map_or(b.len(), |r| self.pos + 4 + r); continue; }
      if rest.starts_with("<!") { self.pos = scan_until_gt(b, self.pos + 2, true).map_or(b.len(), |g| g + 1); continue; }
      if !b.get(self.pos + 1).is_some_and(|c| c.is_ascii_alphabetic() || *c == b'/') {
        let s = self.pos; self.pos += 1; return Some(XmlTok::Text(Cow::Borrowed(&self.src[s..self.pos])));
      }
      let Some(end) = scan_until_gt(b, self.pos + 1, false) else {
        let s = &self.src[self.pos..]; self.pos = b.len(); return Some(XmlTok::Text(decode_entities(s)));
      };
      let inner = self.src[self.pos + 1..end].trim();
      self.pos = end + 1;
      if let Some(after) = inner.strip_prefix('/') {
        return Some(XmlTok::End(local_name(after.split_whitespace().next().unwrap_or("")).to_ascii_lowercase()));
      }
      let self_close = inner.ends_with('/');
      let body = if self_close { inner[..inner.len() - 1].trim_end() } else { inner };
      let sp = body.find(|c: char| c.is_ascii_whitespace()).unwrap_or(body.len());
      let lc = local_name(&body[..sp]).to_ascii_lowercase();
      if matches!(lc.as_str(), "script" | "style") && !self_close { self.skip_raw_tag(&lc); continue; }
      return Some(XmlTok::Start { lc, attrs: body[sp..].trim_start(), self_close });
    }
    None
  }
  fn next_tok(&mut self) -> Option<XmlTok<'a>> {
    while let Some(tok) = self.raw_tok() {
      match &tok {
        XmlTok::Start { lc, self_close, .. } if matches!(lc.as_str(), "svg" | "rt" | "rp" | "noscript") => if !*self_close { self.skip.push(lc.clone()); },
        XmlTok::End(lc) if lc == "ruby" => {
          while matches!(self.skip.last().map(String::as_str), Some("rt" | "rp")) { self.skip.pop(); }
          if self.skip.is_empty() { return Some(tok); }
        }
        XmlTok::End(lc) if matches!(lc.as_str(), "svg" | "rt" | "rp" | "noscript") => if let Some(idx) = self.skip.iter().rposition(|s| s == lc) { self.skip.truncate(idx); },
        _ if self.skip.is_empty() => return Some(tok),
        _ => {}
      }
    }
    None
  }
}

fn attr_val(mut s: &str, want: &str) -> Option<String> {
  while !s.is_empty() {
    s = s.trim_start();
    let end = s.find(|c: char| c.is_ascii_whitespace() || c == '=').unwrap_or(s.len());
    if end == 0 { break; }
    let name = &s[..end];
    let Some(rest) = s[end..].trim_start().strip_prefix('=') else { s = &s[end..]; continue };
    s = rest.trim_start();
    let val = if let Some(q) = s.as_bytes().first().copied().filter(|&b| b == b'"' || b == b'\'') {
      let inner = &s[1..];
      let close = inner.find(q as char).unwrap_or(inner.len());
      s = inner.get(close + 1..).unwrap_or("");
      &inner[..close]
    } else {
      let ve = s.find(char::is_whitespace).unwrap_or(s.len());
      let v = &s[..ve]; s = &s[ve..]; v
    };
    if local_name(name).eq_ignore_ascii_case(want) { return Some(decode_entities(val).into_owned()); }
  }
  None
}

fn parse_container_opf(xml: &str) -> Result<String, String> {
  let mut sc = XmlScanner::new(xml);
  while let Some(tok) = sc.next_tok() {
    if let XmlTok::Start { lc, attrs, .. } = tok {
      if lc == "rootfile" { if let Some(full) = attr_val(attrs, "full-path") { return resolve_zip_path("", &full); } }
    }
  }
  Err("epub:missing_rootfile".into())
}
struct ManifestItem { path: String, raw_path: Option<String>, media_type: String, is_nav: bool }

#[derive(Default)]
struct OpfData {
  title: Option<String>, author: Option<String>, lang: Option<String>,
  cover_item_id: Option<String>, cover_meta_id: Option<String>,
  nav_item_id: Option<String>, ncx_item_id: Option<String>, spine_toc_id: Option<String>,
  manifest: HashMap<String, ManifestItem>, spine: Vec<String>,
}

fn parse_opf(xml: &str, opf_dir: &str) -> Result<OpfData, String> {
  let (mut opf, mut sc, mut sec, mut field, mut buf) = (OpfData::default(), XmlScanner::new(xml), 0u8, None::<String>, String::new());
  while let Some(tok) = sc.next_tok() {
    match tok {
      XmlTok::Start { lc, attrs, self_close } => match lc.as_str() {
        "metadata" if !self_close => sec = 1,
        "manifest" if !self_close => sec = 2,
        "spine" if !self_close => { sec = 3; opf.spine_toc_id = attr_val(attrs, "toc").filter(|s| !s.is_empty()); }
        "meta" if sec == 1 && attr_val(attrs, "name").is_some_and(|n| n.eq_ignore_ascii_case("cover")) => {
          opf.cover_meta_id = attr_val(attrs, "content").map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        }
        "title" | "creator" | "language" if sec == 1 && !self_close => { field = Some(lc); buf.clear(); }
        "item" if sec == 2 => {
          let (Some(id), Some(href)) = (attr_val(attrs, "id"), attr_val(attrs, "href")) else { continue };
          if id.is_empty() || is_remote_url(&href) { continue; }
          let path = resolve_zip_path(opf_dir, &href)?;
          let raw_path = href.contains('%').then(|| normalize_segments(opf_dir, href.split(['#', '?']).next().unwrap_or("").trim()).ok()).flatten();
          let (media_type, props) = (attr_val(attrs, "media-type").unwrap_or_default(), attr_val(attrs, "properties").unwrap_or_default());
          let is_nav = props.split_whitespace().any(|p| p == "nav");
          if props.split_whitespace().any(|p| p == "cover-image") { opf.cover_item_id = Some(id.clone()); }
          if is_nav { opf.nav_item_id = Some(id.clone()); }
          if media_type.eq_ignore_ascii_case("application/x-dtbncx+xml") && opf.ncx_item_id.is_none() { opf.ncx_item_id = Some(id.clone()); }
          opf.manifest.insert(id, ManifestItem { path, raw_path, media_type, is_nav });
        }
        "itemref" if sec == 3 && !attr_val(attrs, "linear").is_some_and(|v| v.eq_ignore_ascii_case("no")) => {
          if let Some(idref) = attr_val(attrs, "idref").filter(|s| !s.is_empty()) {
            opf.spine.push(idref);
            if opf.spine.len() > MAX_SPINE_CHAPTERS { return Err("epub:too_many_chapters".into()); }
          }
        }
        _ => {}
      },
      XmlTok::End(lc) => match lc.as_str() {
        "metadata" | "manifest" | "spine" => { sec = 0; field = None; }
        s if field.as_deref() == Some(s) => {
          let val = normalize_ws(&buf);
          let slot = match s { "title" => &mut opf.title, "creator" => &mut opf.author, _ => &mut opf.lang };
          if slot.is_none() && !val.is_empty() { *slot = Some(val); }
          field = None;
        }
        _ => {}
      },
      XmlTok::Text(t) if field.is_some() => buf.push_str(&t),
      _ => {}
    }
  }
  Ok(opf)
}

fn parse_nav_toc(html: &str, nav_dir: &str) -> Result<HashMap<String, String>, String> {
  let (mut toc, mut fb, mut sc) = (HashMap::new(), HashMap::new(), XmlScanner::new(html));
  let (mut nav_d, mut toc_d, mut href, mut buf) = (0usize, None::<usize>, None::<String>, String::new());
  while let Some(tok) = sc.next_tok() {
    match tok {
      XmlTok::Start { lc, attrs, self_close: false } if lc == "nav" => {
        nav_d += 1;
        if toc_d.is_none() && attr_val(attrs, "type").is_some_and(|v| v.split_whitespace().any(|t| t == "toc")) { toc_d = Some(nav_d); }
      }
      XmlTok::Start { lc, attrs, self_close: false } if nav_d > 0 && lc == "a" => { href = attr_val(attrs, "href"); buf.clear(); }
      XmlTok::End(lc) if lc == "nav" => { if toc_d == Some(nav_d) { toc_d = None; } nav_d = nav_d.saturating_sub(1); }
      XmlTok::End(lc) if lc == "a" => if let Some(path) = href.take().and_then(|h| resolve_toc_href(nav_dir, &h).transpose()).transpose()? {
        let label = normalize_ws(&buf);
        if !label.is_empty() { (if toc_d.is_some() { &mut toc } else { &mut fb }).entry(path).or_insert(label); }
      },
      XmlTok::Text(t) if href.is_some() => buf.push_str(&t),
      _ => {}
    }
  }
  Ok(if toc.is_empty() { fb } else { toc })
}

fn parse_ncx_toc(xml: &str, ncx_dir: &str) -> Result<HashMap<String, String>, String> {
  let (mut sc, mut stack, mut rows, mut seq, mut in_text) = (XmlScanner::new(xml), Vec::<(usize, String, Option<String>)>::new(), Vec::new(), 0usize, false);
  while let Some(tok) = sc.next_tok() {
    match tok {
      XmlTok::Start { lc, self_close: false, .. } if lc == "navpoint" => { seq += 1; stack.push((seq, String::new(), None)); }
      XmlTok::Start { lc, self_close: false, .. } if lc == "text" && !stack.is_empty() => in_text = true,
      XmlTok::Start { lc, attrs, .. } if lc == "content" => {
        if let (Some(src), Some(top)) = (attr_val(attrs, "src"), stack.last_mut()) { if top.2.is_none() { top.2 = Some(src); } }
      }
      XmlTok::End(lc) if lc == "text" => in_text = false,
      XmlTok::End(lc) if lc == "navpoint" => if let Some((ord, label, Some(src))) = stack.pop() {
        if let Some(path) = resolve_toc_href(ncx_dir, &src)? {
          let clean = normalize_ws(&label);
          if !clean.is_empty() { rows.push((ord, path, clean)); }
        }
      },
      XmlTok::Text(t) if in_text => if let Some((_, label, _)) = stack.last_mut() { label.push_str(&t); },
      _ => {}
    }
  }
  rows.sort_by_key(|(ord, _, _)| *ord);
  let mut toc = HashMap::new();
  for (_, path, label) in rows { toc.entry(path).or_insert(label); }
  Ok(toc)
}

fn is_block_tag(lc: &str) -> bool {
  matches!(lc, "p" | "div" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "li" | "blockquote" | "br" | "hr" | "pre"
    | "tr" | "td" | "th" | "dt" | "dd" | "section" | "article" | "header" | "footer" | "aside" | "figcaption" | "address" | "main")
}

fn extract_xhtml(html: &str) -> (Option<String>, Vec<String>) {
  let (mut sc, mut buf, mut paras) = (XmlScanner::new(html), String::new(), Vec::new());
  let (mut in_head, mut in_title, mut head_t) = (0usize, false, String::new());
  let (mut h_open, mut h1_t, mut h2_t) = (None::<(u8, String)>, None::<String>, None::<String>);
  let flush = |b: &mut String, out: &mut Vec<String>| { let c = normalize_ws(b); if !c.is_empty() { out.push(c); } b.clear(); };
  while let Some(tok) = sc.next_tok() {
    match tok {
      XmlTok::Start { lc, self_close, .. } => match lc.as_str() {
        "head" if !self_close => in_head += 1,
        "body" => { in_head = 0; in_title = false; }
        "title" if in_head > 0 && !self_close && head_t.is_empty() => in_title = true,
        _ if in_head > 0 => {}
        s => {
          if is_block_tag(s) {
            flush(&mut buf, &mut paras);
            if let Some((_, ref mut hb)) = h_open { hb.push(' '); }
          }
          if !self_close && s == "h1" && h1_t.is_none() { h_open = Some((1, String::new())); }
          else if !self_close && s == "h2" && h2_t.is_none() { h_open = Some((2, String::new())); }
        }
      },
      XmlTok::End(lc) => match lc.as_str() {
        "head" => { in_head = in_head.saturating_sub(1); in_title = false; }
        "title" if in_head > 0 => in_title = false,
        _ if in_head > 0 => {}
        s => {
          if matches!((s, h_open.as_ref().map(|(l, _)| *l)), ("h1", Some(1)) | ("h2", Some(2))) {
            let (lvl, hb) = h_open.take().unwrap();
            let t = normalize_ws(&hb);
            if !t.is_empty() { *(if lvl == 1 { &mut h1_t } else { &mut h2_t }) = Some(t); }
          }
          if is_block_tag(s) { flush(&mut buf, &mut paras); }
        }
      },
      XmlTok::Text(t) if in_head > 0 => if in_title { head_t.push_str(&t); },
      XmlTok::Text(t) => { buf.push_str(&t); if let Some((_, ref mut hb)) = h_open { hb.push_str(&t); } }
    }
  }
  flush(&mut buf, &mut paras);
  (h1_t.or(h2_t).or_else(|| { let t = normalize_ws(&head_t); (!t.is_empty()).then_some(t) }), paras)
}

fn cover_ext(media_type: &str, path: &str) -> Option<&'static str> {
  let lp = path.to_ascii_lowercase();
  match media_type.to_ascii_lowercase().as_str() {
    "image/png" => Some("png"), "image/webp" => Some("webp"),
    "image/jpeg" | "image/jpg" => Some(if lp.ends_with(".jpeg") { "jpeg" } else { "jpg" }),
    _ => [("png", ".png"), ("jpg", ".jpg"), ("jpeg", ".jpeg"), ("webp", ".webp")].into_iter().find(|(_, e)| lp.ends_with(e)).map(|(k, _)| k),
  }
}
fn is_markup_item(item: &ManifestItem) -> bool {
  let mt = item.media_type.to_ascii_lowercase();
  if mt.is_empty() { return [".xhtml", ".html", ".htm", ".xml"].iter().any(|e| item.path.to_ascii_lowercase().ends_with(e)); }
  matches!(mt.as_str(), "application/xhtml+xml" | "text/html" | "application/xml" | "text/xml") || mt.ends_with("+xml")
}
// Non-dot temp filename `{book_id}.{ext}.{uuid}.tmp` matches tts_article.rs convention.
fn write_atomic(dest: &Path, bytes: &[u8]) -> Result<(), String> {
  let dir = dest.parent().ok_or("epub:invalid_path")?;
  fs::create_dir_all(dir).map_err(|e| format!("epub:io:{e}"))?;
  let stem = dest.file_name().and_then(|s| s.to_str()).unwrap_or("cover");
  let tmp = dir.join(format!("{stem}.{}.tmp", uuid::Uuid::new_v4().simple()));
  let write_res = File::create(&tmp).and_then(|mut f| { f.write_all(bytes)?; f.sync_all() });
  if let Err(e) = write_res { let _ = fs::remove_file(&tmp); return Err(format!("epub:io:{e}")); }
  fs::rename(&tmp, dest).map_err(|e| { let _ = fs::remove_file(&tmp); format!("epub:io:{e}") })
}

pub(crate) fn parse_epub_at(path: &Path, book_id: &str, covers_dir: &Path) -> Result<EpubBook, String> {
  if !cache::valid_id(book_id) { return Err("epub:invalid_book_id".into()); }
  let mut zip = BoundedZip::open(path)?;
  let opf_path = parse_container_opf(&zip.read_text("META-INF/container.xml", None)?.ok_or("epub:missing_container")?)?;
  let opf = parse_opf(&zip.read_text(&opf_path, None)?.ok_or("epub:missing_opf")?, parent_dir(&opf_path))?;
  let mut toc = opf.nav_item_id.as_deref().and_then(|id| opf.manifest.get(id))
    .map(|nav| zip.read_text(&nav.path, nav.raw_path.as_deref()).and_then(|o| o.map_or(Ok(HashMap::new()), |h| parse_nav_toc(&h, parent_dir(&nav.path)))))
    .transpose()?.unwrap_or_default();
  if toc.is_empty() {
    let ncx = opf.spine_toc_id.as_deref().and_then(|id| opf.manifest.get(id))
      .or_else(|| opf.ncx_item_id.as_deref().and_then(|id| opf.manifest.get(id)));
    if let Some(ncx) = ncx {
      if let Some(xml) = zip.read_text(&ncx.path, ncx.raw_path.as_deref())? { toc = parse_ncx_toc(&xml, parent_dir(&ncx.path))?; }
    }
  }
  let cover_item = opf.cover_item_id.as_deref().and_then(|id| opf.manifest.get(id))
    .or_else(|| opf.cover_meta_id.as_deref().and_then(|id| opf.manifest.get(id)))
    .or_else(|| opf.cover_meta_id.as_deref().and_then(|h| opf.manifest.values().find(|m| m.path == h || m.path.ends_with(&format!("/{h}")))));
  let mut pending_cover = None;
  if let Some((item, ext)) = cover_item.and_then(|m| cover_ext(&m.media_type, &m.path).map(|e| (m, e))) {
    if let Some(bytes) = zip.read_with_alt(&item.path, item.raw_path.as_deref(), MAX_COVER_BYTES)?.filter(|b| !b.is_empty()) {
      let dest = covers_dir.join(format!("{book_id}.{ext}"));
      if dest.parent() != Some(covers_dir) { return Err("epub:invalid_cover_path".into()); }
      pending_cover = Some((dest, bytes));
    }
  }
  let mut chapters = Vec::new();
  for idref in &opf.spine {
    let Some(item) = opf.manifest.get(idref).filter(|m| !m.is_nav && is_markup_item(m)) else { continue };
    let Some(html) = zip.read_text(&item.path, item.raw_path.as_deref())? else { continue };
    let (fallback, paragraphs) = extract_xhtml(&html);
    if paragraphs.is_empty() { continue; }
    let title = toc.get(&item.path).cloned().or(fallback).unwrap_or_else(|| format!("Chapter {}", chapters.len() + 1));
    chapters.push(EpubChapter { title, paragraphs });
  }
  if chapters.is_empty() { return Err("epub:empty".into()); }
  let cover_path = pending_cover.map(|(dest, bytes)| write_atomic(&dest, &bytes).map(|()| dest.to_string_lossy().into_owned())).transpose()?;
  let title = opf.title.unwrap_or_else(|| path.file_stem().and_then(|s| s.to_str()).filter(|s| !s.is_empty()).unwrap_or("Untitled").to_string());
  Ok(EpubBook { title, author: opf.author, lang: opf.lang, cover_path, chapters })
}

#[tauri::command]
pub async fn parse_epub(path: String, book_id: String) -> Result<EpubBook, String> {
  if !cache::valid_id(&book_id) { return Err("epub:invalid_book_id".into()); }
  let covers_dir = paths::own_dir()?.join("covers");
  tauri::async_runtime::spawn_blocking(move || parse_epub_at(Path::new(&path), &book_id, &covers_dir))
    .await.map_err(|e| format!("epub:task:{e}"))?
}

#[cfg(test)]
#[path = "epub_tests.rs"]
mod epub_parse_tests;
