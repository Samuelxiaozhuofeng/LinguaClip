// 学习页这一轮打开的位置（docs/stats.md「桌面学习页」）：主卡 / 素材库、素材库筛选与搜索、按练法找展开到哪、点过换成主卡的那条。
// 只在内存里：练习时 Home 卸载，从练习、回听、阅读回来照原样；点顶栏导航（去复习等）就回到大封面。
import type { DeckLang } from '../utils/deckLang';

export type HomeWay = 'recent' | 'watch' | 'replay' | 'read';
export type LibScope = 'all' | 'marks' | 'done' | 'arch' | 'kept'; // kept = 原片不在、只留原声
export interface HomeNav {
  library: boolean;
  libLang: DeckLang | 'all';
  scope: LibScope;
  query: string;
  way: HomeWay;
  picker: boolean;
  picked: Partial<Record<string, string>>; // home language scope → id clicked into the cover
}

const fresh = (): HomeNav => ({ library: false, libLang: 'all', scope: 'all', query: '', way: 'recent', picker: false, picked: {} });
let nav: HomeNav = fresh();

export const getHomeNav = () => nav;
export const setHomeNav = (patch: Partial<HomeNav>) => { nav = { ...nav, ...patch }; };
export const resetHomeNav = () => { nav = fresh(); };
