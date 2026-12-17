/**
 * Checks utils/breakdownOriginal.ts (docs/breakdown.md「每块用影片原声」): which stretch of the video a breakdown
 * block plays — 40 ms before / 60 ms after, each held to half the gap to the neighbouring whisper word — and when it
 * falls back to the clean voice (estimate, mid-word edge, repeated words, too short). Run with: node test-breakdown-original.mjs
 *
 * Bundles the real module (Tauri stubbed out) instead of re-typing the logic.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };

const out = join(tmpdir(), `breakdown-original-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './utils/breakdownOriginal.ts'; export { listenWindow } from './utils/listenSpan.ts';`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub-http' }));
      b.onLoad({ filter: /.*/, namespace: 'stub-http' }, () => ({ contents: 'export const fetch = globalThis.fetch;' }));
      b.onResolve({ filter: /^\.\/desktop$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const readCacheText = async () => null;' }));
    },
  }],
});
const M = await import(out);
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} ≈ ${b}`);

// "I love you more than I can say" at 10–12 s; the next line's first word starts 30 ms after "say" ends.
const line = { start: 10, end: 12 };
const units = 'I love you more than I can say'.split(' ');
const words = [
  { w: 'I', from: 10000, to: 10100 },
  { w: 'love', from: 10150, to: 10400 },
  { w: 'you', from: 10420, to: 10600 },   // 20 ms before "more"
  { w: 'more', from: 10620, to: 10850 },
  { w: 'than', from: 10900, to: 11050 },
  { w: 'I', from: 11080, to: 11150 },
  { w: 'can', from: 11200, to: 11400 },
  { w: 'say', from: 11450, to: 11800 },
  { w: 'Next', from: 11830, to: 12100 },  // 30 ms after "say"
];

// 1. "more than I can say": lead = half the 20 ms gap (10 ms), tail = half the 30 ms gap (15 ms).
{
  const w = M.blockWindow(line, units, { from: 3, to: 7 }, words);
  assert.ok(w, 'exact, whole words, once in the line = original');
  close(w.from, 10.62 - 0.01, 'lead held to half the gap');
  close(w.to, 11.8 + 0.015, 'tail held to half the gap');
}

// 2. Wide gaps: the full 40 ms / 60 ms; touching neighbours: no room at all; no 300 ms floor.
{
  const w = M.blockWindow(line, units, { from: 1, to: 2 }, words); // "love you": I ends 50 ms before, "more" 20 ms after
  close(w.from, 10.15 - 0.025, 'half of a 50 ms gap = 25 ms');
  close(w.to, 10.6 + 0.01, 'half of a 20 ms gap');
  const roomy = [{ w: 'a', from: 10000, to: 10400 }, ...words.slice(3, 5), { w: 'z', from: 11300, to: 11600 }]; // gaps 220 ms / 250 ms
  const u2 = ['more', 'than'];
  const r = M.blockWindow({ start: 10.5, end: 11.1 }, u2, { from: 0, to: 1 }, roomy);
  close(r.from, 10.62 - 0.04, 'full 40 ms before');
  close(r.to, 11.05 + 0.06, 'full 60 ms after');
  const touch = [{ w: 'go', from: 10000, to: 10200 }, { w: 'on', from: 10200, to: 10350 }, { w: 'now', from: 10350, to: 10600 }, { w: 'please', from: 10600, to: 10900 }, { w: 'friend', from: 10900, to: 11200 }];
  const t = M.blockWindow({ start: 10, end: 11.2 }, ['go', 'on', 'now', 'please', 'friend'], { from: 1, to: 1 }, touch);
  close(t.from, 10.2, 'touching before = no lead');
  close(t.to, 10.35, 'touching after = no tail');
  assert.ok(t.to - t.from < 0.3, 'not padded up to 300 ms');
}

// 3. No word times (imported subtitles) = estimate → clean voice; the listen strip still guesses.
{
  assert.equal(M.blockWindow(line, units, { from: 3, to: 7 }, null), null);
  assert.equal(M.listenWindow(line, units, { from: 3, to: 7 }, null).kind, 'estimate');
  const other = words.map(x => (x.w === 'say' ? { ...x, w: 'see' } : x)); // words do not spell the line = mismatch
  assert.equal(M.blockWindow(line, units, { from: 3, to: 4 }, other), null);
}

// 4. An edge inside one whisper word (whisper heard "moreThan" as one word) → clean voice.
{
  const merged = [...words.slice(0, 3), { w: 'morethan', from: 10620, to: 11050 }, ...words.slice(5)];
  assert.equal(M.blockWindow(line, units, { from: 4, to: 7 }, merged), null, 'starts mid-word');
  assert.equal(M.blockWindow(line, units, { from: 2, to: 3 }, merged), null, 'ends mid-word');
  assert.ok(M.blockWindow(line, units, { from: 3, to: 7 }, merged), 'both edges on word edges still plays');
}

// 5. The same words twice in the line → clean voice ("I" alone; "I can" in "I can say what I can").
{
  assert.equal(M.blockWindow(line, units, { from: 0, to: 0 }, words), null, '"I" appears twice');
  assert.ok(M.blockWindow(line, units, { from: 6, to: 7 }, words), '"can say" once');
}

// 6. Too short (< 120 ms) or inverted → clean voice.
{
  const tiny = [{ w: 'a', from: 10000, to: 10300 }, { w: 'b', from: 10300, to: 10350 }, { w: 'c', from: 10350, to: 10700 }, { w: 'd', from: 10700, to: 11000 }, { w: 'e', from: 11000, to: 11500 }];
  assert.equal(M.blockWindow({ start: 10, end: 11.5 }, ['a', 'b', 'c', 'd', 'e'], { from: 1, to: 1 }, tiny), null, '50 ms touching = too short');
  const inverted = [{ w: 'a', from: 10500, to: 10400 }, { w: 'b', from: 10400, to: 10300 }];
  assert.equal(M.blockWindow({ start: 10, end: 11 }, ['a', 'b'], { from: 0, to: 1 }, inverted), null, 'inverted');
}

// 7. The setting: default = clean voice; 'original' turns it on.
{
  assert.equal(M.breakdownVoiceOriginal(), false);
  store.set('linguaclip_ai_config', JSON.stringify({ breakdownVoice: 'original' }));
  assert.equal(M.breakdownVoiceOriginal(), true);
  store.set('linguaclip_ai_config', JSON.stringify({ breakdownVoice: 'tts' }));
  assert.equal(M.breakdownVoiceOriginal(), false);
}

console.log('breakdown-original ok');
