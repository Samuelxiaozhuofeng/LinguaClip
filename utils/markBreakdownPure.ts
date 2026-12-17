// 回听「拆开教我」一块块练的纯逻辑（docs/relisten.md「回听里的求助入口」/ 2c）：该显示哪种状态、讲解点 → 每一步听写的文字、「字幕写的是…实际说的是…」。test-mark-breakdown.mjs 管。
import { BREAKDOWN_MIN_WORDS, breakdownJoin, type Breakdown, type BreakdownPoint, type BreakdownStep } from './aiDrills';
import { blockWindow } from './breakdownOriginal';
import { hasKana } from './japanese';
import type { Word } from './resegment';
import { tokenizeText, TokenType } from './textTokenizer';
import { listenWindow } from './listenSpan';
import { jaRetry } from './wordTimesJa';

// What the drill can do before asking: dict = the Japanese dictionary is still loading (units unknown);
// short = under BREAKDOWN_MIN_WORDS units; no_ai = no AI set up; ask = go and ask. A prepared answer is looked at first.
export type BreakdownGate = 'dict' | 'short' | 'no_ai' | 'ask';
export function breakdownGate(units: string[] | null, aiReady: boolean): BreakdownGate {
  if (!units) return 'dict';
  if (units.length < BREAKDOWN_MIN_WORDS) return 'short';
  return aiReady ? 'ask' : 'no_ai';
}

// The line's WORD units (tokenizeText), as the subtitle line and the listen window count them.
const lineUnits = (text: string): string[] =>
  tokenizeText(text).filter(t => t.type === TokenType.WORD).map(t => t.value);

// A point's own words as the line spells them (Japanese joined with '', others with ' ': breakdownJoin).
export const pointText = (units: string[], p: { from: number; to: number }, join: string) => units.slice(p.from, p.to + 1).join(join);

// The drill's steps (same shape as the dictation page's buildSteps, but over breakdownUnits so Japanese works):
// one per point (its words, its note), then the whole line with no note.
export function drillSteps(text: string, units: string[], points: BreakdownPoint[]): BreakdownStep[] {
  const join = breakdownJoin(text);
  return [...points.map(p => ({ text: pointText(units, p, join), note: p.note })), { text, note: null }];
}

// What each block (every step but the last, whole line) sounds as with the clean voice: the replay drill plays exactly
// this and mark prep (utils/markPrepVoice.ts) prepares exactly this, so the voice cache is hit.
export const blockVoices = (text: string, units: string[], b: Pick<Breakdown, 'lang' | 'points'>): { text: string; lang: string }[] =>
  drillSteps(text, units, b.points).slice(0, -1).map(s => ({ text: s.text, lang: b.lang }));

// Setting 「每块用影片原声」: where a block sounds in the video (null = clean voice); replay and mark prep share it.
export const drillBlockWindow = (line: { text: string; start: number; end: number }, units: string[], p: BreakdownPoint | undefined, words: Word[] | null) =>
  (p && line.end > line.start ? blockWindow({ start: line.start, end: line.end }, units, p, words, jaRetry(line.text)) : null);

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
