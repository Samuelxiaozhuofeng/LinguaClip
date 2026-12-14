// Watch / listen "phrase hints" (docs/sentence-mining.md「轻标注」): at most one phrase per line.
// Pure, so the choice is the same every render and testable on its own.

type Candidate = { at: number; text: string; pattern?: string; reuse?: string };

const cjk = /[぀-ヿ㐀-鿿가-힯]/;
const wordsOf = (text: string) => (cjk.test(text) ? Math.ceil(text.length / 2) : text.split(/\s+/).filter(Boolean).length);

// The one to underline in a line: the stretch the user just clicked / dragged over → a whole
// set phrase (a reusable frame, or more words) → one usable anywhere (reuse: broad) → the
// earliest in the line (then the longer one). null: nothing in this line.
export function pickLightMark<T extends Candidate>(places: readonly T[], picked?: { at: number; len: number } | null): T | null {
  if (!places.length) return null;
  if (picked) {
    const hit = places.find(p => p.at < picked.at + picked.len && p.at + p.text.length > picked.at);
    if (hit) return hit;
  }
  const rank = (p: T) => [p.pattern ? 1 : 0, wordsOf(p.text), p.reuse === 'broad' ? 1 : 0, -p.at, p.text.length];
  return places.reduce((best, p) => {
    const a = rank(p), b = rank(best);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i] ? p : best;
    return best;
  });
}

// A token list's character ranges (each token's [from, to) in the line), or null when the
// tokens do not spell the line exactly (then no marks are drawn rather than misplaced ones).
export function tokenRanges(tokens: readonly { value: string }[], text: string): [number, number][] | null {
  const out: [number, number][] = [];
  let at = 0;
  for (const tk of tokens) {
    if (text.slice(at, at + tk.value.length) !== tk.value) return null;
    out.push([at, at + tk.value.length]);
    at += tk.value.length;
  }
  return at === text.length ? out : null;
}

// A token's text cut where a mark starts / ends: pieces with whether each lies inside it.
export function cutByMark(from: number, to: number, value: string, mark: { from: number; to: number } | null): { s: string; on: boolean }[] {
  if (!mark || mark.to <= from || mark.from >= to) return [{ s: value, on: false }];
  const edges = [from, Math.max(from, mark.from), Math.min(to, mark.to), to];
  const out: { s: string; on: boolean }[] = [];
  for (let i = 0; i < 3; i++) {
    const s = value.slice(edges[i] - from, edges[i + 1] - from);
    if (s) out.push({ s, on: i === 1 });
  }
  return out;
}

// Where a hint's card points: the phrase's columns, but the whole line's rows, so the card opens
// above or below the line and never covers its other rows (a long line wraps). null line: the phrase.
type Box = { left: number; right: number; top: number; bottom: number };
export function lineAnchor(phrase: Box, line: { top: number; bottom: number } | null): Box {
  if (!line) return phrase;
  return { left: phrase.left, right: phrase.right, top: Math.min(phrase.top, line.top), bottom: Math.max(phrase.bottom, line.bottom) };
}
