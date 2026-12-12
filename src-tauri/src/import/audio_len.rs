// Checks an extracted WAV covers the whole sound track: afconvert can stop
// early on some yt-dlp mp4s yet exit 0 (a 17:38 episode came out 11.7 s long).
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

// The sound track's playing length in seconds: its mdhd length, cut down to
// what its edit list plays (a trimmed clip keeps the whole media and plays a
// part). None when there is nothing safe to check against: not mp4/mov,
// fragmented, more than one sound track (which one gets read is the
// extractor's call), or an edit list we do not follow.
pub(super) fn audio_secs(video: &Path) -> Option<f64> {
  let mut f = std::fs::File::open(video).ok()?;
  let end = f.seek(SeekFrom::End(0)).ok()?;
  let (at, len) = find_box(&mut f, 0, end, b"moov")?;
  if len > 64 << 20 {
    return None;
  }
  f.seek(SeekFrom::Start(at)).ok()?;
  let mut moov = vec![0u8; len as usize];
  f.read_exact(&mut moov).ok()?;
  let movie_scale = child(&moov, b"mvhd").and_then(mvhd_scale);
  let mut sound = boxes(&moov)
    .filter(|(t, _)| t[..] == *b"trak")
    .map(|(_, trak)| trak)
    .filter(|trak| {
      child(trak, b"mdia")
        .and_then(|m| child(m, b"hdlr"))
        .is_some_and(|h| h.get(8..12) == Some(&b"soun"[..]))
    });
  let trak = sound.next()?;
  if sound.next().is_some() {
    return None;
  }
  let media = mdhd_secs(child(child(trak, b"mdia")?, b"mdhd")?)?;
  match child(trak, b"edts").and_then(|e| child(e, b"elst")) {
    None => Some(media),
    Some(elst) => Some(media.min(edited_secs(elst, movie_scale?)?)),
  }
}

fn child<'a>(buf: &'a [u8], want: &[u8; 4]) -> Option<&'a [u8]> {
  boxes(buf).find(|(t, _)| t == want).map(|(_, b)| b)
}

fn mvhd_scale(b: &[u8]) -> Option<u32> {
  let scale = match *b.first()? {
    0 => be32(b.get(12..16)?),
    1 => be32(b.get(20..24)?),
    _ => return None,
  };
  (scale != 0).then_some(scale)
}

// Seconds of media the edit list plays: segments with media_time -1 are empty
// gaps. Any rate other than 1.0 (or an empty total) and we do not guess.
fn edited_secs(b: &[u8], movie_scale: u32) -> Option<f64> {
  let v1 = *b.first()? == 1;
  let count = be32(b.get(4..8)?) as usize;
  let size = if v1 { 20 } else { 12 };
  let mut total = 0u64;
  for i in 0..count {
    let e = b.get(8 + i * size..8 + (i + 1) * size)?;
    let (seg, media, rate) = if v1 {
      (u64::from_be_bytes(e[0..8].try_into().ok()?), i64::from_be_bytes(e[8..16].try_into().ok()?), &e[16..20])
    } else {
      (be32(&e[0..4]) as u64, i32::from_be_bytes(e[4..8].try_into().ok()?) as i64, &e[8..12])
    };
    if media == -1 {
      continue;
    }
    if rate != [0, 1, 0, 0] {
      return None;
    }
    total = total.checked_add(seg)?;
  }
  (total > 0).then(|| total as f64 / movie_scale as f64)
}

// Ok when the wav is about as long as the audio track (or the track's length
// is unknown); Err names both lengths when it fell short.
pub(super) fn check_complete(video: &Path, wav: &Path) -> Result<(), String> {
  let Some(want) = audio_secs(video) else { return Ok(()) };
  let (_, samples) = crate::cloud_asr::wav_data(wav).map_err(|e| format!("extract:{e}"))?;
  let got = samples as f64 / crate::cloud_asr::RATE as f64;
  // Encoder priming and rounding cost a fraction of a second; a real cut is far more.
  if want - got > (want * 0.02).max(2.0) {
    return Err(format!("extract:audio cut short ({got:.1}s of {want:.1}s)"));
  }
  Ok(())
}

// Payload offset and length of the first top-level box of type `want` in [from, end).
fn find_box(f: &mut std::fs::File, from: u64, end: u64, want: &[u8; 4]) -> Option<(u64, u64)> {
  let mut pos = from;
  for _ in 0..1000 {
    if pos + 8 > end {
      return None;
    }
    f.seek(SeekFrom::Start(pos)).ok()?;
    let mut h = [0u8; 16];
    f.read_exact(&mut h[..8]).ok()?;
    let mut size = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
    let mut head = 8;
    if size == 1 {
      f.read_exact(&mut h[8..]).ok()?;
      size = u64::from_be_bytes(h[8..16].try_into().ok()?);
      head = 16;
    } else if size == 0 {
      size = end - pos;
    }
    if size < head || pos.checked_add(size)? > end {
      return None;
    }
    if &h[4..8] == want {
      return Some((pos + head, size - head));
    }
    pos += size;
  }
  None
}

// Child boxes of an in-memory box payload, as (type, payload).
fn boxes(buf: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
  let mut pos = 0usize;
  std::iter::from_fn(move || {
    let h = buf.get(pos..pos + 8)?;
    let ty: [u8; 4] = h[4..8].try_into().ok()?;
    let mut size = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as usize;
    let mut head = 8;
    if size == 1 {
      size = u64::from_be_bytes(buf.get(pos + 8..pos + 16)?.try_into().ok()?) as usize;
      head = 16;
    } else if size == 0 {
      size = buf.len() - pos;
    }
    if size < head {
      return None;
    }
    let body = buf.get(pos + head..pos.checked_add(size)?)?;
    pos += size;
    Some((ty, body))
  })
}

fn mdhd_secs(b: &[u8]) -> Option<f64> {
  let (scale, dur) = match *b.first()? {
    0 => (be32(b.get(12..16)?), be32(b.get(16..20)?) as u64),
    1 => (be32(b.get(20..24)?), u64::from_be_bytes(b.get(24..32)?.try_into().ok()?)),
    _ => return None,
  };
  // u32/u64::MAX = "unknown"; 0 = fragmented, the length lives in the fragments.
  if scale == 0 || dur == 0 || dur == u32::MAX as u64 || dur == u64::MAX {
    return None;
  }
  Some(dur as f64 / scale as f64)
}

fn be32(b: &[u8]) -> u32 {
  u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}

#[cfg(test)]
#[path = "audio_len_tests.rs"]
mod tests;
