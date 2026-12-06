// 移动端预压缩分片上传与断点续传转录计划（plan_or_load / transcribe_single_piece / finalize_plan）。
use std::path::Path;

use crate::import::Word;

use super::audio::{plan_cuts, wav_data, CutPiece, RATE};
use super::provider::{build_http_client, send_cloud_piece, Resp};
use super::subtitle::assemble_srt_and_words;

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TranscribePlan {
  pub(crate) plan_id: String,
  pub(crate) lang: String,
  pub(crate) piece_secs: u64,
  pub(crate) wav_samples: u64,
  pub(crate) pieces: Vec<CutPiece>,
  #[serde(default)]
  pub(crate) done_indices: Vec<usize>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PieceCache {
  plan_id: String,
  idx: usize,
  offset_ms: u64,
  provider: String,
  resp: Resp,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreparedPiece {
  pub(crate) path: String,
  pub(crate) offset_ms: u64,
}

// Uploads already-compressed audio pieces (e.g. Android MediaCodec 32kbps AAC .m4a),
// stitches CJK seams, restores word punctuation, orders timestamps, and writes .srt.
pub(crate) fn transcribe_prepared_pieces(
  provider_kind: &str,
  api_key: &str,
  base_url: Option<&str>,
  model: Option<&str>,
  lang: &str,
  pieces: &[PreparedPiece],
  stem: &Path,
) -> Result<(String, Vec<Word>), String> {
  if pieces.is_empty() {
    return Err("cloud:empty".into());
  }
  let client = build_http_client(base_url)?;

  let mut resps: Vec<Resp> = Vec::with_capacity(pieces.len());
  let mut offsets: Vec<u64> = Vec::with_capacity(pieces.len());
  for p in pieces {
    crate::import_queue::check()?;
    let resp = send_cloud_piece(&client, provider_kind, api_key, base_url, model, lang, Path::new(&p.path))?;
    resps.push(resp);
    offsets.push(p.offset_ms);
  }
  let (srt, words) = assemble_srt_and_words(&resps, &offsets)?;
  std::fs::write(stem.with_extension("srt"), &srt).map_err(|e| format!("transcribe:{e}"))?;
  Ok((srt, words))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
  if let Some(parent) = path.parent() {
    std::fs::create_dir_all(parent).map_err(|e| format!("transcribe:{e}"))?;
  }
  let mut tmp_os = path.as_os_str().to_os_string();
  tmp_os.push(".tmp");
  let tmp = std::path::PathBuf::from(tmp_os);
  if let Err(e) = std::fs::write(&tmp, bytes) {
    let _ = std::fs::remove_file(&tmp);
    return Err(format!("transcribe:{e}"));
  }
  if let Err(e) = std::fs::rename(&tmp, path) {
    let _ = std::fs::remove_file(&tmp);
    return Err(format!("transcribe:{e}"));
  }
  Ok(())
}

fn compute_plan_id(media_size: u64, media_mtime_secs: u64, wav_samples: u64, piece_secs: u64, lang: &str) -> String {
  let mut h: u64 = 0xcbf29ce484222325;
  let mut mix = |bytes: &[u8]| {
    for &b in bytes {
      h ^= b as u64;
      h = h.wrapping_mul(0x100000001b3);
    }
  };
  mix(&media_size.to_le_bytes());
  mix(&media_mtime_secs.to_le_bytes());
  mix(&wav_samples.to_le_bytes());
  mix(&piece_secs.to_le_bytes());
  mix(lang.as_bytes());
  format!("{h:016x}")
}

fn scan_done_pieces(id: &str, plan_id: &str, count: usize, tmp_dir: &Path) -> Vec<usize> {
  let mut done = Vec::new();
  for idx in 0..count {
    let p = tmp_dir.join(format!("{id}.piece.{idx}.json"));
    if let Ok(raw) = std::fs::read_to_string(&p) {
      if let Ok(cached) = serde_json::from_str::<PieceCache>(&raw) {
        if cached.plan_id == plan_id && cached.idx == idx {
          done.push(idx);
        }
      }
    }
  }
  done
}

fn clear_old_piece_caches(id: &str, tmp_dir: &Path) {
  let prefix = format!("{id}.piece.");
  if let Ok(entries) = std::fs::read_dir(tmp_dir) {
    for entry in entries.flatten() {
      let name = entry.file_name();
      let name = name.to_string_lossy();
      if name.starts_with(&prefix) && name.ends_with(".json") {
        let _ = std::fs::remove_file(entry.path());
      }
    }
  }
}

// Loads a valid resumable transcription plan from `tmp/<id>.plan.json` (preserving already-finished
// piece caches across retries and provider switches) or creates and atomically writes a fresh one.
#[allow(dead_code)]
pub(crate) fn plan_or_load(
  id: &str,
  media_path: &Path,
  wav_path: &Path,
  lang: &str,
  piece_secs: u64,
  tmp_dir: &Path,
) -> Result<TranscribePlan, String> {
  let piece_secs = piece_secs.clamp(60, 60 * 60);
  std::fs::create_dir_all(tmp_dir).map_err(|e| format!("extract:{e}"))?;
  let (_, wav_samples) = wav_data(wav_path).map_err(|e| format!("extract:{e}"))?;
  let plan_path = tmp_dir.join(format!("{id}.plan.json"));

  if let Ok(raw) = std::fs::read_to_string(&plan_path) {
    if let Ok(mut existing) = serde_json::from_str::<TranscribePlan>(&raw) {
      if existing.lang == lang
        && existing.piece_secs == piece_secs
        && existing.wav_samples.abs_diff(wav_samples) <= RATE
        && !existing.pieces.is_empty()
      {
        existing.done_indices = scan_done_pieces(id, &existing.plan_id, existing.pieces.len(), tmp_dir);
        return Ok(existing);
      }
    }
  }

  clear_old_piece_caches(id, tmp_dir);
  let (media_size, media_mtime_secs) = std::fs::metadata(media_path)
    .map(|m| {
      let mt = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
      (m.len(), mt)
    })
    .unwrap_or((0, 0));
  let plan_id = compute_plan_id(media_size, media_mtime_secs, wav_samples, piece_secs, lang);
  let pieces = plan_cuts(wav_path, piece_secs)?;
  let plan = TranscribePlan {
    plan_id,
    lang: lang.to_string(),
    piece_secs,
    wav_samples,
    pieces,
    done_indices: Vec::new(),
  };
  let json = serde_json::to_vec(&plan).map_err(|e| format!("transcribe:{e}"))?;
  atomic_write(&plan_path, &json)?;
  Ok(plan)
}

// Uploads a single compressed piece unless `tmp/<id>.piece.<idx>.json` already holds a cache
// matching `plan_id`. Returns Ok(false) when skipped, Ok(true) when newly transcribed.
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn transcribe_single_piece(
  id: &str,
  plan_id: &str,
  idx: usize,
  piece_path: &Path,
  offset_ms: u64,
  provider_kind: &str,
  api_key: &str,
  base_url: Option<&str>,
  model: Option<&str>,
  lang: &str,
  tmp_dir: &Path,
) -> Result<bool, String> {
  std::fs::create_dir_all(tmp_dir).map_err(|e| format!("extract:{e}"))?;
  let cache_path = tmp_dir.join(format!("{id}.piece.{idx}.json"));
  if let Ok(raw) = std::fs::read_to_string(&cache_path) {
    if let Ok(cached) = serde_json::from_str::<PieceCache>(&raw) {
      if cached.plan_id == plan_id && cached.idx == idx {
        return Ok(false);
      }
    }
  }
  crate::import_queue::check()?;
  let client = build_http_client(base_url)?;
  let resp = send_cloud_piece(&client, provider_kind, api_key, base_url, model, lang, piece_path)?;
  let cache = PieceCache {
    plan_id: plan_id.to_string(),
    idx,
    offset_ms,
    provider: provider_kind.to_string(),
    resp,
  };
  let json = serde_json::to_vec(&cache).map_err(|e| format!("transcribe:{e}"))?;
  atomic_write(&cache_path, &json)?;
  Ok(true)
}

// Stitches all cached pieces for `id`, applies CJK seam mending, punctuation, timestamp ordering,
// and collapse-only repeat_fix cleanup (never re-transcribing), then atomically writes .srt and .words.json.
#[allow(dead_code)]
pub(crate) fn finalize_plan(id: &str, tmp_dir: &Path, own_dir: &Path) -> Result<(String, Vec<Word>), String> {
  let plan_path = tmp_dir.join(format!("{id}.plan.json"));
  let raw_plan = std::fs::read_to_string(&plan_path).map_err(|e| format!("transcribe:missing-plan:{e}"))?;
  let plan: TranscribePlan = serde_json::from_str(&raw_plan).map_err(|e| format!("transcribe:bad-plan:{e}"))?;
  if plan.pieces.is_empty() {
    return Err("cloud:empty".into());
  }

  let mut resps = Vec::with_capacity(plan.pieces.len());
  let mut offsets = Vec::with_capacity(plan.pieces.len());
  for idx in 0..plan.pieces.len() {
    let cache_path = tmp_dir.join(format!("{id}.piece.{idx}.json"));
    let raw = std::fs::read_to_string(&cache_path).map_err(|_| format!("cloud:missing-piece:{idx}"))?;
    let cached: PieceCache = serde_json::from_str(&raw).map_err(|_| format!("cloud:bad-piece:{idx}"))?;
    if cached.plan_id != plan.plan_id {
      return Err(format!("cloud:stale-piece:{idx}"));
    }
    resps.push(cached.resp);
    offsets.push(cached.offset_ms);
  }

  let (initial_srt, words) = assemble_srt_and_words(&resps, &offsets)?;

  // Collapse-only repeat_fix pass: keep a single copy of any Whisper repetition loop without re-transcribing.
  let tmp_srt = tmp_dir.join(format!("{id}.collapse.srt.tmp"));
  std::fs::write(&tmp_srt, &initial_srt).map_err(|e| format!("transcribe:{e}"))?;
  let collapsed_res = crate::repeat_fix::fix(
    &tmp_srt,
    if words.is_empty() { None } else { Some(words) },
    |_| {},
    |_, _| Err("collapse-only".into()),
  );
  let collapsed_words = match collapsed_res {
    Ok(w) => w.unwrap_or_default(),
    Err(e) => {
      let _ = std::fs::remove_file(&tmp_srt);
      return Err(e);
    }
  };
  let final_srt = std::fs::read_to_string(&tmp_srt).map_err(|e| format!("transcribe:{e}"))?;
  let _ = std::fs::remove_file(&tmp_srt);
  if final_srt.trim().is_empty() {
    return Err("cloud:empty".into());
  }

  if crate::import_queue::is_tombstoned(id) {
    return Err(crate::import_queue::CANCELLED.into());
  }
  std::fs::create_dir_all(own_dir).map_err(|e| format!("transcribe:{e}"))?;
  atomic_write(&own_dir.join(format!("{id}.srt")), final_srt.as_bytes())?;
  let words_json = serde_json::to_vec(&collapsed_words).map_err(|e| format!("transcribe:{e}"))?;
  atomic_write(&own_dir.join(format!("{id}.words.json")), &words_json)?;
  Ok((final_srt, collapsed_words))
}
