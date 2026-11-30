// 跨语言永久月度稀疏成长账本（B2.2）：9 维技能桶 CRDT、月度双维词汇快照、事实里程碑与 IDB 持久化（零 Tauri 依赖）。
import { getSyncDeviceId } from './syncConfig';
import { notifySyncDirty } from './syncMeta';
import { extractVocabFromReviewMeta, mergeVocabEntry, VALID_VOCAB_LANGS } from './vocabSync';

export type SkillKey = 'dictation' | 'watch' | 'listen' | 'read' | 'speak' | 'review';
// 9 维：[听写秒, 看剧秒, 精听秒, 阅读秒, 口语秒, 复习秒, 完成句数, 阅读词数, 开口句数]
export type SkillTuple = [number, number, number, number, number, number, number, number, number];
export type LedgerDev = Record<string, Record<string, Record<string, SkillTuple>>>; // [YYYY-MM][devId][lang]
export type VocabMonthly = Record<string, Record<string, [known: number, listenKnown: number]>>; // [YYYY-MM][lang]
export type LedgerMetricKind = 'linesDone' | 'wordsRead' | 'spokenLines';

export interface LedgerSnapshotData { ledger: LedgerDev; vocabMonthly: VocabMonthly; }
export interface MonthlySeriesPoint {
  month: string; totalSec: number; listenSec: number; readSec: number; speakSec: number; reviewSec: number;
  linesDone: number; wordsRead: number; spokenLines: number;
}
export interface LedgerSummary {
  totalSec: number; dictationSec: number; watchSec: number; listenSec: number; readSec: number; speakSec: number; reviewSec: number;
  listeningTotalSec: number; linesDone: number; wordsRead: number; spokenLines: number;
  activeMonths: number; languages: string[]; monthly: MonthlySeriesPoint[];
}
export interface VocabTrendPoint { month: string; known: number; listenKnown: number; }
export interface FactualMilestone {
  id: string;
  kind: 'listenHours' | 'vocabKnown' | 'vocabListen' | 'linesDone' | 'readWords' | 'spokenLines';
  threshold: number; current: number; reached: boolean;
}

export const META_SYNC_LEDGER = 'sync_ledger';
export const SKILL_INDEX: Record<SkillKey, number> = { dictation: 0, watch: 1, listen: 2, read: 3, speak: 4, review: 5 };
export const METRIC_INDEX: Record<LedgerMetricKind, number> = { linesDone: 6, wordsRead: 7, spokenLines: 8 };

const REVIEW_DB = 'linguaclip_review', MONTH_RE = /^\d{4}-\d{2}$/, LANG_RE = /^[a-z]{2,8}$/, TUPLE_LEN = 9;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonNegInt = (v: unknown): number => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };

/** Local `YYYY-MM` month key. */
export function monthOf(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function normalizeLedgerLang(lang?: string | null): string {
  if (typeof lang !== 'string') return 'other';
  const cleaned = lang.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  return LANG_RE.test(cleaned) ? cleaned : 'other';
}

export const zeroSkillTuple = (): SkillTuple => [0, 0, 0, 0, 0, 0, 0, 0, 0];

export function sanitizeSkillTuple(raw: unknown): SkillTuple | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = zeroSkillTuple();
  let any = false;
  for (let i = 0; i < TUPLE_LEN; i++) { const v = nonNegInt(raw[i]); out[i] = v; if (v > 0) any = true; }
  return any ? out : null;
}

export function mergeSkillTuple(a: SkillTuple | undefined, b: SkillTuple | undefined): SkillTuple {
  const out = zeroSkillTuple();
  for (let i = 0; i < TUPLE_LEN; i++) out[i] = Math.max(a ? nonNegInt(a[i]) : 0, b ? nonNegInt(b[i]) : 0);
  return out;
}

export function sanitizeLedgerDev(raw: unknown): LedgerDev {
  if (!isRecord(raw)) return {};
  const out: LedgerDev = {};
  for (const month of Object.keys(raw).sort()) {
    if (!MONTH_RE.test(month) || !isRecord(raw[month])) continue;
    const byDev: Record<string, Record<string, SkillTuple>> = {}, rawMonth = raw[month] as Record<string, unknown>;
    for (const devId of Object.keys(rawMonth).sort()) {
      if (!devId || devId.length > 80 || !isRecord(rawMonth[devId])) continue;
      const byLang: Record<string, SkillTuple> = {}, rawDev = rawMonth[devId] as Record<string, unknown>;
      for (const lang of Object.keys(rawDev).sort()) {
        const cleanLang = normalizeLedgerLang(lang), tup = sanitizeSkillTuple(rawDev[lang]);
        if (tup) byLang[cleanLang] = byLang[cleanLang] ? mergeSkillTuple(byLang[cleanLang], tup) : tup;
      }
      if (Object.keys(byLang).length > 0) byDev[devId] = Object.fromEntries(Object.keys(byLang).sort().map(l => [l, byLang[l]]));
    }
    if (Object.keys(byDev).length > 0) out[month] = byDev;
  }
  return out;
}

export function sanitizeVocabMonthly(raw: unknown): VocabMonthly {
  if (!isRecord(raw)) return {};
  const out: VocabMonthly = {};
  for (const month of Object.keys(raw).sort()) {
    if (!MONTH_RE.test(month) || !isRecord(raw[month])) continue;
    const byLang: Record<string, [number, number]> = {};
    const rawMonth = raw[month] as Record<string, unknown>;
    for (const lang of Object.keys(rawMonth).sort()) {
      const val = rawMonth[lang];
      if (!Array.isArray(val) || val.length < 2) continue;
      const known = nonNegInt(val[0]), listenKnown = nonNegInt(val[1]);
      if (known === 0 && listenKnown === 0) continue;
      const cleanLang = normalizeLedgerLang(lang), prev = byLang[cleanLang];
      byLang[cleanLang] = prev ? [Math.max(prev[0], known), Math.max(prev[1], listenKnown)] : [known, listenKnown];
    }
    if (Object.keys(byLang).length > 0) {
      out[month] = Object.fromEntries(Object.keys(byLang).sort().map(l => [l, byLang[l]]));
    }
  }
  return out;
}

/** Element-wise Math.max G-Counter merge across all 9 tuple slots (commutative, associative, idempotent). */
export function mergeLedgerDev(...ledgers: (LedgerDev | undefined)[]): LedgerDev {
  const acc: LedgerDev = {};
  for (const src of ledgers) {
    if (!src) continue;
    for (const [month, byDev] of Object.entries(sanitizeLedgerDev(src))) {
      const mOut = (acc[month] ??= {});
      for (const [devId, byLang] of Object.entries(byDev)) {
        const dOut = (mOut[devId] ??= {});
        for (const [lang, tup] of Object.entries(byLang)) {
          dOut[lang] = dOut[lang] ? mergeSkillTuple(dOut[lang], tup) : ([...tup] as SkillTuple);
        }
      }
    }
  }
  return sanitizeLedgerDev(acc);
}

/** Element-wise Math.max merge on `[known, listenKnown]` monthly snapshots. */
export function mergeVocabMonthly(...maps: (VocabMonthly | undefined)[]): VocabMonthly {
  const acc: VocabMonthly = {};
  for (const src of maps) {
    if (!src) continue;
    for (const [month, byLang] of Object.entries(sanitizeVocabMonthly(src))) {
      const mOut = (acc[month] ??= {});
      for (const [lang, pair] of Object.entries(byLang)) {
        const prev = mOut[lang];
        mOut[lang] = prev ? [Math.max(prev[0], pair[0]), Math.max(prev[1], pair[1])] : [pair[0], pair[1]];
      }
    }
  }
  return sanitizeVocabMonthly(acc);
}

export const sameLedgerDev = (a: LedgerDev, b: LedgerDev): boolean =>
  JSON.stringify(sanitizeLedgerDev(a)) === JSON.stringify(sanitizeLedgerDev(b));

export const sameVocabMonthly = (a: VocabMonthly, b: VocabMonthly): boolean =>
  JSON.stringify(sanitizeVocabMonthly(a)) === JSON.stringify(sanitizeVocabMonthly(b));

export function extractLedgerFromReviewMeta(metaRows: Record<string, unknown>[]): LedgerSnapshotData {
  for (const row of metaRows) {
    if (isRecord(row) && row.id === META_SYNC_LEDGER) {
      return { ledger: sanitizeLedgerDev(row.ledger), vocabMonthly: sanitizeVocabMonthly(row.vocabMonthly) };
    }
  }
  return { ledger: {}, vocabMonthly: {} };
}

/** Compute live `[known, listenKnown]` per language from raw `linguaclip_review.meta` vocab rows. */
export function computeVocabStatsFromMeta(metaRows: Record<string, unknown>[]): Record<string, [number, number]> {
  const ext = extractVocabFromReviewMeta(metaRows);
  const out: Record<string, [number, number]> = {};
  for (const lang of VALID_VOCAB_LANGS) {
    const base = ext.bases[lang]?.entries ?? {}, delta = ext.deltas[lang]?.entries ?? {};
    const ankiSet = new Set((ext.anki[lang]?.words ?? '').split(/\r?\n/).map(w => w.trim()).filter(Boolean));
    let known = 0, listenKnown = 0;
    for (const lemma of new Set<string>([...Object.keys(base), ...Object.keys(delta), ...ankiSet])) {
      const merged = mergeVocabEntry(base[lemma], delta[lemma]);
      const inAnki = ankiSet.has(lemma);
      const effR = merged ? (inAnki && merged[0] === 0 ? 3 : merged[0]) : (inAnki ? 3 : 0);
      if (effR === 3 || effR === 4) known++;
      if (merged && merged[3] === 2) listenKnown++;
    }
    if (known > 0 || listenKnown > 0) out[lang] = [known, listenKnown];
  }
  return out;
}

export function listLedgerLanguages(ledger: LedgerDev, vocabMonthly: VocabMonthly = {}): string[] {
  const langs = new Set<string>();
  for (const byDev of Object.values(ledger)) for (const byLang of Object.values(byDev)) for (const l of Object.keys(byLang)) langs.add(l);
  for (const byLang of Object.values(vocabMonthly)) for (const l of Object.keys(byLang)) langs.add(l);
  return Array.from(langs).sort((a, b) => (a === 'other' ? 1 : b === 'other' ? -1 : a.localeCompare(b)));
}

/** Pure query helper: aggregate cumulative hours, output counts, and monthly series (optionally per language). */
export function summarizeLedger(ledger: LedgerDev, langFilter?: string): LedgerSummary {
  const filter = langFilter && langFilter !== 'all' ? normalizeLedgerLang(langFilter) : null;
  const clean = sanitizeLedgerDev(ledger), languages = listLedgerLanguages(clean);
  let dictationSec = 0, watchSec = 0, listenSec = 0, readSec = 0, speakSec = 0, reviewSec = 0;
  let linesDone = 0, wordsRead = 0, spokenLines = 0;
  const monthly: MonthlySeriesPoint[] = [];

  for (const month of Object.keys(clean).sort()) {
    let mD = 0, mW = 0, mL = 0, mR = 0, mS = 0, mV = 0, mLines = 0, mWords = 0, mSpoken = 0;
    for (const byLang of Object.values(clean[month])) {
      for (const [lang, tup] of Object.entries(byLang)) {
        if (filter && lang !== filter) continue;
        mD += tup[0]; mW += tup[1]; mL += tup[2]; mR += tup[3]; mS += tup[4]; mV += tup[5];
        mLines += tup[6]; mWords += tup[7]; mSpoken += tup[8];
      }
    }
    const mTotal = mD + mW + mL + mR + mS + mV;
    if (mTotal === 0 && mLines === 0 && mWords === 0 && mSpoken === 0) continue;
    dictationSec += mD; watchSec += mW; listenSec += mL; readSec += mR; speakSec += mS; reviewSec += mV;
    linesDone += mLines; wordsRead += mWords; spokenLines += mSpoken;
    monthly.push({
      month, totalSec: mTotal, listenSec: mD + mW + mL, readSec: mR, speakSec: mS, reviewSec: mV,
      linesDone: mLines, wordsRead: mWords, spokenLines: mSpoken,
    });
  }
  const listeningTotalSec = dictationSec + watchSec + listenSec;
  return {
    totalSec: listeningTotalSec + readSec + speakSec + reviewSec,
    dictationSec, watchSec, listenSec, readSec, speakSec, reviewSec, listeningTotalSec,
    linesDone, wordsRead, spokenLines, activeMonths: monthly.length, languages, monthly,
  };
}

/** Monthly "看得懂 / 听得出" trend (`'all'` carries forward each language's latest snapshot). */
export function computeVocabTrend(vocabMonthly: VocabMonthly, langFilter?: string): VocabTrendPoint[] {
  const clean = sanitizeVocabMonthly(vocabMonthly), months = Object.keys(clean).sort();
  if (months.length === 0) return [];
  const filter = langFilter && langFilter !== 'all' ? normalizeLedgerLang(langFilter) : null;
  if (filter) {
    return months.filter(m => !!clean[m][filter]).map(m => ({ month: m, known: clean[m][filter][0], listenKnown: clean[m][filter][1] }));
  }
  const latest = new Map<string, [number, number]>(), out: VocabTrendPoint[] = [];
  for (const month of months) {
    for (const [lang, pair] of Object.entries(clean[month])) {
      const prev = latest.get(lang);
      latest.set(lang, prev ? [Math.max(prev[0], pair[0]), Math.max(prev[1], pair[1])] : [pair[0], pair[1]]);
    }
    let known = 0, listenKnown = 0;
    for (const [k, l] of latest.values()) { known += k; listenKnown += l; }
    if (known > 0 || listenKnown > 0) out.push({ month, known, listenKnown });
  }
  return out;
}

const MILESTONE_SPECS: ReadonlyArray<{
  kind: FactualMilestone['kind']; thresholds: readonly number[];
  valueOf: (s: LedgerSummary, v: { known: number; listenKnown: number }) => number;
}> = [
  { kind: 'listenHours', thresholds: [1, 10, 50, 100, 500], valueOf: s => Math.floor(s.listeningTotalSec / 360) / 10 },
  { kind: 'vocabKnown', thresholds: [100, 500, 1000, 3000, 5000], valueOf: (_s, v) => v.known },
  { kind: 'vocabListen', thresholds: [100, 500, 1000, 2000], valueOf: (_s, v) => v.listenKnown },
  { kind: 'linesDone', thresholds: [100, 500, 1000, 5000], valueOf: s => s.linesDone },
  { kind: 'readWords', thresholds: [5000, 20000, 100000], valueOf: s => s.wordsRead },
  { kind: 'spokenLines', thresholds: [50, 200, 1000], valueOf: s => s.spokenLines },
];

/** Pure factual milestones ONLY — strictly zero streaks, zero penalties, zero XP/leaderboards. */
export function computeFactualMilestones(
  summary: LedgerSummary,
  vocabStats: { known: number; listenKnown: number },
): FactualMilestone[] {
  return MILESTONE_SPECS.flatMap(spec => {
    const current = Math.max(0, spec.valueOf(summary, vocabStats));
    return spec.thresholds.map(threshold => ({
      id: `${spec.kind}:${threshold}`, kind: spec.kind, threshold, current, reached: current >= threshold,
    }));
  });
}

// --- IndexedDB persistence (`linguaclip_review.meta['sync_ledger']`) ---

let ledgerCache: LedgerSnapshotData = { ledger: {}, vocabMonthly: {} };
let ledgerDbp: Promise<IDBDatabase> | null = null;
let lastVocabAutoDay = '';
let writeQueue: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

const dayKeyOf = (now: number): string => {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const notifyListeners = () => listeners.forEach(fn => { try { fn(); } catch { /* isolate */ } });
export const subscribeLedger = (fn: () => void): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const getLedgerCache = (): LedgerSnapshotData => ledgerCache;
export function resetLedgerCache(): void {
  const prev = ledgerDbp;
  ledgerDbp = null;
  lastVocabAutoDay = '';
  ledgerCache = { ledger: {}, vocabMonthly: {} };
  if (prev) void prev.then(db => { if (typeof db.close === 'function') db.close(); }).catch(() => {});
  notifyListeners();
}

function enqueueLedgerWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(() => undefined, () => undefined);
  return next;
}

const openLedgerDB = (): Promise<IDBDatabase> => {
  if (ledgerDbp) return ledgerDbp;
  const p = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(REVIEW_DB, 1);
    req.onupgradeneeded = () => {
      for (const n of ['cards', 'meta']) if (!req.result.objectStoreNames.contains(n)) req.result.createObjectStore(n, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { if (ledgerDbp === p) ledgerDbp = null; };
      db.onversionchange = () => { if (ledgerDbp === p) ledgerDbp = null; if (typeof db.close === 'function') db.close(); };
      resolve(db);
    };
    req.onerror = () => {
      if (ledgerDbp === p) ledgerDbp = null;
      reject(req.error ?? new Error('Failed to open review database'));
    };
  });
  ledgerDbp = p;
  return p;
};

const settleTx = (tx: IDBTransaction): Promise<void> => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('Ledger write failed'));
});

export async function refreshLedgerCache(): Promise<LedgerSnapshotData> {
  if (typeof indexedDB === 'undefined') return ledgerCache;
  const db = await openLedgerDB();
  const tx = db.transaction(['meta'], 'readonly');
  const req = tx.objectStore('meta').get(META_SYNC_LEDGER);
  await settleTx(tx);
  ledgerCache = req.result ? extractLedgerFromReviewMeta([req.result as Record<string, unknown>]) : { ledger: {}, vocabMonthly: {} };
  notifyListeners();
  return ledgerCache;
}
export const loadLedger = (): Promise<LedgerSnapshotData> => refreshLedgerCache();

async function updateLedgerMeta<T>(
  readAllMeta: boolean,
  edit: (cur: LedgerSnapshotData, allRows: Record<string, unknown>[]) => { next: LedgerSnapshotData; changed: boolean; extra: T },
): Promise<{ data: LedgerSnapshotData; changed: boolean; extra: T }> {
  return enqueueLedgerWrite(async () => {
    const db = await openLedgerDB();
    const tx = db.transaction(['meta'], 'readwrite');
    const store = tx.objectStore('meta');
    const req = readAllMeta ? store.getAll() : store.get(META_SYNC_LEDGER);
    let out!: { next: LedgerSnapshotData; changed: boolean; extra: T };
    req.onsuccess = () => {
      const rows = readAllMeta ? ((req.result as Record<string, unknown>[] | undefined) ?? []) : (req.result ? [req.result as Record<string, unknown>] : []);
      out = edit(extractLedgerFromReviewMeta(rows), rows);
      if (out.changed) store.put({ id: META_SYNC_LEDGER, ledger: out.next.ledger, vocabMonthly: out.next.vocabMonthly });
    };
    await settleTx(tx);
    ledgerCache = out.next;
    notifyListeners();
    if (out.changed) notifySyncDirty();
    return { data: out.next, changed: out.changed, extra: out.extra };
  });
}

async function mutateLedgerSlot(slotIndex: number, delta: number, lang?: string | null, now = Date.now()): Promise<void> {
  const inc = nonNegInt(delta);
  if (inc <= 0 || slotIndex < 0 || slotIndex >= TUPLE_LEN || typeof indexedDB === 'undefined') return;
  const month = monthOf(now), day = dayKeyOf(now), devId = getSyncDeviceId(), normLang = normalizeLedgerLang(lang);
  const wantVocabAuto = day !== lastVocabAutoDay;
  await updateLedgerMeta(wantVocabAuto, (cur, rows) => {
    const byLang = ((cur.ledger[month] ??= {})[devId] ??= {});
    const tup = byLang[normLang] ? ([...byLang[normLang]] as SkillTuple) : zeroSkillTuple();
    tup[slotIndex] += inc;
    byLang[normLang] = tup;
    let vocabMonthly = cur.vocabMonthly;
    if (wantVocabAuto) {
      const liveVocab = computeVocabStatsFromMeta(rows);
      if (Object.keys(liveVocab).length > 0) vocabMonthly = mergeVocabMonthly(vocabMonthly, { [month]: liveVocab });
    }
    return { next: { ledger: sanitizeLedgerDev(cur.ledger), vocabMonthly }, changed: true, extra: undefined };
  });
  if (wantVocabAuto) lastVocabAutoDay = day;
}

export const recordLedgerTick = (skill: SkillKey, seconds: number, lang?: string | null, now = Date.now()): Promise<void> =>
  mutateLedgerSlot(SKILL_INDEX[skill], seconds, lang, now);

export const recordLedgerMetric = (kind: LedgerMetricKind, count: number, lang?: string | null, now = Date.now()): Promise<void> =>
  mutateLedgerSlot(METRIC_INDEX[kind], count, lang, now);

/** Monotonically record current-month `[known, listenKnown]` counts into `sync_ledger.vocabMonthly`. */
export async function snapshotVocabMonthly(countsByLang: Record<string, [number, number]>, now = Date.now()): Promise<boolean> {
  if (typeof indexedDB === 'undefined' || Object.keys(countsByLang).length === 0) return false;
  const incoming: VocabMonthly = { [monthOf(now)]: countsByLang };
  const res = await updateLedgerMeta(false, cur => {
    const merged = mergeVocabMonthly(cur.vocabMonthly, incoming);
    return { next: { ledger: cur.ledger, vocabMonthly: merged }, changed: !sameVocabMonthly(cur.vocabMonthly, merged), extra: undefined };
  });
  return res.changed;
}

/** Read live vocab brain rows + persist monotonically into current month's `vocabMonthly` in one atomic tx. */
export async function syncVocabMonthlyFromReviewMeta(now = Date.now()): Promise<{
  data: LedgerSnapshotData; currentVocab: Record<string, [number, number]>;
}> {
  if (typeof indexedDB === 'undefined') return { data: ledgerCache, currentVocab: {} };
  const month = monthOf(now), day = dayKeyOf(now);
  const res = await updateLedgerMeta(true, (cur, rows) => {
    const currentVocab = computeVocabStatsFromMeta(rows);
    const merged = Object.keys(currentVocab).length > 0 ? mergeVocabMonthly(cur.vocabMonthly, { [month]: currentVocab }) : cur.vocabMonthly;
    return { next: { ledger: cur.ledger, vocabMonthly: merged }, changed: !sameVocabMonthly(cur.vocabMonthly, merged), extra: currentVocab };
  });
  lastVocabAutoDay = day;
  return { data: res.data, currentVocab: res.extra };
}

// --- Persistent reading word-count deduplication (per material, optional chapter/section) ---

export const READ_WORDS_COUNTED_KEY = 'linguaclip_read_words_counted';
const MAX_READ_COUNTED_KEYS = 2000;

export function readWordsCountKey(recordId: string, opts?: { chapter?: number; section?: number }): string {
  const base = opts?.chapter !== undefined ? `${recordId}:ch${opts.chapter}` : recordId;
  return opts?.section !== undefined && opts.section >= 0 ? `${base}#s${opts.section}` : base;
}

function loadReadCountedSet(): Set<string> {
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = JSON.parse(localStorage.getItem(READ_WORDS_COUNTED_KEY) || '[]');
    return Array.isArray(raw) ? new Set(raw.filter((x): x is string => typeof x === 'string' && x.length > 0)) : new Set();
  } catch {
    return new Set();
  }
}

function saveReadCountedSet(set: Set<string>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(READ_WORDS_COUNTED_KEY, JSON.stringify(Array.from(set).slice(-MAX_READ_COUNTED_KEYS)));
  } catch { /* quota */ }
}

export function hasCountedReadWords(recordId: string, opts?: { chapter?: number; section?: number }): boolean {
  if (!recordId) return true;
  const set = loadReadCountedSet();
  const base = readWordsCountKey(recordId, { chapter: opts?.chapter });
  if (set.has(base)) return true;
  return opts?.section !== undefined && opts.section >= 0 ? set.has(readWordsCountKey(recordId, opts)) : false;
}

/** Check-and-persist whether this material (or section/chapter) has already been counted for `wordsRead`. */
export function claimReadWordsCount(recordId: string, opts?: { chapter?: number; section?: number }): boolean {
  if (!recordId) return false;
  const set = loadReadCountedSet();
  const base = readWordsCountKey(recordId, { chapter: opts?.chapter });
  const key = readWordsCountKey(recordId, opts);
  if (set.has(base) || set.has(key)) return false;
  set.add(key);
  saveReadCountedSet(set);
  return true;
}
