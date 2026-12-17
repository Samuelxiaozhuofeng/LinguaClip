// 看剧回听「拆开教我」本次打开 App 内的拆句结果（不落盘；日语只在这里）：回听现问的结果和「标记后预先拆好」
// （utils/markPrep.ts）放同一份。键 = 视频 + 界面语言 + 分词单位，和 useMarkBreakdownDrill 取的一致。
import type { Breakdown } from './aiDrills';

const memo = new Map<string, Breakdown>();

export const breakdownMemoKey = (videoId: string, lang: string, units: string[]) => `${videoId}\n${lang}\n${units.join('\u0001')}`;
export const getBreakdownMemo = (key: string): Breakdown | undefined => memo.get(key);
export const setBreakdownMemo = (key: string, b: Breakdown): void => { memo.set(key, b); };
// Only when nothing is there yet: an answer already in use (asked in replay) is never swapped for another.
export const offerBreakdownMemo = (key: string, b: Breakdown): void => { if (!memo.has(key)) memo.set(key, b); };
