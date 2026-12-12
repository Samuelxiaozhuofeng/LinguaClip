// 重新转录后学习数据怎么对到新字幕（utils/retranscribeMap.ts）：卡片挪到时间对得上的新句、对不上的不动、练习进度按时间重算。
// Run with: node test-retranscribe.mjs
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
};

const out = join(tmpdir(), `retranscribe-test-${process.pid}.mjs`);
await build({
  stdin: { contents: `export * from './utils/retranscribeMap.ts';`, resolveDir: '.', loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
});
const { retranscribePairs, remapPosition } = await import(out);

const line = (id, startTime, endTime, text) => ({ id, startTime, endTime, text });

// The truncated old transcript: only the opening lines (the YouTube cut-short case).
const oldLines = [
  line(1, 0.5, 3.0, 'hello there'),
  line(2, 3.2, 6.0, 'today we talk'),
  line(3, 6.1, 9.0, 'about lonliness'),
];
// The full new transcript, cut differently.
const newLines = [
  line(1, 0.4, 2.9, 'Hello there.'),
  line(2, 3.1, 4.4, 'Today we talk'),
  line(3, 4.5, 8.9, 'about loneliness and boredom.'),
  line(4, 9.0, 12.0, 'And hunger.'),
  ...Array.from({ length: 96 }, (_, i) => line(5 + i, 12 + i * 3, 14.5 + i * 3, `line ${i}`)),
];

{
  const pairs = retranscribePairs(oldLines, newLines);
  assert.equal(pairs.length, 3, 'every old line found its new line');
  assert.deepEqual(pairs[0], { fromStart: 0.5, toStart: 0.4, toEnd: 2.9, toText: 'Hello there.' });
  // 3.2–6.0 overlaps "Today we talk" (1.2 s) and "about loneliness…" (1.5 s): the bigger overlap wins.
  assert.equal(pairs[1].toStart, 4.5, 'card goes to the new line sharing the most time');
  assert.equal(pairs[2].toText, 'about loneliness and boredom.', 'card text becomes the new transcript');
}

{
  // An old line far from anything new keeps its cards where they are (no pair = untouched).
  const pairs = retranscribePairs([line(1, 500, 503, 'gone')], newLines);
  assert.deepEqual(pairs, [], 'no matching new line: nothing moved');
  // No overlap but a new line starting within 1.5 s still counts.
  const near = retranscribePairs([line(1, 10, 10, 'x')], [line(1, 11, 12, 'y')]);
  assert.equal(near.length, 1);
}

{
  // Never practised: stays at the start.
  const pos = remapPosition({ currentSectionIndex: 0, currentSubtitleIndex: 0, completionRate: 0 }, oldLines, newLines, 0);
  assert.deepEqual(pos, { currentSectionIndex: 0, currentSubtitleIndex: 0, completionRate: 0 });
}

{
  // "Finished" the 3 truncated lines: now at the 4th of 100 new lines, no longer finished.
  const pos = remapPosition({ currentSectionIndex: 0, currentSubtitleIndex: 2, completionRate: 100 }, oldLines, newLines, 0);
  assert.equal(pos.currentSectionIndex, 0);
  assert.equal(pos.currentSubtitleIndex, 3, 'moved to the first new line after where the old ones ended');
  assert.equal(pos.completionRate, 3);
}

{
  // In the middle of the old line 2 (start 3.2 s) → the first new line from that second on.
  const pos = remapPosition({ currentSectionIndex: 0, currentSubtitleIndex: 1, completionRate: 33 }, oldLines, newLines, 0);
  assert.equal(pos.currentSubtitleIndex, 2);
  assert.equal(pos.completionRate, 2);
}

{
  // With 1-minute sections the position lands in the right section and line within it.
  const old = [line(1, 10, 12, 'a'), line(2, 70, 72, 'b'), line(3, 130, 132, 'c')];
  const fresh = [line(1, 10, 12, 'a'), line(2, 30, 32, 'a2'), line(3, 70, 72, 'b'), line(4, 80, 82, 'b2'), line(5, 130, 132, 'c')];
  const pos = remapPosition({ currentSectionIndex: 1, currentSubtitleIndex: 0, completionRate: 33 }, old, fresh, 1);
  assert.deepEqual(pos, { currentSectionIndex: 1, currentSubtitleIndex: 0, completionRate: 40 });
}

console.log('test-retranscribe: ok');
