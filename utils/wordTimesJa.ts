// 日语逐词时间按读音对齐（docs/relisten.md 2c）：字母比不上时，把字幕各段和 whisper 各词都转成平假名读音再找连续拼法（ひま ↔ 暇）。
// 字幕的读音按含标点 / 空格的整句原文取（切开再读会变：「人です」单读是ひとです），再按原文偏移把各段落到读音上；
// 落不准或几种证据对不上就不对齐（诚实估算）。听辨条、拆开教我、单词原声都从 jaSpans 进来。
import type { Word } from './resegment';
import { furigana, hasKana, jaMorphs, jaReady, kanaFold, readingOf, type Morph } from './japanese';
import { alignSpans, OWN_SLACK_SEC } from './wordAlign';
import type { SpanRetry } from './listenSpan';

const clean = (s: string) => Array.from(s.replace(/[^\p{L}\p{M}\p{N}]/gu, ''));

const memo = new Map<string, string[]>();
// A timed word's reading in hiragana, punctuation dropped (the written letters when kuromoji has no reading).
const spell = (s: string): string[] => {
  let r = memo.get(s);
  if (!r) {
    r = clean(kanaFold(readingOf(s) ?? s));
    if (memo.size > 2000) memo.clear();
    memo.set(s, r);
  }
  return r;
};

// Where in a morph's (hiragana) reading its surface is cut at character c (0 < c < length); null = cannot tell.
// Every piece of evidence that speaks must agree (kana as written, okurigana rubies, the left / right part read
// alone): 借物 = かりもの read as か|りもの from the left but かり|もの from the right is a guess, not exact.
function readingCut(m: Morph, r: string, c: number): number | null {
  const votes: number[] = [];
  if (kanaFold(m.s) === r && r.length === m.s.length) votes.push(c); // kana as written
  const rubies = furigana(m.s, m.reading); // okurigana and kanji runs: 食(た)べ, edges between rubies are exact
  if (rubies.map(x => kanaFold(x.rt ?? x.s)).join('') === r) {
    let s = 0, at = 0;
    for (const x of rubies) {
      if (s === c) { votes.push(at); break; }
      s += x.s.length;
      at += kanaFold(x.rt ?? x.s).length;
    }
  }
  // One kanji word cut inside (日本|人 = にっぽん|じん): the left part's own reading begins it, or the right part's ends it.
  const left = kanaFold(readingOf(m.s.slice(0, c)) ?? '');
  if (left && left.length < r.length && r.startsWith(left)) votes.push(left.length);
  const right = kanaFold(readingOf(m.s.slice(c)) ?? '');
  if (right && right.length < r.length && r.endsWith(right)) votes.push(r.length - right.length);
  return votes.length && votes.every(v => v === votes[0]) ? votes[0] : null;
}

// The line's reading cut at `cuts` (character offsets into text, ascending, the last = text.length): one reading
// per stretch [previous cut, cut]. null = no dictionary, or a cut that cannot be placed.
function cutReadings(text: string, cuts: number[]): string[] | null {
  const ms = jaMorphs(text);
  if (!ms) return null;
  const segs = cuts.map(() => '');
  let ti = 0;
  for (const m of ms) {
    const r = kanaFold(m.reading ?? m.s), end = m.at + m.s.length;
    let from = 0; // how much of m's reading is given out
    while (ti < cuts.length && cuts[ti] < end) { // a cut inside this morph
      const k = readingCut(m, r, cuts[ti] - m.at);
      if (k === null || k < from) return null;
      segs[ti++] += r.slice(from, k);
      from = k;
    }
    segs[ti] += r.slice(from);
    if (cuts[ti] === end) ti++;
  }
  return segs;
}

let last: { key: string; out: string[][] | null } | null = null;
// Each part's reading, the line read as written (punctuation and spaces included: 日本、人です is にっぽん、ひとです,
// not 日本人です). Parts are found in the text in order; one not found = null.
function partReadings(text: string, parts: string[]): string[][] | null {
  const key = JSON.stringify([text, parts]);
  if (last?.key === key) return last.out;
  let out: string[][] | null = null;
  const ranges: [number, number][] = [];
  let at = 0;
  for (const p of parts) {
    const i = p ? text.indexOf(p, at) : -1;
    if (i < 0) break;
    ranges.push([i, i + p.length]);
    at = i + p.length;
  }
  if (ranges.length === parts.length) {
    const cuts = [...new Set(ranges.flat().filter(n => n > 0).concat(text.length))].sort((a, b) => a - b);
    const segs = cutReadings(text, cuts);
    if (segs) out = ranges.map(([a, b]) => clean(segs.filter((_, i) => (i ? cuts[i - 1] : 0) >= a && cuts[i] <= b).join('')));
  }
  last = { key, out };
  return out;
}

// Same shape as wordSpans for the parts of `text` (pieces of it, in order); `dur` = the line's length in seconds.
// null = not Japanese, dictionary not loaded, or not exactly one run within the line ±0.25 s.
export function jaSpans(text: string, parts: string[], around: Word[] | undefined, dur: number, onEdge?: boolean[]): [number, number][] | null {
  if (!around || !(dur > 0) || !jaReady() || !hasKana(text)) return null;
  const readings = partReadings(text, parts);
  if (!readings || readings.some(l => l.length === 0)) return null;
  return alignSpans(readings, around, spell, OWN_SLACK_SEC / dur, onEdge);
}

// listenWindow's second try for this line's text (lookup card strip, 拆开教我).
export const jaRetry = (text: string): SpanRetry => (units, around, dur) => jaSpans(text, units, around, dur);
