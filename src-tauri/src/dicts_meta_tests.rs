use super::*;
use std::io::Write;

fn temp_dir(tag: &str) -> PathBuf {
  let d = std::env::temp_dir().join(format!("dicts-meta-test-{tag}-{}", uuid::Uuid::new_v4()));
  let _ = std::fs::remove_dir_all(&d);
  std::fs::create_dir_all(&d).unwrap();
  d
}

fn make_zip(dir: &Path, name: &str, files: &[(&str, &str)]) -> PathBuf {
  let path = dir.join(name);
  let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
  for (n, body) in files {
    zip.start_file(*n, zip::write::SimpleFileOptions::default()).unwrap();
    zip.write_all(body.as_bytes()).unwrap();
  }
  zip.finish().unwrap();
  path
}

// Pure-meta Yomitan dictionary fixture shaped from real JPDB / NHK Accent packs:
// zero term_bank_*.json, no sourceLanguage in index.json, only term_meta_bank_1.json.
const JPDB_INDEX: &str = r#"{"title":"JPDB_v2.2_Freq_Kana","revision":"2026-01-01","format":3,"attribution":"https://jpdb.io"}"#;
const JPDB_META: &str = r#"[
  ["食べる","freq",{"reading":"たべる","frequency":{"value":245,"displayValue":"245"}}],
  ["食べる","pitch",{"reading":"たべる","pitches":[{"position":2}]}],
  ["猫","freq",1042],
  ["猫","ipa",{"reading":"ねこ","transcriptions":[{"ipa":"neko"}]}]
]"#;
const JMDICT_INDEX: &str = r#"{"title":"JMdict [2026-09-29]","revision":"JMdict.2026-09-29","format":3}"#;
const JMDICT_TERMS: &str = r#"[["食べる","たべる","v1","v1",100,["to eat"],1,""]]"#;

#[test]
fn pure_meta_yomitan_import_succeeds_and_guesses_ja() {
  let dir = temp_dir("pure-meta");
  let zip = make_zip(&dir, "jpdb.zip", &[("index.json", JPDB_INDEX), ("term_meta_bank_1.json", JPDB_META)]);
  let out = dir.join("dicts");
  let mut pcts = Vec::new();
  imp::import(&zip, &out, "m1", None, 0, None, &mut |p| pcts.push(p)).expect("pure-meta Yomitan zip must import");
  let list = list_in(&out);
  assert_eq!(list.len(), 1);
  assert_eq!(list[0].title, "JPDB_v2.2_Freq_Kana");
  assert_eq!(list[0].lang.as_deref(), Some("ja"), "Japanese headwords in term_meta_bank_ must auto-detect ja");
  assert!(pcts.iter().any(|&p| p > 0), "import progress should advance for meta banks");
  assert!(std::fs::read_dir(&out).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().contains(".part")));

  // Bad meta row must roll back cleanly without leaving any .db or .part behind.
  let bad_zip = make_zip(&dir, "bad-meta.zip", &[("index.json", JPDB_INDEX), ("term_meta_bank_1.json", r#"[["broken"]]"#)]);
  assert_eq!(imp::import(&bad_zip, &out, "m2", None, 1, None, &mut |_| {}).unwrap_err(), "badRow:term_meta_bank_1.json");
  assert_eq!(list_in(&out).len(), 1);

  // Empty zip (neither term_bank_ nor term_meta_bank_) still returns noTerms.
  let empty_zip = make_zip(&dir, "empty.zip", &[("index.json", JPDB_INDEX)]);
  assert_eq!(imp::import(&empty_zip, &out, "m3", None, 2, None, &mut |_| {}).unwrap_err(), "noTerms");

  let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dict_lookup_aggregates_definition_and_pure_meta_dicts() {
  let dir = temp_dir("agg");
  let out = dir.join("dicts");
  let def_zip = make_zip(&dir, "def.zip", &[("index.json", JMDICT_INDEX), ("term_bank_1.json", JMDICT_TERMS)]);
  let meta_zip = make_zip(&dir, "meta.zip", &[("index.json", JPDB_INDEX), ("term_meta_bank_1.json", JPDB_META)]);
  imp::import(&def_zip, &out, "def1", None, 0, None, &mut |_| {}).unwrap();
  imp::import(&meta_zip, &out, "meta1", None, 1, None, &mut |_| {}).unwrap();

  let mut conns = HashMap::new();
  let hits = dict_lookup_in(&out, &mut conns, vec!["def1".into(), "meta1".into()], vec!["食べる".into()]);
  assert_eq!(hits.len(), 2, "must return both definition dict and pure-meta dict");
  assert_eq!(hits[0].id, "def1");
  assert_eq!(hits[0].rows.len(), 1);
  assert!(hits[0].meta.is_empty());

  assert_eq!(hits[1].id, "meta1");
  assert!(hits[1].rows.is_empty());
  assert_eq!(hits[1].meta.len(), 2);
  let serialized: serde_json::Value = serde_json::to_value(&hits[1]).unwrap();
  assert_eq!(serialized["meta"][0]["k"], "食べる");
  assert_eq!(serialized["meta"][0]["mode"], "freq");
  assert_eq!(serialized["meta"][0]["data"]["frequency"]["value"], 245);
  assert_eq!(serialized["meta"][1]["mode"], "pitch");
  assert_eq!(serialized["meta"][1]["data"]["pitches"][0]["position"], 2);

  // Word present ONLY in pure-meta dict must still produce a DictHits entry.
  let meta_only = dict_lookup_in(&out, &mut conns, vec!["def1".into(), "meta1".into()], vec!["猫".into()]);
  assert_eq!(meta_only.len(), 1);
  assert_eq!(meta_only[0].id, "meta1");
  assert!(meta_only[0].rows.is_empty());
  assert_eq!(meta_only[0].meta.len(), 2);

  // Absent word returns empty list.
  assert!(dict_lookup_in(&out, &mut conns, vec!["def1".into(), "meta1".into()], vec!["存在しない".into()]).is_empty());
  let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dict_freq_batch_filters_enabled_lang_dedups_and_caps_500() {
  let dir = temp_dir("freq-batch");
  let out = dir.join("dicts");

  let ja1_zip = make_zip(&dir, "ja1.zip", &[("index.json", JPDB_INDEX), ("term_meta_bank_1.json", JPDB_META)]);
  let ja2_idx = r#"{"title":"BCCWJ","revision":"1","format":3,"sourceLanguage":"ja"}"#;
  let ja2_meta = r#"[["食べる","freq",190]]"#;
  let ja2_zip = make_zip(&dir, "ja2.zip", &[("index.json", ja2_idx), ("term_meta_bank_1.json", ja2_meta)]);
  let ja_off_idx = r#"{"title":"DisabledFreq","revision":"1","format":3,"sourceLanguage":"ja"}"#;
  let ja_off_zip = make_zip(&dir, "ja-off.zip", &[("index.json", ja_off_idx), ("term_meta_bank_1.json", r#"[["食べる","freq",9999]]"#)]);
  let en_idx = r#"{"title":"EnFreq","revision":"1","format":3,"sourceLanguage":"en"}"#;
  let en_zip = make_zip(&dir, "en.zip", &[("index.json", en_idx), ("term_meta_bank_1.json", r#"[["eat","freq",50],["食べる","freq",8888]]"#)]);

  imp::import(&ja1_zip, &out, "ja1", None, 0, None, &mut |_| {}).unwrap();
  imp::import(&ja2_zip, &out, "ja2", None, 1, None, &mut |_| {}).unwrap();
  imp::import(&ja_off_zip, &out, "ja-off", None, 2, None, &mut |_| {}).unwrap();
  set_info(&out, "ja-off", "enabled", Some("0")).unwrap();
  imp::import(&en_zip, &out, "en1", None, 3, None, &mut |_| {}).unwrap();

  let mut conns = HashMap::new();
  let res = dict_freq_batch_in(
    &out,
    &mut conns,
    "ja",
    vec!["食べる".into(), "食べる".into(), "".into(), "猫".into(), "missing".into()],
  );
  assert_eq!(res.len(), 2);
  let eat_hits = &res["食べる"];
  assert_eq!(eat_hits.len(), 2, "must include enabled ja1+ja2 in order and exclude disabled/en/pitch/ipa");
  assert!(eat_hits.iter().all(|h| h.mode == "freq"));
  assert_eq!(serde_json::from_str::<serde_json::Value>(eat_hits[0].data.get()).unwrap()["frequency"]["value"], 245);
  assert_eq!(eat_hits[1].data.get(), "190");

  let cat_hits = &res["猫"];
  assert_eq!(cat_hits.len(), 1);
  assert_eq!(cat_hits[0].mode, "freq");
  assert_eq!(cat_hits[0].data.get(), "1042");

  // Unknown/unsupported language safely yields empty map.
  assert!(dict_freq_batch_in(&out, &mut conns, "no", vec!["食べる".into()]).is_empty());

  // 500-key cap after deduplication: 505 unique keys (with extra duplicates interleaved) -> capped at first 500 unique keys.
  let mut rows_json = String::from("[");
  for i in 0..505 {
    if i > 0 { rows_json.push(','); }
    rows_json.push_str(&format!(r#"["w{i}","freq",{i}]"#));
  }
  rows_json.push(']');
  let cap_idx = r#"{"title":"BigFreq","revision":"1","format":3,"sourceLanguage":"fr"}"#;
  let cap_zip = make_zip(&dir, "cap.zip", &[("index.json", cap_idx), ("term_meta_bank_1.json", &rows_json)]);
  imp::import(&cap_zip, &out, "fr1", None, 4, None, &mut |_| {}).unwrap();

  let mut req_keys = vec!["w0".to_string(), "w0".to_string(), "w1".to_string()];
  for i in 0..505 {
    req_keys.push(format!("w{i}"));
  }
  let capped = dict_freq_batch_in(&out, &mut conns, "fr", req_keys);
  assert_eq!(capped.len(), 500);
  assert!(capped.contains_key("w0") && capped.contains_key("w499"));
  assert!(!capped.contains_key("w500") && !capped.contains_key("w504"));

  // A small Latin term dictionary with CJK meta rows must stay lang=None (meta sampling only runs when term_banks is empty).
  let mixed_idx = r#"{"title":"MixedLatin","revision":"1","format":3}"#;
  let mixed_terms = r#"[["casa","","n","n",0,["house"],0,""]]"#;
  let mixed_zip = make_zip(&dir, "mixed.zip", &[("index.json", mixed_idx), ("term_bank_1.json", mixed_terms), ("term_meta_bank_1.json", JPDB_META)]);
  imp::import(&mixed_zip, &out, "mix1", None, 5, None, &mut |_| {}).unwrap();
  assert_eq!(list_in(&out).into_iter().find(|d| d.id == "mix1").unwrap().lang, None);

  let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn dict_freq_batch_command_is_async_and_handles_empty_keys() {
  let res = dict_freq_batch("ja".into(), vec!["".into()]).await.unwrap();
  assert!(res.is_empty());
}
