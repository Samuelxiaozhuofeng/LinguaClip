// 学习页的本机展示偏好（docs/stats.md「桌面学习页」）：固定、移出首页、归档、看完、学习语言范围。
// 只影响这台电脑上首页怎么摆，可随时丢掉：不碰素材文件、标记、卡片、练习进度，不进备份也不跨端同步（utils/backup.ts LOCAL_ONLY）。
import type { DeckLang } from './deckLang';

// { pin: {id: 固定时刻}, hide: {id: 1}, arch: {id: 归档时刻}, done: {id: 看完时刻}, lang: 学习页语言范围 }
export const HOME_SHELF_KEY = 'linguaclip_home_shelf';

export type ShelfFlag = 'pin' | 'hide' | 'arch' | 'done';
export interface HomeShelfPrefs { pin: Record<string, number>; hide: Record<string, number>; arch: Record<string, number>; done: Record<string, number>; lang: DeckLang | 'all' }

const EMPTY: HomeShelfPrefs = { pin: {}, hide: {}, arch: {}, done: {}, lang: 'all' };
const map = (v: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, n] of Object.entries(v as Record<string, unknown>)) if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
  }
  return out;
};

let cache: HomeShelfPrefs | null = null;
const subs = new Set<() => void>();

export function getHomeShelf(): HomeShelfPrefs {
  if (cache) return cache;
  try {
    const raw = JSON.parse(localStorage.getItem(HOME_SHELF_KEY) ?? 'null');
    cache = raw && typeof raw === 'object'
      ? { pin: map(raw.pin), hide: map(raw.hide), arch: map(raw.arch), done: map(raw.done), lang: typeof raw.lang === 'string' ? raw.lang : 'all' }
      : EMPTY;
  } catch { cache = EMPTY; }
  return cache;
}

function write(next: HomeShelfPrefs) {
  cache = next;
  try { localStorage.setItem(HOME_SHELF_KEY, JSON.stringify(next)); } catch { /* display-only: losing it is fine */ }
  subs.forEach(fn => fn());
}

export const subscribeHomeShelf = (fn: () => void) => { subs.add(fn); return () => { subs.delete(fn); }; };
export const resetHomeShelfCacheForTest = () => { cache = null; };

/** Set or clear one flag. Pinning un-hides; archiving un-pins and un-hides (prototype rules); `done` stands alone. */
export function setShelfFlag(id: string, flag: ShelfFlag, on: boolean, now = Date.now()) {
  const cur = getHomeShelf();
  const next: HomeShelfPrefs = { ...cur, pin: { ...cur.pin }, hide: { ...cur.hide }, arch: { ...cur.arch }, done: { ...cur.done } };
  if (on) next[flag][id] = now; else delete next[flag][id];
  if (on && flag === 'pin') delete next.hide[id];
  if (on && flag === 'hide') delete next.pin[id];
  if (on && flag === 'arch') { delete next.pin[id]; delete next.hide[id]; }
  write(next);
}

/** Put one item's flags back exactly as they were (undo). */
export function restoreShelfFlags(id: string, prior: Partial<Record<ShelfFlag, number>>) {
  const cur = getHomeShelf();
  const next: HomeShelfPrefs = { ...cur, pin: { ...cur.pin }, hide: { ...cur.hide }, arch: { ...cur.arch }, done: { ...cur.done } };
  for (const f of ['pin', 'hide', 'arch', 'done'] as ShelfFlag[]) {
    if (prior[f] !== undefined) next[f][id] = prior[f]!; else delete next[f][id];
  }
  write(next);
}

export const shelfFlagsOf = (id: string, p = getHomeShelf()): Partial<Record<ShelfFlag, number>> => {
  const out: Partial<Record<ShelfFlag, number>> = {};
  for (const f of ['pin', 'hide', 'arch', 'done'] as ShelfFlag[]) if (p[f][id] !== undefined) out[f] = p[f][id];
  return out;
};

export const isWatchDone = (id: string) => getHomeShelf().done[id] !== undefined;
export const setWatchDone = (id: string, on: boolean) => setShelfFlag(id, 'done', on);
export const setHomeLang = (lang: DeckLang | 'all') => { if (getHomeShelf().lang !== lang) write({ ...getHomeShelf(), lang }); };

/** Not on the home shelf: archived or taken off it by hand. */
export const offHome = (id: string, p = getHomeShelf()) => p.arch[id] !== undefined || p.hide[id] !== undefined;
