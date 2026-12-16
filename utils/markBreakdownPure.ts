// 回听「拆开教我」面板的纯逻辑（docs/relisten.md 2b / 2c）：该显示哪种状态、讲解点 → 字幕里的分词单位、「字幕写的是…实际说的是…」。test-mark-breakdown.mjs 管。
import { BREAKDOWN_MIN_WORDS, type BreakdownPoint } from './aiDrills';
import { hasKana } from './japanese';
import type { Word } from './resegment';
import { tokenizeText, TokenType } from './textTokenizer';
import { listenWindow, type UnitSel } from './listenSpan';
import { jaRetry } from './wordTimesJa';

// What the panel can do before asking: dict = the Japanese dictionary is still loading (units unknown);
// short = under BREAKDOWN_MIN_WORDS units; no_ai = no AI set up; ask = go and ask. A prepared answer is looked at first.
export type BreakdownGate = 'dict' | 'short' | 'no_ai' | 'ask';
export function breakdownGate(units: string[] | null, aiReady: boolean): BreakdownGate {
  if (!units) return 'dict';
  if (units.length < BREAKDOWN_MIN_WORDS) return 'short';
  return aiReady ? 'ask' : 'no_ai';
}

// The line's WORD units (tokenizeText), as the subtitle line, the selection and the listen window count them.
export const lineUnits = (text: string): string[] =>
  tokenizeText(text).filter(t => t.type === TokenType.WORD).map(t => t.value);

// A point (indices into breakdownUnits) → the WORD units it covers on the line. Kana lines break down by the
// same units (same indices); other lines by spaceWords, so one space word ("U.S.A.?", "well-known") may be several
// WORD units: every unit starting inside the point's characters. null = nothing there.
export function pointUnits(text: string, p: { from: number; to: number }): UnitSel | null {
  if (hasKana(text)) {
    const n = lineUnits(text).length;
    return p.from >= 0 && p.to < n && p.from <= p.to ? { from: p.from, to: p.to } : null;
  }
  const spans = [...text.matchAll(/\S+/g)].map(m => [m.index!, m.index! + m[0].length] as const);
  const a = spans[p.from]?.[0], b = spans[p.to]?.[1];
  if (a === undefined || b === undefined || a >= b) return null;
  const starts: number[] = [];
  let pos = 0;
  for (const tk of tokenizeText(text)) {
    if (tk.type === TokenType.WORD) starts.push(pos);
    pos += tk.value.length;
  }
  const inside = starts.map((c, i) => ({ c, i })).filter(x => x.c >= a && x.c < b);
  return inside.length ? { from: inside[0].i, to: inside[inside.length - 1].i } : null;
}

// A point's own words as the line spells them.
export const pointText = (units: string[], p: BreakdownPoint, join: string) => units.slice(p.from, p.to + 1).join(join);

const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');

// 「字幕写的是「…」，实际说的是「…」」: only when this line has word times and they do not line up (mismatch);
// what is said = whisper's words whose middle falls inside the line, joined. No word times / they line up /
// nothing heard inside / the same letters after all = null (nothing written). Never asks the AI.
export function spokenVsWritten(text: string, start: number, end: number, words: Word[] | null): { written: string; spoken: string } | null {
  const units = lineUnits(text);
  if (!words || !units.length || end <= start) return null;
  if (listenWindow({ start, end }, units, { from: 0, to: units.length - 1 }, words, jaRetry(text)).kind !== 'mismatch') return null;
  const a = start * 1000, b = end * 1000;
  const heard = words.filter(w => { const mid = (w.from + w.to) / 2; return mid >= a && mid <= b; }).map(w => w.w.trim()).filter(Boolean);
  if (!heard.length) return null;
  const spoken = heard.join(hasKana(text) ? '' : ' ');
  return fold(spoken) === fold(text) ? null : { written: text.trim(), spoken };
}
