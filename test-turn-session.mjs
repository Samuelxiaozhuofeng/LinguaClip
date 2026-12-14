/**
 * 「轮到你说」一轮的作答流程（hooks/useTurnSession.ts，docs/sentence-mining.md「作答」）：
 * 拒权直接切打字且保留草稿、全程没人声 = 没录到、迟到的识别结果按作答 id 丢弃、切题 / 卸载后迟到的麦克风授权立即关轨、
 * 重答继承已看过的提示、打字 / 默念 / 跳过各自记账，全部只在内存。
 * Run with: node test-turn-session.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `turn-session-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { useTurnSession } from './hooks/useTurnSession'; export * as R from 'react';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'shims',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'r' }));
      b.onLoad({ filter: /.*/, namespace: 'r' }, () => ({
        contents: `
          let states = [], refs = [], deps = [], cleanups = [], effects = [], s = 0, r = 0, e = 0;
          export function begin() { s = 0; r = 0; e = 0; }
          export function flush() { const p = effects; effects = []; p.forEach(({ i, fn }) => { if (cleanups[i]) cleanups[i](); cleanups[i] = fn() || null; }); }
          export function unmount() { cleanups.forEach(c => c && c()); cleanups = []; }
          export function reset() { states = []; refs = []; deps = []; cleanups = []; effects = []; }
          export const useState = init => { const i = s++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
          export const useRef = init => { const i = r++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
          export const useEffect = (fn, d) => { const i = e++; const p = deps[i]; if (!p || !d || d.length !== p.length || d.some((x, k) => !Object.is(x, p[k]))) { deps[i] = d ? d.slice() : null; effects.push({ i, fn }); } };
          const same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
          export const useMemo = (fn, d) => { const i = r++; if (!(i in refs) || !same(refs[i].d, d)) refs[i] = { current: fn(), d }; return refs[i].current; };
          export const useCallback = (fn, d) => useMemo(() => fn, d);
          export const useSyncExternalStore = (_s, g) => g();
        `,
      }));
      b.onResolve({ filter: /^\.\.\/utils\/recorder$/ }, () => ({ path: 'rec', namespace: 'mock' }));
      b.onResolve({ filter: /^\.\.\/utils\/speakAsr$/ }, () => ({ path: 'asr', namespace: 'mock' }));
      b.onResolve({ filter: /^\.\.\/utils\/today$/ }, () => ({ path: 'today', namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, a => ({
        contents: a.path === 'rec' ? 'export const startRecording = o => globalThis.__M.startRecording(o);'
          : a.path === 'asr' ? 'export const speakAsr = { getDrillAsrState: () => Promise.resolve({ engine: "local" }), drillTranscribe: (...x) => globalThis.__M.transcribe(...x) };'
            : 'export const holdSkillClockPause = () => () => {};',
      }));
    },
  }],
});
const { useTurnSession, R } = await import(out);

// Browser bits the hooks touch.
globalThis.window = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout };
globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = () => 0; globalThis.cancelAnimationFrame = () => {};
let urls = 0;
URL.createObjectURL = () => `blob:${++urls}`; URL.revokeObjectURL = () => { urls--; };
globalThis.Audio = class { pause() {} play() { return Promise.resolve(); } removeAttribute() {} load() {} };
const tick = () => new Promise(r => setTimeout(r, 0));

const lines = [{ text: '¿Te gustan los panes a ti?', start: 26, end: 28.5 }, { text: 'La verdad es que sí.', start: 29, end: 31 }, { text: 'Me da igual.', start: 32, end: 33 }];
const target = { id: '1|0', line: 1, at: 0, text: 'La verdad es que', base: 'la verdad es que', meaning: 'honestly', note: '', source: 'phrase', pattern: 'La verdad es que …' };
const items = [
  { occurrenceId: '1|0', mode: 'reply', reason: 'chosen', target, question: [0], clip: null, answer: null, original: 1, intent: 'opinion' },
  { occurrenceId: '2|0', mode: 'situation', reason: 'discovery', target: { ...target, id: '2|0', line: 2, text: 'Me da igual', base: 'me da igual' }, question: null, clip: null, answer: null, original: 2, intent: null },
];
const render = () => { R.begin(); const v = useTurnSession({ items, lines, lang: 'es' }); R.flush(); return v; };
const mount = () => { R.reset(); return render(); };
const voiced = () => new Float32Array(16000).map((_, i) => (i > 4000 ? Math.sin(i / 7) * 0.3 : 0));
const take = samples => ({ wav: new Uint8Array(4), blob: { size: 4 }, samples16k: samples, durationSec: samples.length / 16000, envelope: [], stopReason: 'manual' });
const handle = res => { const h = { cancelled: false, stop: async () => res, cancel: async () => { h.cancelled = true; } }; return h; };

// 1. Microphone refused: straight to typing, the draft kept, nothing recorded.
{
  globalThis.__M = { startRecording: async () => { throw new Error('mic:denied'); } };
  let s = mount();
  s.setDraft('Pues');
  await s.speak(); await tick();
  s = render(); s = render();
  assert.equal(s.note, 'denied');
  assert.equal(s.typing, true, 'denied → typing');
  assert.equal(s.draft, 'Pues', 'draft kept');
  assert.equal(s.phase, 'ask');
  R.unmount();
}
// 2. A take of only silence: "nothing recorded", still on the question, no take kept.
{
  const h = handle(take(new Float32Array(16000 * 3)));
  globalThis.__M = { startRecording: async () => h };
  let s = mount();
  s.speak(); await tick(); s = render();
  assert.equal(s.rec.recording, true);
  s.speak(); await tick(); s = render();
  assert.equal(s.note, 'silent');
  assert.equal(s.phase, 'ask', 'not counted as an answer');
  assert.equal(s.take, null);
  R.unmount();
}
// 3. Spoken: to the comparison at once; recognition is evidence only; a late result after moving on is dropped.
{
  let finish;
  const h = handle(take(voiced()));
  globalThis.__M = { startRecording: async () => h, transcribe: () => new Promise(r => { finish = r; }) };
  let s = mount(); await tick(); s = render();
  s.speak(); await tick(); s = render();
  s.speak(); await tick(); s = render();
  assert.equal(s.phase, 'check', 'no waiting for recognition');
  assert.equal(s.attempt.way, 'spoken');
  assert.ok(s.take, 'my recording kept for the exchange');
  s.next(); s = render();
  assert.equal(s.idx, 1);
  finish('la verdad es que sí'); await tick(); s = render();
  assert.equal(s.heard, '', 'a late result for the item before is dropped');
  assert.equal(s.attempt.targetUse, 'unknown');
  assert.equal(s.log.length, 1);
  assert.equal(s.log[0].way, 'spoken');
  R.unmount();
}
// 4. Recognition in time: heard the expression → "used (heard)"; the user's own answer still wins.
{
  const h = handle(take(voiced()));
  globalThis.__M = { startRecording: async () => h, transcribe: async () => 'pues la verdad es que me gusta' };
  let s = mount(); await tick(); s = render();
  s.speak(); await tick(); s = render();
  s.speak(); await tick(); await tick(); s = render();
  assert.deepEqual([s.attempt.targetUse, s.attempt.evidence], ['used', 'asr']);
  s.rate('alternative'); s = render();
  assert.deepEqual([s.attempt.targetUse, s.attempt.evidence], ['alternative', 'user']);
  R.unmount();
}
// 5. The microphone is granted only after the user moved on / left: that late stream is closed at once.
{
  let grant;
  const h = handle(take(voiced()));
  globalThis.__M = { startRecording: () => new Promise(r => { grant = r; }) };
  let s = mount();
  s.speak(); s = render();
  s.next(); s = render(); // moved on while the permission prompt was up
  grant(h); await tick(); s = render();
  assert.equal(h.cancelled, true, 'late stream closed');
  assert.equal(s.rec.recording, false);
  // ...and the same when the whole overlay closes.
  let grant2; const h2 = handle(take(voiced()));
  globalThis.__M = { startRecording: () => new Promise(r => { grant2 = r; }) };
  s = mount(); s.speak(); s = render();
  R.unmount();
  grant2(h2); await tick();
  assert.equal(h2.cancelled, true, 'late stream after closing closed');
}
// 6. Hints seen stay counted on a retry; typing and "silent" are kept apart; nothing is a failure.
{
  globalThis.__M = { startRecording: async () => handle(take(voiced())) };
  let s = mount();
  s.hint(); s = render(); s.hint(); s = render();
  assert.equal(s.attempt.hintLevel, 2);
  assert.deepEqual(s.hints.slice(0, 2), ['La…', 'La verdad es que']);
  s.setTyping(true); s = render(); s.setDraft('La verdad es que no.'); s = render();
  s.submitText(); s = render();
  assert.equal(s.attempt.way, 'typed');
  s.retry(); s = render();
  assert.equal(s.phase, 'ask');
  assert.equal(s.attempt.hintLevel, 2, 'a hint seen before still counts');
  s.silent(); s = render();
  assert.deepEqual([s.attempt.way, s.attempt.sawExample], ['silent', true]);
  s.wrapUp(); s = render();
  assert.equal(s.phase, 'done');
  assert.deepEqual(s.log.map(a => a.way), ['typed', 'silent']);
  R.unmount();
}

// 7. 返修 2：原句 / 原答 / 提问开播前按当下的真实曝光再验一次；点名但没看过的原句不放。
{
  globalThis.__M = { startRecording: async () => handle(take(voiced())) };
  let seen = [[0, 40]];
  const its = [{ ...items[0], originalSeen: true, answer: [2], clip: { start: 26, stop: 28.38 } }, { ...items[1], originalSeen: false }];
  const r7 = () => { R.begin(); const v = useTurnSession({ items: its, lines, lang: 'es', exposure: () => seen }); R.flush(); return v; };
  R.reset(); let s = r7();
  const seeks = [];
  const el = { _t: 0, paused: true, readyState: 4, seeking: false, playbackRate: 1, get currentTime() { return this._t; }, set currentTime(v) { this._t = v; seeks.push(v); },
    play: () => Promise.resolve(), pause() {}, addEventListener() {}, removeEventListener() {} };
  s.media.mediaRef.current = el;
  s.playOriginal(); assert.deepEqual(seeks, [29], 'seen: plays the original line');
  seen = [];
  s = r7(); s.playOriginal(); s.playAnswer(); s.playQuestion();
  assert.deepEqual(seeks, [29], 'exposure gone meanwhile: nothing more plays');
  seen = [[0, 40]];
  s.silent(); s = r7(); s.next(); s = r7();
  assert.equal(s.idx, 1);
  s.playOriginal(); assert.deepEqual(seeks, [29], 'named but never seen: its line never plays');
  R.unmount();
}
// 8. 返修 10：题面直接露出表达全文 / 对照页给过原句 → 重答都算借助过。
{
  const h = handle(take(voiced()));
  globalThis.__M = { startRecording: async () => h, transcribe: async () => '' };
  const its = [{ ...items[0], target: { ...target, meaning: '' } }, items[0]];
  const r8 = () => { R.begin(); const v = useTurnSession({ items: its, lines, lang: 'es' }); R.flush(); return v; };
  R.reset(); let s = r8();
  assert.equal(s.attempt.sawTarget, true, 'no meaning: the prompt showed the expression');
  s.next(); s = r8();
  assert.equal(s.attempt.sawTarget, false);
  s.speak(); await tick(); s = r8(); s.speak(); await tick(); s = r8();
  assert.equal(s.attempt.way, 'spoken');
  s.retry(); s = r8();
  assert.equal(s.attempt.sawExample, true, 'spoken, then the check screen showed the original line');
  R.unmount();
}

// Round and attempt ids are random UUIDs (「我的表达」keeps them in its log).
{
  const s = mount();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(s.roundId, UUID, 'roundId');
  assert.match(s.attempt.attemptId, UUID, 'attemptId');
  assert.equal(s.attempt.roundId, s.roundId);
  R.unmount();
}

console.log('test-turn-session: ok');
