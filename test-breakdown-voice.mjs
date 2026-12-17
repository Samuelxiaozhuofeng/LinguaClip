/**
 * 听写页「拆开教我」每块用影片原声（docs/breakdown.md「每块用影片原声」）：hooks/useBreakdown.ts 的放声路由——
 * 默认标准发音、选原声且算得准时放视频这一段（不同时响标准发音）、换步 / 退出时停掉这段、视频不可用退回标准发音、
 * Anki 录音中什么都不放、算不准的块（重复词）照旧标准发音、最后一步仍交给整句原声。
 * Run with: node test-breakdown-voice.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };

const out = join(tmpdir(), `breakdown-voice-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { useBreakdown } from './hooks/useBreakdown.ts'; export { beginRender } from 'react';", resolveDir: '.', loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({
        contents: `
          let states = [], refs = [], effects = [], sIdx = 0, rIdx = 0, eIdx = 0;
          export function beginRender() { sIdx = 0; rIdx = 0; eIdx = 0; }
          export const useState = init => {
            const i = sIdx++;
            if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
            return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
          };
          export const useRef = init => { const i = rIdx++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
          export const useEffect = fn => { const i = eIdx++; if (!(i in effects)) { effects[i] = true; fn(); } };
          export const useMemo = fn => fn();
        `,
      }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'http' }));
      b.onLoad({ filter: /.*/, namespace: 'http' }, () => ({ contents: 'export const fetch = globalThis.fetch;' }));
      b.onResolve({ filter: /\/(aiDrills|breakdownPrep|speech|tts\/route|i18n|desktop)$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /aiDrills$/, namespace: 'stub' }, () => ({ contents: `
        export const BREAKDOWN_MIN_WORDS = 5;
        export const spaceWords = t => t.trim().split(/\\s+/);
        // "love you" (0–1, once in the line) can be cut; "I" (5, twice) cannot.
        export const askBreakdown = async () => ({ lang: 'en', points: [{ from: 1, to: 2, note: 'a' }, { from: 5, to: 5, note: 'b' }] });
        export const askSounds = async () => undefined;
        export const soundsOn = () => false;
        export const buildSteps = (text, points) => [...points.map(p => ({ text: spaceWords(text).slice(p.from, p.to + 1).join(' '), note: p.note })), { text, note: null }];
      ` }));
      b.onLoad({ filter: /breakdownPrep$/, namespace: 'stub' }, () => ({ contents: 'export const cachedBreakdown = async () => null;' }));
      b.onLoad({ filter: /route$/, namespace: 'stub' }, () => ({ contents: 'export const isCustomTtsActive = () => !!globalThis.__paid;' }));
      b.onLoad({ filter: /i18n$/, namespace: 'stub' }, () => ({ contents: "export const getLang = () => 'zh';" }));
      b.onLoad({ filter: /desktop$/, namespace: 'stub' }, () => ({ contents: 'export const readCacheText = async () => JSON.stringify(globalThis.__words);' }));
      b.onLoad({ filter: /speech$/, namespace: 'stub' }, () => ({ contents: `
        const L = () => globalThis.__log;
        export const loadClip = async t => { L().push('load:' + t); return { text: t, url: 'blob:' + t }; };
        export const playClip = c => L().push('tts:' + c.text);
        export const releaseClip = () => {};
        export const stopClip = () => L().push('stopClip');
      ` }));
    },
  }],
});
const M = await import(out);
const tick = () => new Promise(r => setTimeout(r, 0));

// "I love you more than I can say" at 10–12 s, with whisper word times (ms).
globalThis.__words = [
  { w: 'I', from: 10000, to: 10100 }, { w: 'love', from: 10200, to: 10400 }, { w: 'you', from: 10420, to: 10600 },
  { w: 'more', from: 10700, to: 10850 }, { w: 'than', from: 10900, to: 11050 }, { w: 'I', from: 11080, to: 11150 },
  { w: 'can', from: 11200, to: 11400 }, { w: 'say', from: 11450, to: 11800 },
];
const log = globalThis.__log = [];
const sub = { id: 1, text: 'I love you more than I can say', startTime: 10, endTime: 12 };
let videoOk = true, recording = false;
const voice = {
  playRange: (from, to) => { if (recording) return null; if (!videoOk) return false; log.push(`video:${from.toFixed(2)}-${to.toFixed(2)}`); return true; },
  stopRange: () => log.push('stopRange'),
};
const render = () => { M.beginRender(); return M.useBreakdown(sub, 'rec1', voice); };
const playStep = () => { log.length = 0; return render().play(); };

render(); // loads the word times
await tick(); await tick();
await render().start();
assert.equal(render().state.status, 'active');

// 1. Default = clean voice: exactly what it was before.
assert.equal(playStep(), true);
await tick();
assert.deepEqual(log, ['tts:love you']);

// 2. Original audio: block 1 plays from the video only (no clean voice at the same time).
store.set('linguaclip_ai_config', JSON.stringify({ breakdownVoice: 'original' }));
assert.equal(playStep(), true);
await tick();
assert.deepEqual(log, ['stopClip', 'video:10.16-10.65'], '40 ms before; after, half the 100 ms gap');

// 3. The video cannot play it → the clean voice instead; Anki recording → nothing at all.
videoOk = false;
playStep(); await tick();
assert.ok(log.includes('tts:love you') && !log.some(x => x.startsWith('video:')), 'falls back to the clean voice');
videoOk = true;
recording = true;
playStep(); await tick();
assert.ok(!log.some(x => x.startsWith('video:') || x.startsWith('tts:')), 'Anki recording: nothing plays');
recording = false;

// 4. Next step: the video stretch still sounding is stopped; block 2 ("I", twice in the line) keeps the clean voice.
playStep(); await tick();
log.length = 0;
render().next();
assert.ok(log.includes('stopRange'), 'moving on stops the original stretch');
assert.equal(playStep(), true); await tick();
assert.deepEqual(log, ['tts:I'], 'a block that cannot be cut cleanly keeps the clean voice');

// 5. The last step is the whole line from the video, as before (the caller plays it).
render().next();
assert.equal(playStep(), false);

// 6. Leaving the breakdown while a stretch sounds stops it.
store.set('linguaclip_ai_config', JSON.stringify({ breakdownVoice: 'original' }));
await render().start();
playStep(); await tick();
log.length = 0;
render().cancel();
assert.ok(log.includes('stopRange'), 'quitting stops the original stretch');

// 7. Original audio: block 1 is never synthesized up front (paid voice costs money, slow / offline TTS would hold
//    the start); if the video then cannot play it, the clean voice is made on demand. Default = as before.
{
  const loads = () => log.filter(x => x.startsWith('load:'));
  render().cancel();
  globalThis.__paid = true;
  store.set('linguaclip_ai_config', JSON.stringify({ breakdownVoice: 'original' }));
  log.length = 0;
  await render().start();
  assert.deepEqual(loads(), [], 'paid + original: block 1 not synthesized at start');
  videoOk = false;
  log.length = 0;
  render().play(); await tick(); await tick();
  assert.deepEqual(log.filter(x => x !== 'stopClip'), ['load:love you', 'tts:love you'], 'video cannot play it: made on demand, then played');
  videoOk = true;

  render().cancel();
  store.set('linguaclip_ai_config', JSON.stringify({}));
  log.length = 0;
  await render().start();
  assert.deepEqual(loads(), ['load:love you'], 'paid + clean voice: block 1 synthesized up front, as before');

  render().cancel();
  globalThis.__paid = false;
  store.set('linguaclip_ai_config', JSON.stringify({ breakdownVoice: 'original' }));
  log.length = 0;
  await render().start();
  assert.deepEqual(loads(), ['load:I'], 'free + original: block 1 skipped, the rest as before');
  render().cancel();
  store.set('linguaclip_ai_config', JSON.stringify({}));
  log.length = 0;
  await render().start();
  assert.deepEqual(loads(), ['load:love you', 'load:I'], 'free + clean voice: unchanged');
}

console.log('test-breakdown-voice: all checks passed');
