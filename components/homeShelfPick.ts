// 学习页大封面 / 最近也在学 / 按练法找 / 素材库筛选的纯逻辑（docs/stats.md「桌面学习页」）：每条能直接做什么、主卡挑哪条、哪些行出现。
import type { VideoRecord } from '../types';
import { isImage, isTextOnly, mediaKindOf } from '../utils/mediaKind';
import { entryRecord, type UnifiedShelfEntry } from './HomeShelfHelpers';
import { matchesLang, type LangFilter } from './HomeLibraryLang';
import type { HomeWay, LibScope } from './homeNav';

/** resume = 按上次的练法接着学（原有「继续…」）；其余是首页的直达按钮。relink = 原片不在、只留原声时找回原片。 */
export type ShelfAct = 'resume' | 'watch' | 'replay' | 'read' | 'relink';
export interface ShelfState {
  done: boolean; // 看完了（本机标记，和「练完」无关）
  marks: number; // 标记总数（听过的也算）
  resumeWay: 'watch' | 'listen' | 'read' | 'other'; // resume 会打开哪种练法
  hasReader: boolean;
  kept?: boolean; // 原片不在、只留标记原声（docs/keep-audio.md §5）：不再推荐接着看 / 练，只回听、读字幕
}

/** Media you can watch or listen through (video, audio file, podcast episode) — not pictures, articles or books. */
export const isPlayable = (v: VideoRecord) => !isImage(v) && !isTextOnly(v) && mediaKindOf(v) !== 'article';

/** The buttons under the cover, first = primary. Finished media no longer offers to continue watching. */
export function shelfActions(v: VideoRecord, s: ShelfState): ShelfAct[] {
  if (!isPlayable(v)) return ['resume'];
  if (s.kept) {
    const kept: ShelfAct[] = [...(s.marks > 0 ? ['replay' as const] : []), ...(s.hasReader ? ['read' as const] : [])];
    return kept.length ? kept : ['relink'];
  }
  const out: ShelfAct[] = [];
  if (!s.done) out.push('resume');
  if (!s.done && !v.podcast && s.resumeWay !== 'watch') out.push('watch');
  if (s.marks > 0) out.push('replay');
  if (s.hasReader && (s.done || s.resumeWay !== 'read')) out.push('read');
  if (out.length === 0) out.push('resume');
  return out;
}

/** The action a 「按练法找」 tab puts on each row; null = the row's own primary. */
export const wayAct = (way: HomeWay): ShelfAct | null => (way === 'watch' ? 'watch' : way === 'replay' ? 'replay' : way === 'read' ? 'read' : null);

/** Does this entry belong under a 「按练法找」 tab? */
export function fitsWay(e: UnifiedShelfEntry, way: HomeWay, s: (v: VideoRecord) => ShelfState): boolean {
  if (way === 'recent') return true;
  if (e.kind === 'book') return false;
  const v = e.record, st = s(v);
  if (!isPlayable(v)) return false;
  if (way === 'watch') return !v.podcast && !st.done && !st.kept;
  if (way === 'replay') return st.marks > 0;
  return st.hasReader;
}

export interface CoverPick {
  picked?: string; // clicked into the cover this time
  pinnedAt: (id: string) => number | undefined;
  done: (id: string) => boolean;
  finished: (v: VideoRecord) => boolean; // practised to the end (section progress): a different thing from watched
  kept?: (id: string) => boolean; // only kept original sound: never picked as the thing to continue, like a watched one
}
const idOf = (e: UnifiedShelfEntry) => (e.kind === 'book' ? e.bookId : e.record.id);

/**
 * The cover: the one picked by hand, else the newest pin, else the newest not watched and not practised through,
 * else the newest not watched, else the newest. `entries` are ready, on home, in the language scope, newest first.
 */
export function pickCoverLead(entries: readonly UnifiedShelfEntry[], o: CoverPick): UnifiedShelfEntry | undefined {
  const picked = o.picked && entries.find(e => idOf(e) === o.picked);
  if (picked) return picked;
  const pins = entries.filter(e => o.pinnedAt(idOf(e)) !== undefined).sort((a, b) => o.pinnedAt(idOf(b))! - o.pinnedAt(idOf(a))!);
  if (pins[0]) return pins[0];
  const open = (e: UnifiedShelfEntry) => !o.done(idOf(e)) && !o.kept?.(idOf(e));
  return entries.find(e => open(e) && !(e.kind === 'single' && o.finished(e.record))) ?? entries.find(open) ?? entries[0];
}

/** Rows under the cover: pinned first, then newest. */
export function orderRows(entries: readonly UnifiedShelfEntry[], pinnedAt: (id: string) => number | undefined): UnifiedShelfEntry[] {
  const pin = (e: UnifiedShelfEntry) => (pinnedAt(idOf(e)) !== undefined ? 1 : 0);
  return [...entries].sort((a, b) => pin(b) - pin(a) || b.lastPracticed - a.lastPracticed);
}

export interface LibFilter { lang: LangFilter; scope: LibScope; query: string }
export interface LibFacts { marks: (id: string) => number; done: (id: string) => boolean; arch: (id: string) => boolean; kept?: (id: string) => boolean }

/** 素材库：语言 × 范围（全部 / 有标记 / 已看完 / 已归档 / 只留原声）× 标题或字幕搜索。类型筛选在外面先做。 */
export function libraryMatches(e: UnifiedShelfEntry, f: LibFilter, facts: LibFacts): boolean {
  if (!matchesLang(e, f.lang)) return false;
  const id = idOf(e);
  if (f.scope === 'marks' && !(facts.marks(id) > 0)) return false;
  if (f.scope === 'done' && !facts.done(id)) return false;
  if (f.scope === 'arch' && !facts.arch(id)) return false;
  if (f.scope === 'kept' && !facts.kept?.(id)) return false;
  const q = f.query.trim().toLowerCase();
  if (!q) return true;
  const hay = e.kind === 'book'
    ? [e.title, e.author ?? '', ...e.chapters.map(c => c.displayName)]
    : [e.record.displayName, e.record.podcast?.show ?? '', e.record.subtitleText ?? ''];
  return hay.some(s => s.toLowerCase().includes(q));
}

/** A newly added item the library filters would hide: the filters go back to showing everything. */
export const libraryHidesNew = (added: readonly VideoRecord[], f: LibFilter, facts: LibFacts) =>
  (f.lang !== 'all' || f.scope !== 'all' || f.query.trim() !== '')
  && added.some(v => !libraryMatches({ kind: 'single', record: v, lastPracticed: v.lastPracticed }, f, facts));

export { entryRecord, idOf };
