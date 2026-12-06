// 双维词汇脑 CRDT 合并、规范序列化、SHA-256 校验、对端基线缓存与可恢复压缩协议（零 Tauri/DOM 依赖）。
import type { DictLang } from './dictionary';
import { compareStamp, sha256Hex } from './syncClock';
import { ACTIVE_PEER_WINDOW_MS, SYNC_FORMAT, type DeviceSnapshot } from './syncTypes';
export {
  downloadNeededVocabBases, ensureRemoteVocabBases, gcUnusedRemoteVocab, type VocabWebDavTransport,
} from './vocabRemote';

// r: 0=未知 1=查过 2=学习中 3=看得懂 4=忽略
export type VocabReadState = 0 | 1 | 2 | 3 | 4;
// l: 0=未知 1=听不出 2=听得出
export type VocabListenState = 0 | 1 | 2;

export type VocabEntry = [
  r: VocabReadState,
  rAt: number,
  rBy: string,
  l: VocabListenState,
  lAt: number,
  lBy: string,
];

export interface VocabBaseRow {
  id: string;
  hash: string;
  entries: Record<string, VocabEntry>;
}

export interface VocabDeltaRow {
  id: string;
  entries: Record<string, VocabEntry>;
}

export interface VocabAnkiRow {
  id: string;
  updatedAt: number;
  deckNames: string[];
  words: string;
}

export interface VocabPeerCacheRow {
  id: typeof META_VOCAB_PEER_CACHE;
  byHash: Record<string, Record<string, VocabEntry>>;
}

export const VOCAB_BASE_PREFIX = 'vocab_base:';
export const VOCAB_DELTA_PREFIX = 'vocab_delta:';
export const VOCAB_ANKI_PREFIX = 'vocab_anki:';
export const META_VOCAB_PEER_CACHE = 'vocab_peer_cache';
export const META_VOCAB_MIGRATED = 'vocab_migrated';
export const META_VOCAB_PIC_MIGRATED = 'vocab_pic_migrated';
export const VOCAB_COMPACT_THRESHOLD = 500;
export const MAX_PEER_CACHE_HASHES = 32;

export const VALID_VOCAB_LANGS = new Set<string>(['en', 'es', 'fr', 'de', 'ja', 'no']);
export const SHA256_RE = /^[0-9a-f]{64}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isFiniteNonNeg = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

export function isVocabLang(lang: string): lang is DictLang {
  return VALID_VOCAB_LANGS.has(lang);
}

export function isValidVocabEntry(v: unknown): v is VocabEntry {
  if (!Array.isArray(v) || v.length !== 6) return false;
  const [r, rAt, rBy, l, lAt, lBy] = v;
  return (
    (r === 0 || r === 1 || r === 2 || r === 3 || r === 4) &&
    isFiniteNonNeg(rAt) &&
    typeof rBy === 'string' &&
    (l === 0 || l === 1 || l === 2) &&
    isFiniteNonNeg(lAt) &&
    typeof lBy === 'string'
  );
}

export function sameVocabEntry(a: VocabEntry | undefined, b: VocabEntry | undefined): boolean {
  if (!a || !b) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && a[5] === b[5];
}

export function sanitizeVocabMap(raw: unknown): Record<string, VocabEntry> {
  if (!isRecord(raw)) return {};
  const keys = Object.keys(raw).filter(k => k.length > 0 && k.length <= 200).sort();
  const out: Record<string, VocabEntry> = {};
  for (const k of keys) {
    const v = raw[k];
    if (isValidVocabEntry(v)) out[k] = [v[0], v[1], v[2], v[3], v[4], v[5]];
  }
  return out;
}

export function sanitizeVocabBaseRefs(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const lang of Object.keys(raw).sort()) {
    const h = raw[lang];
    if (isVocabLang(lang) && typeof h === 'string' && SHA256_RE.test(h)) out[lang] = h;
  }
  return out;
}

export function sanitizeVocabDeltaByLang(raw: unknown): Record<string, Record<string, VocabEntry>> {
  if (!isRecord(raw)) return {};
  const out: Record<string, Record<string, VocabEntry>> = {};
  for (const lang of Object.keys(raw).sort()) {
    if (!isVocabLang(lang)) continue;
    const clean = sanitizeVocabMap(raw[lang]);
    if (Object.keys(clean).length > 0) out[lang] = clean;
  }
  return out;
}

/** Dual-dimension independent LWW merge: read (r, rAt, rBy) and listen (l, lAt, lBy) never clobber each other. */
export function mergeVocabEntry(a: VocabEntry | undefined, b: VocabEntry | undefined): VocabEntry | undefined {
  if (!a) return b ? [b[0], b[1], b[2], b[3], b[4], b[5]] : undefined;
  if (!b) return [a[0], a[1], a[2], a[3], a[4], a[5]];
  const rCmp = compareStamp(a[1], a[2], b[1], b[2]);
  const rWinsA = rCmp !== 0 ? rCmp > 0 : a[0] >= b[0];
  const lCmp = compareStamp(a[4], a[5], b[4], b[5]);
  const lWinsA = lCmp !== 0 ? lCmp > 0 : a[3] >= b[3];
  return [
    rWinsA ? a[0] : b[0],
    rWinsA ? a[1] : b[1],
    rWinsA ? a[2] : b[2],
    lWinsA ? a[3] : b[3],
    lWinsA ? a[4] : b[4],
    lWinsA ? a[5] : b[5],
  ];
}

/** Deterministically merge any number of vocab maps with sorted keys (commutative, associative, idempotent). */
export function mergeVocabMaps(
  ...maps: (Record<string, VocabEntry> | undefined)[]
): Record<string, VocabEntry> {
  const acc: Record<string, VocabEntry> = {};
  for (const m of maps) {
    if (!m) continue;
    for (const [lemma, entry] of Object.entries(m)) {
      const merged = mergeVocabEntry(acc[lemma], entry);
      if (merged) acc[lemma] = merged;
    }
  }
  const sorted: Record<string, VocabEntry> = {};
  for (const k of Object.keys(acc).sort()) sorted[k] = acc[k];
  return sorted;
}

/** Entries in `effective` that differ from `base` (used to keep L1a `vocabDelta` minimal). */
export function diffVocabEntries(
  effective: Record<string, VocabEntry>,
  base?: Record<string, VocabEntry>,
): Record<string, VocabEntry> {
  const out: Record<string, VocabEntry> = {};
  for (const k of Object.keys(effective).sort()) {
    const e = effective[k];
    if (!sameVocabEntry(e, base?.[k])) out[k] = [e[0], e[1], e[2], e[3], e[4], e[5]];
  }
  return out;
}

export function entryDominatedBy(entry: VocabEntry, target: VocabEntry | undefined): boolean {
  if (!target) return false;
  const rOk = compareStamp(target[1], target[2], entry[1], entry[2]) >= 0;
  const lOk = compareStamp(target[4], target[5], entry[4], entry[5]) >= 0;
  return rOk && lOk;
}

/**
 * Step 4 of crash-recoverable compaction: remove ONLY entries whose `rAt <= cutTs && lAt <= cutTs`
 * and are already dominated by `newBase`. Any concurrent lookup/write during compaction survives.
 */
export function pruneCompactedDelta(
  liveDelta: Record<string, VocabEntry>,
  newBase: Record<string, VocabEntry>,
  cutTs: number,
): Record<string, VocabEntry> {
  const kept: Record<string, VocabEntry> = {};
  for (const k of Object.keys(liveDelta).sort()) {
    const e = liveDelta[k];
    if (e[1] <= cutTs && e[4] <= cutTs && entryDominatedBy(e, newBase[k])) continue;
    kept[k] = [e[0], e[1], e[2], e[3], e[4], e[5]];
  }
  return kept;
}

export function maxVocabTimestamp(...maps: (Record<string, VocabEntry> | undefined)[]): number {
  let max = 0;
  for (const m of maps) {
    if (!m) continue;
    for (const e of Object.values(m)) {
      if (e[1] > max) max = e[1];
      if (e[4] > max) max = e[4];
    }
  }
  return max;
}

/** Canonical sorted-key JSON representation of a vocab map for content-addressed SHA-256 hashing. */
export function canonicalVocabJson(entries: Record<string, VocabEntry>): string {
  const clean = sanitizeVocabMap(entries);
  return JSON.stringify(clean);
}

/** Produce canonical JSON and its SHA-256 hex digest. */
export function vocabBaseHash(entries: Record<string, VocabEntry>): { json: string; hash: string } {
  const json = canonicalVocabJson(entries);
  return { json, hash: sha256Hex(json) };
}

/** Strictly verify SHA-256 digest of raw vocab JSON before parsing (rejects any tampered payload). */
export function parseAndVerifyVocabBase(rawJson: string, expectedHash: string): Record<string, VocabEntry> | null {
  if (typeof rawJson !== 'string' || !SHA256_RE.test(expectedHash)) return null;
  if (sha256Hex(rawJson) !== expectedHash) return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!isRecord(parsed)) return null;
    return sanitizeVocabMap(parsed);
  } catch {
    return null;
  }
}

export interface ExtractedVocabMeta {
  bases: Record<string, VocabBaseRow>;
  deltas: Record<string, VocabDeltaRow>;
  anki: Record<string, VocabAnkiRow>;
  peerCache: Record<string, Record<string, VocabEntry>>;
  migrated: boolean;
  picMigrated: boolean;
}

/** Extract all vocab brain rows from `linguaclip_review.meta`. */
export function extractVocabFromReviewMeta(metaRows: Record<string, unknown>[]): ExtractedVocabMeta {
  const bases: Record<string, VocabBaseRow> = {};
  const deltas: Record<string, VocabDeltaRow> = {};
  const anki: Record<string, VocabAnkiRow> = {};
  const peerCache: Record<string, Record<string, VocabEntry>> = {};
  let migrated = false;
  let picMigrated = false;

  for (const row of metaRows) {
    if (!isRecord(row) || typeof row.id !== 'string') continue;
    const id = row.id;
    if (id === META_VOCAB_MIGRATED) {
      migrated = true;
    } else if (id === META_VOCAB_PIC_MIGRATED) {
      picMigrated = true;
    } else if (id.startsWith(VOCAB_BASE_PREFIX)) {
      const lang = id.slice(VOCAB_BASE_PREFIX.length);
      if (!isVocabLang(lang)) continue;
      const entries = sanitizeVocabMap(row.entries);
      const hash = typeof row.hash === 'string' && SHA256_RE.test(row.hash)
        ? row.hash
        : (Object.keys(entries).length > 0 ? vocabBaseHash(entries).hash : '');
      if (hash && Object.keys(entries).length > 0) bases[lang] = { id, hash, entries };
    } else if (id.startsWith(VOCAB_DELTA_PREFIX)) {
      const lang = id.slice(VOCAB_DELTA_PREFIX.length);
      if (!isVocabLang(lang)) continue;
      const entries = sanitizeVocabMap(row.entries);
      if (Object.keys(entries).length > 0) deltas[lang] = { id, entries };
    } else if (id.startsWith(VOCAB_ANKI_PREFIX)) {
      const lang = id.slice(VOCAB_ANKI_PREFIX.length);
      if (!isVocabLang(lang)) continue;
      const words = typeof row.words === 'string' ? row.words : '';
      const deckNames = Array.isArray(row.deckNames) ? row.deckNames.filter((x): x is string => typeof x === 'string') : [];
      const updatedAt = isFiniteNonNeg(row.updatedAt) ? row.updatedAt : 0;
      if (words) anki[lang] = { id, updatedAt, deckNames, words };
    } else if (id === META_VOCAB_PEER_CACHE && isRecord(row.byHash)) {
      for (const [h, m] of Object.entries(row.byHash)) {
        if (SHA256_RE.test(h) && isRecord(m)) peerCache[h] = sanitizeVocabMap(m);
      }
    }
  }
  return { bases, deltas, anki, peerCache, migrated, picMigrated };
}

export interface VocabMergeOutput {
  vocabBase: Record<string, string>;
  vocabDelta: Record<string, Record<string, VocabEntry>>;
  neededVocabHashes: string[];
  activeVocabHashes: string[];
  adoptedVocabBases: Record<string, { hash: string; entries: Record<string, VocabEntry> }>;
  vocabChanged: boolean;
}

/** Merge `vocabBase` and `vocabDelta` deterministically across `local` and `validPeers`. */
export function mergeVocabSnapshots(args: {
  local: DeviceSnapshot;
  validPeers: DeviceSnapshot[];
  activePeers: DeviceSnapshot[];
  vocabEntriesByHash?: Record<string, Record<string, VocabEntry>>;
}): VocabMergeOutput {
  const { local, validPeers, activePeers } = args;
  const known = args.vocabEntriesByHash ?? {};
  const localBaseRefs = sanitizeVocabBaseRefs(local.vocabBase);
  const localDeltas = sanitizeVocabDeltaByLang(local.vocabDelta);
  const localOwnedHashes = new Set(Object.values(localBaseRefs));

  const neededSet = new Set<string>();
  const activeSet = new Set<string>(Object.values(localBaseRefs));
  const langs = new Set<string>([...Object.keys(localBaseRefs), ...Object.keys(localDeltas)]);

  for (const p of validPeers) {
    const pBase = sanitizeVocabBaseRefs(p.vocabBase);
    const pDelta = sanitizeVocabDeltaByLang(p.vocabDelta);
    for (const [lang, hash] of Object.entries(pBase)) {
      if (known[hash] || localOwnedHashes.has(hash)) langs.add(lang);
    }
    for (const lang of Object.keys(pDelta)) langs.add(lang);
  }
  for (const ap of activePeers) {
    for (const [lang, hash] of Object.entries(sanitizeVocabBaseRefs(ap.vocabBase))) {
      langs.add(lang);
      activeSet.add(hash);
      if (!known[hash] && !localOwnedHashes.has(hash)) neededSet.add(hash);
    }
  }

  const outBase: Record<string, string> = {};
  const outDelta: Record<string, Record<string, VocabEntry>> = {};
  const adoptedVocabBases: Record<string, { hash: string; entries: Record<string, VocabEntry> }> = {};
  let vocabChanged = false;

  for (const lang of Array.from(langs).sort()) {
    const localHash = localBaseRefs[lang];
    const localBaseEntries = localHash ? known[localHash] : undefined;
    const localDeltaEntries = localDeltas[lang] ?? {};
    const localEffective = mergeVocabMaps(localBaseEntries, localDeltaEntries);

    const peerBaseMaps: Record<string, VocabEntry>[] = [];
    const resolvedPeerCandidates: { hash: string; entries: Record<string, VocabEntry>; size: number }[] = [];
    const peerDeltaMaps: Record<string, VocabEntry>[] = [];

    for (const p of validPeers) {
      const pHash = sanitizeVocabBaseRefs(p.vocabBase)[lang];
      if (pHash && known[pHash]) {
        peerBaseMaps.push(known[pHash]);
        resolvedPeerCandidates.push({ hash: pHash, entries: known[pHash], size: Object.keys(known[pHash]).length });
      }
      const pd = sanitizeVocabDeltaByLang(p.vocabDelta)[lang];
      if (pd) peerDeltaMaps.push(pd);
    }

    let chosenHash = localHash;
    let chosenBaseEntries = localBaseEntries;
    if (!chosenHash && resolvedPeerCandidates.length > 0) {
      resolvedPeerCandidates.sort((a, b) => (b.size - a.size) || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
      const best = resolvedPeerCandidates[0];
      chosenHash = best.hash;
      chosenBaseEntries = best.entries;
      adoptedVocabBases[lang] = { hash: best.hash, entries: best.entries };
      activeSet.add(best.hash);
    }

    const mergedAll = mergeVocabMaps(localBaseEntries, localDeltaEntries, ...peerBaseMaps, ...peerDeltaMaps);
    const nextDelta = chosenBaseEntries ? diffVocabEntries(mergedAll, chosenBaseEntries) : mergedAll;

    if (chosenHash) outBase[lang] = chosenHash;
    if (Object.keys(nextDelta).length > 0) outDelta[lang] = nextDelta;

    if (chosenHash !== localHash) {
      vocabChanged = true;
    } else {
      const mergedKeys = Object.keys(mergedAll);
      const localKeys = Object.keys(localEffective);
      if (mergedKeys.length !== localKeys.length || mergedKeys.some(k => !sameVocabEntry(mergedAll[k], localEffective[k]))) {
        vocabChanged = true;
      }
    }
  }

  return {
    vocabBase: outBase,
    vocabDelta: outDelta,
    neededVocabHashes: Array.from(neededSet).sort(),
    activeVocabHashes: Array.from(activeSet).sort(),
    adoptedVocabBases,
    vocabChanged,
  };
}

/** Prune peer base cache to active hashes (bounded by MAX_PEER_CACHE_HASHES). */
export function prunePeerCache(
  current: Record<string, Record<string, VocabEntry>>,
  added: Record<string, Record<string, VocabEntry>> | undefined,
  activeHashes: Iterable<string>,
): Record<string, Record<string, VocabEntry>> {
  const active = new Set<string>(activeHashes);
  const combined: Record<string, Record<string, VocabEntry>> = { ...current, ...(added ?? {}) };
  const keptKeys = Object.keys(combined).filter(h => SHA256_RE.test(h) && (active.size === 0 || active.has(h))).sort();
  const out: Record<string, Record<string, VocabEntry>> = {};
  for (const h of keptKeys.slice(-MAX_PEER_CACHE_HASHES)) out[h] = combined[h];
  return out;
}

export interface PlannedCompaction {
  lang: DictLang;
  newHash: string;
  newJson: string;
  newBase: Record<string, VocabEntry>;
  compactCutTs: number;
}

/** Plan crash-recoverable compaction for any language whose `vocab_delta` >= `threshold` (default 500). */
export function planVocabCompactions(args: {
  localBases: Record<string, VocabBaseRow>;
  localDeltas: Record<string, VocabDeltaRow>;
  peers: DeviceSnapshot[];
  knownBasesByHash: Record<string, Record<string, VocabEntry>>;
  threshold?: number;
  now?: number;
}): PlannedCompaction[] {
  const threshold = args.threshold ?? VOCAB_COMPACT_THRESHOLD;
  const activePeers = args.peers.filter(
    p => p.v <= SYNC_FORMAT && (args.now === undefined || Math.max(p.exportedAt, p.lastMergedAt) >= args.now - ACTIVE_PEER_WINDOW_MS),
  );
  const out: PlannedCompaction[] = [];
  for (const lang of Object.keys(args.localDeltas).sort()) {
    if (!isVocabLang(lang)) continue;
    const localDelta = args.localDeltas[lang]?.entries ?? {};
    if (Object.keys(localDelta).length < threshold) continue;
    const peerBases: Record<string, VocabEntry>[] = [];
    const peerDeltas: Record<string, VocabEntry>[] = [];
    let missingPeerBase = false;
    for (const p of activePeers) {
      const pHash = sanitizeVocabBaseRefs(p.vocabBase)[lang];
      if (pHash) {
        const resolved = args.knownBasesByHash[pHash];
        if (!resolved) { missingPeerBase = true; break; }
        peerBases.push(resolved);
      }
      const pd = sanitizeVocabDeltaByLang(p.vocabDelta)[lang];
      if (pd) peerDeltas.push(pd);
    }
    if (missingPeerBase) continue;
    const localBase = args.localBases[lang]?.entries;
    const compactCutTs = maxVocabTimestamp(localBase, localDelta);
    const newBase = mergeVocabMaps(localBase, localDelta, ...peerBases, ...peerDeltas);
    const { json: newJson, hash: newHash } = vocabBaseHash(newBase);
    out.push({ lang, newHash, newJson, newBase, compactCutTs });
  }
  return out;
}
