// 看剧页查词卡「听的范围」（docs/relisten.md 查词卡听辨条）：页内一份、只在内存、卡关掉就清；字幕行（高亮 / 圆柄 / ⇧+单击）、听辨条、快捷键共用。
// 不经 WatchPage 传 props：字幕行点词时 pick，WatchOverlays 跟着查词卡开关 setOpen，useWatchSidePanels 每次渲染登记页面的 busy / helped。
import { useSyncExternalStore } from 'react';
import type { StripCmd } from '../utils/listenGuard';
import { extendSel, narrowSel, sameSel, widenSel, type UnitSel } from '../utils/listenSpan';

// text: the line the selection is in; count: its WORD units; look: what the card looked up (changing the range never looks up again).
export type ListenSel = UnitSel & { text: string; count: number; look: UnitSel };
// hi: the words a 拆开教我 point lights on the line (docs/relisten.md 2b), apart from the card's range (no handles).
export type ListenHi = UnitSel & { text: string; count: number };
type State = { sel: ListenSel | null; open: boolean; hi: ListenHi | null };
// release = the main video takes over (mark replay moves / plays it): the card's whole player stops at once — the strip, its
// loop and queued pass, the word's speaker, a read-aloud still on its way — before the main video plays.
export type ListenCmd = StripCmd;

let state: State = { sel: null, open: false, hi: null };
const subs = new Set<() => void>();
const set = (next: State) => { state = next; subs.forEach(f => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

// Only while the card is open does the range change; returns whether it did.
const move = (f: (s: UnitSel, count: number) => UnitSel): boolean => {
  const s = state.sel;
  if (!s || !state.open) return false;
  const n = f(s, s.count);
  if (sameSel(n, s)) return false;
  set({ ...state, sel: { ...s, from: n.from, to: n.to } });
  return true;
};

export const listenSel = {
  get: () => state,
  // A word / phrase clicked or dragged on a line: a new lookup, a new range.
  pick(text: string, count: number, from: number, to: number) {
    set({ ...state, sel: { text, count, from, to, look: { from, to } } });
  },
  extendTo: (i: number) => move(s => extendSel(s, i)),
  setRange: (from: number, to: number) => move((_, count) => ({ from: Math.max(0, Math.min(from, to)), to: Math.min(count - 1, Math.max(from, to)) })),
  widen: (side: 'left' | 'right') => move((s, count) => widenSel(s, count, side)),
  narrow: (side: 'left' | 'right') => move(s => narrowSel(s, side)),
  // The card opened / closed. Closed = the range is gone.
  setOpen(open: boolean) {
    if (open === state.open && (open || !state.sel)) return;
    set(open ? { ...state, open } : { ...state, sel: null, open: false });
  },
  setHi(hi: ListenHi | null) { if (hi !== state.hi) set({ ...state, hi }); },
};

export const useListenSel = () => useSyncExternalStore(subscribe, listenSel.get);
export const onListenSel = subscribe; // outside React: hear every change (the card opening, a new range)

// The card's own little player started a sound (strip, word speaker, read-aloud): others with a sound of their own stop theirs.
const soundSubs = new Set<() => void>();
export const cardSounded = () => { soundSubs.forEach(f => f()); };
export const onCardSound = (f: () => void) => { soundSubs.add(f); return () => { soundSubs.delete(f); }; };

// Keys → the strip on the card (it alone knows how to play).
const cmdSubs = new Set<(c: ListenCmd) => void>();
export const sendListen = (c: ListenCmd) => { cmdSubs.forEach(f => f(c)); };
export const onListenCmd = (f: (c: ListenCmd) => void) => { cmdSubs.add(f); return () => { cmdSubs.delete(f); }; };

// The page: busy() = an Anki clip being cut (nothing may sound); used() = the strip played (replay: the mark looked up on
// was helped); replaying() = mark replay is on (the card plays once on opening); yieldToMain() = replay is about to move
// the main video: the card's sound stops and the card closes first.
type Host = { busy: () => boolean; used: () => void; replaying: () => boolean; yieldToMain: () => void };
let host: Host = { busy: () => false, used: () => {}, replaying: () => false, yieldToMain: () => {} };
// Others with a sound of their own (the 拆开教我 panel) hear yieldToMain too, before the card does.
const yieldSubs = new Set<() => void>();
export const onYieldToMain = (f: () => void) => { yieldSubs.add(f); return () => { yieldSubs.delete(f); }; };
export const setListenHost = (h: Host) => { host = { ...h, yieldToMain: () => { yieldSubs.forEach(f => f()); h.yieldToMain(); } }; };
export const listenHost = () => host;

// The strip's speed, remembered for this session only (整句 never changes it).
let rate = 1;
export const getListenRate = () => rate;
export const setListenRate = (r: number) => { rate = r; };
