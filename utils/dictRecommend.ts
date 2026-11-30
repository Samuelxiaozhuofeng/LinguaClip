// Recommended Yomitan local dictionaries (definitions + pure-meta frequency/pitch packs)
// and pure formatting / meta aggregation helpers shared across desktop, Android, and PWA.
// Kept free of Tauri / runtime imports so PWA builds can import it safely.
import type { DictEntry, DictLang } from './dictionary';
import type { LocalDict } from './desktop';

export interface Recommended {
  lang: DictLang;
  title: string;
  gloss: 'zh' | 'en';
  mb: number;
  urls: string[];
  kind?: 'def' | 'freq' | 'pitch';
}

export interface DictFreqMeta {
  dict: string;
  label: string;
  value?: number;
  reading?: string;
}

export interface DictPitchMeta {
  dict: string;
  reading?: string;
  positions: number[];
}

export interface DictEntryMeta {
  freq?: DictFreqMeta[];
  pitch?: DictPitchMeta[];
}

export type DictEntryWithMeta = DictEntry & { meta?: DictEntryMeta };

export const DICT_LANGS: DictLang[] = ['en', 'es', 'fr', 'de', 'ja'];

export const DICT_ERRORS = [
  'badZip', 'nested', 'badIndex', 'badRow', 'tooBig', 'noTerms',
  'busy', 'already', 'sameName', 'net', 'disk', 'gone',
] as const;

export const formatMb = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1e6))} MB`;

// "JMdict [2026-09-29]" → "JMdict", matching dicts_import.rs base_title.
export const dictLabel = (title: string): string => title.replace(/\s*\[\d{4}-\d{2}-\d{2}\]\s*$/, '');

// wty is on Hugging Face (blocked in mainland China → hf-mirror.com, same path).
const wty = (src: DictLang, tgt: 'zh' | 'en', mb: number): Recommended => {
  const path = `datasets/daxida/wty-release/resolve/main/latest/dict/${src}/${tgt}/wty-${src}-${tgt}.zip`;
  return {
    lang: src,
    title: `wty-${src}-${tgt}`,
    gloss: tgt,
    mb,
    urls: [`https://huggingface.co/${path}`, `https://hf-mirror.com/${path}`],
    kind: 'def',
  };
};

export const RECOMMENDED: Recommended[] = [
  { lang: 'ja', title: 'Jitendex.org', gloss: 'en', mb: 38, kind: 'def', urls: ['https://github.com/stephenmk/stephenmk.github.io/releases/latest/download/jitendex-yomitan.zip'] },
  wty('ja', 'zh', 7),
  { lang: 'ja', title: 'JPDB v2.2 Freq', gloss: 'en', mb: 6, kind: 'freq', urls: ['https://github.com/Kuuube/yomitan-dictionaries/raw/main/dictionaries/JPDB_v2.2_Frequency_Kana_2024-10-13.zip'] },
  { lang: 'ja', title: 'BCCWJ Freq', gloss: 'en', mb: 3, kind: 'freq', urls: ['https://github.com/Kuuube/yomitan-dictionaries/raw/main/dictionaries/BCCWJ_SUW_LUW_combined.zip'] },
  { lang: 'ja', title: 'Kanjium Pitch', gloss: 'en', mb: 2, kind: 'pitch', urls: ['https://github.com/yomidevs/yomitan-pitch-accent-dictionary/releases/latest/download/kanjium.zip'] },
  wty('es', 'zh', 3), wty('es', 'en', 22),
  wty('fr', 'zh', 3), wty('fr', 'en', 11),
  wty('de', 'zh', 6), wty('de', 'en', 17),
  wty('en', 'zh', 5), wty('en', 'en', 108),
  { lang: 'en', title: 'English Frequency', gloss: 'en', mb: 2, kind: 'freq', urls: ['https://github.com/Kuuube/yomitan-dictionaries/raw/main/dictionaries/En_Freq_Dict.zip'] },
];

// An English interface lists English definitions + freq/pitch packs; a Chinese one lists both, Chinese first, then meta packs.
export const recommendedFor = (ui: 'zh' | 'en', lang: DictLang): Recommended[] => {
  const rank = (r: Recommended) => {
    if (r.kind === 'freq' || r.kind === 'pitch') return 2;
    return r.gloss === 'zh' ? 0 : 1;
  };
  return RECOMMENDED
    .filter(r => r.lang === lang && (ui === 'zh' || r.gloss === 'en' || r.kind === 'freq' || r.kind === 'pitch'))
    .sort((a, b) => rank(a) - rank(b));
};

// Downloaded from here, or the same book imported by hand (its name, dated or not).
export const isInstalled = (
  r: Recommended,
  list: Pick<LocalDict, 'downloadUrl' | 'broken' | 'title'>[],
): boolean => list.some(d => d.downloadUrl === r.urls[0] || (!d.broken && dictLabel(d.title) === r.title));

// --- Pure Yomitan term_meta_bank parsing & headword aggregation ---

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseJsonIfStr(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s) return s;
  if (s[0] === '{' || s[0] === '[' || s[0] === '"' || /^-?\d/.test(s)) {
    try { return JSON.parse(s); } catch { return v; }
  }
  return v;
}

function parseFreqPayload(raw: unknown): { label: string; value?: number; reading?: string } | null {
  const v = parseJsonIfStr(raw);
  if (typeof v === 'number' && Number.isFinite(v)) return { label: `#${v}`, value: v };
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.replace(/[^\d.]/g, ''));
    return { label: v.trim(), ...(Number.isFinite(n) && n > 0 ? { value: n } : {}) };
  }
  if (!isObj(v)) return null;
  if ('frequency' in v) {
    const inner = parseFreqPayload(v.frequency);
    if (!inner) return null;
    const reading = typeof v.reading === 'string' && v.reading ? v.reading : undefined;
    return { ...inner, ...(reading ? { reading } : {}) };
  }
  const value = typeof v.value === 'number' && Number.isFinite(v.value) ? v.value : undefined;
  const disp = typeof v.displayValue === 'string' && v.displayValue.trim() ? v.displayValue.trim() : undefined;
  if (disp || value !== undefined) return { label: disp ?? `#${value}`, ...(value !== undefined ? { value } : {}) };
  return null;
}

function parsePitchPayload(raw: unknown): { reading?: string; positions: number[] } | null {
  const v = parseJsonIfStr(raw);
  if (!isObj(v) || !Array.isArray(v.pitches)) return null;
  const positions: number[] = [];
  for (const p of v.pitches) {
    if (isObj(p) && typeof p.position === 'number' && Number.isFinite(p.position) && !positions.includes(p.position)) {
      positions.push(p.position);
    }
  }
  if (positions.length === 0) return null;
  const reading = typeof v.reading === 'string' && v.reading ? v.reading : undefined;
  return { positions, ...(reading ? { reading } : {}) };
}

export interface AggregatedMetaBucket {
  freq: DictFreqMeta[];
  pitch: DictPitchMeta[];
}

/** Collect freq/pitch metadata items from one dictionary hit into a headword-keyed map. */
export function collectDictMeta(
  dictName: string,
  items: unknown[] | undefined,
  byKey: Map<string, AggregatedMetaBucket>,
): void {
  if (!Array.isArray(items) || items.length === 0) return;
  for (const item of items) {
    let key = '';
    let mode = '';
    let data: unknown;
    if (Array.isArray(item) && item.length >= 3) {
      key = String(item[0] ?? '');
      mode = String(item[1] ?? '');
      data = item[2];
    } else if (isObj(item)) {
      key = String(item.k ?? item.key ?? item.term ?? '');
      mode = String(item.mode ?? '');
      data = item.data;
    }
    if (!key || !mode) continue;
    const bucket = byKey.get(key) ?? { freq: [], pitch: [] };
    if (mode === 'freq') {
      const f = parseFreqPayload(data);
      if (f && !bucket.freq.some(x => x.dict === dictName && x.label === f.label && x.reading === f.reading)) {
        bucket.freq.push({ dict: dictName, ...f });
      }
    } else if (mode === 'pitch') {
      const p = parsePitchPayload(data);
      if (p && !bucket.pitch.some(x => x.dict === dictName && x.reading === p.reading && x.positions.join(',') === p.positions.join(','))) {
        bucket.pitch.push({ dict: dictName, ...p });
      }
    }
    if (bucket.freq.length > 0 || bucket.pitch.length > 0) byKey.set(key, bucket);
  }
}

/** Attach aggregated pure-meta freq/pitch entries onto matching definition entries by headword/reading. */
export function attachMetaToEntries(
  entries: DictEntry[],
  byKey: Map<string, AggregatedMetaBucket>,
): DictEntryWithMeta[] {
  if (byKey.size === 0) return entries;
  return entries.map(entry => {
    const keys = [entry.word, entry.word.toLowerCase(), ...(entry.reading ? [entry.reading] : [])];
    const freq: DictFreqMeta[] = [];
    const pitch: DictPitchMeta[] = [];
    const seenFreq = new Set<string>();
    const seenPitch = new Set<string>();
    for (const k of keys) {
      const b = byKey.get(k);
      if (!b) continue;
      for (const f of b.freq) {
        if (f.reading && entry.reading && f.reading !== entry.reading) continue;
        const sig = `${f.dict}\0${f.label}`;
        if (!seenFreq.has(sig)) { seenFreq.add(sig); freq.push(f); }
      }
      for (const p of b.pitch) {
        if (p.reading && entry.reading && p.reading !== entry.reading) continue;
        const sig = `${p.dict}\0${p.positions.join(',')}`;
        if (!seenPitch.has(sig)) { seenPitch.add(sig); pitch.push(p); }
      }
    }
    if (freq.length === 0 && pitch.length === 0) return entry;
    return { ...entry, meta: { ...(freq.length ? { freq } : {}), ...(pitch.length ? { pitch } : {}) } };
  });
}

/** Extract the best (lowest numeric) frequency rank from a `DictMetaItem[]` list returned by `dict_freq_batch`. */
export function extractMinFreqRank(items: unknown[] | undefined): number | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  let best: number | null = null;
  for (const item of items) {
    let mode = '';
    let data: unknown;
    if (Array.isArray(item) && item.length >= 3) {
      mode = String(item[1] ?? '');
      data = item[2];
    } else if (isObj(item)) {
      mode = String(item.mode ?? '');
      data = item.data;
    }
    if (mode && mode !== 'freq') continue;
    const f = parseFreqPayload(data);
    if (f?.value !== undefined && (best === null || f.value < best)) best = f.value;
  }
  return best;
}

/** Convert `dict_freq_batch(lang, keys)` (`Record<string, DictMetaItem[]>`) into `Record<string, number>` ranks. */
export function extractFreqRanks(batch: Record<string, unknown[]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, items] of Object.entries(batch ?? {})) {
    const rank = extractMinFreqRank(items);
    if (rank !== null) out[k] = rank;
  }
  return out;
}
