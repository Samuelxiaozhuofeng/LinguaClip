// 「全部素材」按语言筛选的纯函数：每条素材的语言 = 手动设的 `lang`，未设按 `videoLang` 自动判断。
import type { VideoRecord } from '../types';
import { DECK_LANGS, videoLang, type DeckLang } from '../utils/deckLang';
import { entryRecord, type UnifiedShelfEntry } from './HomeShelfHelpers';

export type LangFilter = DeckLang | 'all';
/** A shelf entry's language: set by hand (`lang`), else the existing guess (`videoLang`). */
export const entryLang = (e: UnifiedShelfEntry): DeckLang => videoLang(entryRecord(e));
export const matchesLang = (e: UnifiedShelfEntry, lang: LangFilter) => lang === 'all' || entryLang(e) === lang;
/** Languages present in `entries`, in DECK_LANGS order, each with its count. */
export function langCounts(entries: readonly UnifiedShelfEntry[]): [DeckLang, number][] {
  const n = new Map<DeckLang, number>();
  for (const e of entries) { const l = entryLang(e); n.set(l, (n.get(l) ?? 0) + 1); }
  return DECK_LANGS.filter(l => n.has(l)).map(l => [l, n.get(l)!]);
}

/** Ids seen so far, and those already ready (not importing), for the language-filter reset. */
export interface LangSeen { ids: Set<string>; ready: Set<string> }
export const seenOf = (records: readonly VideoRecord[]): LangSeen =>
  ({ ids: new Set(records.map(v => v.id)), ready: new Set(records.filter(v => !v.importJob).map(v => v.id)) });
/**
 * Should the language filter go back to "all languages"? Yes when a newly added item, or an import that just
 * finished (its final language is only known now), would be hidden by it — same rule as the type filter.
 */
export function langFilterHidesNew(prev: LangSeen | null, records: readonly VideoRecord[], lang: LangFilter): boolean {
  if (!prev || lang === 'all') return false;
  return records.some(v => {
    const fresh = !prev.ids.has(v.id) || (!v.importJob && !prev.ready.has(v.id));
    return fresh && videoLang(v) !== lang;
  });
}
