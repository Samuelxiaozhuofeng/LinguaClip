// 拆开教我「每块用影片原声」（docs/breakdown.md「每块用影片原声（设置）」）：一块（讲解点的分词单位范围）在原声里放哪一段，
// 算不准就 null（调用方静默退回标准发音）。纯函数，听写页和看剧回听共用，test-breakdown-original.mjs 管。
import type { Word } from './resegment';
import { exactEdges, type LineSpan, type SpanRetry } from './listenSpan';
import { getAIConfig } from './aiConfig';

export const BLOCK_LEAD_SEC = 0.04;
export const BLOCK_TAIL_SEC = 0.06;
export const BLOCK_MIN_SEC = 0.12;
const EPS = 1e-6;

// 设置「拆开教我每块用」：'original' = 影片原声；缺省 / 其他 = 标准发音。
export const breakdownVoiceOriginal = () => getAIConfig().breakdownVoice === 'original';

const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');

// How many places in the line spell the same units as units[from..to] (unit-aligned, letters only).
function sameRunCount(units: string[], from: number, to: number): number {
  const target = units.slice(from, to + 1).map(fold).join('');
  if (!target) return 0;
  let n = 0;
  for (let i = 0; i < units.length; i++) {
    let got = '';
    for (let j = i; j < units.length && got.length < target.length; j++) {
      got += fold(units[j]);
      if (got === target && fold(units[i])) { n++; break; }
      if (!target.startsWith(got)) break;
    }
  }
  return n;
}

// A block's original-audio window in seconds, or null = play the clean voice instead.
// exact word times only; both ends on whisper word edges; the words not repeated in the line; 40 ms before / 60 ms
// after, each at most half the gap to the neighbouring whisper word (touching = none); at least 120 ms, no 300 ms floor.
export function blockWindow(line: LineSpan, units: string[], sel: { from: number; to: number }, words: Word[] | null, retry?: SpanRetry): { from: number; to: number } | null {
  const dur = line.end - line.start;
  if (!(dur > 0) || !units.length || sel.from < 0 || sel.to >= units.length || sel.from > sel.to) return null;
  const e = exactEdges(line, units, sel, words, retry);
  if (!e || !e.startOnWord || !e.endOnWord) return null;
  if (sameRunCount(units, sel.from, sel.to) !== 1) return null;
  const { around, r0, r1 } = e;
  const k = around.findIndex(w => Math.abs(w.from - r0) < EPS);
  const j = around.findIndex(w => Math.abs(w.to - r1) < EPS);
  const prev = k > 0 ? around[k - 1] : null;
  const next = j >= 0 && j < around.length - 1 ? around[j + 1] : null;
  const lead = prev ? Math.min(BLOCK_LEAD_SEC, Math.max(0, ((r0 - prev.to) * dur) / 2)) : BLOCK_LEAD_SEC;
  const tail = next ? Math.min(BLOCK_TAIL_SEC, Math.max(0, ((next.from - r1) * dur) / 2)) : BLOCK_TAIL_SEC;
  const from = Math.max(0, line.start + r0 * dur - lead);
  const to = line.start + r1 * dur + tail;
  if (!(to - from >= BLOCK_MIN_SEC - EPS)) return null;
  return { from, to };
}
