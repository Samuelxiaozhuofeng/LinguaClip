// Picture originals a desktop backup carries (docs/picture.md): which `images/<32hex>.jpg` the backup's data.json
// names, for when the caller didn't pass the list (backup.rs packs only those, never a scan of images/).
use std::collections::BTreeSet;

use crate::picture::valid_picture_name;

fn is_picture_record_val(v: &serde_json::Value) -> bool {
  if v.get("mediaKind").and_then(|m| m.as_str()) == Some("image") {
    return true;
  }
  v.get("id")
    .and_then(|id| id.as_str())
    .and_then(|s| s.strip_prefix("img-"))
    .and_then(|rest| rest.split_once('-'))
    .map(|(lang, tail)| lang.len() >= 2 && lang.bytes().all(|b| b.is_ascii_lowercase()) && !tail.is_empty())
    .unwrap_or(false)
}

// Fallback extraction of referenced image filenames from backup `data.json` when caller omits `images`.
pub(crate) fn referenced_images_from_data(data: &str) -> Vec<String> {
  let Ok(val) = serde_json::from_str::<serde_json::Value>(data) else {
    return vec![];
  };
  let Some(videos) = val.get("videos").and_then(|v| v.as_array()) else {
    return vec![];
  };
  let mut set = BTreeSet::new();
  for v in videos {
    if !is_picture_record_val(v) {
      continue;
    }
    if let Some(name) = v.get("picture").and_then(|p| p.get("image")).and_then(|i| i.as_str()) {
      if valid_picture_name(name) {
        set.insert(name.to_string());
      }
    }
  }
  set.into_iter().collect()
}
