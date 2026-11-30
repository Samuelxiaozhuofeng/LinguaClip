// Unit tests for src-tauri/src/tts_article.rs.
use super::*;

// Edge TTS output format: MPEG-2 Layer III, 24 kHz, 48 kbps, mono (144 B = 576 samples = 0.024 s).
fn make_mpeg2_24khz_mp3(frame_count: usize) -> Vec<u8> {
  let mut frame = [0u8; 144];
  frame[..4].copy_from_slice(&[0xFF, 0xF3, 0x64, 0xC4]);
  let mut out = Vec::with_capacity(frame_count * 144);
  for _ in 0..frame_count { out.extend_from_slice(&frame); }
  out
}

fn make_audio_binary_frame(payload: &[u8]) -> Vec<u8> {
  let head = b"Path:audio\r\nContent-Type:audio/mpeg\r\n";
  let mut frame = (head.len() as u16).to_be_bytes().to_vec();
  frame.extend_from_slice(head);
  frame.extend_from_slice(payload);
  frame
}

fn extract_real_mp3_from_fixture() -> Vec<u8> {
  let file = File::open(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tone-mp3.mp4")).unwrap();
  let stream = MediaSourceStream::new(Box::new(file), Default::default());
  let mut hint = Hint::new();
  hint.with_extension("mp4");
  let mut format = symphonia::default::get_probe()
    .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default()).unwrap().format;
  let tid = format.tracks()[0].id;
  let mut mp3 = Vec::new();
  while let Ok(pkt) = format.next_packet() {
    if pkt.track_id() == tid { mp3.extend_from_slice(pkt.buf()); }
  }
  assert!(!mp3.is_empty());
  mp3
}

#[test]
fn parses_real_edge_word_boundary_frames() {
  let frame = concat!(
    "X-RequestId:a1b2c3d4\r\nContent-Type:application/json; charset=utf-8\r\nPath:audio.metadata\r\n\r\n",
    r#"{"Metadata":[{"Type":"SentenceBoundary","Data":{"Offset":500000,"Duration":9000000,"text":{"Text":"Hello world.","Length":12,"BoundaryType":"SentenceBoundary"}}},{"Type":"WordBoundary","Data":{"Offset":1000000,"Duration":3250000,"text":{"Text":"Hello","Length":5,"BoundaryType":"WordBoundary"}}},{"Type":"WordBoundary","Data":{"Offset":5000000,"Duration":4000000,"text":{"Text":"world","Length":5,"BoundaryType":"WordBoundary"}}}]}"#
  );
  let words = parse_audio_metadata_frame(frame);
  assert_eq!(words.len(), 2, "must emit WordBoundary only, skipping SentenceBoundary");
  assert_eq!((words[0].word.as_str(), words[1].word.as_str()), ("Hello", "world"));
  assert!((words[0].start - 0.1).abs() < 1e-6 && (words[0].end - 0.425).abs() < 1e-6);
  assert!((words[1].start - 0.5).abs() < 1e-6 && (words[1].end - 0.9).abs() < 1e-6);
  assert!(parse_audio_metadata_frame("X-RequestId:1\r\nPath:turn.end\r\n\r\n").is_empty());
  assert!(parse_audio_metadata_frame("Path:audio.metadata\r\n\r\nnot-json").is_empty());
}

#[test]
fn ws_collector_requires_header_turn_end_and_ignores_body_marker() {
  // Truncated stream closing without Path:turn.end must fail as incomplete audio
  let mut truncated = WsChunkCollector::default();
  truncated.on_binary(&make_audio_binary_frame(&make_mpeg2_24khz_mp3(5)));
  assert_eq!(truncated.finish().unwrap_err(), "incomplete audio");

  // Spoken word literally containing "Path:turn.end" in metadata JSON body must NOT end turn early
  let mut col = WsChunkCollector::default();
  let tricky_meta = concat!(
    "X-RequestId:1\r\nPath:audio.metadata\r\n\r\n",
    r#"{"Metadata":[{"Type":"WordBoundary","Data":{"Offset":1000000,"Duration":1000000,"text":{"Text":"Path:turn.end"}}}]}"#
  );
  assert!(!col.on_text(tricky_meta), "body mention of Path:turn.end must not end turn");
  col.on_binary(&make_audio_binary_frame(&make_mpeg2_24khz_mp3(4)));
  assert!(col.on_text("X-RequestId:1\r\nPath:turn.end\r\n\r\n"));
  let synth = col.finish().unwrap();
  assert_eq!(synth.words.len(), 1);
  assert_eq!(synth.words[0].word, "Path:turn.end");
  assert_eq!(synth.mp3.len(), 4 * 144);

  // Path:turn.end with zero audio bytes fails as "no audio"
  let mut empty = WsChunkCollector::default();
  assert!(empty.on_text("X-RequestId:1\r\nPath:turn.end\r\n\r\n"));
  assert_eq!(empty.finish().unwrap_err(), "no audio");
}

#[test]
fn sanitizes_xml_control_chars_normalizes_rate_and_uses_non_dot_temp_name() {
  let raw = "Hello\x00\x07\x08\x0B\x0C\x1B\x1F\t\n\r<world>&'\"日本語";
  let clean = sanitize_xml_text(raw);
  assert!(!clean.chars().any(|c| matches!(c as u32, 0x00..=0x08 | 0x0B | 0x0C | 0x0E..=0x1F)));
  assert!(clean.contains('\t') && clean.contains('\n') && clean.contains('\r') && clean.contains("日本語"));

  let ssml = build_ssml("en-US-JennyNeural", "+0%", "A\x00B & <C>");
  assert!(!ssml.contains('\x00'));
  assert!(ssml.contains("A B &amp; &lt;C&gt;"));

  assert_eq!(normalize_rate(None).unwrap(), "+0%");
  assert_eq!(normalize_rate(Some("")).unwrap(), "+0%");
  assert_eq!(normalize_rate(Some("0%")).unwrap(), "+0%");
  assert_eq!(normalize_rate(Some("-0%")).unwrap(), "+0%");
  assert_eq!(normalize_rate(Some("-00%")).unwrap(), "+0%");
  assert_eq!(normalize_rate(Some("+15%")).unwrap(), "+15%");
  assert_eq!(normalize_rate(Some("-25%")).unwrap(), "-25%");

  // Temp filename must NOT start with '.' and must carry `{id}.` prefix for Android sweep/purge
  let id = "550e8400-e29b-41d4-a716-446655440000";
  let tmp = temp_path_for(Path::new(&format!("/data/files/media/{id}.mp3"))).unwrap();
  let name = tmp.file_name().unwrap().to_str().unwrap();
  assert!(!name.starts_with('.'), "temp file must not start with dot: {name}");
  assert!(name.starts_with(&format!("{id}.")), "temp file must start with {{id}}.: {name}");
  let (prefix, _) = name.split_once('.').unwrap();
  assert!(cache::valid_id(prefix));
}

#[test]
fn measures_real_mp3_duration_and_concat_matches_sum() {
  let real_dur = measure_mp3_duration_secs(&extract_real_mp3_from_fixture()).unwrap();
  assert!((real_dur - 3.0).abs() < 0.08, "expected ~3.0s from real MP3, got {real_dur}");

  let (c1, c2, c3) = (make_mpeg2_24khz_mp3(10), make_mpeg2_24khz_mp3(25), make_mpeg2_24khz_mp3(40));
  let (d1, d2, d3) = (measure_mp3_duration_secs(&c1).unwrap(), measure_mp3_duration_secs(&c2).unwrap(), measure_mp3_duration_secs(&c3).unwrap());
  assert!((d1 - 0.24).abs() < 1e-6 && (d2 - 0.60).abs() < 1e-6 && (d3 - 0.96).abs() < 1e-6);
  let concat = [c1, c2, c3].concat();
  assert!((measure_mp3_duration_secs(&concat).unwrap() - (d1 + d2 + d3)).abs() < 1e-6);
  assert!(measure_mp3_duration_secs(&[]).is_err() && measure_mp3_duration_secs(b"not an mp3").is_err());
}

#[test]
fn formats_srt_timestamps_and_blocks() {
  assert_eq!(format_srt_timestamp(0.0), "00:00:00,000");
  assert_eq!(format_srt_timestamp(59.9996), "00:01:00,000");
  assert_eq!(format_srt_timestamp(3661.25), "01:01:01,250");
  let srt = build_srt(&[(0.0, 1.25, "First line.\nWith break".into()), (1.25, 2.5, "Second line.".into())]);
  assert_eq!(srt, "1\n00:00:00,000 --> 00:00:01,250\nFirst line. With break\n\n2\n00:00:01,250 --> 00:00:02,500\nSecond line.\n\n");
}

#[test]
fn splits_long_lines_safely() {
  let chunks = split_line_chunks(&"word ".repeat(85), tts::MAX_TEXT);
  assert!(chunks.len() >= 2 && chunks.iter().all(|c| !c.is_empty() && c.chars().count() <= tts::MAX_TEXT));
  let long_cjk = "今天天气非常好我们去公园散步吧。".repeat(30);
  let cjk = split_line_chunks(&long_cjk, tts::MAX_TEXT);
  assert!(cjk.len() >= 2 && cjk.iter().all(|c| !c.is_empty() && c.chars().count() <= tts::MAX_TEXT));
  assert_eq!(cjk.concat(), long_cjk);
}

#[tokio::test]
async fn assembles_multi_line_without_drift_and_writes_atomically() {
  let tmp_dir = std::env::temp_dir().join(format!("lc-tts-art-{}", tts::hex_id()));
  fs::create_dir_all(&tmp_dir).unwrap();
  let dest = tmp_dir.join("550e8400-e29b-41d4-a716-446655440000.mp3");
  let long_line = format!("{} {}", "alpha ".repeat(45).trim(), "beta ".repeat(45).trim());
  let lines = vec!["Hello world.".into(), long_line, "Goodbye.".into()];
  let frame_counts = [20usize, 15, 25, 30]; // 0.48s, 0.36s, 0.60s, 0.72s (total 2.16s)
  let (mut call_idx, mut progress) = (0usize, Vec::new());

  let res = run_article_synthesis(&dest, &lines, "en-US-JennyNeural", None, Some("+10%"), |p| progress.push(p), |chunk, _v, rate| {
    assert_eq!(rate, "+10%");
    assert!(chunk.chars().count() <= tts::MAX_TEXT);
    let frames = frame_counts[call_idx];
    call_idx += 1;
    let tok = chunk.split_whitespace().next().unwrap_or("tok").to_string();
    let meta = format!("Path:audio.metadata\r\n\r\n{{\"Metadata\":[{{\"Type\":\"WordBoundary\",\"Data\":{{\"Offset\":500000,\"Duration\":1500000,\"text\":{{\"Text\":\"{tok}\"}}}}}}]}}");
    async move { Ok(ChunkSynth { mp3: make_mpeg2_24khz_mp3(frames), words: parse_audio_metadata_frame(&meta) }) }
  }).await.unwrap();

  assert_eq!(call_idx, 4);
  assert_eq!(res.audio_path, dest.to_string_lossy());
  assert_eq!(progress, vec![
    TtsProgress { done: 0, total: 3 }, TtsProgress { done: 1, total: 3 },
    TtsProgress { done: 2, total: 3 }, TtsProgress { done: 3, total: 3 },
  ]);
  let entries: Vec<String> = fs::read_dir(&tmp_dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
  assert_eq!(entries, vec!["550e8400-e29b-41d4-a716-446655440000.mp3"]);
  let orig_bytes = fs::read(&dest).unwrap();
  assert!((measure_mp3_duration_secs(&orig_bytes).unwrap() - 2.16).abs() < 1e-6);

  assert_eq!(res.words.len(), 4);
  assert_eq!((res.words[0].line, res.words[1].line, res.words[2].line, res.words[3].line), (0, 1, 1, 2));
  assert!((res.words[0].start - 0.05).abs() < 1e-6);
  assert!((res.words[1].start - 0.53).abs() < 1e-6);
  assert!((res.words[2].start - 0.89).abs() < 1e-6);
  assert!((res.words[3].start - 1.49).abs() < 1e-6);
  assert!(res.srt.contains("1\n00:00:00,000 --> 00:00:00,480\nHello world.\n\n"));
  assert!(res.srt.contains("2\n00:00:00,480 --> 00:00:01,440\n"));
  assert!(res.srt.contains("3\n00:00:01,440 --> 00:00:02,160\nGoodbye.\n\n"));

  // Mid-synthesis failure preserves existing MP3 intact and leaves zero .tmp files
  let mut attempt = 0usize;
  let err = run_article_synthesis(&dest, &["One".into(), "Two".into()], "en-US-JennyNeural", None, None, |_| {}, |_, _, _| {
    attempt += 1;
    async move { if attempt == 1 { Ok(ChunkSynth { mp3: make_mpeg2_24khz_mp3(5), words: vec![] }) } else { Err("403".into()) } }
  }).await;
  assert!(err.is_err());
  assert_eq!(fs::read(&dest).unwrap(), orig_bytes);
  let _ = fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn rejects_invalid_id_voice_rate_and_empty_lines() {
  for bad_id in ["", "../escape", "dir/file", "foo.mp3", "has space"] {
    assert!(article_audio_path(bad_id).is_err(), "bad id accepted: {bad_id}");
  }
  assert!(article_audio_path("550e8400-e29b-41d4-a716-446655440000").is_ok());

  let dest = std::env::temp_dir().join("lc-tts-never-written.mp3");
  let ok_lines = vec!["Hello".to_string()];
  let noop = |_c: String, _v: String, _r: String| async { Err("should not run".to_string()) };
  assert!(run_article_synthesis(&dest, &ok_lines, "bad'/><voice", None, None, |_| {}, noop).await.is_err());
  assert!(run_article_synthesis(&dest, &ok_lines, "", None, None, |_| {}, noop).await.is_err());
  assert!(run_article_synthesis(&dest, &ok_lines, "en-US-JennyNeural", None, Some("+0%'/><x"), |_| {}, noop).await.is_err());
  assert!(run_article_synthesis(&dest, &ok_lines, "en-US-JennyNeural", None, Some("-100%"), |_| {}, noop).await.is_err());
  assert!(run_article_synthesis(&dest, &ok_lines, "en-US-JennyNeural", None, Some("+201%"), |_| {}, noop).await.is_err());
  assert!(run_article_synthesis(&dest, &[], "en-US-JennyNeural", None, None, |_| {}, noop).await.is_err());
  assert!(run_article_synthesis(&dest, &["   ".into()], "en-US-JennyNeural", None, None, |_| {}, noop).await.is_err());
  assert!(!dest.exists());
}

#[tokio::test]
async fn alternates_per_line_voices_and_rejects_invalid_voice_entries() {
  let tmp_dir = std::env::temp_dir().join(format!("lc-tts-ab-{}", tts::hex_id()));
  fs::create_dir_all(&tmp_dir).unwrap();
  let dest = tmp_dir.join("660e8400-e29b-41d4-a716-446655440000.mp3");
  // Empty middle line tests index alignment BEFORE filtering, and 4th line falls back to default voice.
  let lines = vec!["Line A.".into(), "   ".into(), "Line B.".into(), "Line fallback.".into()];
  let voices = vec!["en-US-JennyNeural".into(), "en-US-JennyNeural".into(), "en-US-GuyNeural".into()];
  let mut seen = Vec::new();
  run_article_synthesis(&dest, &lines, "en-US-JennyNeural", Some(&voices), None, |_| {}, |chunk, v, _| {
    seen.push((chunk, v));
    async move { Ok(ChunkSynth { mp3: make_mpeg2_24khz_mp3(5), words: vec![] }) }
  }).await.unwrap();
  assert_eq!(seen, vec![
    ("Line A.".into(), "en-US-JennyNeural".into()),
    ("Line B.".into(), "en-US-GuyNeural".into()),
    ("Line fallback.".into(), "en-US-JennyNeural".into()),
  ]);

  // Invalid voice entry (even on an empty line or later index) must be rejected before synthesis runs.
  let bad_voices = vec!["en-US-JennyNeural".into(), "bad'/><voice".into()];
  let noop = |_c: String, _v: String, _r: String| async { Err("should not run".to_string()) };
  assert_eq!(
    run_article_synthesis(&dest, &["One".into(), "Two".into()], "en-US-JennyNeural", Some(&bad_voices), None, |_| {}, noop).await.unwrap_err(),
    "invalid voice"
  );
  assert_eq!(
    run_article_synthesis(&dest, &["One".into()], "en-US-JennyNeural", Some(&["".into()]), None, |_| {}, noop).await.unwrap_err(),
    "invalid voice"
  );
  let _ = fs::remove_dir_all(&tmp_dir);
}
