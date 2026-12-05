// Unit tests for src-tauri/src/picture.rs: EXIF orientation, resize, output-byte SHA-256 naming,
// metadata/GPS stripping, invalid filename rejection, HEIC non-Mac error, pack import, and b64 resize.
use super::*;

use image::{ImageFormat, Rgba, RgbaImage};
use sha2::{Digest, Sha256};

fn temp_test_dir(tag: &str) -> PathBuf {
  let dir = std::env::temp_dir().join(format!("lc-pic-test-{tag}-{}", Uuid::new_v4()));
  fs::create_dir_all(&dir).unwrap();
  dir
}

struct DirGuard(PathBuf);
impl Drop for DirGuard {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.0);
  }
}

/// Build a valid baseline JPEG from an RgbImage and inject an APP1 EXIF segment
/// containing the requested TIFF Orientation tag (0x0112) plus a GPS/secret payload.
fn make_jpeg_with_exif(rgb: &RgbImage, orientation: u16, gps_marker: &[u8]) -> Vec<u8> {
  let raw_jpg = encode_clean_jpeg(rgb, 95).unwrap();
  assert_eq!(&raw_jpg[..2], &[0xFF, 0xD8]);

  // Little-endian TIFF header + IFD0 with 2 entries:
  //   1) Orientation (0x0112, SHORT=3, count=1, value=orientation)
  //   2) ImageDescription (0x010E, ASCII=2, count=gps_marker.len()+1, offset=38)
  // Plus fake GPS text payload right after IFD0.
  let mut tiff = Vec::new();
  tiff.extend_from_slice(b"II"); // little-endian
  tiff.extend_from_slice(&42u16.to_le_bytes());
  tiff.extend_from_slice(&8u32.to_le_bytes()); // offset to IFD0
  tiff.extend_from_slice(&2u16.to_le_bytes()); // 2 entries
  // Entry 1: Orientation (0x0112)
  tiff.extend_from_slice(&0x0112u16.to_le_bytes());
  tiff.extend_from_slice(&3u16.to_le_bytes()); // SHORT
  tiff.extend_from_slice(&1u32.to_le_bytes());
  tiff.extend_from_slice(&orientation.to_le_bytes());
  tiff.extend_from_slice(&0u16.to_le_bytes());
  // Entry 2: ImageDescription (0x010E) pointing to offset 38 (8 + 2 + 24 + 4)
  let desc_len = (gps_marker.len() + 1) as u32;
  tiff.extend_from_slice(&0x010Eu16.to_le_bytes());
  tiff.extend_from_slice(&2u16.to_le_bytes()); // ASCII
  tiff.extend_from_slice(&desc_len.to_le_bytes());
  tiff.extend_from_slice(&38u32.to_le_bytes());
  // Next IFD offset = 0
  tiff.extend_from_slice(&0u32.to_le_bytes());
  // Payload at offset 38
  tiff.extend_from_slice(gps_marker);
  tiff.push(0);

  let mut app1_body = Vec::new();
  app1_body.extend_from_slice(b"Exif\0\0");
  app1_body.extend_from_slice(&tiff);

  let seg_len = (app1_body.len() + 2) as u16;
  let mut out = Vec::with_capacity(raw_jpg.len() + app1_body.len() + 4);
  out.extend_from_slice(&[0xFF, 0xD8]); // SOI
  out.extend_from_slice(&[0xFF, 0xE1]); // APP1
  out.extend_from_slice(&seg_len.to_be_bytes());
  out.extend_from_slice(&app1_body);
  out.extend_from_slice(&raw_jpg[2..]);
  out
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
  !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn exif_orientation_is_applied_and_metadata_gps_is_stripped() {
  let guard = DirGuard(temp_test_dir("orient"));
  // 40x20 image: left half bright red, right half bright blue.
  // With Orientation = 6 (Rotate 90 CW), output must be 20x40 with top half red, bottom half blue!
  let mut src = RgbImage::new(40, 20);
  for y in 0..20 {
    for x in 0..40 {
      let px = if x < 20 { Rgb([240, 20, 20]) } else { Rgb([20, 20, 240]) };
      src.put_pixel(x, y, px);
    }
  }
  let gps_secret = b"GPS_LAT_37.7749_LON_-122.4194_SECRET";
  let with_exif = make_jpeg_with_exif(&src, 6, gps_secret);
  assert!(contains_subslice(&with_exif, b"Exif\0\0"));
  assert!(contains_subslice(&with_exif, gps_secret));

  let res = import_bytes_to_dir(&guard.0, &with_exif, cfg!(target_os = "macos")).unwrap();
  assert_eq!((res.w, res.h), (20, 40), "Rotate 90 CW must swap 40x20 to 20x40");
  assert!(valid_picture_name(&res.name));

  let saved_path = guard.0.join(&res.name);
  let saved = fs::read(&saved_path).unwrap();

  // Hash filename MUST be computed from the saved JPEG bytes, NOT the input bytes.
  let digest = Sha256::digest(&saved);
  let expected_prefix: String = digest[..16].iter().map(|b| format!("{b:02x}")).collect();
  assert_eq!(res.name, format!("{expected_prefix}.jpg"));

  // Input hash must differ (we re-encoded & stripped EXIF).
  let input_digest = Sha256::digest(&with_exif);
  let input_prefix: String = input_digest[..16].iter().map(|b| format!("{b:02x}")).collect();
  assert_ne!(expected_prefix, input_prefix);

  // All EXIF / GPS metadata must be stripped from output JPEG.
  assert!(!contains_subslice(&saved, b"Exif\0\0"), "EXIF header must be stripped");
  assert!(!contains_subslice(&saved, gps_secret), "GPS payload must be stripped");
  assert!(!contains_subslice(&saved, &[0xFF, 0xE1]), "APP1 segment must not exist");

  // Verify rotated pixels: top-center should be red, bottom-center should be blue.
  let decoded = image::load_from_memory(&saved).unwrap().to_rgb8();
  assert_eq!(decoded.dimensions(), (20, 40));
  let top = decoded.get_pixel(10, 5);
  let bot = decoded.get_pixel(10, 35);
  assert!(top[0] > 180 && top[2] < 80, "top pixel should be red, got {top:?}");
  assert!(bot[2] > 180 && bot[0] < 80, "bottom pixel should be blue, got {bot:?}");
}

#[test]
fn large_image_is_scaled_to_max_1600_and_small_png_is_reencoded_as_jpeg() {
  let guard = DirGuard(temp_test_dir("scale"));

  // Large 2400x1200 image -> must scale to 1600x800
  let big = RgbImage::from_pixel(2400, 1200, Rgb([100, 150, 200]));
  let mut big_png = Vec::new();
  DynamicImage::ImageRgb8(big)
    .write_to(&mut Cursor::new(&mut big_png), ImageFormat::Png)
    .unwrap();
  let res_big = import_bytes_to_dir(&guard.0, &big_png, cfg!(target_os = "macos")).unwrap();
  assert_eq!((res_big.w, res_big.h), (1600, 800));

  // Small 100x80 RGBA PNG with transparent pixel -> must NOT upscale, must composite on white & re-encode JPEG
  let mut small = RgbaImage::from_pixel(100, 80, Rgba([0, 0, 0, 0]));
  small.put_pixel(50, 40, Rgba([10, 200, 10, 255]));
  let mut small_png = Vec::new();
  DynamicImage::ImageRgba8(small)
    .write_to(&mut Cursor::new(&mut small_png), ImageFormat::Png)
    .unwrap();
  let res_small = import_bytes_to_dir(&guard.0, &small_png, cfg!(target_os = "macos")).unwrap();
  assert_eq!((res_small.w, res_small.h), (100, 80));
  let saved = fs::read(guard.0.join(&res_small.name)).unwrap();
  assert_eq!(&saved[..2], &[0xFF, 0xD8], "output must be JPEG");
  let dec = image::load_from_memory(&saved).unwrap().to_rgb8();
  let corner = dec.get_pixel(0, 0);
  assert!(corner[0] > 240 && corner[1] > 240 && corner[2] > 240, "transparent area should flatten to white, got {corner:?}");

  // Verify no leftover .part files
  let leftovers: Vec<_> = fs::read_dir(&guard.0)
    .unwrap()
    .filter_map(|e| e.ok())
    .filter(|e| e.file_name().to_string_lossy().ends_with(".part"))
    .collect();
  assert!(leftovers.is_empty(), "no .part temp files should remain");
}

#[test]
fn rejects_invalid_filenames_and_path_traversal() {
  let guard = DirGuard(temp_test_dir("names"));
  let good = "0123456789abcdef0123456789abcdef.jpg";
  assert!(valid_picture_name(good));
  assert_eq!(picture_file_in_dir(&guard.0, good).unwrap(), None);

  for bad in [
    "",
    "short.jpg",
    "0123456789abcdef0123456789abcde.jpg",       // 31 chars
    "0123456789abcdef0123456789abcdef0.jpg",     // 33 chars
    "0123456789ABCDEF0123456789abcdef.jpg",      // uppercase hex
    "0123456789abcdef0123456789abcdef.png",      // wrong ext
    "0123456789abcdef0123456789abcdef.JPG",      // uppercase ext
    "../0123456789abcdef0123456789abcdef.jpg",   // traversal
    "sub/0123456789abcdef0123456789abcdef.jpg",  // slash
    "sub\\0123456789abcdef0123456789abcdef.jpg", // backslash
    "0123456789abcdef0123456789abcdeg.jpg",      // non-hex 'g'
  ] {
    assert!(!valid_picture_name(bad), "expected invalid: {bad}");
    assert!(picture_file_in_dir(&guard.0, bad).is_err(), "picture_file must reject {bad}");
    assert!(picture_b64_in_dir(&guard.0, bad, 1024).is_err(), "picture_b64 must reject {bad}");
  }
}

#[test]
fn heic_returns_error_on_non_macos_platforms() {
  let guard = DirGuard(temp_test_dir("heic"));
  // Fake HEIC file by extension
  let heic_file = guard.0.join("photo.HEIC");
  fs::write(&heic_file, b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic").unwrap();

  let err_path = import_path_to_dir(&guard.0, &heic_file, false).unwrap_err();
  assert!(
    err_path.contains("JPG") || err_path.contains("jpg") || err_path.contains("HEIC"),
    "expected clear HEIC-to-JPG error on non-Mac, got: {err_path}"
  );

  // Also test HEIC bytes detection directly (even without .heic extension)
  let heic_bytes = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic";
  assert!(is_heic_bytes(heic_bytes));
  let err_bytes = import_bytes_to_dir(&guard.0, heic_bytes, false).unwrap_err();
  assert!(err_bytes.contains("JPG") || err_bytes.contains("HEIC"));
}

#[test]
fn picture_b64_resizes_and_pack_import_uses_same_pipeline() {
  let guard = DirGuard(temp_test_dir("pack"));
  let packs_dir = guard.0.join("packs");
  let imgs_dir = guard.0.join("images");
  fs::create_dir_all(&packs_dir).unwrap();

  // Put a 1500x1000 PNG pack image in packs/kitchen.png
  let img = RgbImage::from_pixel(1500, 1000, Rgb([40, 120, 220]));
  let pack_file = packs_dir.join("kitchen.png");
  DynamicImage::ImageRgb8(img).save(&pack_file).unwrap();

  // Invalid pack id rejected
  assert!(import_pack_from_dirs(&[packs_dir.clone()], &imgs_dir, "../etc").is_err());
  assert!(import_pack_from_dirs(&[packs_dir.clone()], &imgs_dir, "Kitchen").is_err());

  // Valid pack import -> re-encoded JPEG hashed by output bytes
  let imported = import_pack_from_dirs(&[packs_dir], &imgs_dir, "kitchen").unwrap();
  assert_eq!((imported.w, imported.h), (1500, 1000));
  assert!(valid_picture_name(&imported.name));
  assert!(picture_file_in_dir(&imgs_dir, &imported.name).unwrap().is_some());

  // picture_b64 with max_side=1024 must scale 1500x1000 -> 1024x683
  let b64 = picture_b64_in_dir(&imgs_dir, &imported.name, 1024).unwrap();
  let decoded_bytes = B64.decode(&b64).unwrap();
  let decoded_img = image::load_from_memory(&decoded_bytes).unwrap();
  assert_eq!(decoded_img.width().max(decoded_img.height()), 1024);
}

#[test]
fn picture_commands_are_async_and_offload_to_blocking_pool() {
  fn assert_pack_fut<F: std::future::Future<Output = Result<ImportedPicture, String>>>(
    _: fn(tauri::AppHandle, String) -> F,
  ) {}
  assert_pack_fut(picture_pack_import);

  let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
  rt.block_on(async {
    let err_path = picture_import_path("/nonexistent/lc_missing_picture.jpg".into()).await;
    assert_eq!(err_path.unwrap_err(), "picture:missing_source");

    let err_bytes = picture_import_bytes(String::new()).await;
    assert_eq!(err_bytes.unwrap_err(), "picture:empty");

    let err_file = picture_file("../bad.jpg".into()).await;
    assert_eq!(err_file.unwrap_err(), "picture:invalid_name");

    let err_b64 = picture_b64("../bad.jpg".into(), 1024).await;
    assert_eq!(err_b64.unwrap_err(), "picture:invalid_name");

    let caller_tid = std::thread::current().id();
    let work_tid = run_blocking(move || Ok(std::thread::current().id())).await.unwrap();
    assert_ne!(caller_tid, work_tid, "blocking work must run on blocking thread pool");
  });
}
