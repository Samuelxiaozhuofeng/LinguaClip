// Term and meta lookup queries (rows, tags, freq / pitch / ipa) for local Yomitan dictionaries (docs/yomitan.md).
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::value::RawValue;

use crate::dicts::{check_id, db_path};

pub const FREQ_BATCH_CAP: usize = 500;

#[derive(serde::Serialize)]
pub struct DictMetaHit {
  pub k: String,
  pub mode: String,
  pub data: Box<RawValue>,
}

#[derive(serde::Serialize)]
pub struct DictHits {
  pub id: String,
  // Format-3 term rows, in file order.
  pub rows: Vec<Box<RawValue>>,
  // name → [category, notes] for the tags those rows use.
  pub tags: HashMap<String, (Option<String>, Option<String>)>,
  pub meta: Vec<DictMetaHit>,
}

pub(crate) fn lookup_one(
  db: &Connection,
  keys: &[String],
) -> rusqlite::Result<(Vec<Box<RawValue>>, HashMap<String, (Option<String>, Option<String>)>)> {
  let marks = vec!["?"; keys.len()].join(",");
  let mut q = db.prepare(&format!("SELECT DISTINCT block FROM keys WHERE k IN ({marks}) ORDER BY block"))?;
  let blocks: Vec<i64> = q.query_map(rusqlite::params_from_iter(keys), |r| r.get(0))?.flatten().collect();
  let mut rows = Vec::new();
  let mut tag_names: Vec<String> = Vec::new();
  for b in blocks {
    let Some(data) = db.query_row("SELECT data FROM blocks WHERE id = ?1", [b], |r| r.get::<_, Vec<u8>>(0)).optional()? else {
      continue;
    };
    let mut json = String::new();
    if flate2::read::ZlibDecoder::new(&data[..]).read_to_string(&mut json).is_err() {
      continue;
    }
    let Ok(block) = serde_json::from_str::<Vec<Box<RawValue>>>(&json) else { continue };
    for row in block {
      let Ok(cells) = serde_json::from_str::<Vec<&RawValue>>(row.get()) else { continue };
      let cell = |i: usize| cells.get(i).and_then(|v| serde_json::from_str::<String>(v.get()).ok()).unwrap_or_default();
      if keys.contains(&cell(0)) || keys.contains(&cell(1)) {
        for i in [2, 7] {
          tag_names.extend(cell(i).split_whitespace().map(str::to_string));
        }
        rows.push(row);
      }
    }
  }
  tag_names.sort();
  tag_names.dedup();
  let mut tags = HashMap::new();
  let mut tq = db.prepare_cached("SELECT category, notes FROM tags WHERE name = ?1")?;
  for t in tag_names {
    if let Some(v) = tq.query_row([&t], |r| Ok((r.get(0)?, r.get(1)?))).optional()? {
      tags.insert(t, v);
    }
  }
  Ok((rows, tags))
}

pub(crate) fn lookup_meta(db: &Connection, keys: &[String], mode: Option<&str>) -> rusqlite::Result<Vec<DictMetaHit>> {
  if keys.is_empty() {
    return Ok(Vec::new());
  }
  let marks = vec!["?"; keys.len()].join(",");
  let sql = match mode {
    Some(_) => format!("SELECT k, mode, data FROM meta WHERE k IN ({marks}) AND mode = ?"),
    None => format!("SELECT k, mode, data FROM meta WHERE k IN ({marks})"),
  };
  let mut params: Vec<&str> = keys.iter().map(String::as_str).collect();
  if let Some(m) = mode {
    params.push(m);
  }
  let mut q = db.prepare(&sql)?;
  let iter = q.query_map(rusqlite::params_from_iter(params), |r| {
    Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
  })?;
  let mut out = Vec::new();
  for row in iter.flatten() {
    let (k, Some(mode), Some(raw)) = row else { continue };
    if let Ok(data) = RawValue::from_string(raw) {
      out.push(DictMetaHit { k, mode, data });
    }
  }
  Ok(out)
}

pub(crate) fn dedup_freq_keys(keys: Vec<String>) -> Vec<String> {
  let mut seen = HashSet::new();
  keys
    .into_iter()
    .filter(|k| !k.is_empty() && seen.insert(k.clone()))
    .take(FREQ_BATCH_CAP)
    .collect()
}

fn open_cached<'a>(map: &'a mut HashMap<String, Connection>, dir: &Path, id: &str) -> Option<&'a Connection> {
  if !map.contains_key(id) {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    match Connection::open_with_flags(db_path(dir, id), flags) {
      Ok(c) => {
        map.insert(id.to_string(), c);
      }
      Err(e) => {
        log::warn!("dictionary {id} unreadable: {e}");
        return None;
      }
    }
  }
  map.get(id)
}

pub(crate) fn dict_lookup_in(
  dir: &Path,
  map: &mut HashMap<String, Connection>,
  ids: Vec<String>,
  keys: Vec<String>,
) -> Vec<DictHits> {
  let keys: Vec<String> = keys.into_iter().filter(|k| !k.is_empty()).take(50).collect();
  if keys.is_empty() {
    return Vec::new();
  }
  let mut out = Vec::new();
  for id in ids {
    if check_id(&id).is_err() {
      continue;
    }
    let Some(db) = open_cached(map, dir, &id) else { continue };
    match (lookup_one(db, &keys), lookup_meta(db, &keys, None)) {
      (Ok((rows, tags)), Ok(meta)) if !rows.is_empty() || !meta.is_empty() => out.push(DictHits { id, rows, tags, meta }),
      (Ok(_), Ok(_)) => {}
      (Err(e), _) | (_, Err(e)) => log::warn!("dictionary {id} lookup failed: {e}"),
    }
  }
  out
}

pub(crate) fn dict_freq_batch_ids(
  dir: &Path,
  map: &mut HashMap<String, Connection>,
  ids: &[String],
  keys: &[String],
) -> HashMap<String, Vec<DictMetaHit>> {
  let mut out: HashMap<String, Vec<DictMetaHit>> = HashMap::new();
  for id in ids {
    let Some(db) = open_cached(map, dir, id) else { continue };
    match lookup_meta(db, keys, Some("freq")) {
      Ok(hits) => {
        for h in hits {
          out.entry(h.k.clone()).or_default().push(h);
        }
      }
      Err(e) => log::warn!("dictionary {id} freq batch failed: {e}"),
    }
  }
  out
}
