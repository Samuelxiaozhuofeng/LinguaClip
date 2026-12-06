/**
 * 付费发音服务模式（docs/tts-providers.md §3）：只用所选服务——不先放词典、不退 Edge、不退系统朗读；
 * 网络 / 超时 / 429 / 5xx 重试最多共 3 次，4xx 不重试；在途合并的前台也拿到重试结果；免费模式不变。
 * Run with: node test-tts-paid.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `tts-paid-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/tts/config';
      export * from './utils/tts/route';
      export { createRoutedVoices } from './utils/wordVoice';
      export { loadClip, playClip } from './utils/speech';
      export { speakPictureWordOnce } from './utils/picture/sessionHelpers';
    `,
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
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'httpstub' }));
      b.onLoad({ filter: /.*/, namespace: 'httpstub' }, () => ({ contents: 'export const fetch = (...a) => globalThis.__httpFetch(...a);' }));
      b.onResolve({ filter: /\/(desktop|videoStorage|deckLang|dictVoice)$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /desktop$/, namespace: 'stub' }, () => ({
        contents: `
          export const synthesizeSpeech = (...a) => globalThis.__edgeTts(...a);
          export const ttsCustomSupported = () => true;
          export const ttsCacheGet = async () => null;
          export const ttsCachePut = async () => {};
        `,
      }));
      b.onLoad({ filter: /dictVoice$/, namespace: 'stub' }, () => ({ contents: 'export const dictVoice = async () => "none";' }));
      b.onLoad({ filter: /deckLang$/, namespace: 'stub' }, () => ({ contents: "export const videoLang = () => 'es';" }));
      b.onLoad({ filter: /videoStorage$/, namespace: 'stub' }, () => ({ contents: 'export const getVideoRecord = async () => null;' }));
    },
  }],
});

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
};
const M = await import(out);
const bytesOf = (...v) => new Uint8Array(v).buffer;
const later = (ms, v) => new Promise(r => setTimeout(() => r(v), ms));
const fishCfg = {
  ...M.DEFAULT_TTS_CONFIG, mode: 'custom', provider: 'fish', apiKey: 'fish-key',
  baseUrl: 'https://api.fish.audio', model: 's1', voices: { es: 'voz-es' },
};
const ok = (...v) => new Response(new Uint8Array(v), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
const sendErr = () => { throw new TypeError('error sending request for url (https://api.fish.audio/v1/tts)'); };

// A router whose HTTP answers follow `script` (one entry per call: 'net' | status number | 'ok').
// Extra steps: 'hangHead' = no response until the request is cancelled; 'stallBody' = headers arrive, then the
// audio body stops mid-way (a proxy dropping) until the request is cancelled.
function makeRouter(script, cfg = fishCfg, opts = {}) {
  const calls = { http: 0, edge: 0, sleeps: [], errors: [], cancelled: 0 };
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => cfg,
    fetcher: async (_url, init) => {
      const step = script[calls.http] ?? script[script.length - 1];
      calls.http++;
      await later(5);
      const signal = init?.signal;
      if (step === 'hangHead') {
        return new Promise((_res, rej) => signal?.addEventListener('abort', () => { calls.cancelled++; rej(new Error('aborted')); }));
      }
      if (step === 'stallBody') {
        const body = new ReadableStream({ start(c) {
          c.enqueue(new Uint8Array([1]));
          signal?.addEventListener('abort', () => { calls.cancelled++; c.error(new Error('aborted')); });
        } });
        return new Response(body, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      }
      if (step === 'net') sendErr();
      if (typeof step === 'number') return new Response('nope', { status: step });
      return ok(7, 7);
    },
    edgeSynthesize: async () => { calls.edge++; return bytesOf(9, 9); },
    diskGet: async () => null,
    diskPut: async () => {},
    recordError: code => { calls.errors.push(code); },
    clearError: () => {},
    sleep: async ms => { calls.sleeps.push(ms); },
    attemptTimeoutMs: opts.attemptTimeoutMs,
  });
  return { router, calls };
}

// 1. Network blip → retried → the chosen voice plays, never Edge.
{
  const { router, calls } = makeRouter(['net', 'ok']);
  const r = await router.synthesize('el perro come', 'es');
  assert.equal(r.source, 'custom', 'a network blip is retried and still gives the paid voice');
  assert.deepEqual([...new Uint8Array(r.audio.bytes)], [7, 7]);
  assert.equal(calls.http, 2);
  assert.equal(calls.edge, 0, 'no Edge request in paid mode');
  // Cache: the same sentence is not requested again.
  await router.synthesize('el perro come', 'es');
  assert.equal(calls.http, 2, 'paid audio is cached after a retried success');
}

// 2. Three network errors → silent failure: no Edge, strict flag for callers.
{
  const { router, calls } = makeRouter(['net', 'net', 'net', 'ok']);
  const r = await router.synthesize('la mesa', 'es');
  assert.equal(r.audio, null);
  assert.equal(r.source, 'none');
  assert.equal(r.strict, true, 'paid failure tells callers to stay silent');
  assert.equal(calls.http, 3, 'at most 3 attempts in total');
  assert.equal(calls.edge, 0, 'never falls back to Edge');
  assert.equal(calls.sleeps.length, 2, 'short back-off between attempts');
  assert.deepEqual(calls.errors, ['network'], 'one recorded error per failed playback');
}

// 3. 4xx are not retried; 429 / 5xx are.
for (const [status, expectCalls] of [[402, 1], [401, 1], [400, 1], [404, 1], [429, 3], [503, 3]]) {
  const { router, calls } = makeRouter([status]);
  const r = await router.synthesize(`palabra ${status}`, 'es');
  assert.equal(r.audio, null);
  assert.equal(calls.http, expectCalls, `HTTP ${status}: ${expectCalls} attempt(s)`);
  assert.equal(calls.edge, 0, `HTTP ${status}: no Edge fallback`);
}
{
  const { router, calls } = makeRouter([503, 'ok']);
  assert.equal((await router.synthesize('cinco', 'es')).source, 'custom', '5xx then success = paid voice');
  assert.equal(calls.http, 2);
}

// 4. A click that joins a background prewarm in flight gets the retried result, never Edge.
{
  const { router, calls } = makeRouter(['net', 'ok']);
  const bg = router.synthesize('la ventana', 'es');
  await later(1);
  const fg = router.synthesize('la ventana', 'es');
  const [a, b] = await Promise.all([bg, fg]);
  assert.equal(a.source, 'custom');
  assert.equal(b.source, 'custom', 'foreground joined in flight and got the retried paid audio');
  assert.equal(calls.http, 2, 'joined request is not duplicated');
  assert.equal(calls.edge, 0);
}
{
  // Background gives up entirely → the joined click gets silence (not Edge); the next click tries again.
  const { router, calls } = makeRouter(['net', 'net', 'net', 'ok']);
  const bg = router.synthesize('la puerta', 'es');
  await later(1);
  const fg = await router.synthesize('la puerta', 'es');
  await bg;
  assert.equal(fg.audio, null);
  assert.equal(calls.edge, 0, 'joined click never eats Edge');
  const again = await router.synthesize('la puerta', 'es');
  assert.equal(again.source, 'custom', 'a later click sends its own request');
  assert.equal(calls.edge, 0);
}

// 5. Words: paid mode skips the dictionary even when it has a recording, and plays the paid voice.
{
  let dictCalls = 0, ttsCalls = 0;
  const pick = M.createRoutedVoices(
    async () => { dictCalls++; return bytesOf(1, 1); },
    async () => { ttsCalls++; await later(20); return { bytes: bytesOf(2, 2), mime: 'audio/mpeg', ext: 'mp3' }; },
    { isPaid: () => true, configSig: () => 'v1' },
  );
  const got = await pick('perro', 'es', 3000);
  assert.deepEqual([...new Uint8Array(got.bytes)], [2, 2], 'paid mode plays the paid voice, not the dictionary recording');
  assert.equal(ttsCalls, 1);
  assert.equal(dictCalls, 0, 'dictionary is not asked in paid mode');
  // Prewarm also asks the paid service (not skipped because a recording exists).
  assert.equal(await pick.prewarm('gato', 'es'), true);
  assert.equal(ttsCalls, 2, 'prewarm requests the paid voice for every word');
  assert.equal(dictCalls, 0);
}
{
  // A paid failure never puts later clicks into a cooldown: each click tries again.
  let ttsCalls = 0;
  let fail = true;
  const pick = M.createRoutedVoices(
    async () => 'error',
    async () => { ttsCalls++; return fail ? 'error' : { bytes: bytesOf(3), mime: 'audio/mpeg', ext: 'mp3' }; },
    { isPaid: () => true, configSig: () => 'v1' },
  );
  assert.equal(await pick('silla', 'es', 500), null);
  fail = false;
  assert.ok(await pick('silla', 'es', 500), 'next click retries right away');
  assert.equal(ttsCalls, 2);
}

// 6. Free mode unchanged: dictionary recording wins; Edge used for sentences.
{
  let ttsCalls = 0;
  const pick = M.createRoutedVoices(
    async () => bytesOf(1, 1),
    async () => { ttsCalls++; await later(30); return { bytes: bytesOf(2, 2), mime: 'audio/mpeg', ext: 'mp3' }; },
    { isPaid: () => false, configSig: () => 'v1' },
  );
  const got = await pick('perro', 'es', 2000);
  assert.deepEqual([...new Uint8Array(got.bytes)], [1, 1], 'free mode: dictionary recording first');
  const { router, calls } = makeRouter(['ok'], { ...fishCfg, mode: 'edge' });
  const r = await router.synthesize('hola amigos', 'es');
  assert.equal(r.source, 'edge');
  assert.equal(calls.http, 0);
  assert.equal(calls.edge, 1);
}

// 7. Callers: a failed paid sentence plays nothing (no system voice); a failed paid word stays silent.
{
  const spoken = [];
  Object.assign(globalThis, {
    speechSynthesis: { speak: u => spoken.push(u.text), cancel: () => {} },
    SpeechSynthesisUtterance: function Utterance(t) { return { text: t }; },
  });
  M.saveTtsConfig(fishCfg);
  let http = 0, edge = 0;
  globalThis.__httpFetch = async () => { http++; sendErr(); };
  globalThis.__edgeTts = async () => { edge++; return bytesOf(9); };
  const clip = await M.loadClip('el libro rojo', 'es');
  assert.equal(clip.url, null);
  assert.equal(http, 3, 'sentence read-aloud retried 3 times');
  assert.equal(edge, 0, 'sentence never falls back to Edge');
  let ended = false;
  M.playClip(clip, () => { ended = true; });
  assert.equal(ended, true);
  assert.deepEqual(spoken, [], 'paid failure never plays the system voice');

  const sys = [];
  const res = await M.speakPictureWordOnce('libro', 'img-es-x', 'es', {
    fetchWordUrl: async () => null,
    playAudioUrl: async () => true,
    speakSystem: t => sys.push(t),
    isCurrent: () => true,
    noSystemFallback: () => M.isCustomTtsActive(),
  });
  assert.equal(res, 'silent');
  assert.deepEqual(sys, [], 'paid mode word failure stays silent');

  // Free mode: the old system-voice stand-in still works.
  M.saveTtsConfig({ ...fishCfg, mode: 'edge' });
  globalThis.__edgeTts = async () => null;
  const freeClip = await M.loadClip('el libro azul', 'es');
  M.playClip(freeClip);
  assert.deepEqual(spoken, ['el libro azul'], 'free mode keeps the system-voice fallback');
}

// 8. Settings "试听" still surfaces errors directly — no retry, no fallback.
{
  const { router, calls } = makeRouter([503]);
  await assert.rejects(router.testCustom('hola', 'es', fishCfg));
  assert.equal(calls.http, 1);
  assert.equal(calls.edge, 0);
}

// 9–11. Per-attempt deadline covers the whole request (headers AND audio body); a word entry with a short
// window still gets the retried paid audio. `guard` turns a hang into a readable failure.
const guard = (p, what) => Promise.race([p, later(3000).then(() => { throw new Error(`${what}: still hanging after 3 s`); })]);
{
  const { router, calls } = makeRouter(['stallBody', 'ok'], fishCfg, { attemptTimeoutMs: 80 });
  const r = await guard(router.synthesize('el sofá', 'es'), 'stalled audio body');
  assert.equal(r.source, 'custom', 'a body that stops mid-way times out and is retried');
  assert.equal(calls.http, 2);
  assert.equal(calls.cancelled, 1, 'the stalled request is cancelled, freeing its slot');
  assert.equal(calls.edge, 0);
}
{
  const { router, calls } = makeRouter(['hangHead', 'ok'], fishCfg, { attemptTimeoutMs: 80 });
  const r = await guard(router.synthesize('la lámpara', 'es'), 'no response');
  assert.equal(r.source, 'custom', 'a request with no answer times out and is retried');
  assert.equal(calls.cancelled, 1);
}
{
  const { router, calls } = makeRouter(['hangHead', 'ok'], fishCfg, { attemptTimeoutMs: 80 });
  const pick = M.createRoutedVoices(
    async () => bytesOf(1, 1),
    async (w, l) => (await router.synthesize(w, l)).audio ?? 'error',
    { isPaid: () => true, configSig: () => 'v1' },
  );
  const got = await guard(pick('perro', 'es', 30), 'word entry');
  assert.ok(got, 'a word entry with a short window still waits for the retried paid audio');
  assert.deepEqual([...new Uint8Array(got.bytes)], [7, 7]);
  // A click joining a background prewarm that is retrying also gets the retried result.
  const bg = router.synthesize('gato', 'es');
  const fg = await guard(pick('gato', 'es', 30), 'joined word');
  assert.ok(fg, 'joined click gets the retried paid audio');
  assert.equal((await bg).source, 'custom');
  assert.equal(calls.edge, 0);
}

// 12. A 401 / 402 whose error body stalls fails at once with its status — not turned into a timeout and retried.
for (const status of [401, 402]) {
  let http = 0, cancelled = 0;
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => fishCfg,
    fetcher: async (_url, init) => {
      http++;
      const body = new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('{"err')); init?.signal?.addEventListener('abort', () => { cancelled++; c.error(new Error('aborted')); }); },
        cancel() { cancelled++; },
      });
      return new Response(body, { status });
    },
    edgeSynthesize: async () => bytesOf(9),
    diskGet: async () => null,
    diskPut: async () => {},
    recordError: () => {},
    clearError: () => {},
    sleep: async () => {},
    attemptTimeoutMs: 200,
  });
  const started = Date.now();
  const r = await guard(router.synthesize(`clave ${status}`, 'es'), `HTTP ${status} stalled body`);
  assert.equal(r.audio, null);
  assert.equal(r.error?.status, status, `HTTP ${status}: error keeps its status`);
  assert.notEqual(r.error?.code, 'timeout', `HTTP ${status}: not reported as a timeout`);
  assert.equal(http, 1, `HTTP ${status}: not retried`);
  assert.ok(Date.now() - started < 150, `HTTP ${status}: fails without waiting for the body`);
  assert.ok(cancelled >= 1, `HTTP ${status}: the error body read is cancelled`);
}

console.log('test-tts-paid: all checks passed');
