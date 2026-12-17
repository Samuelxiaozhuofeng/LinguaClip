/**
 * Checks「标记后预先拆好」连发音一起备好 (docs/breakdown.md「连发音一起备好」): utils/markPrep.ts + utils/markPrepVoice.ts.
 * After a marked line's breakdown is at hand, every block's clean voice goes into the TTS cache with exactly the text and
 * language the replay drill plays (so replay sends no new request), Edge and paid alike; lines already prepared still get
 * their voices; 「每块用影片原声」 skips blocks that play the video's own sound; one queue, at most 2 requests at once;
 * unmark / undo / leaving the watch page / switching off stop blocks not started yet. Run with: node test-mark-prep-voice.mjs
 *
 * Bundles the real modules (TTS route and cache included); the AI call, cache files, Edge, HTTP and the TTS disk are stubs.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
const setAi = extra => store.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'k', model: 'm', ...extra }));
const setPaid = on => store.set('linguaclip_tts_config', JSON.stringify(on
  ? { mode: 'custom', provider: 'fish', apiKey: 'fish-key', baseUrl: 'https://api.fish.audio', model: 's1', voices: { en: 'voz-en', ja: 'voz-ja' } }
  : { mode: 'edge' }));

const files = new Map();
const T = globalThis.__T = {
  files, records: new Map(), calls: [], ioDelay: 5, synthDelay: 10,
  edge: [], http: [], disk: new Map(), active: 0, maxActive: 0,
  answer: () => ({ lines: [] }),
};
const track = async () => {
  T.active++; T.maxActive = Math.max(T.maxActive, T.active);
  await new Promise(r => setTimeout(r, T.synthDelay));
  T.active--;
};
globalThis.__edge = async (text, voice) => { T.edge.push({ text, voice }); await track(); return new Uint8Array([1, 2, 3]).buffer; };
globalThis.__http = async (url, init) => {
  T.http.push(JSON.parse(init.body).text);
  await track();
  return new Response(new Uint8Array([4, 5, 6]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
};

const out = join(tmpdir(), `mark-prep-voice-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './utils/markPrep.ts';
      export * from './utils/markPrepVoice.ts';
      export { loadBreakdownCache, cachedBreakdown } from './utils/breakdownPrep.ts';
      export { breakdownMemoKey, getBreakdownMemo } from './utils/breakdownMemo.ts';
      export { breakdownUnits } from './utils/aiDrills.ts';
      export { blockVoices, drillSteps, drillBlockWindow } from './utils/markBreakdownPure.ts';
      export { loadClip } from './utils/speech.ts';
      export { loadWords } from './utils/wordTimes.ts';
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
      b.onLoad({ filter: /.*/, namespace: 'http' }, () => ({ contents: 'export const fetch = (...a) => globalThis.__http(...a);' }));
      b.onResolve({ filter: /^\.\.?\/desktop$/ }, a => ({ path: a.path, namespace: 'desktop' }));
      b.onLoad({ filter: /.*/, namespace: 'desktop' }, () => ({
        contents: `import { readFileSync } from 'node:fs';
          const T = globalThis.__T; const wait = () => new Promise(r => setTimeout(r, T.ioDelay));
          export const readCacheText = async (id, kind) => { await wait(); return T.files.get(id + '.' + kind) ?? null; };
          export const writeCacheText = async (id, kind, text) => { await wait(); T.files.set(id + '.' + kind, text); };
          export const jaDictStatus = async () => ({ installed: true, dir: 'node_modules/kuromoji/dict', bytes: 0 });
          export const readBinaryFile = async p => new Uint8Array(readFileSync(p));
          export const installJaDict = async () => {}; export const removeJaDict = async () => {};
          export const onJaDictProgress = async () => () => {};
          export const synthesizeSpeech = (...a) => globalThis.__edge(...a);
          export const ttsCustomSupported = () => true;
          export const ttsCacheGet = async key => T.disk.get(key) ?? null;
          export const ttsCachePut = async (key, ext, b64) => { T.disk.set(key, { ext, b64 }); };`,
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
            await new Promise(r => setTimeout(r, T.aiDelay ?? 20));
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
M.setMarkPrepIdleForTest(40);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const srt = lines => lines.map((t, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i},900\n${t}\n`).join('\n');
// An answer with these points on every line, each note naming its words (as the batch parser demands).
const pts = (ranges, lang = 'en', join = ' ') => lines => ({ lines: lines.map(l => {
  const w = l.split(' ');
  return { lang, points: ranges.map(([from, to]) => ({ from, to, note: `${w.slice(from, to + 1).join(join)}：搭配` })) };
}) });
const two = (lang = 'en') => pts([[0, 1], [2, 3]], lang, lang === 'ja' ? '' : ' ');
const synthCount = () => T.edge.length + T.http.length;
const reset = () => {
  files.clear(); T.calls.length = 0; T.edge.length = 0; T.http.length = 0; T.maxActive = 0;
  T.synthDelay = 10; T.aiDelay = 20; T.answer = two(); setAi({}); setPaid(false);
};

// What replay does on 「拆开教我」: the breakdown it opens with (memo, then the prepared file), each block played through
// loadClip exactly as useMarkBreakdownDrill does; blocks the video's own sound covers are not synthesized.
async function replay(videoId, text, span) {
  const units = M.breakdownUnits(text);
  const b = M.getBreakdownMemo(M.breakdownMemoKey(videoId, 'zh', units)) ?? await M.cachedBreakdown(videoId, text);
  assert.ok(b, 'replay has a breakdown');
  const voices = M.blockVoices(text, units, b);
  assert.deepEqual(voices.map(v => v.text), M.drillSteps(text, units, b.points).slice(0, -1).map(s => s.text), 'block voices = the drill steps but the whole line');
  assert.ok(voices.every(v => v.lang === b.lang), 'language = the breakdown\'s');
  const words = span?.original ? await M.loadWords(videoId) : null;
  let played = 0;
  for (const [i, v] of voices.entries()) {
    if (span?.original && M.drillBlockWindow({ text, start: span.start, end: span.end }, units, b.points[i], words)) continue;
    const c = await M.loadClip(v.text, v.lang);
    assert.ok(c.url, 'clip has sound');
    played++;
  }
  return played;
}

// Every case uses its own words: the TTS memory cache lives for the whole run.
const line = tag => ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(x => tag + x).join(' ') + '.';
const until = async (ok, ms = 1000) => { const t0 = Date.now(); while (!ok()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await sleep(5); } };

// A1. Edge: two marked lines → every block (not the whole line) synthesized once, in the breakdown's language;
//     replay then plays all of them without a single new request.
{
  reset();
  const A = line('ea'), B = line('eb');
  T.records.set('e1', { subtitleText: srt([A, B]) });
  M.queueMarkPrep('e1', A, { start: 0, end: 0.9 });
  M.queueMarkPrep('e1', B, { start: 1, end: 1.9 });
  await sleep(250);
  assert.equal(T.calls.length, 1, 'one breakdown batch');
  assert.equal(T.edge.length, 4, '2 lines × 2 blocks');
  assert.ok(T.edge.every(e => e.voice.startsWith('en-')), 'English voice (lang from the breakdown)');
  assert.ok(!T.edge.some(e => e.text === A || e.text === B), 'the whole line is never synthesized');
  const before = synthCount();
  assert.equal(await replay('e1', A) + await replay('e1', B), 4);
  assert.equal(synthCount(), before, 'replay: every block from the cache');
}

// A2. Paid voice: prepared too (billed up front, owner's call), and replay hits the same cache (memory + disk).
{
  reset();
  setPaid(true);
  const C = line('pc');
  T.records.set('p1', { subtitleText: srt([C]) });
  M.queueMarkPrep('p1', C, { start: 0, end: 0.9 });
  await sleep(250);
  assert.equal(T.http.length, 2, 'paid service asked for each block');
  assert.equal(T.edge.length, 0, 'never Edge in paid mode');
  assert.ok(T.disk.size >= 2, 'written to the disk cache');
  const before = synthCount();
  assert.equal(await replay('p1', C), 2);
  assert.equal(synthCount(), before, 'replay: no new paid request');
}

// A3. Japanese: the breakdown lives only in the replay memo; its blocks are joined the drill's way and replay hits them.
{
  reset();
  await M.loadJa();
  const JA = '今日はいい天気ですね、散歩に行きませんか？';
  T.records.set('j1', { subtitleText: srt([JA]) });
  T.answer = two('ja');
  M.queueMarkPrep('j1', JA, { start: 0, end: 0.9 });
  await sleep(250);
  assert.equal(T.edge.length, 2);
  assert.ok(T.edge.every(e => e.voice.startsWith('ja-')), 'Japanese voice');
  const before = synthCount();
  assert.equal(await replay('j1', JA), 2);
  assert.equal(synthCount(), before, 'Japanese replay: from the cache');
}

// B. A line already prepared (import job / shelf / earlier mark): its breakdown is not asked again, its voices are still made.
{
  reset();
  const B = line('bb');
  const prepared = pts([[1, 2], [4, 5]])([B.replace(/\.$/, '')]).lines[0];
  files.set('b1.breakdown', JSON.stringify({ v: 1, lang: 'zh', lines: { [B]: prepared } }));
  T.records.set('b1', { subtitleText: srt([B]) });
  M.queueMarkPrep('b1', B, { start: 0, end: 0.9 });
  await sleep(200);
  assert.equal(T.calls.length, 0, 'breakdown not asked again');
  assert.deepEqual(T.edge.map(e => e.text).sort(), ['bbb bbc', 'bbe bbf'], 'voices of the prepared breakdown');
  const before = synthCount();
  assert.equal(await replay('b1', B), 2);
  assert.equal(synthCount(), before);
}

// A4 / original audio. 「每块用影片原声」: blocks with exact word times play the video → not synthesized; a block that falls
//     back (repeated word) is, and replay finds it cached. A video without word times = every block synthesized.
{
  reset();
  setAi({ breakdownVoice: 'original' });
  const L = 'I love you more than I can say';
  files.set('o1.words', JSON.stringify([
    { w: 'I', from: 10000, to: 10100 }, { w: 'love', from: 10150, to: 10400 }, { w: 'you', from: 10420, to: 10600 },
    { w: 'more', from: 10620, to: 10850 }, { w: 'than', from: 10900, to: 11050 }, { w: 'I', from: 11080, to: 11150 },
    { w: 'can', from: 11200, to: 11400 }, { w: 'say', from: 11450, to: 11800 }, { w: 'Next', from: 11830, to: 12100 },
  ]));
  T.records.set('o1', { subtitleText: srt([L]) });
  T.records.set('o2', { subtitleText: srt([L]) });
  // "I" (twice in the line → clean voice), "love you" (exact), "more than I can say" (exact)
  T.answer = pts([[0, 0], [1, 2], [3, 7]]);
  M.queueMarkPrep('o1', L, { start: 10, end: 12 });
  await sleep(250);
  assert.deepEqual(T.edge.map(e => e.text), ['I'], 'only the block that falls back to the clean voice');
  const before = synthCount();
  assert.equal(await replay('o1', L, { start: 10, end: 12, original: true }), 1);
  assert.equal(synthCount(), before, 'the fallback block is cached');

  T.edge.length = 0;
  M.queueMarkPrep('o2', L, { start: 10, end: 12 }); // no word times
  await sleep(250);
  assert.deepEqual(T.edge.map(e => e.text).sort(), ['love you', 'more than I can say'], 'no word times = every block (\"I\" already cached)');
}

// C1. One queue for the whole App, at most 2 requests at once.
{
  reset();
  T.synthDelay = 40;
  const A = line('ca'), B = line('cb'), C = line('cc');
  T.records.set('c1', { subtitleText: srt([A, B, C]) });
  T.answer = pts([[0, 1], [2, 3], [4, 5]]);
  M.queueMarkPrep('c1', A, { start: 0, end: 0.9 });
  M.queueMarkPrep('c1', B, { start: 1, end: 1.9 });
  M.queueMarkPrep('c1', C, { start: 2, end: 2.9 });
  await sleep(500);
  assert.equal(T.edge.length, 9, '3 lines × 3 blocks');
  assert.equal(T.maxActive, M.MARK_VOICE_MAX, 'never more than 2 at once');
  assert.equal(M.MARK_VOICE_MAX, 2);
}

// C2. Unmark / undo / moved back: blocks not started yet are dropped; a line taken back while its breakdown is out gets none.
{
  reset();
  T.synthDelay = 60;
  const A = line('da'), B = line('db');
  T.records.set('c2', { subtitleText: srt([A, B]) });
  M.queueMarkPrep('c2', A, { start: 0, end: 0.9 });
  M.queueMarkPrep('c2', B, { start: 1, end: 1.9 });
  await until(() => T.edge.length === 2); // A's two blocks running, B's waiting
  assert.equal(M.markPrepVoiceStats().pending, 2);
  M.dropMarkPrep('c2', B);
  await sleep(250);
  assert.equal(T.edge.length, 2, 'B\'s blocks never made');

  reset();
  T.aiDelay = 60;
  const C = line('dc');
  T.records.set('c3', { subtitleText: srt([C]) });
  M.queueMarkPrep('c3', C, { start: 0, end: 0.9 });
  await until(() => T.calls.length === 1); // the batch is out
  M.dropMarkPrep('c3', C);
  await sleep(200);
  assert.equal(T.calls.length, 1);
  assert.equal(T.edge.length, 0, 'taken back while asking = no voices');
  M.queueMarkPrep('c3', C, { start: 0, end: 0.9 }); // marked again: prepared breakdown, voices made after all
  await sleep(200);
  assert.equal(T.edge.length, 2, 'marked again = voices made');
}

// C3. Leaving the watch page: blocks not started are dropped, the ones in flight land; a batch landing later adds none.
{
  reset();
  T.synthDelay = 60;
  const A = line('ga'), B = line('gb');
  T.records.set('c4', { subtitleText: srt([A, B]) });
  M.queueMarkPrep('c4', A, { start: 0, end: 0.9 });
  M.queueMarkPrep('c4', B, { start: 1, end: 1.9 });
  await until(() => T.edge.length === 2);
  M.abandonMarkPrep('c4');
  assert.equal(M.markPrepVoiceStats().pending, 0, 'nothing left waiting');
  assert.equal(M.markPrepVoiceStats().running, 2, 'in flight left to finish');
  await sleep(250);
  assert.equal(T.edge.length, 2);

  reset();
  T.aiDelay = 60;
  const A2 = line('gc');
  T.records.set('c5', { subtitleText: srt([A2]) });
  M.queueMarkPrep('c5', A2, { start: 0, end: 0.9 });
  await until(() => T.calls.length === 1);
  M.abandonMarkPrep('c5'); // breakdown still out
  await sleep(200);
  assert.equal(T.edge.length, 0, 'left the page before the breakdown landed = no voices');
}

// C4. Switched off while blocks wait: no new request starts.
{
  reset();
  T.synthDelay = 60;
  const A = line('ha'), B = line('hb');
  T.records.set('c6', { subtitleText: srt([A, B]) });
  M.queueMarkPrep('c6', A, { start: 0, end: 0.9 });
  M.queueMarkPrep('c6', B, { start: 1, end: 1.9 });
  await until(() => T.edge.length === 2);
  assert.equal(M.markPrepVoiceStats().pending, 2);
  setAi({ markPrepBreakdown: false });
  await sleep(250);
  assert.equal(T.edge.length, 2, 'only the two already running');
  assert.equal(M.markPrepVoiceStats().pending, 0);
}

// R2. Left the watch page while the prepared file was still being read: those lines' voices are never made.
{
  reset();
  const B = line('rb');
  const prepared = pts([[1, 2], [4, 5]])([B.replace(/\.$/, '')]).lines[0];
  files.set('r2.breakdown', JSON.stringify({ v: 1, lang: 'zh', lines: { [B]: prepared } }));
  T.records.set('r2', { subtitleText: srt([B]) });
  T.ioDelay = 80;
  M.queueMarkPrep('r2', B, { start: 0, end: 0.9 });
  await sleep(70); // the 40 ms wait is over, the file is being read
  M.abandonMarkPrep('r2');
  await sleep(300);
  T.ioDelay = 5;
  assert.equal(T.calls.length, 0);
  assert.equal(synthCount(), 0, 'left the page mid-read = no voices');
}

// R3. Two marked lines share a block ("ka kb"): unmarking one keeps that block for the other.
{
  reset();
  T.synthDelay = 60;
  const X = line('kx'), S1 = 'ka kb s1c s1d s1e s1f.', S2 = 'ka kb s2c s2d s2e s2f.';
  T.records.set('r3', { subtitleText: srt([X, S1, S2]) });
  M.queueMarkPrep('r3', X, { start: 0, end: 0.9 });
  M.queueMarkPrep('r3', S1, { start: 1, end: 1.9 });
  M.queueMarkPrep('r3', S2, { start: 2, end: 2.9 });
  await until(() => T.edge.length === 2); // X's two blocks hold both slots
  M.dropMarkPrep('r3', S1);
  await sleep(300);
  const made = T.edge.map(e => e.text);
  assert.ok(made.includes('ka kb'), 'the shared block is still made for S2');
  assert.ok(!made.includes('s1c s1d'), 'S1\'s own block is dropped');
  assert.equal(made.filter(t => t === 'ka kb').length, 1, 'made once');
}

// Failure is silent and not retried beyond the TTS route's own: Edge failing = nothing cached, no throw, queue moves on.
{
  reset();
  const real = globalThis.__edge;
  let n = 0;
  globalThis.__edge = async () => { n++; return null; };
  const C = line('fc');
  T.records.set('f1', { subtitleText: srt([C]) });
  M.queueMarkPrep('f1', C, { start: 0, end: 0.9 });
  await sleep(250);
  assert.equal(n, 2, 'each block tried once (Edge has no retry)');
  assert.deepEqual(M.markPrepVoiceStats(), { pending: 0, running: 0 });
  globalThis.__edge = real;
}

console.log('mark-prep-voice ok');
