// Unit tests for src-tauri/src/epub.rs using real zip::ZipWriter EPUB 2 & EPUB 3 archives.
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use super::*;

struct TempDir(PathBuf);

impl TempDir {
  fn new(label: &str) -> Self {
    let dir = std::env::temp_dir().join(format!("lc_epub_test_{label}_{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&dir).unwrap();
    Self(dir)
  }
  fn path(&self) -> &Path {
    &self.0
  }
}

impl Drop for TempDir {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.0);
  }
}

fn write_zip(dest: &Path, entries: &[(&str, &[u8])]) {
  let file = File::create(dest).unwrap();
  let mut zw = ZipWriter::new(file);
  let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
  let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated).compression_level(Some(1));
  for (name, bytes) in entries {
    let opts = if *name == "mimetype" { stored } else { deflated };
    zw.start_file(*name, opts).unwrap();
    zw.write_all(bytes).unwrap();
  }
  zw.finish().unwrap();
}

const CONTAINER_OEBPS: &[u8] = br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

#[test]
fn parses_epub2_with_ncx_spine_order_entities_and_jpeg_cover() {
  let tmp = TempDir::new("epub2");
  let epub_path = tmp.path().join("sample2.epub");
  let covers_dir = tmp.path().join("covers");
  let book_id = "550e8400-e29b-41d4-a716-446655440001";
  let fake_jpg: Vec<u8> = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01];

  let opf = br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Tom &amp; Jerry&#39;s Tale</dc:title>
    <dc:creator>Jane Doe</dc:creator>
    <dc:language>en-US</dc:language>
    <meta content="cover-img" name="cover"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover-img" href="Images/cover.jpg" media-type="image/jpeg"/>
    <item id="cover-page" href="Text/cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="appendix" href="Text/appendix.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="cover-page"/>
    <itemref idref="ch2"/>
    <itemref idref="appendix" linear="no"/>
    <itemref idref="ch1"/>
  </spine>
</package>"#;

  let ncx = br#"<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>Part One: Arrival</text></navLabel>
      <content src="Text/ch2.xhtml#top"/>
      <navPoint id="np1-sub" playOrder="2">
        <navLabel><text>Subsection Ignored As Primary</text></navLabel>
        <content src="Text/ch2.xhtml#sec2"/>
      </navPoint>
    </navPoint>
    <navPoint id="np2" playOrder="3">
      <navLabel><text>Part Two &amp; Beyond</text></navLabel>
      <content src="Text/ch1.xhtml"/>
    </navPoint>
  </navMap>
</ncx>"#;

  let cover_page = br#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Cover</title></head><body><div><img src="../Images/cover.jpg" alt="Cover"/></div></body></html>"#;

  let ch2 = br#"<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Ignored Title</title><style>p { color: red; }</style></head>
<body>
  <!-- hidden comment -->
  <script>if (a < b) { alert("no"); }</script>
  <p>First&nbsp;line with &amp;lt; &lt;tags&gt;, &quot;quotes&quot; &apos;ok&apos; &#65; &#x3042;.</p>
  <div>Line A<br/>Line B</div>
  <blockquote>Quoted thought</blockquote>
  <ul><li>Bullet one</li><li>Bullet two</li></ul>
</body></html>"#;

  let ch1 = br#"<html xmlns="http://www.w3.org/1999/xhtml">
<body><p>Second in spine order.</p></body></html>"#;

  let appendix = br#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Non-linear appendix.</p></body></html>"#;

  write_zip(
    &epub_path,
    &[
      ("mimetype", b"application/epub+zip"),
      ("META-INF/container.xml", CONTAINER_OEBPS),
      ("OEBPS/content.opf", opf),
      ("OEBPS/toc.ncx", ncx),
      ("OEBPS/Images/cover.jpg", &fake_jpg),
      ("OEBPS/Text/cover.xhtml", cover_page),
      ("OEBPS/Text/ch1.xhtml", ch1),
      ("OEBPS/Text/ch2.xhtml", ch2),
      ("OEBPS/Text/appendix.xhtml", appendix),
    ],
  );

  let book = parse_epub_at(&epub_path, book_id, &covers_dir).unwrap();
  assert_eq!(book.title, "Tom & Jerry's Tale");
  assert_eq!(book.author.as_deref(), Some("Jane Doe"));
  assert_eq!(book.lang.as_deref(), Some("en-US"));

  // Cover extracted atomically to covers/<book_id>.jpg, NOT base64.
  let expected_cover = covers_dir.join(format!("{book_id}.jpg"));
  assert_eq!(book.cover_path.as_deref(), Some(expected_cover.to_string_lossy().as_ref()));
  assert!(!book.cover_path.as_ref().unwrap().starts_with("data:"));
  assert_eq!(fs::read(&expected_cover).unwrap(), fake_jpg);
  let leftovers: Vec<_> = fs::read_dir(&covers_dir).unwrap().map(|e| e.unwrap().file_name()).collect();
  assert_eq!(leftovers.len(), 1, "no leftover .tmp files in covers dir");

  // Spine order preserved: cover-page skipped (empty), ch2 first, appendix skipped (linear=no), ch1 second.
  assert_eq!(book.chapters.len(), 2);
  assert_eq!(book.chapters[0].title, "Part One: Arrival");
  assert_eq!(
    book.chapters[0].paragraphs,
    vec![
      "First line with &lt; <tags>, \"quotes\" 'ok' A あ.",
      "Line A",
      "Line B",
      "Quoted thought",
      "Bullet one",
      "Bullet two",
    ]
  );
  assert_eq!(book.chapters[1].title, "Part Two & Beyond");
  assert_eq!(book.chapters[1].paragraphs, vec!["Second in spine order."]);

  // Verify frozen camelCase JSON shape.
  let json = serde_json::to_value(&book).unwrap();
  assert!(json.get("coverPath").is_some());
  assert!(json.get("cover_path").is_none());
}

#[test]
fn parses_epub3_with_nav_japanese_ruby_png_cover_and_fallbacks() {
  let tmp = TempDir::new("epub3");
  let epub_path = tmp.path().join("neko.epub");
  let covers_dir = tmp.path().join("covers");
  let book_id = "550e8400-e29b-41d4-a716-446655440002";
  let fake_png: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D];

  let container = br#"<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>"#;

  let opf = r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title id="t1">吾輩は猫である</dc:title>
    <dc:creator>夏目漱石</dc:creator>
    <dc:language>ja</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cov" href="img/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="c1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2b" href="text/ch2b.xhtml" media-type="application/xhtml+xml"/>
    <item id="c3" href="text/ch3.xhtml" media-type="application/xhtml+xml"/>
    <item id="c4" href="text/ch4.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="nav"/>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
    <itemref idref="c2b"/>
    <itemref idref="c3"/>
    <itemref idref="c4"/>
  </spine>
</package>"#
    .as_bytes();

  let nav = r#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/ch%201.xhtml#start"><ruby>第一章<rt>だいいっしょう</rt></ruby> 序幕</a></li>
    </ol>
  </nav>
</body></html>"#
    .as_bytes();

  let c1 = "<html xmlns=\"http://www.w3.org/1999/xhtml\"><head><style>rt{font-size:50%}</style></head><body>\
    <svg><text>SVG Banner</text></svg>\
    <p>\u{3000}<ruby>吾輩<rp>(</rp><rt>わがはい</rt><rp>)</rp></ruby>は<ruby>猫<rt>ねこ</rt></ruby>である。</p>\
    <p><ruby><rb>名前</rb><rt>なまえ</rt></ruby>はまだ無い。</p>\
    </body></html>"
    .as_bytes();
  let c2 = "<html><body><h1><ruby>第二章<rt>だいにしょう</rt></ruby></h1><p>Heading fallback body.</p></body></html>".as_bytes();
  let c2b = b"<html><body><h2>Subheading Fallback</h2><p>H2 body.</p></body></html>";
  let c3 = b"<html><head><title>Head Title Fallback</title></head><body><p>Body with title fallback.</p></body></html>";
  let c4 = b"<html><body><p>No title anywhere.</p></body></html>";

  write_zip(
    &epub_path,
    &[
      ("mimetype", b"application/epub+zip"),
      ("META-INF/container.xml", container),
      ("EPUB/package.opf", opf),
      ("EPUB/nav.xhtml", nav),
      ("EPUB/img/cover.png", &fake_png),
      ("EPUB/text/ch 1.xhtml", c1),
      ("EPUB/text/ch2.xhtml", c2),
      ("EPUB/text/ch2b.xhtml", c2b),
      ("EPUB/text/ch3.xhtml", c3),
      ("EPUB/text/ch4.xhtml", c4),
    ],
  );

  let book = parse_epub_at(&epub_path, book_id, &covers_dir).unwrap();
  assert_eq!(book.title, "吾輩は猫である");
  assert_eq!(book.author.as_deref(), Some("夏目漱石"));
  assert_eq!(book.lang.as_deref(), Some("ja"));

  let expected_cover = covers_dir.join(format!("{book_id}.png"));
  assert_eq!(book.cover_path.as_deref(), Some(expected_cover.to_string_lossy().as_ref()));
  assert_eq!(fs::read(&expected_cover).unwrap(), fake_png);

  // NAV item in spine was skipped; 5 story chapters remain.
  assert_eq!(book.chapters.len(), 5);
  assert_eq!(book.chapters[0].title, "第一章 序幕");
  assert_eq!(book.chapters[0].paragraphs, vec!["吾輩は猫である。", "名前はまだ無い。"]);
  assert_eq!(book.chapters[1].title, "第二章");
  assert_eq!(book.chapters[1].paragraphs, vec!["第二章", "Heading fallback body."]);
  assert_eq!(book.chapters[2].title, "Subheading Fallback");
  assert_eq!(book.chapters[2].paragraphs, vec!["Subheading Fallback", "H2 body."]);
  assert_eq!(book.chapters[3].title, "Head Title Fallback");
  assert_eq!(book.chapters[3].paragraphs, vec!["Body with title fallback."]);
  assert_eq!(book.chapters[4].title, "Chapter 5");
  assert_eq!(book.chapters[4].paragraphs, vec!["No title anywhere."]);

  // Re-importing same book_id overwrites cover atomically without leaving .tmp files.
  let book_again = parse_epub_at(&epub_path, book_id, &covers_dir).unwrap();
  assert_eq!(book_again.cover_path, book.cover_path);
  assert_eq!(fs::read_dir(&covers_dir).unwrap().count(), 1);
}

#[test]
fn rejects_zip_slip_and_path_traversal_hrefs() {
  // Direct resolver checks: sibling relative inside root is OK, climbing out of root is rejected.
  assert_eq!(resolve_zip_path("OEBPS/Text", "../Images/cover.png").unwrap(), "OEBPS/Images/cover.png");
  assert!(resolve_zip_path("OEBPS", "../../etc/passwd").is_err());
  assert!(resolve_zip_path("", "../secret.opf").is_err());
  assert!(resolve_zip_path("OEBPS", "%2e%2e/%2e%2e/secret.xhtml").is_err());
  assert!(resolve_zip_path("OEBPS", "/etc/passwd").is_err());
  assert!(resolve_zip_path("OEBPS", "Text\\..\\..\\secret.xhtml").is_err());
  assert!(resolve_zip_path("OEBPS", "C:/Windows").is_err());
  assert!(resolve_zip_path("OEBPS", "bad\0path").is_err());
  assert!(resolve_zip_path("OEBPS", "http://evil.test/x.xhtml").is_err());
  assert!(resolve_zip_path("OEBPS", "HTTP://evil.test/x.xhtml").is_err());
  assert!(is_remote_url("HTTPS://example.com/a.xhtml"));

  let tmp = TempDir::new("zipslip");
  let covers_dir = tmp.path().join("covers");
  let book_id = "550e8400-e29b-41d4-a716-446655440003";

  // 1. Traversal in container.xml rootfile
  let bad_container = tmp.path().join("bad_container.epub");
  write_zip(&bad_container, &[("META-INF/container.xml", br#"<container><rootfiles><rootfile full-path="../outside.opf"/></rootfiles></container>"#)]);
  assert!(parse_epub_at(&bad_container, book_id, &covers_dir).is_err());

  // 2. Traversal & percent-encoded traversal in OPF manifest href
  for (fname, href) in [("bad_manifest.epub", "../../etc/passwd"), ("bad_encoded.epub", "%2e%2e/%2e%2e/secret.xhtml")] {
    let p = tmp.path().join(fname);
    let opf = format!(r#"<package><metadata><dc:title>Bad</dc:title></metadata><manifest><item id="c1" href="{href}" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>"#);
    write_zip(&p, &[("META-INF/container.xml", CONTAINER_OEBPS), ("OEBPS/content.opf", opf.as_bytes())]);
    assert!(parse_epub_at(&p, book_id, &covers_dir).is_err());
  }

  // 3. Traversal in NAV href and NCX src
  let bad_nav = tmp.path().join("bad_nav.epub");
  let nav_opf = br#"<package><metadata><dc:title>NavBad</dc:title></metadata><manifest><item id="n" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>"#;
  write_zip(&bad_nav, &[("META-INF/container.xml", CONTAINER_OEBPS), ("OEBPS/content.opf", nav_opf), ("OEBPS/nav.xhtml", br#"<html><body><nav epub:type="toc"><a href="../../etc/passwd">Bad</a></nav></body></html>"#), ("OEBPS/c1.xhtml", b"<html><body><p>ok</p></body></html>")]);
  assert!(parse_epub_at(&bad_nav, book_id, &covers_dir).is_err());

  let bad_ncx = tmp.path().join("bad_ncx.epub");
  let ncx_opf = br#"<package><metadata><dc:title>NcxBad</dc:title></metadata><manifest><item id="t" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="t"><itemref idref="c1"/></spine></package>"#;
  write_zip(&bad_ncx, &[("META-INF/container.xml", CONTAINER_OEBPS), ("OEBPS/content.opf", ncx_opf), ("OEBPS/toc.ncx", br#"<ncx><navMap><navPoint><navLabel><text>Bad</text></navLabel><content src="../../etc/passwd"/></navPoint></navMap></ncx>"#), ("OEBPS/c1.xhtml", b"<html><body><p>ok</p></body></html>")]);
  assert!(parse_epub_at(&bad_ncx, book_id, &covers_dir).is_err());
}

#[test]
fn rejects_missing_container_corrupt_zip_and_invalid_book_id() {
  let tmp = TempDir::new("errors");
  let covers_dir = tmp.path().join("covers");
  let valid_id = "550e8400-e29b-41d4-a716-446655440004";

  // Zip without META-INF/container.xml
  let no_container = tmp.path().join("no_container.epub");
  write_zip(&no_container, &[("OEBPS/ch1.xhtml", b"<html><body><p>hi</p></body></html>")]);
  assert!(parse_epub_at(&no_container, valid_id, &covers_dir).is_err());

  // Corrupt non-zip file
  let garbage = tmp.path().join("garbage.epub");
  fs::write(&garbage, b"not a zip archive").unwrap();
  assert!(parse_epub_at(&garbage, valid_id, &covers_dir).is_err());

  // Missing file and directory path
  assert!(parse_epub_at(&tmp.path().join("does_not_exist.epub"), valid_id, &covers_dir).is_err());
  assert!(parse_epub_at(tmp.path(), valid_id, &covers_dir).is_err());

  // Invalid book_id rejected before touching disk
  for bad_id in ["", "../escape", "foo/bar", "a.b", "not-hex-id", "abc def"] {
    assert!(parse_epub_at(&no_container, bad_id, &covers_dir).is_err(), "expected error for book_id={bad_id:?}");
  }
}

#[tokio::test]
async fn async_command_rejects_invalid_book_id() {
  let res = parse_epub("/nonexistent/book.epub".into(), "../escape".into()).await;
  assert!(res.is_err());
}

#[test]
fn rejects_oversized_xhtml_cover_spine_and_total_decompressed() {
  let tmp = TempDir::new("caps");
  let covers_dir = tmp.path().join("covers");
  let book_id = "550e8400-e29b-41d4-a716-446655440005";

  // 1. Oversized XHTML chapter (> 10 MiB) also leaves NO orphan cover file behind
  let big_xhtml = tmp.path().join("big_xhtml.epub");
  let mut xhtml = Vec::with_capacity(MAX_XML_ENTRY_BYTES as usize + 128);
  xhtml.extend_from_slice(b"<html><body><p>");
  xhtml.resize(MAX_XML_ENTRY_BYTES as usize + 64, b'a');
  xhtml.extend_from_slice(b"</p></body></html>");
  let opf_one = br#"<package><metadata><dc:title>Big</dc:title></metadata>
    <manifest>
      <item id="cov" href="cover.png" media-type="image/png" properties="cover-image"/>
      <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
    </manifest>
    <spine><itemref idref="c1"/></spine></package>"#;
  write_zip(
    &big_xhtml,
    &[
      ("META-INF/container.xml", CONTAINER_OEBPS),
      ("OEBPS/content.opf", opf_one),
      ("OEBPS/cover.png", b"\x89PNG\r\n\x1a\n"),
      ("OEBPS/c1.xhtml", &xhtml),
    ],
  );
  assert!(parse_epub_at(&big_xhtml, book_id, &covers_dir).is_err());
  assert!(!covers_dir.join(format!("{book_id}.png")).exists(), "failed parse must not write orphan cover");

  // 2. Oversized cover (> 10 MiB)
  let big_cover = tmp.path().join("big_cover.epub");
  let cover_bytes = vec![0u8; MAX_COVER_BYTES as usize + 64];
  let opf_cov = br#"<package><metadata><dc:title>BigCov</dc:title></metadata>
    <manifest>
      <item id="cov" href="cover.png" media-type="image/png" properties="cover-image"/>
      <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
    </manifest>
    <spine><itemref idref="c1"/></spine></package>"#;
  write_zip(
    &big_cover,
    &[
      ("META-INF/container.xml", CONTAINER_OEBPS),
      ("OEBPS/content.opf", opf_cov),
      ("OEBPS/cover.png", &cover_bytes),
      ("OEBPS/c1.xhtml", b"<html><body><p>ok</p></body></html>"),
    ],
  );
  assert!(parse_epub_at(&big_cover, book_id, &covers_dir).is_err());

  // 3. Excessive spine chapters (> 500)
  let many_spine = tmp.path().join("many_spine.epub");
  let mut opf_many = String::from("<package><metadata><dc:title>Many</dc:title></metadata><manifest><item id=\"c1\" href=\"c1.xhtml\" media-type=\"application/xhtml+xml\"/></manifest><spine>");
  for _ in 0..=MAX_SPINE_CHAPTERS {
    opf_many.push_str("<itemref idref=\"c1\"/>");
  }
  opf_many.push_str("</spine></package>");
  write_zip(
    &many_spine,
    &[
      ("META-INF/container.xml", CONTAINER_OEBPS),
      ("OEBPS/content.opf", opf_many.as_bytes()),
      ("OEBPS/c1.xhtml", b"<html><body><p>ok</p></body></html>"),
    ],
  );
  assert!(parse_epub_at(&many_spine, book_id, &covers_dir).is_err());

  // 4. Total decompressed > 100 MiB (104,857,600 B) across 11 chapters each < 10 MiB (11 * 9.8 MB = 107.8 MB)
  let bomb = tmp.path().join("total_bomb.epub");
  let mut chunk = Vec::with_capacity(9_800_000 + 64);
  chunk.extend_from_slice(b"<html><body><p>");
  chunk.resize(9_800_000, b'x');
  chunk.extend_from_slice(b"</p></body></html>");
  let mut opf_bomb = String::from("<package><metadata><dc:title>Bomb</dc:title></metadata><manifest>");
  for i in 0..11 {
    opf_bomb.push_str(&format!("<item id=\"c{i}\" href=\"c{i}.xhtml\" media-type=\"application/xhtml+xml\"/>"));
  }
  opf_bomb.push_str("</manifest><spine>");
  for i in 0..11 {
    opf_bomb.push_str(&format!("<itemref idref=\"c{i}\"/>"));
  }
  opf_bomb.push_str("</spine></package>");
  let names: Vec<String> = (0..11).map(|i| format!("OEBPS/c{i}.xhtml")).collect();
  let mut entries: Vec<(&str, &[u8])> = vec![
    ("META-INF/container.xml", CONTAINER_OEBPS),
    ("OEBPS/content.opf", opf_bomb.as_bytes()),
  ];
  for name in &names {
    entries.push((name.as_str(), &chunk));
  }
  write_zip(&bomb, &entries);
  assert!(parse_epub_at(&bomb, book_id, &covers_dir).is_err());
}

#[test]
fn rejects_image_only_epub_without_cover_leak_and_recovers_malformed_xhtml() {
  let tmp = TempDir::new("empty_and_malformed");
  let covers_dir = tmp.path().join("covers");
  let book_id = "550e8400-e29b-41d4-a716-446655440006";

  // 1. Image-only EPUB with valid cover must return Err("epub:empty") and write zero files in covers_dir
  let img_only = tmp.path().join("img_only.epub");
  let img_opf = br#"<package><metadata><dc:title>Art</dc:title></metadata><manifest><item id="cov" href="cover.png" media-type="image/png" properties="cover-image"/><item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p1"/></spine></package>"#;
  write_zip(&img_only, &[("META-INF/container.xml", CONTAINER_OEBPS), ("OEBPS/content.opf", img_opf), ("OEBPS/cover.png", b"\x89PNG\r\n\x1a\n\x00"), ("OEBPS/p1.xhtml", b"<html><body><div> <img src=\"cover.png\"/> </div></body></html>")]);
  assert_eq!(parse_epub_at(&img_only, book_id, &covers_dir).unwrap_err(), "epub:empty");
  assert!(!covers_dir.exists() || fs::read_dir(&covers_dir).unwrap().count() == 0, "empty EPUB must not leak cover");

  // 2. Missing spine toc ID falls back to NCX by media-type; malformed XHTML (no </head>, unclosed <rt> inside <svg>, <br/> in <h1>) still parses cleanly
  let quirky = tmp.path().join("quirky.epub");
  let quirky_opf = br#"<package><metadata><dc:title>Quirky</dc:title></metadata><manifest><item id="real-ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="missing-ncx-id"><itemref idref="c1"/><itemref idref="c2"/></spine></package>"#;
  let quirky_ncx = br#"<ncx><navMap><navPoint><navLabel><text>Fallback NCX Title</text></navLabel><content src="c1.xhtml"/></navPoint></navMap></ncx>"#;
  let c1 = b"<html><head><title>Ignored</title><body><svg><rt>unclosed inside svg</svg><p>Survived after svg.</p></body></html>";
  let c2 = b"<html><body><h1>Chapter 1<br/>Arrival</h1><p>Body line.</p></body></html>";
  write_zip(&quirky, &[("META-INF/container.xml", CONTAINER_OEBPS), ("OEBPS/content.opf", quirky_opf), ("OEBPS/toc.ncx", quirky_ncx), ("OEBPS/c1.xhtml", c1), ("OEBPS/c2.xhtml", c2)]);
  let book = parse_epub_at(&quirky, book_id, &covers_dir).unwrap();
  assert_eq!(book.chapters.len(), 2);
  assert_eq!(book.chapters[0].title, "Fallback NCX Title");
  assert_eq!(book.chapters[0].paragraphs, vec!["Survived after svg."]);
  assert_eq!(book.chapters[1].title, "Chapter 1 Arrival");
  assert_eq!(book.chapters[1].paragraphs, vec!["Chapter 1", "Arrival", "Body line."]);
}
