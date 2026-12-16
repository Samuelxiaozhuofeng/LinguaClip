// 回听听写的日语整句判对（docs/relisten.md「回听里的求助入口」）：去空格标点、假名归一后与原文或原文读音比，逐字差异用 LCS。
import { kanaFold } from './japanese';

export type JaDiffPart = { ch: string; kind: 'ok' | 'miss' | 'extra' };
export interface JaWholeResult {
  correct: boolean;
  empty: boolean;
  base: 'text' | 'reading'; // 差异是对着原文还是对着读音画的
  parts: JaDiffPart[];
}

// Spaces, punctuation and symbols never count; kana fold to hiragana, full-width to half-width.
// ー and 々 are letters (Lm) and stay.
export const jaNorm = (s: string) => kanaFold(s).replace(/[\s\p{P}\p{S}]/gu, '');

// Character LCS walk: ok = in both, miss = only in the answer, extra = only typed.
export function charDiff(typed: string, answer: string): JaDiffPart[] {
  const a = [...typed], b = [...answer];
  const n = a.length, m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: JaDiffPart[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { out.push({ ch: b[j], kind: 'ok' }); i++; j++; }
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { out.push({ ch: b[j], kind: 'miss' }); j++; }
    else { out.push({ ch: a[i], kind: 'extra' }); i++; }
  }
  return out;
}

const okCount = (parts: JaDiffPart[]) => parts.reduce((k, p) => k + (p.kind === 'ok' ? 1 : 0), 0);

// reading: kuromoji 读音（readingOf）；词典没加载时传 undefined = 只比原文。
// Right when the typed line equals the text, or the text's reading, or its own reading equals the text's
// reading (mixed kanji / kana typing).
export function judgeJaWhole(typed: string, target: string, reading?: (s: string) => string | undefined): JaWholeResult {
  const t = jaNorm(typed), x = jaNorm(target);
  const rx = reading ? jaNorm(reading(target) ?? '') : '';
  if (!t) return { correct: false, empty: true, base: 'text', parts: charDiff('', x) };
  const rt = reading && rx ? jaNorm(reading(typed) ?? '') : '';
  const correct = t === x || (!!rx && (t === rx || (!!rt && rt === rx)));
  // Right: the answer as written, all of it right (kana typed for kanji is not a difference).
  if (correct) return { correct, empty: false, base: 'text', parts: [...x].map(ch => ({ ch, kind: 'ok' as const })) };
  const vsText = charDiff(t, x);
  if (!rx) return { correct, empty: false, base: 'text', parts: vsText };
  const vsReading = charDiff(t, rx);
  // Draw against whichever the learner was closer to (typed in kana → the reading).
  const useReading = okCount(vsReading) / Math.max(1, [...rx].length) > okCount(vsText) / Math.max(1, [...x].length);
  return useReading ? { correct, empty: false, base: 'reading', parts: vsReading } : { correct, empty: false, base: 'text', parts: vsText };
}
