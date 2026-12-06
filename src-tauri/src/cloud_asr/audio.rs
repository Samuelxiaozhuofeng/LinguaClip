// WAV 解析、静音对齐切段与单段音频打包压缩（供云端分段上传与复读段重转复用）。
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

pub(crate) const RATE: u64 = 16_000; // samples per second, mono 16-bit (extract_wav)

// A cut moves at most this far to land in a pause instead of mid-word.
pub(super) const SLACK_SECS: u64 = 3;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CutPiece {
  pub(crate) index: usize,
  pub(crate) from_sample: u64,
  pub(crate) to_sample: u64,
  pub(crate) offset_ms: u64,
}

// Computes silence-aligned cut points for a 16kHz mono PCM WAV so Android's
// native MediaCodec can encode each piece to 32kbps AAC before cloud upload.
pub(crate) fn plan_cuts(wav: &Path, piece_secs: u64) -> Result<Vec<CutPiece>, String> {
  let piece_secs = piece_secs.clamp(60, 60 * 60);
  let (data_at, samples) = wav_data(wav).map_err(|e| format!("extract:{e}"))?;
  let mut file = std::fs::File::open(wav).map_err(|e| format!("extract:{e}"))?;
  let cuts = cut_points(samples, piece_secs * RATE, SLACK_SECS * RATE, |from, len| {
    read_samples(&mut file, data_at, from, len).unwrap_or_default()
  });
  Ok(
    cuts
      .windows(2)
      .enumerate()
      .map(|(index, w)| CutPiece {
        index,
        from_sample: w[0],
        to_sample: w[1],
        offset_ms: w[0] * 1000 / RATE,
      })
      .collect(),
  )
}

// Byte offset and sample count of the PCM data. afconvert writes extra chunks
// (FLLR padding) before `data`, so walk the chunk list instead of assuming 44.
pub(crate) fn wav_data(path: &Path) -> std::io::Result<(u64, u64)> {
  let mut f = std::fs::File::open(path)?;
  let mut head = [0u8; 12];
  f.read_exact(&mut head)?;
  if &head[0..4] != b"RIFF" || &head[8..12] != b"WAVE" {
    return Err(std::io::Error::other("not a wav file"));
  }
  let mut pos = 12u64;
  loop {
    let mut ch = [0u8; 8];
    f.read_exact(&mut ch)?;
    let len = u32::from_le_bytes([ch[4], ch[5], ch[6], ch[7]]) as u64;
    if &ch[0..4] == b"data" {
      return Ok((pos + 8, len / 2));
    }
    pos += 8 + len + (len & 1);
    f.seek(SeekFrom::Start(pos))?;
  }
}

pub(super) fn read_samples(f: &mut std::fs::File, data_at: u64, from: u64, len: u64) -> std::io::Result<Vec<i16>> {
  f.seek(SeekFrom::Start(data_at + from * 2))?;
  let mut bytes = Vec::new();
  f.take(len * 2).read_to_end(&mut bytes)?;
  Ok(bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect())
}

// Sample positions [0, c1, c2, …, total]. Each cut starts at a multiple of
// `piece` and moves (by at most `slack`) to the quietest 50ms around it; a
// sliver left at the end joins the piece before it.
pub(super) fn cut_points(total: u64, piece: u64, slack: u64, mut read: impl FnMut(u64, u64) -> Vec<i16>) -> Vec<u64> {
  let mut cuts = vec![0];
  let mut at = piece;
  while at + slack < total {
    let from = at - slack;
    let window = read(from, slack * 2);
    let cut = from + quietest(&window).unwrap_or(slack);
    cuts.push(cut);
    at = cut + piece;
  }
  // A tail under 2s would be a lone upload that Whisper tends to fill with made-up words.
  if cuts.len() > 1 && total - cuts[cuts.len() - 1] < 2 * RATE {
    cuts.pop();
  }
  cuts.push(total);
  cuts
}

// Middle of the lowest-energy 50ms frame, as a sample offset into `samples`.
// On a tie (e.g. all music) the frame nearest the middle wins, so the cut stays put.
fn quietest(samples: &[i16]) -> Option<u64> {
  const FRAME: usize = (RATE / 20) as usize;
  let frames = samples.len() / FRAME;
  (0..frames)
    .min_by_key(|&i| {
      let energy: i64 = samples[i * FRAME..(i + 1) * FRAME].iter().map(|&s| (s as i64).abs()).sum();
      (energy, (2 * i).abs_diff(frames))
    })
    .map(|i| (i * FRAME + FRAME / 2) as u64)
}

// One piece as the bytes to upload, plus its file name and type.
pub(super) fn piece_audio(
  f: &mut std::fs::File,
  data_at: u64,
  from: u64,
  to: u64,
  stem: &Path,
  i: usize,
) -> Result<(Vec<u8>, &'static str, &'static str), String> {
  let bytes = (to - from) * 2;
  let mut wav = Vec::with_capacity(44 + bytes as usize);
  wav.extend_from_slice(b"RIFF");
  wav.extend_from_slice(&((36 + bytes) as u32).to_le_bytes());
  wav.extend_from_slice(b"WAVEfmt ");
  wav.extend_from_slice(&16u32.to_le_bytes());
  wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
  wav.extend_from_slice(&1u16.to_le_bytes()); // mono
  wav.extend_from_slice(&(RATE as u32).to_le_bytes());
  wav.extend_from_slice(&((RATE * 2) as u32).to_le_bytes());
  wav.extend_from_slice(&2u16.to_le_bytes());
  wav.extend_from_slice(&16u16.to_le_bytes());
  wav.extend_from_slice(b"data");
  wav.extend_from_slice(&(bytes as u32).to_le_bytes());
  f.seek(SeekFrom::Start(data_at + from * 2)).map_err(|e| format!("extract:{e}"))?;
  f.take(bytes).read_to_end(&mut wav).map_err(|e| format!("extract:{e}"))?;
  compress(wav, stem, i)
}

#[cfg(target_os = "macos")]
fn compress(wav: Vec<u8>, stem: &Path, i: usize) -> Result<(Vec<u8>, &'static str, &'static str), String> {
  let tmp_wav = stem.with_extension(format!("part{i}.wav"));
  let tmp_m4a = stem.with_extension(format!("part{i}.m4a"));
  let result = (|| {
    std::fs::write(&tmp_wav, &wav).map_err(|e| e.to_string())?;
    let out = crate::paths::command("/usr/bin/afconvert")
      .args(["-f", "m4af", "-d", "aac", "-b", "32000"])
      .arg(&tmp_wav)
      .arg(&tmp_m4a)
      .output()
      .map_err(|e| e.to_string())?;
    if !out.status.success() {
      return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    std::fs::read(&tmp_m4a).map_err(|e| e.to_string())
  })();
  let _ = std::fs::remove_file(&tmp_wav);
  let _ = std::fs::remove_file(&tmp_m4a);
  result.map(|b| (b, "audio.m4a", "audio/mp4")).map_err(|e| format!("extract:{e}"))
}

#[cfg(not(target_os = "macos"))]
fn compress(wav: Vec<u8>, _stem: &Path, _i: usize) -> Result<(Vec<u8>, &'static str, &'static str), String> {
  Ok((wav, "audio.wav", "audio/wav"))
}
