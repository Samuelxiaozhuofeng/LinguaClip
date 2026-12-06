// Whisper JSON token parsing, UTF-8 split-byte repair, DTW word timings, and CJK detection.

use std::path::Path;

// One spoken word with its own start/end, merged back together from whisper's
// sub-word tokens. This is what lets the front end re-cut long lines by meaning.
#[derive(Clone, serde::Serialize)]
pub(crate) struct Word {
  pub(crate) w: String,
  pub(crate) from: u32,
  pub(crate) to: u32,
}

// whisper emits sub-word tokens (" mer" + "cado"); a token that does not start
// with a space continues the word before it. Punctuation rides along with its word.
// `clock` is what the run's log said (None = unknown): when the DTW times hold
// (dtw.rs), words take them and the lines come back too, rebuilt on them; else
// the old estimate below and no lines (whisper's .srt stays).
pub(crate) fn read_words(json_path: &Path, clock: Option<&crate::dtw::Clock>) -> Result<(Vec<Word>, Option<Vec<crate::repeat_fix::Cue>>), String> {
  let raw = std::fs::read(json_path).map_err(|e| format!("transcribe:{e}"))?;
  let doc: serde_json::Value =
    serde_json::from_str(&stray_bytes_as_chars(&raw)).map_err(|e| format!("transcribe:{e}"))?;
  let segments = doc
    .get("transcription")
    .and_then(|v| v.as_array())
    .ok_or_else(|| "transcribe:no transcription in json".to_string())?;

  let starts = clock.and_then(|c| crate::dtw::token_starts(segments, c));
  let audio_end = clock.and_then(|c| c.audio_ms).map_or(u32::MAX, |e| e as u32);
  let mut lines: Vec<crate::dtw::Line> = Vec::new();
  let mut words: Vec<Word> = Vec::new();
  for (si, seg) in segments.iter().enumerate() {
    let dtw = starts.as_ref().map(|s| (&s[si], s[si + 1..].iter().find_map(|t| t.first().copied()).unwrap_or(audio_end)));
    let mut k = 0;
    let mut line_open = false;
    // Chinese / Japanese: the token before ended a sentence (。？！?!, or was
    // the space whisper puts between two), so this one starts a line.
    let mut sentence_ended = false;
    // Bytes of a character whisper split across tokens, waiting for the rest,
    // and the start time of the token they came in.
    let mut pending: (Vec<u8>, u32) = (Vec::new(), 0);
    // A segment's or newly opened line's first word never joins the last one before it.
    let mut first_word_at = words.len();
    let Some(tokens) = seg.get("tokens").and_then(|v| v.as_array()) else {
      return Err("transcribe:segment without tokens".into());
    };
    // Without usable DTW times: with VAD on, whisper maps the SEGMENT times back onto the original audio
    // but leaves the token times on the silence-stripped clock, so they drift
    // further behind the longer the video runs. The segment's own start and end
    // are the two points we know on both clocks: stretch the tokens onto them.
    let seg_from = seg.pointer("/offsets/from").and_then(|v| v.as_i64());
    let seg_to = seg.pointer("/offsets/to").and_then(|v| v.as_i64());
    let speech: Vec<&serde_json::Value> = tokens
      .iter()
      .filter(|t| {
        t.get("text")
          .and_then(|v| v.as_str())
          .is_some_and(|s| !s.starts_with("[_") && !s.trim().is_empty())
      })
      .collect();
    let span = match (seg_from, seg_to, speech.first(), speech.last()) {
      (Some(sf), Some(st), Some(first), Some(last)) => {
        let tf = first.pointer("/offsets/from").and_then(|v| v.as_i64());
        let tl = last.pointer("/offsets/to").and_then(|v| v.as_i64());
        match (tf, tl) {
          (Some(tf), Some(tl)) if tl > tf && st > sf => Some((tf, tl, sf, st)),
          _ => None,
        }
      }
      _ => None,
    };
    let to_audio = |t: i64| -> i64 {
      match span {
        Some((tf, tl, sf, st)) => sf + (t - tf) * (st - sf) / (tl - tf),
        None => t,
      }
    };
    for tok in tokens {
      let Some(text) = tok.get("text").and_then(|v| v.as_str()) else {
        return Err("transcribe:token without text".into());
      };
      if text.starts_with("[_") {
        continue; // whisper's own markers, not speech
      }
      let (mut from, to) = if let Some((times, next_seg)) = dtw {
        let f = times[k];
        // Punctuation shares the start of the token before it; the word ends at
        // the next real one (dtw::cues holds it inside its line afterwards).
        let next = times[k + 1..].iter().copied().find(|&n| n > f);
        k += 1;
        // A gap this long starts a new line: no word stretches across it.
        let after_gap = lines.last().is_none_or(|l| f - l.last > crate::dtw::GAP_MS);
        let rest = text.trim_start();
        let in_cjk = line_open && lines.last().is_some_and(|l| l.text.chars().any(is_cjk));
        let new_sentence = in_cjk && !rest.is_empty() && (sentence_ended || (text.starts_with(' ') && rest.starts_with(is_cjk)));
        if !line_open || after_gap || new_sentence {
          lines.push(crate::dtw::Line { from: f, last: f, text: String::new(), after_gap, words: words.len() });
          first_word_at = words.len();
          line_open = true;
        }
        if !rest.is_empty() {
          sentence_ended = rest.trim_end().ends_with(['。', '？', '！', '?', '!']);
        } else if text.contains(' ') {
          sentence_ended = true;
        }
        lines.last_mut().expect("just pushed").last = f;
        let to = match next {
          Some(n) if n - f <= crate::dtw::GAP_MS => n,
          n => (f + crate::dtw::TAIL_MS).min(n.unwrap_or(next_seg)).min(audio_end),
        };
        (f, to.max(f))
      } else {
        // A word placed at a guessed time is worse than no word timings at all:
        // the front end would re-cut the lines around it and the audio would no
        // longer match what is written. Refuse instead, and keep whisper's lines.
        let (Some(raw_from), Some(raw_to)) = (
          tok.pointer("/offsets/from").and_then(|v| v.as_i64()),
          tok.pointer("/offsets/to").and_then(|v| v.as_i64()),
        ) else {
          return Err("transcribe:token without offsets".into());
        };
        (to_audio(raw_from).max(0) as u32, to_audio(raw_to).max(0) as u32)
      };
      if pending.0.is_empty() {
        pending.1 = from;
      } else {
        from = pending.1;
      }
      let text = take_complete_chars(&mut pending.0, text);
      if dtw.is_some() {
        lines.last_mut().expect("opened above").text.push_str(&text);
      }
      let trimmed = text.trim();
      if trimmed.is_empty() {
        continue;
      }
      // Chinese and Japanese put no spaces between words, so every token there
      // is a word of its own: one per character or kana run, each with its time.
      if text.starts_with(' ') || words.len() == first_word_at || trimmed.starts_with(is_cjk) {
        words.push(Word { w: trimmed.to_string(), from, to });
      } else {
        let last = words.last_mut().expect("checked non-empty");
        last.w.push_str(trimmed);
        last.to = to;
      }
    }
  }

  let cues = starts.map(|_| crate::dtw::cues(lines, audio_end, &mut words));
  // Times have to run forward (the front end relies on it); a stray backwards
  // jump loses only the few words around it, not the whole list.
  Ok((crate::word_order::in_order(words), cues))
}

// Words of a local run; when they are on DTW times, whisper's .srt is
// rewritten on the same times. None = no words (the .srt stays as it was).
pub(crate) fn local_words(json: &Path, clock: Option<&crate::dtw::Clock>, srt: &Path) -> Option<Vec<Word>> {
  let (words, lines) = read_words(json, clock).ok()?;
  if let Some(lines) = lines.filter(|l| !l.is_empty()) {
    if let Err(e) = std::fs::write(srt, crate::repeat_fix::write_srt(&lines)) {
      log::error!("rewrite srt on dtw times: {e}");
    }
  }
  Some(words)
}

// Han, kana and the long-vowel mark: scripts written without spaces between words.
pub(crate) fn is_cjk(c: char) -> bool {
  matches!(c, '\u{3005}' | '\u{3040}'..='\u{30FF}' | '\u{31F0}'..='\u{31FF}' | '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}' | '\u{FF66}'..='\u{FF9F}')
}

// whisper cuts tokens on bytes, so one Japanese character can arrive as two
// tokens, each holding half of it: not UTF-8, and the whole json would be
// refused. Each stray byte becomes a private-use character (U+F780 + low 7
// bits) that take_complete_chars turns back into the byte.
fn stray_bytes_as_chars(raw: &[u8]) -> String {
  let mut out = String::with_capacity(raw.len());
  let mut rest = raw;
  loop {
    match std::str::from_utf8(rest) {
      Ok(s) => {
        out.push_str(s);
        return out;
      }
      Err(e) => {
        let (good, bad) = rest.split_at(e.valid_up_to());
        out.push_str(std::str::from_utf8(good).expect("checked valid"));
        let n = e.error_len().unwrap_or(bad.len());
        out.extend(bad[..n].iter().map(|&b| char::from_u32(0xF700 + b as u32).expect("in range")));
        rest = &bad[n..];
      }
    }
  }
}

// Appends a token's bytes to what an earlier token left unfinished and returns
// the whole characters; an unfinished tail waits in `pending` for the next token.
fn take_complete_chars(pending: &mut Vec<u8>, text: &str) -> String {
  for c in text.chars() {
    match c as u32 {
      b @ 0xF780..=0xF7FF => pending.push((b - 0xF700) as u8),
      _ => pending.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes()),
    }
  }
  let mut out = String::new();
  let mut rest = std::mem::take(pending);
  loop {
    match std::str::from_utf8(&rest) {
      Ok(s) => {
        out.push_str(s);
        return out;
      }
      Err(e) => {
        out.push_str(std::str::from_utf8(&rest[..e.valid_up_to()]).expect("checked valid"));
        match e.error_len() {
          // Cut off at the end: the rest of the character is in the next token.
          None => {
            *pending = rest[e.valid_up_to()..].to_vec();
            return out;
          }
          // Not part of any character: drop it.
          Some(n) => rest.drain(..e.valid_up_to() + n),
        };
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  // LC_JSON=/path/whisper.json cargo test … -- --ignored reads_sample_words --nocapture
  #[test]
  #[ignore]
  fn reads_sample_words() {
    let words = read_words(Path::new(&std::env::var("LC_JSON").expect("LC_JSON")), None).unwrap().0;
    eprintln!("words: {}", words.len());
    eprintln!("{}", serde_json::to_string(&words).unwrap());
  }

  // With VAD on, whisper reports segment times on the original audio clock but
  // leaves token times on the silence-stripped one. Unmapped, the gap grows all
  // through a video (measured: 2.8s adrift by the one-minute mark), and every
  // re-cut line would then play the wrong stretch of audio.
  #[test]
  fn maps_token_times_back_onto_the_original_audio_clock() {
    let json = serde_json::json!({
      "transcription": [{
        "offsets": { "from": 10000, "to": 14000 },
        "tokens": [
          { "text": " uno",  "offsets": { "from": 7000, "to": 8000 } },
          { "text": " dos",  "offsets": { "from": 8000, "to": 9000 } },
          { "text": " tres", "offsets": { "from": 9000, "to": 11000 } }
        ]
      }]
    });
    let dir = std::env::temp_dir().join(format!("vadmap-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, serde_json::to_string(&json).unwrap()).unwrap();

    let words = read_words(&path, None).unwrap().0;
    std::fs::remove_dir_all(&dir).ok();

    // Tokens span 7000..11000 and the segment really runs 10000..14000, so the
    // whole run shifts forward and the ends land on the segment's own edges.
    assert_eq!(words[0].from, 10000, "first word starts where the segment does");
    assert_eq!(words[2].to, 14000, "last word ends where the segment does");
    assert_eq!(words[1].from, 11000);
  }

  // Times must come out in order: a 1ms overlap is nudged, a stray word far
  // ahead is dropped alone; the rest of the list survives (word_order::in_order).
  #[test]
  fn word_times_that_run_backwards_are_put_in_order() {
    let seg = |w: &str, f: i64| serde_json::json!({ "offsets": { "from": f, "to": f + 500 },
      "tokens": [{ "text": format!(" {w}"), "offsets": { "from": f, "to": f + 500 } }] });
    let json = serde_json::json!({
      "transcription": [seg("a", 1000), seg("b", 3000), seg("c", 2999), seg("d", 9000), seg("e", 5000)]
    });
    let dir = std::env::temp_dir().join(format!("order-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, serde_json::to_string(&json).unwrap()).unwrap();
    let out = read_words(&path, None).unwrap().0;
    std::fs::remove_dir_all(&dir).ok();
    let got: Vec<(&str, u32)> = out.iter().map(|w| (w.w.as_str(), w.from)).collect();
    assert_eq!(got, [("a", 1000), ("b", 3000), ("c", 3000), ("e", 5000)]);
  }

  // whisper splits rare words across tokens and hands punctuation its own
  // token; a line we hand the model has to read as whole words again.
  #[test]
  fn merges_sub_word_tokens_back_into_words() {
    let json = serde_json::json!({
      "transcription": [{
        "tokens": [
          { "text": "[_BEG_]", "offsets": { "from": 0, "to": 0 } },
          { "text": " mer",    "offsets": { "from": 100, "to": 200 } },
          { "text": "cado",    "offsets": { "from": 200, "to": 400 } },
          { "text": ",",       "offsets": { "from": 400, "to": 430 } },
          { "text": " está",   "offsets": { "from": 500, "to": 700 } }
        ]
      }]
    });
    let dir = std::env::temp_dir().join(format!("words-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, serde_json::to_string(&json).unwrap()).unwrap();

    let words = read_words(&path, None).unwrap().0;
    std::fs::remove_dir_all(&dir).ok();

    assert_eq!(words.len(), 2);
    assert_eq!(words[0].w, "mercado,");
    assert_eq!(words[0].from, 100);
    assert_eq!(words[0].to, 430, "punctuation extends the word it belongs to");
    assert_eq!(words[1].w, "está");
    assert_eq!(words[1].from, 500);
  }

  // whisper cut 予 (e4 ba 88) into two tokens: raw bytes, not UTF-8. The json
  // must still read, the halves join into one character, and Japanese comes
  // out one word per token, punctuation riding on the word before it.
  #[test]
  fn japanese_tokens_with_split_characters() {
    let tok = |text: &[u8], from: u32, to: u32| {
      [&br#"{"text":""#[..], text, format!(r#"","offsets":{{"from":{from},"to":{to}}}}}"#).as_bytes()].concat()
    };
    let toks: Vec<Vec<u8>> = vec![
      tok(b"[_BEG_]", 0, 0),
      tok(b"\xe4\xba", 100, 200),
      tok(b"\x88", 200, 300),
      tok("告".as_bytes(), 300, 400),
      tok("だよ".as_bytes(), 400, 500),
      tok("。".as_bytes(), 500, 550),
      tok(b" OK", 600, 700),
      tok(b"\xff", 700, 720),
    ];
    let next = [tok("「".as_bytes(), 800, 850), tok(b"30", 850, 900), tok("分".as_bytes(), 900, 1000)];
    let raw = [
      &br#"{"transcription":[{"tokens":["#[..], &toks.join(&b","[..]),
      br#"]},{"tokens":["#, &next.join(&b","[..]), br#"]}]}"#,
    ].concat();
    let dir = std::env::temp_dir().join(format!("ja-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, &raw).unwrap();
    let words = read_words(&path, None).unwrap().0;
    std::fs::remove_dir_all(&dir).ok();
    let got: Vec<(&str, u32, u32)> = words.iter().map(|w| (w.w.as_str(), w.from, w.to)).collect();
    // The stray 0xff belongs to no character and is dropped.
    // The next segment opens with a bracket and a number: they start a word of
    // their own, not the tail of "OK".
    assert_eq!(got, [("予", 100, 300), ("告", 300, 400), ("だよ。", 400, 550), ("OK", 600, 700), ("「30", 800, 900), ("分", 900, 1000)]);
  }

  // Within a single whisper segment, DTW sentence splitting opens a new line
  // after 。; if that new line starts with digits or 「 (non-CJK, no leading
  // space), its first token must start a new word instead of gluing onto the
  // last word of the previous line.
  #[test]
  fn mid_segment_new_line_does_not_glue_first_word_to_previous_line() {
    let tok = |text: &str, cs: i64| serde_json::json!({
      "text": text,
      "offsets": { "from": cs * 10, "to": cs * 10 + 200 },
      "t_dtw": cs,
    });
    let json = serde_json::json!({
      "transcription": [{
        "offsets": { "from": 1000, "to": 7000 },
        "tokens": [
          tok("今日", 100),
          tok("です。", 140),
          tok("30", 200),
          tok("分", 230),
          tok("かかり", 260),
          tok("ます。", 300),
          tok("「", 400),
          tok("100", 420),
          tok("円", 450),
          tok("です」", 480)
        ]
      }]
    });
    let dir = std::env::temp_dir().join(format!("words-newline-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.json");
    std::fs::write(&path, serde_json::to_string(&json).unwrap()).unwrap();
    let clock = crate::dtw::Clock { vad: None, audio_ms: Some(10_000) };
    let (words, cues) = read_words(&path, Some(&clock)).unwrap();
    std::fs::remove_dir_all(&dir).ok();

    let cues = cues.expect("dtw usable");
    let cue_texts: Vec<&str> = cues.iter().map(|c| c.text.as_str()).collect();
    assert_eq!(cue_texts, ["今日です。", "30分かかります。", "「100円です」"]);

    let word_texts: Vec<&str> = words.iter().map(|w| w.w.as_str()).collect();
    assert_eq!(
      word_texts,
      ["今日", "です。", "30", "分", "かかり", "ます。", "「100", "円", "です」"],
      "digits and 「 opening a new line inside a segment must not glue onto the previous line's word"
    );
    let w_30 = words.iter().find(|w| w.w == "30").expect("word 30");
    assert!(w_30.from as u64 >= cues[1].from && w_30.to as u64 <= cues[1].to);
    let w_quote = words.iter().find(|w| w.w == "「100").expect("word 「100");
    assert!(w_quote.from as u64 >= cues[2].from && w_quote.to as u64 <= cues[2].to);
  }
}
