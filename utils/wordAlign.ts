// 日语按读音对齐的找段与分时（docs/relisten.md 2c，wordTimesJa.ts 用）：在一句附近的 whisper 词里找拼出整句读音的那段连续词，
// 只认完全落在本句起止 ±0.25 秒内、且恰好一段的；再把各段分到时间上。同一句的结果小缓存（听辨条选区变来变去不重算）。
// 西文的字母比对不走这里（wordTimes.ts 的 wordSpans 保持原样）。
import type { Word } from './resegment';

// How one piece (a typed unit or a timed word) is spelled for matching: a Japanese reading, one entry per kana.
export type Spell = (s: string) => string[];

export const OWN_SLACK_SEC = 0.25; // a run may reach this far past the line's start / end and still be the line's own

type Result = { spans: [number, number][] | null; edges: boolean[] };
const CACHE_MAX = 64;
const caches = new WeakMap<Spell, Map<string, Result>>();

// One per token: [from, to] in 0..1 of the line (the same scale as `around`); null = not exactly one run of timed
// words spelling it lies within the line ±`slack` (0..1 units). `onEdge`, when given, gets per token whether both
// its ends are timed-word ends.
export function alignSpans(tokenSpells: string[][], around: Word[], spell: Spell, slack: number, onEdge?: boolean[]): [number, number][] | null {
  const key = JSON.stringify([tokenSpells, slack, around.map(w => [w.w, w.from, w.to])]);
  let cache = caches.get(spell);
  if (!cache) { cache = new Map(); caches.set(spell, cache); }
  let hit = cache.get(key);
  if (!hit) {
    hit = compute(tokenSpells, around, spell, slack);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.set(key, hit);
  }
  onEdge?.push(...hit.edges);
  return hit.spans && hit.spans.map(s => [s[0], s[1]]);
}

function compute(tokenSpells: string[][], around: Word[], spell: Spell, slack: number): Result {
  const target = tokenSpells.flat().join('');
  const words = target ? ownRun(around, target, spell, slack) : null;
  if (!words) return { spans: null, edges: [] };
  const owner: { k: number; at: number; of: number }[] = [];
  words.forEach((w, k) => { const n = spell(w.w).length; for (let at = 0; at < n; at++) owner.push({ k, at, of: n }); });
  const time = (c: { k: number; at: number; of: number }, edge: 0 | 1) => {
    const w = words[c.k];
    return w.from + ((c.at + edge) / c.of) * (w.to - w.from);
  };
  let pos = 0;
  const edges: boolean[] = [];
  const spans = tokenSpells.map(l => {
    const first = owner[pos], last = owner[pos + l.length - 1];
    const span: [number, number] = [time(first, 0), time(last, 1)];
    edges.push(first.at === 0 && last.at + 1 === last.of);
    pos += l.length;
    return span;
  });
  return { spans, edges };
}

// Every run of timed words spelling exactly `target` (a run starts on a word with a spelling, and stops as soon as
// its spelling stops being a prefix); kept only when it lies wholly within [−slack, 1 + slack]. Exactly one kept =
// the line's own; none or more than one = null (a guess beats a wrong exact: a homophone in the line before / after).
function ownRun(words: Word[], target: string, spell: Spell, slack: number): Word[] | null {
  const spelled = words.map(w => spell(w.w).join(''));
  let found: Word[] | null = null;
  for (let k = 0; k < words.length; k++) {
    if (!spelled[k] || !target.startsWith(spelled[k])) continue;
    let got = '';
    for (let j = k; j < words.length; j++) {
      got += spelled[j];
      if (got === target) {
        if (words[k].from >= -slack && words[j].to <= 1 + slack) {
          if (found) return null;
          found = words.slice(k, j + 1);
        }
        break;
      }
      if (got.length >= target.length || !target.startsWith(got)) break;
    }
  }
  return found;
}
