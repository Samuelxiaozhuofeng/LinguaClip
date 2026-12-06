/**
 * 看图学词「提前准备发音」进度（docs/picture.md 同名一节）：按物品计数，一个物品的词和例句都好了才算 1 个；
 * 全好了进度消失，有失败的留下失败数；重新识图 / 删图 / 关开关时重置。
 * Run with: node test-picture-prewarm-progress.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `prewarm-progress-${process.pid}.mjs`);
await build({
  stdin: {
    contents: "export * from './utils/picture/prewarmVoice'; export * from './utils/picture/prewarmProgress';",
    resolveDir: '.',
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
      b.onResolve({ filter: /\/storage$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /storage$/, namespace: 'stub' }, () => ({ contents: 'export const getPictureWords = () => true; export const getPicturePrewarmVoice = () => true;' }));
    },
  }],
});
const M = await import(out);
const tick = () => new Promise(r => setTimeout(r, 0));

// Deps whose answers the test releases by hand: key = text, value = true (ok) / false (failed).
function manualDeps() {
  const waiting = new Map();
  const ask = text => new Promise(res => waiting.set(text, res));
  return {
    deps: { word: w => ask(w), sentence: s => ask(s) },
    release: async (text, ok = true) => { const r = waiting.get(text); assert.ok(r, `nothing waiting for ${text}`); waiting.delete(text); r(ok); await tick(); await tick(); },
    pending: () => [...waiting.keys()].sort(),
  };
}
const item = (slot, word, sentence) => ({ slot, word, meaning: '', box: [0, 0, 1, 1], sentence });
const rec = (id, items) => ({ id, lang: 'es', picture: { rev: 1, items } });

// 1. Counting per item; a shared sentence counts for both items; all ok → progress disappears.
{
  const d = manualDeps();
  let notified = 0;
  const off = M.subscribePrewarmProgress(() => { notified++; });
  M.prewarmPictureVoices(rec('img-es-a', [
    item(0, 'mesa', 'La mesa es azul.'),
    item(1, 'silla', 'La mesa es azul.'),
    item(2, 'vaso', ''),
    item(3, '', ''), // nothing to fetch → not counted
  ]), d.deps);
  await tick();
  assert.deepEqual(M.getPrewarmProgress('img-es-a'), { total: 3, done: 0, failed: 0, finished: false });
  await d.release('mesa');
  assert.equal(M.getPrewarmProgress('img-es-a').done, 0, 'word alone is not enough: its sentence is still pending');
  await d.release('vaso');
  assert.equal(M.getPrewarmProgress('img-es-a').done, 1, 'vaso has only a word → done');
  await d.release('silla');
  await d.release('La mesa es azul.');
  assert.equal(M.getPrewarmProgress('img-es-a'), null, 'everything fetched → progress disappears');
  assert.ok(notified >= 4, 'subscribers are told about every step');
  off();
  await M.prewarmIdle();
}

// 2. A failure (after the router's own retries) is kept as a short note once everything settled.
{
  const d = manualDeps();
  M.prewarmPictureVoices(rec('img-es-b', [item(0, 'perro', 'El perro corre.'), item(1, 'gato', '')]), d.deps);
  await tick();
  await d.release('perro');
  await d.release('gato', false);
  assert.deepEqual(M.getPrewarmProgress('img-es-b'), { total: 2, done: 1, failed: 1, finished: false });
  await d.release('El perro corre.');
  assert.deepEqual(M.getPrewarmProgress('img-es-b'), { total: 2, done: 2, failed: 1, finished: true });
  await M.prewarmIdle();
}

// 3. Re-detect resets the count; deleting clears it; a thrown error counts as a failure.
{
  const d = manualDeps();
  M.prewarmPictureVoices(rec('img-es-c', [item(0, 'uno', ''), item(1, 'dos', ''), item(2, 'tres', ''), item(3, 'cuatro', '')]), d.deps);
  await tick();
  await d.release('uno');
  assert.equal(M.getPrewarmProgress('img-es-c').done, 1);
  M.prewarmPictureVoices(rec('img-es-c', [item(0, 'cinco', '')]), d.deps);
  assert.deepEqual(M.getPrewarmProgress('img-es-c'), { total: 1, done: 0, failed: 0, finished: false }, 're-detect starts over');
  await d.release('dos'); await d.release('tres'); await d.release('cuatro'); // old generation's in-flight requests finish without counting
  assert.equal(M.getPrewarmProgress('img-es-c').done, 0);
  await d.release('cinco');
  assert.equal(M.getPrewarmProgress('img-es-c'), null);

  M.prewarmPictureVoices(rec('img-es-c', [item(0, 'seis', '')]), { word: async () => { throw new Error('offline'); }, sentence: async () => true });
  await M.prewarmIdle();
  await tick();
  assert.equal(M.getPrewarmProgress('img-es-c').failed, 1, 'a thrown error is a failed sound');

  M.cancelPrewarm('img-es-c');
  assert.equal(M.getPrewarmProgress('img-es-c'), null, 'deleting the picture clears its progress');
}

// 4. Switch turned off mid-run: no new requests and the progress goes away.
{
  let on = true;
  M.setPrewarmEnabledForTest(() => on);
  const d = manualDeps();
  M.prewarmPictureVoices(rec('img-es-d', ['a', 'b', 'c', 'd', 'e'].map((w, i) => item(i, w, ''))), d.deps);
  await tick();
  on = false;
  await d.release('a');
  assert.equal(M.getPrewarmProgress('img-es-d'), null, 'switch off → progress cleared');
  await d.release('b'); await d.release('c');
  await M.prewarmIdle();
  assert.deepEqual(d.pending(), [], 'nothing new started after the switch went off');
  M.setPrewarmEnabledForTest(null);
}

// 5. Settings switch turned off: every queue and every progress / "not fetched" note goes at once;
// requests already in flight finish but change nothing.
{
  const d = manualDeps();
  M.prewarmPictureVoices(rec('img-es-e', [item(0, 'rojo', ''), item(1, 'azul', '')]), d.deps);
  M.prewarmPictureVoices(rec('img-es-f', [item(0, 'verde', ''), item(1, 'gris', '')]), d.deps);
  await tick();
  M.prewarmPictureVoices(rec('img-es-g', [item(0, 'malo', '')]), { word: async () => false, sentence: async () => true });
  await tick(); await tick();
  M.stopAllPrewarm();
  assert.equal(M.getPrewarmProgress('img-es-e'), null, 'switch off clears running progress');
  assert.equal(M.getPrewarmProgress('img-es-f'), null);
  assert.equal(M.getPrewarmProgress('img-es-g'), null, 'switch off clears the "not fetched" note too');
  await d.release('rojo', false); await d.release('azul'); await d.release('verde');
  assert.equal(M.getPrewarmProgress('img-es-e'), null, 'in-flight answers after switch-off count for nothing');
  await M.prewarmIdle();
  assert.deepEqual(d.pending(), [], 'queued tasks were dropped (gris never started)');
}

console.log('test-picture-prewarm-progress: all checks passed');
