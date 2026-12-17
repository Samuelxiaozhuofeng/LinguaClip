/**
 * Checks「标记后预先拆好」and the shared breakdown cache writer (docs/breakdown.md): utils/markPrep.ts +
 * mergeBreakdownCache in utils/breakdownPrep.ts. Marks are batched after a quiet spell, skipped when already prepared /
 * too short / switched off, Japanese only lands in the replay memo, and two writers on one video never drop each
 * other's lines. Run with: node test-mark-prep.mjs
 *
 * Bundles the real modules; the AI call, the cache files and the video record are in-memory stubs.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
const setAi = extra => store.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'k', model: 'm', ...extra }));
setAi({});

// Stubs reached through globalThis so each case can steer them.
const files = new Map();        // `${id}.${kind}` → text
const T = globalThis.__T = {
  files, records: new Map(), calls: [], writes: 0,
  ioDelay: 5,
  answer: lines => ({ lines: lines.map(() => null) }), // default: nothing usable
};

const out = join(tmpdir(), `mark-prep-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './utils/markPrep.ts';
      export { mergeBreakdownCache, loadBreakdownCache, cancelPrep, prepareBreakdowns } from './utils/breakdownPrep.ts';
      export { breakdownMemoKey, getBreakdownMemo, setBreakdownMemo } from './utils/breakdownMemo.ts';
      export { breakdownUnits } from './utils/aiDrills.ts';
      export { withAiSlot } from './utils/aiLimit.ts';
      export { loadJa } from './utils/japanese.ts';`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'http' }));
      b.onLoad({ filter: /.*/, namespace: 'http' }, () => ({ contents: 'export const fetch = globalThis.fetch;' }));
      b.onResolve({ filter: /^\.\.?\/desktop$/ }, a => ({ path: a.path, namespace: 'desktop' }));
      b.onLoad({ filter: /.*/, namespace: 'desktop' }, () => ({
        contents: `import { readFileSync } from 'node:fs';
          const T = globalThis.__T; const wait = () => new Promise(r => setTimeout(r, T.ioDelay));
          export const readCacheText = async (id, kind) => { await wait(); return T.files.get(id + '.' + kind) ?? null; };
          export const writeCacheText = async (id, kind, text) => { await wait(); T.writes++; T.files.set(id + '.' + kind, text); };
          export const jaDictStatus = async () => ({ installed: true, dir: 'node_modules/kuromoji/dict', bytes: 0 });
          export const readBinaryFile = async p => new Uint8Array(readFileSync(p));
          export const installJaDict = async () => {}; export const removeJaDict = async () => {};
          export const onJaDictProgress = async () => () => {};
          export const synthesizeSpeech = async () => new Uint8Array([1]).buffer; // block voices (test-mark-prep-voice.mjs)
          export const ttsCustomSupported = () => false;`,
        resolveDir: process.cwd(),
      }));
      b.onResolve({ filter: /^\.\/aiClient$/ }, a => ({ path: a.path, namespace: 'ai' }));
      b.onLoad({ filter: /.*/, namespace: 'ai' }, () => ({
        contents: `export class AiError extends Error { constructor(code) { super(code); this.code = code; } }
          export const chat = async opts => {
            const T = globalThis.__T;
            const text = opts.messages[0].content;
            const lines = [...text.matchAll(/第 \\d+ 句（\\d+ 个词）：\\n((?:\\d+\\t[^\\n]*\\n?)+)/g)].map(m => m[1].trim().split('\\n').map(r => r.split('\\t')[1]).join(' '));
            T.calls.push(lines);
            (T.retries ??= []).push(opts.retries);
            await new Promise(r => setTimeout(r, 20));
            if (T.fail) throw new AiError('http');
            return { content: JSON.stringify(T.answer(lines)) };
          };`,
      }));
      b.onResolve({ filter: /^\.\/videoStorage$/ }, a => ({ path: a.path, namespace: 'vs' }));
      b.onLoad({ filter: /.*/, namespace: 'vs' }, () => ({ contents: 'export const getVideoRecord = async id => globalThis.__T.records.get(id) ?? null;' }));
      b.onResolve({ filter: /^\.\/i18n$/ }, a => ({ path: a.path, namespace: 'i18n' }));
      b.onLoad({ filter: /.*/, namespace: 'i18n' }, () => ({ contents: 'export const getLang = () => "zh";' }));
    },
  }],
});
const M = await import(out);
M.setMarkPrepIdleForTest(60);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const srt = lines => lines.map((t, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i},900\n${t}\n`).join('\n');
// A good answer for every line: one point on its first two words, the note naming them.
const good = lines => ({ lines: lines.map(l => { const w = l.split(' '); return { lang: 'en', points: [{ from: 0, to: 1, note: `${w[0]} ${w[1]}：搭配` }] }; }) });
const cacheOf = async id => (await M.loadBreakdownCache(id))?.lines ?? {};
const reset = () => { files.clear(); T.calls.length = 0; T.retries = []; T.writes = 0; T.fail = false; T.answer = good; setAi({}); };

const A = 'I was looking for my dog when I saw Mary.';
const B = 'She picked it up at the station yesterday.';
const C = 'We could have gone to the beach instead.';
const SHORT = 'Oh yes please.';

// 1. Marks batch after the quiet spell: nothing goes out while marking continues; one request for all of them,
//    written to <id>.breakdown.json; a short line is never queued.
{
  reset();
  T.records.set('v1', { subtitleText: srt([A, B, C, SHORT]) });
  M.queueMarkPrep('v1', A);
  await sleep(40);
  M.queueMarkPrep('v1', B);
  M.queueMarkPrep('v1', SHORT);
  assert.equal(M.pendingMarkPrep('v1'), 2, 'short line not queued');
  await sleep(40);
  assert.equal(T.calls.length, 0, 'the timer restarts on each new mark');
  await sleep(150);
  assert.equal(T.calls.length, 1, 'one batch');
  assert.deepEqual(T.calls[0].sort(), [A, B].sort());
  const lines = await cacheOf('v1');
  assert.ok(lines[A] && lines[B], 'both written to the cache');
}

// 2. Already prepared lines are skipped; switched off / no AI = nothing at all.
{
  reset();
  T.records.set('v2', { subtitleText: srt([A, B]) });
  files.set('v2.breakdown', JSON.stringify({ v: 1, lang: 'zh', lines: { [A]: good([A]).lines[0] } }));
  M.queueMarkPrep('v2', A);
  M.queueMarkPrep('v2', B);
  await sleep(200);
  assert.deepEqual(T.calls, [[B]], 'only the unprepared line is asked');

  reset();
  setAi({ markPrepBreakdown: false });
  M.queueMarkPrep('v2', C);
  assert.equal(M.pendingMarkPrep('v2'), 0, 'off = not even queued');
  store.set('linguaclip_ai_config', JSON.stringify({}));
  M.queueMarkPrep('v2', C);
  assert.equal(M.pendingMarkPrep('v2'), 0, 'no AI = nothing');
  await sleep(150);
  assert.equal(T.calls.length, 0);
}

// 3. Switched off after marking: the waiting batch is never sent. Leaving the page drops the queue and its timer.
{
  reset();
  T.records.set('v3', { subtitleText: srt([A, B]) });
  M.queueMarkPrep('v3', A);
  setAi({ markPrepBreakdown: false });
  await sleep(150);
  assert.equal(T.calls.length, 0, 'off before the timer = not sent');
  setAi({});
  M.queueMarkPrep('v3', B);
  M.abandonMarkPrep('v3');
  await sleep(150);
  assert.equal(T.calls.length, 0, 'left the watch page = not sent');
  assert.equal(M.pendingMarkPrep('v3'), 0);
  M.queueMarkPrep('v3', A);
  M.dropMarkPrep('v3', A); // undo / unmark before it went out
  await sleep(150);
  assert.equal(T.calls.length, 0, 'taken back = not sent');
}

// 4. A late answer: a line no longer in the subtitles (edited / re-transcribed) is not written; a failure writes nothing.
{
  reset();
  T.records.set('v4', { subtitleText: srt([A, B]) });
  M.queueMarkPrep('v4', A);
  M.queueMarkPrep('v4', B);
  await sleep(70); // the batch is out
  T.records.set('v4', { subtitleText: srt([A, C]) }); // B is gone meanwhile
  await sleep(120);
  const lines = await cacheOf('v4');
  assert.ok(lines[A] && !lines[B], 'only lines still in the subtitles');

  reset();
  T.fail = true;
  T.records.set('v4b', { subtitleText: srt([A]) });
  M.queueMarkPrep('v4b', A);
  await sleep(200);
  assert.equal(T.calls.length, 1, 'no retry');
  assert.equal(files.has('v4b.breakdown'), false, 'nothing written');
}

// 5. Two writers on one video at once (the import job / shelf and mark prep): every line survives.
{
  reset();
  T.ioDelay = 15;
  const x = good([A]).lines[0], y = good([B]).lines[0], z = good([C]).lines[0];
  await Promise.all([
    M.mergeBreakdownCache('v5', 'zh', { [A]: x }, 'replace'),
    M.mergeBreakdownCache('v5', 'zh', { [B]: y }, 'skip'),
    M.mergeBreakdownCache('v5', 'zh', { [C]: z }, 'replace'),
  ]);
  assert.deepEqual(Object.keys(await cacheOf('v5')).sort(), [A, B, C].sort(), 'no writer drops another\'s lines');
  // Only adds: a line already there keeps its answer.
  const other = { lang: 'en', points: [{ from: 2, to: 3, note: 'looking for：别的' }] };
  await M.mergeBreakdownCache('v5', 'zh', { [A]: other }, 'skip');
  assert.deepEqual((await cacheOf('v5'))[A], x, 'existing line kept');
  // The file in the other note language: mark prep leaves it alone, a job in this language starts it afresh.
  await M.mergeBreakdownCache('v5', 'en', { [A]: other }, 'skip');
  assert.equal((await M.loadBreakdownCache('v5')).lang, 'zh');
  T.ioDelay = 5;
}

// 5b. The real import job and mark prep on one video at the same time: both sets of lines end up in the file.
{
  reset();
  T.ioDelay = 15;
  const D = 'They would rather stay at home tonight.';
  T.records.set('v6', { subtitleText: srt([A, B, C, D]) });
  M.queueMarkPrep('v6', C);
  M.queueMarkPrep('v6', D);
  await sleep(65); // mark prep's batch is about to go out
  await Promise.all([M.prepareBreakdowns('v6', srt([A, B]), 'zh'), sleep(300)]);
  assert.deepEqual(Object.keys(await cacheOf('v6')).sort(), [A, B, C, D].sort());
  T.ioDelay = 5;
}

// 5c. The video goes to the Trash while a batch is out: the late answer does not put the file back.
{
  reset();
  T.records.set('v7', { subtitleText: srt([A]) });
  M.queueMarkPrep('v7', A);
  await sleep(70);
  await M.cancelPrep('v7');
  await sleep(120);
  assert.equal(files.has('v7.breakdown'), false);
}

// 6. Japanese: not written to disk, lands in the replay memo under the drill's own key; an answer the replay
//    already asked for is not replaced.
{
  reset();
  await M.loadJa();
  const JA = '今日はいい天気ですね、散歩に行きませんか？';
  const units = M.breakdownUnits(JA);
  assert.ok(units && units.length >= 5);
  T.records.set('v8', { subtitleText: srt([JA, A]) });
  T.answer = lines => ({ lines: lines.map(l => { const w = l.split(' '); return { lang: 'ja', points: [{ from: 0, to: 1, note: `${w[0]}${w[1]}：说明` }] }; }) });
  M.queueMarkPrep('v8', JA);
  await sleep(200);
  assert.deepEqual(T.calls, [[units.join(' ')]], 'sent as the App\'s word units');
  assert.ok(M.getBreakdownMemo(M.breakdownMemoKey('v8', 'zh', units)), 'in the replay memo');
  assert.equal(files.has('v8.breakdown'), false, 'Japanese never written to disk');

  reset();
  const mine = { lang: 'en', points: [{ from: 0, to: 1, note: 'mine' }] };
  M.setBreakdownMemo(M.breakdownMemoKey('v8', 'zh', M.breakdownUnits(A)), mine);
  M.queueMarkPrep('v8', A);
  await sleep(200);
  assert.equal(T.calls.length, 0, 'already answered in replay = not asked again');
  assert.equal(M.getBreakdownMemo(M.breakdownMemoKey('v8', 'zh', M.breakdownUnits(A))), mine);
}

// 7. A batch waiting for an AI slot: leaving the watch page / another video means it is never sent; marking again
//    after coming back works; lines prepared meanwhile (import job, shelf, replay memo) are not asked again.
{
  const holdSlot = () => { let release; const held = new Promise(r => { release = r; }); void M.withAiSlot('breakdown', () => held); return release; };
  reset();
  setAi({ limits: { breakdown: 1 } });
  T.records.set('v9', { subtitleText: srt([A, B, C]) });
  let release = holdSlot();
  M.queueMarkPrep('v9', A);
  await sleep(100); // flushed, now waiting for the slot
  M.abandonMarkPrep('v9');
  release();
  await sleep(100);
  assert.equal(T.calls.length, 0, 'left while waiting for a slot = never sent');
  M.queueMarkPrep('v9', A); // back on the video, marks again
  await sleep(200);
  assert.deepEqual(T.calls, [[A]], 'a new mark after coming back still goes out');

  reset();
  setAi({ limits: { breakdown: 1 } });
  T.records.set('v10', { subtitleText: srt([A, B, C]) });
  release = holdSlot();
  M.queueMarkPrep('v10', A);
  M.queueMarkPrep('v10', B);
  M.queueMarkPrep('v10', C);
  await sleep(100); // waiting for the slot
  await M.mergeBreakdownCache('v10', 'zh', { [A]: good([A]).lines[0] }, 'replace'); // the import job got there first
  M.setBreakdownMemo(M.breakdownMemoKey('v10', 'zh', M.breakdownUnits(B)), good([B]).lines[0]); // asked in replay
  release();
  await sleep(200);
  assert.deepEqual(T.calls, [[C]], 'only the line nobody prepared meanwhile');

  reset();
  setAi({ limits: { breakdown: 1 } });
  release = holdSlot();
  M.queueMarkPrep('v10', A);
  M.queueMarkPrep('v10', B);
  await sleep(100);
  await M.mergeBreakdownCache('v10', 'zh', { [A]: good([A]).lines[0], [B]: good([B]).lines[0] }, 'replace');
  release();
  await sleep(200);
  assert.equal(T.calls.length, 0, 'everything prepared meanwhile = no request at all');

  // The same line marked again while its first batch still waits for the slot: asked once.
  reset();
  setAi({ limits: { breakdown: 1 } });
  T.records.set('v11', { subtitleText: srt([C]) });
  release = holdSlot();
  M.queueMarkPrep('v11', C);
  await sleep(100);
  M.queueMarkPrep('v11', C);
  await sleep(100);
  release();
  await sleep(200);
  assert.deepEqual(T.calls, [[C]], 'asked once');
  setAi({});
}

// 8. Mark prep never retries a failed request (not even the client's 429 / 5xx retry); the import job keeps its one.
{
  reset();
  T.records.set('v12', { subtitleText: srt([A]) });
  M.queueMarkPrep('v12', A);
  await sleep(200);
  assert.deepEqual(T.retries, [0], 'mark prep: no client retry');
  reset();
  await M.prepareBreakdowns('v13', srt([A, B]), 'zh');
  assert.ok(T.retries.length && T.retries.every(r => r === 1), 'import job unchanged');
}

console.log('mark-prep ok');
