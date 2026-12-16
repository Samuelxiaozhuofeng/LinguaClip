/**
 * Checks utils/listenSpan.ts: the lookup card's listen strip (docs/relisten.md「位置诚实」) —
 * which stretch of the original a selection of words plays, whether that place is matched
 * (exact) or guessed (estimate / mismatch), the 早一点 / 晚一点 nudge and its clamp, and
 * widening / narrowing the selection.
 * Run with: node test-listen-span.mjs
 *
 * Bundles the real module (Tauri stubbed out) instead of re-typing the logic.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `listen-span-${process.pid}.mjs`);
await build({
  entryPoints: ['utils/listenSpan.ts'],
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-desktop',
    setup(b) {
      b.onResolve({ filter: /^\.\/desktop$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const readCacheText = async () => null;' }));
    },
  }],
});
const L = await import(out);
const { listenWindow, nudgeWindow, widenSel, narrowSel, extendSel, findUnits, sameSel, fitWindow } = L;

const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} ≈ ${b}`);

// A line 10 s – 12 s: "I want to go", whisper words in ms.
const line = { start: 10, end: 12 };
const units = ['I', 'want', 'to', 'go'];
const words = [
  { w: 'I', from: 10000, to: 10200 },
  { w: 'want', from: 10300, to: 10800 },
  { w: 'to', from: 10900, to: 11000 },
  { w: 'go', from: 11100, to: 11800 },
];

// exact: the words line up; window = start − 0.08, end + 0.12.
let w = listenWindow(line, units, { from: 1, to: 1 }, words);
assert.equal(w.kind, 'exact', 'matched words = exact');
close(w.from, 10.3 - 0.08, 'exact from');
close(w.to, 10.8 + 0.12, 'exact to');
w = listenWindow(line, units, { from: 1, to: 3 }, words);
close(w.from, 10.22, 'exact run from');
close(w.to, 11.92, 'exact run to');

// at least 0.3 s: "to" is 0.1 s long → 0.08 + 0.1 + 0.12 = 0.3 already; make a 20 ms word.
const tiny = words.map(x => (x.w === 'to' ? { ...x, to: 10920 } : x));
w = listenWindow(line, units, { from: 2, to: 2 }, tiny);
assert.equal(w.kind, 'exact');
close(w.to - w.from, 0.3, 'at least 0.3 s');
close(w.from, 10.82, 'min length keeps the start');

// A selection edge inside one whisper word ("well-being" heard as one word, boxed as two): still exact, 0.1 s more each side.
const line2 = { start: 0, end: 2 };
const units2 = ['so', 'well', 'being'];
const words2 = [{ w: 'so', from: 0, to: 400 }, { w: 'well-being', from: 500, to: 1500 }];
w = listenWindow(line2, units2, { from: 1, to: 1 }, words2);
assert.equal(w.kind, 'exact', 'mid-word edge is still exact');
// "well" = first 4 of 9 letters of 0.5–1.5 s → ends at 0.5 + 4/9.
close(w.from, 0.5 - 0.08 - 0.1, 'mid-word: wider start');
close(w.to, 0.5 + 4 / 9 + 0.12 + 0.1, 'mid-word: wider end');
w = listenWindow(line2, units2, { from: 1, to: 2 }, words2);
close(w.from, 0.5 - 0.08, 'both edges on word ends: no extra');
close(w.to, 1.5 + 0.12, 'both edges on word ends: no extra (end)');

// estimate: no word times at all (or none near this line) → by letters, ±0.25 s.
w = listenWindow(line, units, { from: 1, to: 1 }, null);
assert.equal(w.kind, 'estimate', 'no words.json = estimate');
// letters: I(1) want(4) to(2) go(2) = 9; "want" = 1/9 .. 5/9 of 2 s.
close(w.from, 10 + (1 / 9) * 2 - 0.25, 'estimate from');
close(w.to, 10 + (5 / 9) * 2 + 0.25, 'estimate to');
const far = [{ w: 'later', from: 50000, to: 50500 }];
assert.equal(listenWindow(line, units, { from: 1, to: 1 }, far).kind, 'estimate', 'words elsewhere only = estimate');

// mismatch: words near the line, but they spell something else → same guess, other label.
const other = [{ w: 'I', from: 10000, to: 10200 }, { w: 'wanna', from: 10300, to: 10900 }, { w: 'go', from: 11100, to: 11800 }];
w = listenWindow(line, units, { from: 1, to: 1 }, other);
assert.equal(w.kind, 'mismatch', 'words that do not spell the line = mismatch');
close(w.from, 10 + (1 / 9) * 2 - 0.25, 'mismatch is the same letter guess');

// The retry hook (2c reading match) can turn a mismatch into exact.
w = listenWindow(line, units, { from: 1, to: 1 }, other, (parts, around) => {
  assert.equal(parts.length, 4, 'retry gets the units');
  assert.ok(around.length > 0, 'retry gets the nearby words');
  return [[0, 0.1], [0.15, 0.45], [0.45, 0.5], [0.55, 0.9]];
});
assert.equal(w.kind, 'exact', 'retry match = exact');
close(w.from, 10 + 0.3 - 0.08, 'retry from (both edges are whisper word ends: no extra)');
assert.equal(listenWindow(line, units, { from: 1, to: 1 }, other, () => null).kind, 'mismatch', 'retry fails = mismatch');

// A unit with no letters is skipped for matching, the rest still line up.
w = listenWindow(line, ['I', 'want', '♪', 'to', 'go'], { from: 1, to: 1 }, words);
assert.equal(w.kind, 'exact', 'symbol unit skipped');

// Clamp: within line ±1 s and never below 0.
const early = [{ w: 'hi', from: 0, to: 100 }];
w = listenWindow({ start: 0.05, end: 0.5 }, ['hi'], { from: 0, to: 0 }, early);
assert.ok(w.from >= 0, 'never before 0');
assert.deepEqual(fitWindow(-5, -4.5, { start: 3, end: 4 }), [2, 2.5], 'pushed in, length kept');
assert.deepEqual(fitWindow(6, 7, { start: 3, end: 4 }), [4, 5], 'pushed back from the end');

// Nudge: ±0.15 s a step, clamped.
const base = listenWindow(line, units, { from: 1, to: 1 }, words);
let n = nudgeWindow(base, -1, line);
close(n.from, base.from - 0.15, 'earlier one step');
close(n.to - n.from, base.to - base.from, 'nudge keeps the length');
n = nudgeWindow(base, 2, line);
close(n.from, base.from + 0.3, 'later two steps');
n = nudgeWindow(base, -100, line);
close(n.from, 9, 'earliest = line start − 1');
close(n.to - n.from, base.to - base.from, 'clamped nudge keeps the length');
n = nudgeWindow(base, 100, line);
close(n.to, 13, 'latest = line end + 1');
assert.equal(n.kind, 'exact', 'nudge keeps the kind');

// Selection: widen / narrow one unit, stop at the ends.
const s = { from: 1, to: 2 };
assert.deepEqual(widenSel(s, 4, 'left'), { from: 0, to: 2 });
assert.deepEqual(widenSel(s, 4, 'right'), { from: 1, to: 3 });
const left0 = { from: 0, to: 2 };
assert.equal(widenSel(left0, 4, 'left'), left0, 'at the line start: unchanged');
const right3 = { from: 1, to: 3 };
assert.equal(widenSel(right3, 4, 'right'), right3, 'at the line end: unchanged');
assert.deepEqual(narrowSel(s, 'left'), { from: 2, to: 2 });
assert.deepEqual(narrowSel(s, 'right'), { from: 1, to: 1 });
const one = { from: 2, to: 2 };
assert.equal(narrowSel(one, 'left'), one, 'one unit: cannot narrow');
assert.equal(narrowSel(one, 'right'), one, 'one unit: cannot narrow (right)');
assert.deepEqual(extendSel(one, 0), { from: 0, to: 2 }, '⇧click before');
assert.deepEqual(extendSel(one, 3), { from: 2, to: 3 }, '⇧click after');
assert.equal(extendSel(s, 2), s, '⇧click inside: unchanged');
assert.ok(sameSel({ from: 1, to: 2 }, { from: 1, to: 2 }) && !sameSel(s, one));

// findUnits: where a looked-up word sits when the card was not opened by a click on the line.
assert.deepEqual(findUnits(units, 'Want'), { from: 1, to: 1 }, 'case-folded');
assert.deepEqual(findUnits(units, 'want to'), { from: 1, to: 2 }, 'phrase');
assert.deepEqual(findUnits(['今日', 'は', 'いい', '天気'], 'いい天気'), { from: 2, to: 3 }, 'Japanese units joined without spaces');
assert.equal(findUnits(units, 'gone'), null, 'not in the line');
assert.equal(findUnits(units, '...'), null, 'no letters');

// Degenerate: out-of-range selection is clamped into the line.
w = listenWindow(line, units, { from: 7, to: 9 }, words);
close(w.to, 11.8 + 0.12, 'out-of-range selection = last unit');

// The page's range store (hooks/useListenSel.ts): only moves while the card is open, gone when it closes.
const out2 = join(tmpdir(), `listen-sel-${process.pid}.mjs`);
await build({ entryPoints: ['hooks/useListenSel.ts'], bundle: true, format: 'esm', outfile: out2, logLevel: 'error' });
const { listenSel, sendListen, onListenCmd } = await import(out2);
listenSel.pick('I want to go', 4, 1, 1);
assert.equal(listenSel.widen('right'), false, 'card not open yet: range stays');
listenSel.setOpen(true);
assert.equal(listenSel.widen('right'), true);
assert.deepEqual([listenSel.get().sel.from, listenSel.get().sel.to], [1, 2], 'widened');
assert.deepEqual(listenSel.get().sel.look, { from: 1, to: 1 }, 'what was looked up is kept');
assert.equal(listenSel.widen('right'), true);
assert.equal(listenSel.widen('right'), false, 'at the line end');
assert.equal(listenSel.narrow('left'), true);
assert.equal(listenSel.extendTo(0), true, '⇧+click before');
assert.equal(listenSel.setRange(3, 1), true, 'handles: either order');
assert.deepEqual([listenSel.get().sel.from, listenSel.get().sel.to], [1, 3]);
assert.equal(listenSel.setRange(-4, 9), true);
assert.deepEqual([listenSel.get().sel.from, listenSel.get().sel.to], [0, 3], 'handles clamp to the line');
listenSel.pick('I want to go', 4, 2, 2);
assert.deepEqual(listenSel.get().sel.look, { from: 2, to: 2 }, 'another word = a new lookup range');
listenSel.setOpen(false);
assert.equal(listenSel.get().sel, null, 'card closed = range cleared');
const got = [];
const off = onListenCmd(c => got.push(c));
sendListen('again'); off(); sendListen('loop');
assert.deepEqual(got, ['again'], 'commands reach the mounted strip only');

console.log('listen-span ok');
