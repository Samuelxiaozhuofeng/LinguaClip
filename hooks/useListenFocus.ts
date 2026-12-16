// 查词卡听辨条「现在听的范围」交给卡底「把这段加入听辨复习」（docs/relisten.md 第三期 3b）：听辨条和卡底是卡里两块分开的地方，
// 听辨条每次算出窗口就登记在这里（含早一点 / 晚一点的 shift、这段在原文里的字符起止），卡底读它；卡关掉（听辨条卸载）就清。只在内存。
import { useSyncExternalStore } from 'react';
import type { ListenWindow } from '../utils/listenSpan';

export type HeardSpan = {
  text: string;                  // the line the range is in (the lookup card's)
  at: [number, number] | null;   // the range in that text, in characters (null = the split does not spell the line back)
  win: ListenWindow | null;      // where it plays (null = still working it out)
  shift: number;                 // 早一点 / 晚一点 so far, seconds
  disabled: boolean;             // the strip is off (Anki clip, recording): the whole bottom row is too
};

let cur: HeardSpan | null = null;
const subs = new Set<() => void>();
export const setHeardSpan = (s: HeardSpan | null) => {
  if (s === cur || (s && cur && s.text === cur.text && s.at?.[0] === cur.at?.[0] && s.at?.[1] === cur.at?.[1]
    && s.win === cur.win && s.shift === cur.shift && s.disabled === cur.disabled)) return;
  cur = s;
  subs.forEach(f => f());
};
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const useHeardSpan = () => useSyncExternalStore(subscribe, () => cur);
