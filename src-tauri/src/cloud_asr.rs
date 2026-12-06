// Cloud transcription (Settings → Transcription): Groq's hosted Whisper or
// Alibaba Cloud Bailian's Qwen3-ASR. The 16k mono wav import.rs extracted is
// cut into pieces that each fit one upload, at a quiet spot near each cut, sent
// one by one, and stitched back (seams mended in cloud_pieces.rs) into the same .srt file and word list the local
// engine gives. The providers themselves live in groq.rs and bailian.rs.
use std::path::Path;

use crate::import::Word;
use crate::word_order::in_order;

mod audio;
mod plan;
mod provider;
mod subtitle;
#[cfg(test)]
mod tests;

pub(crate) use audio::{plan_cuts, wav_data, CutPiece, RATE};
pub(crate) use plan::{finalize_plan, plan_or_load, transcribe_prepared_pieces, transcribe_single_piece, PreparedPiece, TranscribePlan};
pub(crate) use provider::{form_body, Provider, RawWord, Resp, Seg};

use audio::{cut_points, piece_audio, read_samples, SLACK_SECS};
use provider::build_http_client;
use subtitle::{assemble_srt_and_words, punctuate, secs_to_ms};

pub(crate) fn transcribe(
  on_pct: impl FnMut(u32),
  provider: Provider,
  api_key: &str,
  lang: &str,
  wav: &Path,
  stem: &Path,
) -> Result<Vec<Word>, String> {
  transcribe_in_pieces(on_pct, provider, api_key, lang, wav, stem, provider.piece_secs())
}

pub(crate) fn transcribe_in_pieces(
  mut on_pct: impl FnMut(u32),
  provider: Provider,
  api_key: &str,
  lang: &str,
  wav: &Path,
  stem: &Path,
  piece_secs: u64,
) -> Result<Vec<Word>, String> {
  let (data_at, samples) = wav_data(wav).map_err(|e| format!("extract:{e}"))?;
  let mut file = std::fs::File::open(wav).map_err(|e| format!("extract:{e}"))?;
  let cuts = cut_points(samples, piece_secs * RATE, SLACK_SECS * RATE, |from, len| {
    read_samples(&mut file, data_at, from, len).unwrap_or_default()
  });

  let client = build_http_client(None)?;

  let mut resps: Vec<Resp> = Vec::new();
  let mut offsets: Vec<u64> = Vec::new();
  let pieces: Vec<(u64, u64)> = cuts.windows(2).map(|w| (w[0], w[1])).collect();
  for (i, &(from, to)) in pieces.iter().enumerate() {
    // The card was deleted: send no more pieces (each one costs the user's quota).
    crate::import_queue::check()?;
    let audio = piece_audio(&mut file, data_at, from, to, stem, i)?;
    resps.push(crate::cloud_pieces::until_cancelled(async {
      match provider {
        Provider::Groq => crate::groq::send(&client, api_key, lang, audio).await,
        Provider::Bailian => crate::bailian::send(&client, api_key, lang, audio).await,
      }
    })?);
    offsets.push(from * 1000 / RATE);
    on_pct(((i + 1) * 100 / pieces.len()) as u32);
  }
  let (srt, words) = assemble_srt_and_words(&resps, &offsets)?;
  std::fs::write(stem.with_extension("srt"), srt).map_err(|e| format!("transcribe:{e}"))?;
  Ok(words)
}

// A looping stretch sent once more on its own (repeat_fix.rs): its lines and
// words in video time.
pub(crate) fn transcribe_range(
  provider: Provider,
  api_key: &str,
  lang: &str,
  wav: &Path,
  stem: &Path,
  from_ms: u64,
  to_ms: u64,
) -> Result<(Vec<crate::repeat_fix::Cue>, Vec<Word>), String> {
  crate::import_queue::check()?;
  let (data_at, samples) = wav_data(wav).map_err(|e| format!("extract:{e}"))?;
  let mut file = std::fs::File::open(wav).map_err(|e| format!("extract:{e}"))?;
  let (from, to) = ((from_ms * RATE / 1000).min(samples), (to_ms * RATE / 1000).min(samples));
  let client = build_http_client(None)?;
  let audio = piece_audio(&mut file, data_at, from, to, stem, 0)?;
  let resp = tauri::async_runtime::block_on(async {
    match provider {
      Provider::Groq => crate::groq::send(&client, api_key, lang, audio).await,
      Provider::Bailian => crate::bailian::send(&client, api_key, lang, audio).await,
    }
  })?;
  let offset_ms = from * 1000 / RATE;
  let cues = resp
    .segments
    .iter()
    .filter(|seg| !seg.text.trim().is_empty())
    .map(|seg| crate::repeat_fix::Cue {
      from: offset_ms + secs_to_ms(seg.start),
      to: offset_ms + secs_to_ms(seg.end).max(secs_to_ms(seg.start)),
      text: seg.text.trim().to_string(),
    })
    .collect();
  Ok((cues, in_order(punctuate(&resp, offset_ms))))
}
