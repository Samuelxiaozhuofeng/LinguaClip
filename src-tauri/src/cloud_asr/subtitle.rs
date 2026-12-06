// 云端转录结果的字幕组装、时间格式转换与逐词标点对齐修复。
use crate::import::Word;
use crate::word_order::in_order;

use super::provider::Resp;

pub(super) fn secs_to_ms(s: f64) -> u64 {
  (s.max(0.0) * 1000.0).round() as u64
}

pub(super) fn srt_time(ms: u64) -> String {
  format!("{:02}:{:02}:{:02},{:03}", ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000)
}

// Stitches pieces (with CJK seam mending), formats the .srt text, restores word punctuation,
// and orders word timestamps.
pub(super) fn assemble_srt_and_words(resps: &[Resp], offsets: &[u64]) -> Result<(String, Vec<Word>), String> {
  // Lines a cut split in two (Chinese / Japanese) come back as one.
  let lines = crate::cloud_pieces::lines(resps, offsets);
  if lines.is_empty() {
    return Err("cloud:empty".into());
  }
  let srt: String = lines
    .iter()
    .enumerate()
    .map(|(n, l)| format!("{}\n{} --> {}\n{}\n\n", n + 1, srt_time(l.start), srt_time(l.end), l.text))
    .collect();
  let words: Vec<Word> = in_order(resps.iter().zip(offsets).flat_map(|(r, &off)| punctuate(r, off)).collect());
  Ok((srt, words))
}

// Groq's word list carries no punctuation, and for Chinese / Japanese one entry
// may be a single character. Walk the (punctuated) segment text alongside it:
// each word takes its exact spelling from the text plus the punctuation around
// it, and an entry not preceded by a space in the text continues the previous
// word — the same rule the local engine uses for whisper's sub-word tokens —
// except in Chinese / Japanese, where every entry is a word.
// Segments are joined with a space, so a word never runs across two of them.
pub(super) fn punctuate(resp: &Resp, offset_ms: u64) -> Vec<Word> {
  let text: Vec<char> = resp
    .segments
    .iter()
    .map(|s| s.text.trim())
    .collect::<Vec<_>>()
    .join(" ")
    .chars()
    .collect();
  let letters: Vec<(char, usize)> = text
    .iter()
    .enumerate()
    .filter(|(_, c)| c.is_alphanumeric())
    .flat_map(|(i, c)| c.to_lowercase().map(move |l| (l, i)))
    .collect();

  let mut out: Vec<Word> = Vec::new();
  let mut li = 0usize; // next unused entry in `letters`
  let mut end = 0usize; // text consumed so far
  for raw in &resp.words {
    let want: Vec<char> = raw.word.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect();
    if want.is_empty() {
      continue;
    }
    let from = (offset_ms + secs_to_ms(raw.start)) as u32;
    let to = (offset_ms + secs_to_ms(raw.end).max(secs_to_ms(raw.start))) as u32;
    // Look a little ahead: Groq occasionally drops or splits a word differently.
    let found = (li..letters.len().min(li + 40))
      .find(|&s| s + want.len() <= letters.len() && (0..want.len()).all(|k| letters[s + k].0 == want[k]));
    let Some(s) = found else {
      out.push(Word { w: raw.word.trim().to_string(), from, to });
      continue;
    };
    let mut a = letters[s].1;
    let mut b = letters[s + want.len() - 1].1 + 1;
    while a > end && !text[a - 1].is_whitespace() && !text[a - 1].is_alphanumeric() {
      a -= 1; // opening punctuation: ¿ ¡ " (
    }
    while b < text.len() && !text[b].is_whitespace() && !text[b].is_alphanumeric() {
      b += 1; // closing punctuation: , . ? ! "
    }
    // Chinese / Japanese have no spaces, yet each entry stays its own word, timed.
    let joins = a > 0 && a == end && !text[a - 1].is_whitespace() && !out.is_empty() && !crate::import::is_cjk(text[letters[s].1]);
    let piece: String = text[a.max(end)..b].iter().collect();
    if joins {
      let last = out.last_mut().expect("checked non-empty");
      last.w.push_str(&piece);
      last.to = to;
    } else {
      out.push(Word { w: piece.trim().to_string(), from, to });
    }
    li = s + want.len();
    end = b;
  }
  out
}
