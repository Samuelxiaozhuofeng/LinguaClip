// 看图学词「不再出现的词」名单：按语言存 localStorage、匹配键（去冠词 / 去重音 / 名词复数规则，日语假名归一）、识图结果过滤与 prompt 附带词（docs/picture.md「不要的词」）。
import type { DictLang } from '../dictionary';
import { normalizeAnswer } from './judge';

export const PICTURE_IGNORE_KEY = 'linguaclip_picture_ignore';

export interface IgnoredWord {
  w: string;
  at: number;
}

interface IgnoreStore {
  v: 1;
  byLang: Partial<Record<DictLang, IgnoredWord[]>>;
}

const listeners = new Set<() => void>();
let version = 0;

export function subscribePictureIgnore(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function getPictureIgnoreVersion(): number {
  return version;
}

function emit(): void {
  version++;
  for (const fn of listeners) {
    try { fn(); } catch { /* isolate subscribers */ }
  }
}

function read(): IgnoreStore {
  try {
    const raw = localStorage.getItem(PICTURE_IGNORE_KEY);
    if (!raw) return { v: 1, byLang: {} };
    const parsed = JSON.parse(raw) as Partial<IgnoreStore> | null;
    const byLang: IgnoreStore['byLang'] = {};
    if (parsed && typeof parsed === 'object' && parsed.byLang && typeof parsed.byLang === 'object') {
      for (const [lang, list] of Object.entries(parsed.byLang)) {
        if (!Array.isArray(list)) continue;
        const clean = list
          .filter((x): x is IgnoredWord => !!x && typeof x.w === 'string' && x.w.trim().length > 0)
          .map(x => ({ w: x.w.trim(), at: Number.isFinite(x.at) ? x.at : 0 }));
        if (clean.length) byLang[lang as DictLang] = clean;
      }
    }
    return { v: 1, byLang };
  } catch {
    return { v: 1, byLang: {} };
  }
}

function write(store: IgnoreStore): void {
  try {
    localStorage.setItem(PICTURE_IGNORE_KEY, JSON.stringify(store));
  } catch { /* storage full / blocked: never block practice */ }
  emit();
}

const KANA_OFFSET = 0x60;
function kataToHira(s: string): string {
  return s.replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - KANA_OFFSET));
}

function stripMarks(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
}

// Noun plural -> singular rules only. A general lemmatizer also strips -ing/-ed, so painting would match paint.
const PLURAL_RULES: Partial<Record<DictLang, [string, string][]>> = {
  en: [['ies', 'y'], ['ves', 'f'], ['ves', 'fe'], ['es', ''], ['s', '']],
  es: [['ces', 'z'], ['es', ''], ['s', '']],
  fr: [['aux', 'al'], ['x', ''], ['s', '']],
  de: [['en', ''], ['er', ''], ['e', ''], ['n', ''], ['s', '']],
  no: [['ene', ''], ['er', ''], ['en', ''], ['e', ''], ['r', '']],
};
const EN_IRREGULAR: Record<string, string> = {
  men: 'man', women: 'woman', children: 'child', feet: 'foot', teeth: 'tooth', mice: 'mouse', geese: 'goose', people: 'person',
};
const MIN_STEM = 3;

/**
 * Comparison keys for a picture word in `lang`: the normalized, accent-stripped form plus its possible
 * singulars (two words match when their key sets overlap). Empty array = nothing to compare.
 */
export function ignoreKeys(word: string, lang: DictLang): string[] {
  if (lang === 'ja') {
    const k = kataToHira(String(word ?? '').normalize('NFKC').trim().toLowerCase()).replace(/\s+/g, '');
    return k ? [k] : [];
  }
  const base = normalizeAnswer(word, lang);
  if (!base) return [];
  const surface = stripMarks(base);
  const keys = new Set([surface]);
  const sp = surface.lastIndexOf(' ');
  const head = surface.slice(0, sp + 1);
  const last = surface.slice(sp + 1);
  if (lang === 'en' && EN_IRREGULAR[last]) keys.add(head + EN_IRREGULAR[last]);
  for (const [from, to] of PLURAL_RULES[lang] ?? []) {
    if (last.endsWith(from) && last.length - from.length >= MIN_STEM) keys.add(head + last.slice(0, -from.length) + to);
  }
  return [...keys];
}

function anyMatch(a: readonly string[], b: readonly string[]): boolean {
  return a.some(x => b.includes(x));
}

/** True when `a` and `b` count as the same word for the ignore list. */
export function sameIgnoredWord(a: string, b: string, lang: DictLang): boolean {
  return anyMatch(ignoreKeys(a, lang), ignoreKeys(b, lang));
}

/** Newest first. */
export function getIgnoredWords(lang: DictLang): IgnoredWord[] {
  return [...(read().byLang[lang] ?? [])].sort((x, y) => y.at - x.at);
}

export function countIgnoredWords(): Partial<Record<DictLang, number>> {
  const out: Partial<Record<DictLang, number>> = {};
  for (const [lang, list] of Object.entries(read().byLang)) {
    if (list?.length) out[lang as DictLang] = list.length;
  }
  return out;
}

/** Adds words not already covered; returns exactly the words newly added (for undo). */
export function addIgnoredWords(lang: DictLang, words: readonly string[], now = Date.now()): string[] {
  const store = read();
  const list = [...(store.byLang[lang] ?? [])];
  const keys = list.map(x => ignoreKeys(x.w, lang));
  const added: string[] = [];
  for (const raw of words) {
    const w = raw.trim();
    const k = ignoreKeys(w, lang);
    if (!w || k.length === 0 || keys.some(x => anyMatch(x, k))) continue;
    list.push({ w, at: now });
    keys.push(k);
    added.push(w);
  }
  if (added.length === 0) return [];
  store.byLang[lang] = list;
  write(store);
  return added;
}

/** Removes exact stored words (as returned by getIgnoredWords / addIgnoredWords). */
export function removeIgnoredWords(lang: DictLang, words: readonly string[]): void {
  if (words.length === 0) return;
  const store = read();
  const drop = new Set(words.map(w => w.trim()));
  const before = store.byLang[lang] ?? [];
  const after = before.filter(x => !drop.has(x.w));
  if (after.length === before.length) return;
  if (after.length) store.byLang[lang] = after;
  else delete store.byLang[lang];
  write(store);
}

export function isIgnoredWord(lang: DictLang, word: string): boolean {
  const k = ignoreKeys(word, lang);
  if (k.length === 0) return false;
  return (read().byLang[lang] ?? []).some(x => anyMatch(ignoreKeys(x.w, lang), k));
}

/** Split detected items by the current ignore list (compares main `word` only, never `alts`). */
export function filterIgnoredItems<T extends { word: string }>(
  items: readonly T[],
  lang: DictLang,
): { kept: T[]; dropped: T[] } {
  const keys = (read().byLang[lang] ?? []).map(x => ignoreKeys(x.w, lang)).filter(k => k.length > 0);
  if (keys.length === 0) return { kept: [...items], dropped: [] };
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const it of items) {
    const k = ignoreKeys(it.word, lang);
    if (k.length > 0 && keys.some(x => anyMatch(x, k))) dropped.push(it);
    else kept.push(it);
  }
  return { kept, dropped };
}

/** Most recent ignored words for the detect prompt, capped by count and total characters. */
export function ignoredWordsForPrompt(lang: DictLang, max = 40, maxChars = 500): string[] {
  const out: string[] = [];
  let len = 0;
  for (const { w } of getIgnoredWords(lang)) {
    if (out.length >= max || len + w.length + 2 > maxChars) break;
    out.push(w);
    len += w.length + 2;
  }
  return out;
}
