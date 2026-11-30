// 双维个人词汇脑（看得懂 / 听得出）：IDB 持久化、保守状态转移、幂等冷回填、认识 % 与 UI 订阅。
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { VideoRecord } from '../types';
import type { DictLang } from './dictionary';
import { getAllVideosFromDB, getVideoFromDB } from './fileSystemAccess';
import { detectLang } from './langDetect';
import { jaReady, useJaVersion } from './japanese';
import { lemmatize, lemmatizeTokens } from './lemmatize';
import { getAllReadLooked } from './readLooked';
import * as ReviewMod from './review';
import type { ReviewCard } from './review';
import { parseSRT } from './srtParser';
import { getVocabPct } from './storage';
import { bumpTs } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { notifySyncDirty } from './syncMeta';
import {
  canonicalVocabJson, extractVocabFromReviewMeta, isVocabLang, mergeVocabEntry, mergeVocabMaps,
  META_VOCAB_MIGRATED, pruneCompactedDelta, sanitizeVocabMap,
  VOCAB_BASE_PREFIX, VOCAB_DELTA_PREFIX,
  type VocabEntry, type VocabListenState, type VocabReadState,
} from './vocabSync';

export type { VocabReadState, VocabListenState, VocabEntry };

const READ_LABEL: Record<'zh' | 'en', Partial<Record<VocabReadState, string>>> = {
  zh: { 1: '查过', 2: '学习中', 3: '看得懂', 4: '已忽略' },
  en: { 1: 'Looked up', 2: 'Learning', 3: 'Known (reading)', 4: 'Ignored' },
};
const LISTEN_LABEL: Record<'zh' | 'en', Partial<Record<VocabListenState, string>>> = {
  zh: { 1: '听不出', 2: '听得出' },
  en: { 1: 'Missed by ear', 2: 'Known by ear' },
};

export function formatVocabStatus(entry: VocabEntry | null, uiLang: 'zh' | 'en' = 'zh'): string {
  if (!entry) return '';
  return [READ_LABEL[uiLang][entry[0]], LISTEN_LABEL[uiLang][entry[3]]].filter(Boolean).join(' · ');
}

interface CachedAnki { updatedAt: number; deckNames: string[]; wordsSet: Set<string> }

let basesCache: Record<string, Record<string, VocabEntry>> = {};
let deltasCache: Record<string, Record<string, VocabEntry>> = {};
let ankiCache: Record<string, CachedAnki> = {};
let cacheLoaded = false;
let migratedFlag = false;
let loadPromise: Promise<void> | null = null;
let migratePromise: Promise<void> | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();
let cacheEpoch = 0;
let version = 0;
const listeners = new Set<() => void>();

function enqueueVocabWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(() => undefined, () => undefined);
  return next;
}

const bumpVersion = () => { version++; listeners.forEach(fn => { try { fn(); } catch { /* isolate */ } }); };
export const subscribeVocab = (fn: () => void): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const useVocabVersion = (): number => useSyncExternalStore(subscribeVocab, () => version);

/** Reset in-memory vocab cache (for multi-device tests switching fake IndexedDB instances). */
export function resetVocabCache(): void {
  cacheEpoch++;
  basesCache = {}; deltasCache = {}; ankiCache = {};
  langMemo.clear(); tokensMemo.clear();
  cacheLoaded = false; migratedFlag = false; loadPromise = null; migratePromise = null;
  bumpVersion();
}

function hydrateFromMetaRows(metaRows: Record<string, unknown>[]): void {
  const ext = extractVocabFromReviewMeta(metaRows);
  const nextBases: Record<string, Record<string, VocabEntry>> = {};
  const nextDeltas: Record<string, Record<string, VocabEntry>> = {};
  const nextAnki: Record<string, CachedAnki> = {};
  for (const [lang, row] of Object.entries(ext.bases)) nextBases[lang] = row.entries;
  for (const [lang, row] of Object.entries(ext.deltas)) nextDeltas[lang] = row.entries;
  for (const [lang, row] of Object.entries(ext.anki)) {
    const wordsSet = new Set(row.words.split(/\r?\n/).map(w => w.trim()).filter(Boolean));
    if (wordsSet.size > 0) nextAnki[lang] = { updatedAt: row.updatedAt, deckNames: row.deckNames, wordsSet };
  }
  basesCache = nextBases; deltasCache = nextDeltas; ankiCache = nextAnki;
  migratedFlag = ext.migrated; cacheLoaded = true;
}

/** Reload vocab brain cache from `linguaclip_review.meta` (called after sync apply / restore). */
export async function refreshVocabCache(): Promise<void> {
  const db = await ReviewMod.openReviewDb();
  const tx = db.transaction([ReviewMod.REVIEW_META], 'readonly');
  const req = tx.objectStore(ReviewMod.REVIEW_META).getAll();
  await ReviewMod.txFinished(tx);
  hydrateFromMetaRows((req.result as Record<string, unknown>[] | undefined) ?? []);
  bumpVersion();
}

export function ensureVocabLoaded(): Promise<void> {
  if (cacheLoaded) return Promise.resolve();
  loadPromise ??= refreshVocabCache()
    .then(() => { if (!migratedFlag) void ensureVocabMigrated().catch(console.error); })
    .catch(e => { console.warn('vocabBrain load failed:', e); })
    .finally(() => { loadPromise = null; });
  return loadPromise;
}

function resolveEffectiveLemma(lang: DictLang, lemma: string): VocabEntry | null {
  if (!lemma) return null;
  const merged = mergeVocabEntry(basesCache[lang]?.[lemma], deltasCache[lang]?.[lemma]);
  const anki = ankiCache[lang];
  const inAnki = !!anki?.wordsSet.has(lemma);
  if (!merged) return inAnki ? [3, anki!.updatedAt || 1, 'anki', 0, 0, ''] : null;
  // Base/delta read state >= 1 (e.g., lookup downgrade 3→1 or bookmark r=2) overrides read-only Anki baseline.
  if (inAnki && merged[0] === 0) return [3, anki!.updatedAt || 1, 'anki', merged[3], merged[4], merged[5]];
  return merged;
}

export function getVocabEntrySync(lang: DictLang, word: string): VocabEntry | null {
  const lemma = lemmatize(word, lang);
  return lemma ? resolveEffectiveLemma(lang, lemma) : null;
}

export const getVocabEntry = async (lang: DictLang, word: string): Promise<VocabEntry | null> => {
  await ensureVocabLoaded();
  return getVocabEntrySync(lang, word);
};

/** Quiet word-state underline classification (only 'learning' or 'listenMissed'; never rainbow coloring). */
export function getVocabMarkKindSync(lang: DictLang, word: string): 'learning' | 'listenMissed' | null {
  const e = getVocabEntrySync(lang, word);
  if (!e) return null;
  return e[0] === 3 && e[3] === 1 ? 'listenMissed' : e[0] === 2 ? 'learning' : null;
}

/** Auto-language fallback for single short subtitle lines where stopword-based detectLang returns null. */
export function getVocabMarkKindAutoSync(word: string, ja: boolean, hintLang?: DictLang | null): 'learning' | 'listenMissed' | null {
  if (ja) return getVocabMarkKindSync('ja', word);
  if (hintLang) return getVocabMarkKindSync(hintLang, word);
  let fallback: 'learning' | null = null;
  for (const l of new Set<string>([...Object.keys(basesCache), ...Object.keys(deltasCache)])) {
    if (l === 'ja' || !isVocabLang(l)) continue;
    const k = getVocabMarkKindSync(l, word);
    if (k === 'listenMissed') return 'listenMissed';
    if (k === 'learning') fallback = 'learning';
  }
  return fallback;
}

export const getVocabMap = async (lang: DictLang): Promise<Record<string, VocabEntry>> => {
  await ensureVocabLoaded();
  return mergeVocabMaps(basesCache[lang], deltasCache[lang]);
};

export function getKnownCountSync(lang: DictLang): number {
  const keys = new Set<string>([...Object.keys(basesCache[lang] ?? {}), ...Object.keys(deltasCache[lang] ?? {}), ...(ankiCache[lang]?.wordsSet ?? [])]);
  let count = 0;
  for (const lemma of keys) { const e = resolveEffectiveLemma(lang, lemma); if (e && (e[0] === 3 || e[0] === 4)) count++; }
  return count;
}

export const getKnownCount = async (lang: DictLang): Promise<number> => { await ensureVocabLoaded(); return getKnownCountSync(lang); };

/** "看得懂但听不出" list (`r === 3 && l === 1`), newest listening miss first. */
export async function getListenBlindspots(lang: DictLang): Promise<{ lemma: string; entry: VocabEntry }[]> {
  await ensureVocabLoaded();
  const keys = new Set<string>([...Object.keys(basesCache[lang] ?? {}), ...Object.keys(deltasCache[lang] ?? {})]);
  const out: { lemma: string; entry: VocabEntry }[] = [];
  for (const lemma of keys) {
    const e = resolveEffectiveLemma(lang, lemma);
    if (e && e[0] === 3 && e[3] === 1) out.push({ lemma, entry: e });
  }
  return out.sort((a, b) => (b.entry[4] - a.entry[4]) || (a.lemma < b.lemma ? -1 : 1));
}

export interface VocabDeltaMutation {
  lemma: string;
  r?: VocabReadState;
  l?: VocabListenState;
  upgradeUnknownRead?: boolean;
  now?: number;
}

async function applyVocabMutations(lang: DictLang, mutations: VocabDeltaMutation[]): Promise<boolean> {
  if (!isVocabLang(lang) || mutations.length === 0) return false;
  return enqueueVocabWrite(async () => {
    const devId = getSyncDeviceId();
    const db = await ReviewMod.openReviewDb();
    const tx = db.transaction([ReviewMod.REVIEW_META], 'readwrite');
    const store = tx.objectStore(ReviewMod.REVIEW_META);
    const baseKey = `${VOCAB_BASE_PREFIX}${lang}`, deltaKey = `${VOCAB_DELTA_PREFIX}${lang}`;
    const baseReq = store.get(baseKey), deltaReq = store.get(deltaKey);
    let baseReady = false, deltaReady = false, wrote = false;
    let nextBaseMap: Record<string, VocabEntry> = {}, nextDeltaMap: Record<string, VocabEntry> = {};

    const run = () => {
      if (!baseReady || !deltaReady) return;
      nextBaseMap = sanitizeVocabMap((baseReq.result as { entries?: unknown } | undefined)?.entries);
      nextDeltaMap = sanitizeVocabMap((deltaReq.result as { entries?: unknown } | undefined)?.entries);
      for (const m of mutations) {
        if (!m.lemma) continue;
        const now = m.now ?? Date.now();
        const prev = mergeVocabEntry(nextBaseMap[m.lemma], nextDeltaMap[m.lemma]);
        let r: VocabReadState = prev ? prev[0] : 0, rAt = prev ? prev[1] : 0, rBy = prev ? prev[2] : '';
        let l: VocabListenState = prev ? prev[3] : 0, lAt = prev ? prev[4] : 0, lBy = prev ? prev[5] : '';
        let changed = false;
        if (m.r !== undefined) { r = m.r; rAt = bumpTs(rAt, now); rBy = devId; changed = true; }
        if (m.l !== undefined) {
          l = m.l; lAt = bumpTs(lAt, now); lBy = devId; changed = true;
          if (m.upgradeUnknownRead && r === 0) { r = 3; rAt = bumpTs(rAt, now); rBy = devId; }
        }
        if (changed) { nextDeltaMap[m.lemma] = [r, rAt, rBy, l, lAt, lBy]; wrote = true; }
      }
      if (wrote) store.put({ id: deltaKey, entries: nextDeltaMap });
    };

    baseReq.onsuccess = () => { baseReady = true; run(); };
    deltaReq.onsuccess = () => { deltaReady = true; run(); };
    await ReviewMod.txFinished(tx);
    if (wrote) {
      basesCache[lang] = nextBaseMap; deltasCache[lang] = nextDeltaMap;
      bumpVersion();
      notifySyncDirty();
    }
    return wrote;
  });
}

const toUniqueLemmas = (textOrWords: string | string[], lang: DictLang): string[] =>
  typeof textOrWords === 'string'
    ? lemmatizeTokens(textOrWords, lang, { unique: true })
    : [...new Set(textOrWords.map(w => lemmatize(w, lang)).filter(Boolean))];

/** Lookup -> r=1 (explicitly allows downgrading r=3 back to 1; preserves listen dim). */
export const recordVocabLookup = async (lang: DictLang, word: string, now?: number): Promise<void> => {
  const lemma = lemmatize(word, lang);
  if (lemma) await applyVocabMutations(lang, [{ lemma, r: 1, now }]);
};

/** Bookmark / create word card -> r=2 (NEVER marks known!). */
export const recordVocabBookmark = async (lang: DictLang, word: string, now?: number): Promise<void> => {
  const lemma = lemmatize(word, lang);
  if (lemma) await applyVocabMutations(lang, [{ lemma, r: 2, now }]);
};

/** Mastered / word card stability>=7 / Anki sent -> r=3 (survives card/video deletion!). */
export const recordVocabKnown = async (lang: DictLang, word: string, now?: number): Promise<void> => {
  const lemma = lemmatize(word, lang);
  if (lemma) await applyVocabMutations(lang, [{ lemma, r: 3, now }]);
};

/** Explicitly ignore a word (r=4). */
export const recordVocabIgnore = async (lang: DictLang, word: string, now?: number): Promise<void> => {
  const lemma = lemmatize(word, lang);
  if (lemma) await applyVocabMutations(lang, [{ lemma, r: 4, now }]);
};

/** Dictation all-correct / sentence mastered -> content words l=2 (and r===0 -> r=3). */
export async function recordVocabListenKnown(lang: DictLang, textOrWords: string | string[], now?: number): Promise<void> {
  const lemmas = toUniqueLemmas(textOrWords, lang);
  if (lemmas.length > 0) await applyVocabMutations(lang, lemmas.map(lemma => ({ lemma, l: 2, upgradeUnknownRead: true, now })));
}

/** Dictation miss / hint / blur reveal / listen missed -> missed words l=1 (r untouched). */
export async function recordVocabListenMissed(lang: DictLang, textOrWords: string | string[], now?: number): Promise<void> {
  const lemmas = toUniqueLemmas(textOrWords, lang);
  if (lemmas.length > 0) await applyVocabMutations(lang, lemmas.map(lemma => ({ lemma, l: 1, now })));
}

/** Read local `vocab_base:*` rows as `hash -> canonicalJson` for remote self-heal verification. */
export async function readLocalVocabByHash(): Promise<Record<string, string>> {
  const db = await ReviewMod.openReviewDb();
  const tx = db.transaction([ReviewMod.REVIEW_META], 'readonly');
  const req = tx.objectStore(ReviewMod.REVIEW_META).getAll();
  await ReviewMod.txFinished(tx);
  const ext = extractVocabFromReviewMeta((req.result as Record<string, unknown>[] | undefined) ?? []);
  const out: Record<string, string> = {};
  for (const row of Object.values(ext.bases)) out[row.hash] = canonicalVocabJson(row.entries);
  return out;
}

/** Persist a compacted `vocab_base:<lang>` row (step 3 of crash-recoverable compaction). */
export async function writeCompactedVocabBase(lang: DictLang, hash: string, entries: Record<string, VocabEntry>): Promise<void> {
  return enqueueVocabWrite(async () => {
    const db = await ReviewMod.openReviewDb();
    const tx = db.transaction([ReviewMod.REVIEW_META], 'readwrite');
    tx.objectStore(ReviewMod.REVIEW_META).put({ id: `${VOCAB_BASE_PREFIX}${lang}`, hash, entries });
    await ReviewMod.txFinished(tx);
    basesCache[lang] = entries;
    bumpVersion();
  });
}

/** Step 4 of compaction: atomically prune ONLY delta entries <= compactCutTs already in newBase. */
export async function pruneCompactedVocabDelta(
  lang: DictLang, newBase: Record<string, VocabEntry>, compactCutTs: number,
): Promise<Record<string, VocabEntry>> {
  return enqueueVocabWrite(async () => {
    const db = await ReviewMod.openReviewDb();
    const tx = db.transaction([ReviewMod.REVIEW_META], 'readwrite');
    const store = tx.objectStore(ReviewMod.REVIEW_META), deltaKey = `${VOCAB_DELTA_PREFIX}${lang}`;
    const req = store.get(deltaKey);
    let kept: Record<string, VocabEntry> = {};
    req.onsuccess = () => {
      const live = sanitizeVocabMap((req.result as { entries?: unknown } | undefined)?.entries);
      kept = pruneCompactedDelta(live, newBase, compactCutTs);
      if (Object.keys(kept).length > 0) store.put({ id: deltaKey, entries: kept });
      else store.delete(deltaKey);
    };
    await ReviewMod.txFinished(tx);
    if (Object.keys(kept).length > 0) deltasCache[lang] = kept; else delete deltasCache[lang];
    bumpVersion();
    return kept;
  });
}

const pctTextOf = (r: Pick<VideoRecord, 'subtitleText'>): string => {
  if (!r.subtitleText) return '';
  try { return parseSRT(r.subtitleText).map(s => s.text).join(' '); } catch { return r.subtitleText; }
};

const langMemo = new Map<string, DictLang | null>();
export function inferVideoLang(r: Pick<VideoRecord, 'id' | 'lang' | 'subtitleText'>): DictLang | null {
  if (r.lang) return r.lang;
  if (!r.subtitleText) return null;
  const key = `${r.id}|${r.subtitleText.length}`;
  if (!langMemo.has(key)) {
    try { langMemo.set(key, detectLang(parseSRT(r.subtitleText).map(s => s.text))); }
    catch { langMemo.set(key, detectLang([r.subtitleText])); }
  }
  return langMemo.get(key) ?? null;
}

const tokensMemo = new Map<string, string[]>();
const TOKENS_MEMO_MAX = 256;
function recordTokensMemo(r: Pick<VideoRecord, 'id' | 'subtitleText'>, lang: DictLang): string[] {
  const key = `${r.id}|${r.subtitleText.length}|${lang}|${jaReady() ? 1 : 0}`;
  const hit = tokensMemo.get(key);
  if (hit) return hit;
  const toks = lemmatizeTokens(pctTextOf(r), lang);
  if (tokensMemo.size >= TOKENS_MEMO_MAX) {
    const first = tokensMemo.keys().next().value;
    if (first !== undefined) tokensMemo.delete(first);
  }
  tokensMemo.set(key, toks);
  return toks;
}

function computeKnownPctFromTokens(lang: DictLang, tokens: string[], minKnown = 50): { pct: number; known: number; total: number } | null {
  if (getKnownCountSync(lang) < minKnown || tokens.length === 0) return null;
  let known = 0;
  for (const lemma of tokens) {
    const e = resolveEffectiveLemma(lang, lemma);
    if (e && (e[0] === 3 || e[0] === 4)) known++;
  }
  return { pct: Math.round((known / tokens.length) * 100), known, total: tokens.length };
}

/** Idempotent one-time cold backfill from historical `cards` and `readLooked` (`vocab_migrated: 1`). */
export function ensureVocabMigrated(): Promise<void> {
  if (migratedFlag) return Promise.resolve();
  const epoch = cacheEpoch;
  migratePromise ??= (async () => {
    const db = await ReviewMod.openReviewDb();
    const checkTx = db.transaction([ReviewMod.REVIEW_META], 'readonly');
    const checkReq = checkTx.objectStore(ReviewMod.REVIEW_META).get(META_VOCAB_MIGRATED);
    await ReviewMod.txFinished(checkTx);
    if (epoch !== cacheEpoch) return;
    if (checkReq.result) { migratedFlag = true; return; }

    const [cards, videos] = await Promise.all([
      ReviewMod.getAllCards(),
      getAllVideosFromDB(),
    ]);
    if (epoch !== cacheEpoch) return;
    const videoLangMap = new Map<string, DictLang>();
    for (const v of videos) { const l = inferVideoLang(v); if (l) videoLangMap.set(v.id, l); }

    const devId = getSyncDeviceId();
    const byLang: Record<string, Record<string, VocabEntry>> = {};
    const putEntry = (lang: DictLang, lemma: string, entry: VocabEntry) => {
      if (!lemma) return;
      const map = (byLang[lang] ??= {});
      map[lemma] = mergeVocabEntry(map[lemma], entry) ?? entry;
    };
    for (const [vid, words] of Object.entries(getAllReadLooked())) {
      const lang = videoLangMap.get(vid);
      if (lang) for (const w of words) putEntry(lang, lemmatize(w, lang), [1, 1, devId, 0, 0, '']);
    }
    for (const c of cards) {
      const lang = videoLangMap.get(c.videoId) ?? detectLang([c.text, c.word ?? '']);
      if (!lang) continue;
      const ts = Math.max(1, c.mastered ?? c.ankiAt ?? c.fsrs.last_review ?? c.createdAt ?? 1);
      if (c.deck === 'word' && c.word) {
        putEntry(lang, lemmatize(c.word, lang), [c.mastered || c.ankiAt || c.fsrs.stability >= 7 ? 3 : 2, ts, devId, 0, 0, '']);
      } else if (c.deck === 'line' && c.mastered) {
        for (const lemma of lemmatizeTokens(c.text, lang, { unique: true })) putEntry(lang, lemma, [3, ts, devId, 2, ts, devId]);
      }
    }

    const committed: Record<string, Record<string, VocabEntry>> = {};
    let wroteAny = false;
    await enqueueVocabWrite(async () => {
      if (epoch !== cacheEpoch) return;
      const wTx = db.transaction([ReviewMod.REVIEW_META], 'readwrite');
      const mStore = wTx.objectStore(ReviewMod.REVIEW_META), allReq = mStore.getAll();
      allReq.onsuccess = () => {
        const rows = (allReq.result as Record<string, unknown>[] | undefined) ?? [];
        if (rows.some(r => r && r.id === META_VOCAB_MIGRATED)) return;
        const existing = extractVocabFromReviewMeta(rows);
        for (const [lang, entries] of Object.entries(byLang)) {
          const merged = mergeVocabMaps(existing.deltas[lang]?.entries, entries);
          if (Object.keys(merged).length > 0) {
            mStore.put({ id: `${VOCAB_DELTA_PREFIX}${lang}`, entries: merged });
            committed[lang] = merged;
            wroteAny = true;
          }
        }
        mStore.put({ id: META_VOCAB_MIGRATED, v: 1 });
      };
      await ReviewMod.txFinished(wTx);
    });
    if (epoch !== cacheEpoch) return;
    for (const [lang, merged] of Object.entries(committed)) deltasCache[lang] = merged;
    migratedFlag = true;
    bumpVersion();
    if (wroteAny) notifySyncDirty();
  })().finally(() => { if (epoch === cacheEpoch) migratePromise = null; });
  return migratePromise;
}

/** Known-word coverage % of `text` (returns null if language has < `minKnown` known words). */
export function computeKnownPctSync(lang: DictLang, text: string, minKnown = 50): { pct: number; known: number; total: number } | null {
  return computeKnownPctFromTokens(lang, lemmatizeTokens(text, lang), minKnown);
}

export async function computeKnownPct(lang: DictLang, text: string, minKnown = 50): Promise<{ pct: number; known: number; total: number } | null> {
  await ensureVocabLoaded();
  return computeKnownPctSync(lang, text, minKnown);
}

/** Home shelf helper: returns recordId -> known % when `getVocabPct()` is ON and known >= 50. */
export function useRecordsVocabPct(records: VideoRecord[] | null): Map<string, number> {
  const enabled = getVocabPct(), ver = useVocabVersion(), jaVer = useJaVersion();
  useEffect(() => { if (enabled) void ensureVocabLoaded(); }, [enabled]);
  return useMemo(() => {
    const out = new Map<string, number>();
    if (!enabled || !records || !cacheLoaded) return out;
    for (const r of records) {
      if (r.importJob || !r.subtitleText) continue;
      const lang = inferVideoLang(r);
      const res = lang ? computeKnownPctFromTokens(lang, recordTokensMemo(r, lang)) : null;
      if (res) out.set(r.id, res.pct);
    }
    return out;
  }, [enabled, records, ver, jaVer]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Single-row helper for mobile HomeRecordRow (zero work when `getVocabPct()` is OFF). */
export function useRecordVocabPct(r: VideoRecord): number | null {
  const enabled = getVocabPct(), ver = useVocabVersion(), jaVer = useJaVersion();
  useEffect(() => { if (enabled) void ensureVocabLoaded(); }, [enabled]);
  return useMemo(() => {
    if (!enabled || r.importJob || !r.subtitleText || !cacheLoaded) return null;
    const lang = inferVideoLang(r);
    return lang ? (computeKnownPctFromTokens(lang, recordTokensMemo(r, lang))?.pct ?? null) : null;
  }, [enabled, r, ver, jaVer]); // eslint-disable-line react-hooks/exhaustive-deps
}

async function resolveCardLang(card: ReviewCard): Promise<DictLang | null> {
  if (card.videoId) {
    const rec = await getVideoFromDB(card.videoId).catch(() => null);
    if (rec) { const l = inferVideoLang(rec); if (l) return l; }
  }
  return detectLang([card.text, card.word ?? '']);
}

ReviewMod.registerReviewVocabHooks?.({
  onWordCard: card => { if (card.word) return resolveCardLang(card).then(l => { if (l) return recordVocabBookmark(l, card.word!); }); },
  onMastered: card => resolveCardLang(card).then(l => {
    if (!l) return;
    if (card.deck === 'word' && card.word) return recordVocabKnown(l, card.word, card.mastered);
    if (card.deck === 'line') return recordVocabListenKnown(l, card.text, card.mastered);
  }),
  onAnkiSent: (card, at) => { if (card.word) return resolveCardLang(card).then(l => { if (l) return recordVocabKnown(l, card.word!, at); }); },
  onOutcome: (card, _outcome, grade, now) => resolveCardLang(card).then(l => {
    if (!l) return;
    if (card.deck === 'word' && card.word && grade >= 3 && card.fsrs.stability >= 7) return recordVocabKnown(l, card.word, now);
    if (card.deck === 'line') {
      if (grade <= 2) return recordVocabListenMissed(l, card.text, now);
      return recordVocabListenKnown(l, card.text, now);
    }
  }),
});
