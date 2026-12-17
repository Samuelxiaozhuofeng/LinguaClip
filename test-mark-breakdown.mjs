/**
 * Checks mark replay's「拆开教我」drill logic (docs/relisten.md「回听里的求助入口」/ 2c): utils/markBreakdownPure.ts and
 * breakdownUnits in utils/aiDrills.ts. Run with: node test-mark-breakdown.mjs
 *
 * Bundles the real modules; Japanese units come from the real kuromoji dictionary in node_modules
 * (the Tauri side stubbed as in test-ja-whole-judge.mjs). The first block runs before the dictionary loads.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `mark-breakdown-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './utils/markBreakdownPure.ts';
      export { breakdownUnits, breakdownJoin, spaceWords, BREAKDOWN_MIN_WORDS } from './utils/aiDrills.ts';
      export { loadJa, jaReady } from './utils/japanese.ts';
      export { listenSel, listenHost, setListenHost, onYieldToMain } from './hooks/useListenSel.ts';`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  define: { 'process.env.ROUTER9_BASE_URL': '""', 'process.env.ROUTER9_BASE_KEY': '""' },
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub-http' }));
      b.onLoad({ filter: /.*/, namespace: 'stub-http' }, () => ({ contents: 'export const fetch = globalThis.fetch;' }));
      b.onResolve({ filter: /\/desktop$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `import { readFileSync } from 'node:fs';
          export const jaDictStatus = async () => ({ installed: true, dir: 'node_modules/kuromoji/dict', bytes: 0 });
          export const readBinaryFile = async p => new Uint8Array(readFileSync(p));
          export const installJaDict = async () => {}; export const removeJaDict = async () => {};
          export const onJaDictProgress = async () => () => {};
          export const readCacheText = async () => null; export const writeCacheText = async () => {};`,
        resolveDir: process.cwd(),
      }));
    },
  }],
});
const M = await import(out);
const pt = (from, to, note = 'x') => ({ from, to, note });
const JA = '今日はいい天気ですね、散歩に行きませんか？';

// 1. Before the dictionary loads: a kana line cannot be broken down yet (「词典还在加载」), Western lines can.
{
  assert.equal(M.jaReady(), false);
  assert.equal(M.breakdownUnits(JA), null);
  assert.equal(M.breakdownGate(M.breakdownUnits(JA), true), 'dict');
  assert.equal(M.breakdownGate(M.breakdownUnits(JA), false), 'dict', 'dictionary first: units unknown');
}

// 2. The gate: counts units (BREAKDOWN_MIN_WORDS = 5); too short beats no AI; AI set up = ask.
{
  assert.equal(M.BREAKDOWN_MIN_WORDS, 5);
  const five = M.breakdownUnits('I was looking for it');
  assert.equal(five.length, 5);
  assert.equal(M.breakdownGate(five, true), 'ask');
  assert.equal(M.breakdownGate(five, false), 'no_ai');
  assert.equal(M.breakdownGate(M.breakdownUnits('Thanks a lot, man.'), true), 'short');
  assert.equal(M.breakdownGate(M.breakdownUnits('Thanks a lot, man.'), false), 'short');
  assert.equal(M.breakdownGate([], true), 'short');
}

// 3. The drill's steps: one per point (its words joined as the line spells them, its note), then the whole line, no note.
{
  const line = '¿Cómo estás en U.S.A.? Es well-known.';
  const units = M.breakdownUnits(line);
  assert.deepEqual(M.drillSteps(line, units, [pt(0, 1, 'a'), pt(3, 4, 'b')]), [
    { text: '¿Cómo estás', note: 'a' }, { text: 'U.S.A.? Es', note: 'b' }, { text: line, note: null },
  ]);
  assert.deepEqual(M.drillSteps(line, units, []), [{ text: line, note: null }], 'no points: only the whole line');
  assert.equal(M.pointText(units, pt(2, 3), ' '), 'en U.S.A.?');
}

// 4. 「字幕写的是…实际说的是…」: only on a mismatch, from whisper's words inside the line (ms), never the neighbours.
{
  const line = 'I was looking for my dog';
  const at = (w, from, to) => ({ w, from, to });
  // The line is 10.0–12.0 s; words are in ms.
  const same = [at(' I', 10000, 10100), at(' was', 10100, 10400), at(' looking', 10400, 10900), at(' for', 10900, 11100), at(' my', 11100, 11300), at(' dog', 11300, 11800)];
  assert.equal(M.spokenVsWritten(line, 10, 12, null), null, 'no word times: nothing written');
  assert.equal(M.spokenVsWritten(line, 10, 12, same), null, 'they line up: nothing written');
  const said = [at(' Okay', 9300, 9700), at(' I', 10000, 10100), at(' was', 10100, 10400), at(' searching', 10400, 10900), at(' for', 10900, 11100), at(' my', 11100, 11300), at(' cat', 11300, 11800), at(' Next', 12500, 12900)];
  assert.deepEqual(M.spokenVsWritten(line, 10, 12, said), { written: line, spoken: 'I was searching for my cat' });
  // A word straddling the edge counts by its middle.
  const edge = [at('I', 9800, 10300), at('was', 10300, 10500), at('searching', 10500, 11000), at('lunch', 11700, 12600)];
  assert.deepEqual(M.spokenVsWritten(line, 10, 12, edge), { written: line, spoken: 'I was searching' });
  // Nothing heard inside the line: nothing written (no empty 「」).
  assert.equal(M.spokenVsWritten(line, 10, 12, [at('far', 20000, 20500)]), null);
  assert.equal(M.spokenVsWritten('', 10, 12, said), null);
}

// 5. Japanese with the dictionary: units = the App's word units (same indices on the line), joined with ''.
{
  assert.equal(await M.loadJa(), true);
  const units = M.breakdownUnits(JA);
  assert.ok(units && units.length >= M.BREAKDOWN_MIN_WORDS, JSON.stringify(units));
  assert.equal(units.join(''), JA.replace(/[、？]/g, ''));
  assert.equal(M.breakdownJoin(JA), '');
  assert.equal(M.breakdownGate(units, true), 'ask');
  assert.equal(M.pointText(units, pt(0, 1), ''), units[0] + units[1]);
  const steps = M.drillSteps(JA, units, [pt(0, 1, 'n1'), pt(2, 3, 'n2')]);
  assert.deepEqual(steps.map(x => x.text), [units[0] + units[1], units[2] + units[3], JA], 'Japanese blocks join with no spaces');
  assert.deepEqual(steps.map(x => x.note), ['n1', 'n2', null]);
  // A short Japanese line counts units, not characters.
  const short = M.breakdownUnits('ありがとう');
  assert.ok(short.length < 5);
  assert.equal(M.breakdownGate(short, true), 'short');
  // Whisper's Japanese words join without spaces.
  const said = [{ w: '今日は', from: 0, to: 600 }, { w: '雨', from: 600, to: 900 }, { w: 'ですね', from: 900, to: 1500 }];
  assert.deepEqual(M.spokenVsWritten('今日はいい天気ですね', 0, 1.6, said), { written: '今日はいい天気ですね', spoken: '今日は雨ですね' });
}

// 6. Replay taking the main video tells the drill first (its block voice stops), then the card.
{
  const calls = [];
  M.setListenHost({ busy: () => false, used: () => {}, replaying: () => true, yieldToMain: () => calls.push('card') });
  const off = M.onYieldToMain(() => calls.push('panel'));
  M.listenHost().yieldToMain();
  off();
  M.listenHost().yieldToMain();
  assert.deepEqual(calls, ['panel', 'card', 'card']);
}

console.log('mark-breakdown: all checks passed');
