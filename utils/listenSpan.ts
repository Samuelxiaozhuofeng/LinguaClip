// 查词卡听辨条「位置诚实」（docs/relisten.md）：字幕一行里选中的几个词（WORD 单位下标）→ 原声里放哪一段、是对上的还是估的；外加选区扩 / 缩与早一点 / 晚一点。纯函数，test-listen-span.mjs 管。
import type { Word } from './resegment';
import { WORD_LEAD_SEC, WORD_MIN_SEC, WORD_TAIL_SEC, wordSpans, wordsInLine } from './wordTimes';

export type ListenKind = 'exact' | 'estimate' | 'mismatch';
export type ListenWindow = { from: number; to: number; kind: ListenKind };
// First and last WORD unit of the line (tokenizeText's WORD tokens, in order), both included.
export type UnitSel = { from: number; to: number };
export type LineSpan = { start: number; end: number };

export const MID_WORD_PAD_SEC = 0.1; // a selection edge inside one whisper word: a little more room each side
export const ESTIMATE_PAD_SEC = 0.25; // a letter-count guess: more room each side
export const NUDGE_SEC = 0.15; // one 早一点 / 晚一点 step
export const CLAMP_SEC = 1; // the window stays within the line ±1 s (and never before 0)

// A second try when the letters do not line up (2c: Japanese by reading). Same shape as wordSpans:
// one [from, to] per unit, in 0..1 of the line (`dur` = the line's length in seconds); null = no match either.
export type SpanRetry = (units: string[], around: Word[], dur: number) => [number, number][] | null;

const letterCount = (s: string) => s.replace(/[^\p{L}\p{M}\p{N}]/gu, '').length;
const foldLetters = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
const EPS = 1e-6;

// Keep a window inside [max(0, start − 1), end + 1], at least WORD_MIN_SEC long, its length kept when pushed in.
export function fitWindow(from: number, to: number, line: LineSpan): [number, number] {
  const lo = Math.max(0, line.start - CLAMP_SEC), hi = line.end + CLAMP_SEC;
  if (to - from < WORD_MIN_SEC) to = from + WORD_MIN_SEC;
  if (from < lo) { to += lo - from; from = lo; }
  if (to > hi) { from -= to - hi; to = hi; }
  return [Math.max(lo, from), to];
}

// The selection's bare edges on the timed words, no room added (0..1 of the line): r0 / r1 = where its first unit
// starts and its last unit ends; startOnWord / endOnWord = that edge is a whisper word's own edge (not shared out by
// letters); `around` = the line's timed words. null = no word times, or they do not spell the line (not exact).
export type ExactEdges = { r0: number; r1: number; startOnWord: boolean; endOnWord: boolean; around: Word[] };
export function exactEdges(line: LineSpan, units: string[], sel: UnitSel, words: Word[] | null, retry?: SpanRetry): ExactEdges | null {
  const dur = line.end - line.start;
  const from = Math.max(0, Math.min(sel.from, units.length - 1)), to = Math.max(from, Math.min(sel.to, units.length - 1));
  const around = dur > 0 ? wordsInLine(words, line.start, line.end) : undefined;
  // Units without a letter (a lone symbol) cannot be matched: left out, the rest still can.
  const keep = units.map((u, i) => ({ u, i })).filter(x => letterCount(x.u) > 0);
  const first = keep.findIndex(x => x.i >= from && x.i <= to);
  const last = keep.length - 1 - [...keep].reverse().findIndex(x => x.i >= from && x.i <= to);
  if (!around || first < 0) return null;
  const parts = keep.map(x => x.u);
  const spans = wordSpans(parts, around) ?? retry?.(parts, around, dur) ?? null;
  if (!spans) return null;
  const r0 = spans[first][0], r1 = spans[last][1];
  return {
    r0, r1, around,
    startOnWord: around.some(w => Math.abs(w.from - r0) < EPS),
    endOnWord: around.some(w => Math.abs(w.to - r1) < EPS),
  };
}

// Where the selected units sound. `words` = the record's words.json (ms), null = none.
export function listenWindow(line: LineSpan, units: string[], sel: UnitSel, words: Word[] | null, retry?: SpanRetry): ListenWindow {
  const dur = line.end - line.start;
  const at = (r: number) => line.start + r * dur;
  const from = Math.max(0, Math.min(sel.from, units.length - 1)), to = Math.max(from, Math.min(sel.to, units.length - 1));
  const edges = exactEdges(line, units, sel, words, retry);
  if (edges) {
    const pad = edges.startOnWord && edges.endOnWord ? 0 : MID_WORD_PAD_SEC;
    const [a, b] = fitWindow(at(edges.r0) - WORD_LEAD_SEC - pad, at(edges.r1) + WORD_TAIL_SEC + pad, line);
    return { from: a, to: b, kind: 'exact' };
  }
  const around = dur > 0 ? wordsInLine(words, line.start, line.end) : undefined;
  // By letters: where the selection's letters sit among the line's.
  const counts = units.map(letterCount);
  const total = counts.reduce((s, n) => s + n, 0) || 1;
  const before = counts.slice(0, from).reduce((s, n) => s + n, 0);
  const through = before + counts.slice(from, to + 1).reduce((s, n) => s + n, 0);
  const [a, b] = fitWindow(at(before / total) - ESTIMATE_PAD_SEC, at(through / total) + ESTIMATE_PAD_SEC, line);
  return { from: a, to: b, kind: around ? 'mismatch' : 'estimate' };
}

// 早一点 / 晚一点: `steps` × 0.15 s (negative = earlier), kept within the line ±1 s.
export function nudgeWindow(win: ListenWindow, steps: number, line: LineSpan): ListenWindow {
  const len = win.to - win.from, d = steps * NUDGE_SEC;
  const [a, b] = fitWindow(win.from + d, win.from + d + len, line);
  return { ...win, from: a, to: b };
}

// ‹ › / ⇧← ⇧→: one more unit on that side; at the line's edge nothing changes (same object back).
export function widenSel(sel: UnitSel, count: number, side: 'left' | 'right'): UnitSel {
  if (side === 'left') return sel.from > 0 ? { ...sel, from: sel.from - 1 } : sel;
  return sel.to < count - 1 ? { ...sel, to: sel.to + 1 } : sel;
}

// ⇧⌘← ⇧⌘→: one unit fewer from that side; never below one unit.
export function narrowSel(sel: UnitSel, side: 'left' | 'right'): UnitSel {
  if (sel.from >= sel.to) return sel;
  return side === 'left' ? { ...sel, from: sel.from + 1 } : { ...sel, to: sel.to - 1 };
}

// ⇧+click on unit i: the selection reaches it (either way).
export function extendSel(sel: UnitSel, i: number): UnitSel {
  if (i >= sel.from && i <= sel.to) return sel;
  return { from: Math.min(sel.from, i), to: Math.max(sel.to, i) };
}

export const sameSel = (a: UnitSel, b: UnitSel) => a.from === b.from && a.to === b.to;

// The units that spell `word` (letters only, case-folded), first run in the line; null = not there.
// For a card opened without a click on the line (the summary's words, the replay bar).
export function findUnits(units: string[], word: string): UnitSel | null {
  const target = foldLetters(word);
  if (!target) return null;
  for (let i = 0; i < units.length; i++) {
    let got = '';
    for (let j = i; j < units.length && got.length < target.length; j++) {
      got += foldLetters(units[j]);
      if (got === target) return { from: i, to: j };
      if (!target.startsWith(got)) break;
    }
  }
  return null;
}
