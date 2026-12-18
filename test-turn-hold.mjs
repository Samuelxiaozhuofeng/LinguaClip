/**
 * 「轮到你说」浮层与宿主页之间的交接（docs/sentence-mining.md「入口与返回」「曝光」「选题」）：
 * 浮层持有主播放器时跟读倒计时 / 跟读回放不再推动主片；先读字幕小播放器迟到的加载不在浮层期间开播；
 * Anki 借用主播放器的跳转不记曝光；开关由开变关（哪怕三个宿主都已卸载）清空本会话曝光、关时不做接话专属的解析与采集；
 * 小结页「换一组」排除本轮已给过的，耗尽说明「这些都练过了」。
 * Run with: node test-turn-hold.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A React stand-in: hooks keep their slots across renders of one mounted "component".
const SHIM = `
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
  export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
  export const Fragment = Symbol('fragment');
  export const Suspense = p => p.children;
  export const lazy = f => ({ lazy: f });
  export const jsx = (type, props) => ({ type, props: props || {} }), jsxs = jsx, jsxDEV = jsx;
  export default { createElement, Fragment };
`;
let n = 0;
async function bundle(contents, stubs) {
  const out = join(tmpdir(), `turn-hold-${process.pid}-${++n}.mjs`);
  await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, format: 'esm', outfile: out, logLevel: 'error', jsx: 'transform',
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: 'react', namespace: 'stub' }));
        stubs.forEach(([re], i) => b.onResolve({ filter: re }, () => ({ path: String(i), namespace: 'stub' })));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, a => ({ contents: a.path === 'react' ? SHIM : stubs[+a.path][1], loader: 'ts' }));
      },
    }],
  });
  return import(out);
}

// Browser bits.
const store = new Map();
globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
globalThis.window = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout };
globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = () => 0; globalThis.cancelAnimationFrame = () => {};
const wait = ms => new Promise(r => setTimeout(r, ms));
const failed = [];
async function section(name, fn) { try { await fn(); } catch (e) { failed.push(name); console.error(`✗ ${name}: ${e.message}`); } }

// --- 返修 1：浮层持有主播放器时，跟读倒计时到期 / 跟读「原声」都不再推动主片 ---
await section('返修 1', async () => {
  const W = await bundle("export { useWatchShadowing } from './hooks/useWatchShadowing'; export { useWatchTurn } from './hooks/useWatchTurn'; export * from 'react';", [
    [/\/useShadowing$/, 'export const useShadowing = o => { globalThis.__shadowOpts = o; return {}; };'],
    [/\/useTurnHost$/, 'export const useTurnHost = o => { globalThis.__hostOpts = o; return { on: true, open: false, parsed: [], count: () => 0, plan: () => ({ items: [] }), start() {}, tryDrag() {}, view: null }; }; export const exposureBreak = () => {};'],
    [/components\/(ui|MicIcon|TurnDrillParts)$/, 'export const Btn = () => null; export const MicIcon = () => null; export const shortKey = () => "k";'],
    [/utils\/i18n$/, 'export const useT = () => k => k;'],
    [/utils\/keywordPrep$/, 'export const keywordLines = () => [];'],
  ]);
  let held = false;
  const log = [];
  const navRef = { current: { replay() {}, next: () => log.push('next'), playOriginal: () => log.push('orig') } };
  W.useWatchShadowing({ videoRef: { current: null }, target: null, lang: 'es', playing: false, blocked: false, clearLoopGap() {}, navRef, held: () => held });
  const so = globalThis.__shadowOpts;
  held = true;
  so.onAdvance(); so.onPlayOriginal();
  assert.deepEqual(log, [], 'held: the shadowing countdown / original never moves the main player');
  held = false;
  so.onAdvance();
  assert.deepEqual(log, ['next'], 'not held: shadowing advances as before');

  const heldRef = { current: false };
  const calls = [];
  const video = { currentTime: 12, playbackRate: 1, volume: 1, muted: false, paused: false, pause() { calls.push('pause'); this.paused = true; }, addEventListener() {}, removeEventListener() {} };
  W.reset(); W.begin();
  W.useWatchTurn({
    record: { id: 'v', subtitleText: '' }, lines: [], data: null, foreign: false, lang: 'es', videoRef: { current: video }, busy: () => false,
    holdStill: () => calls.push(`hold:${heldRef.current}`), blocked: false, summary: false, trans: null, closeDef() {}, held: heldRef,
  });
  const ho = globalThis.__hostOpts;
  ho.onEnter();
  assert.equal(heldRef.current, true, 'entering: the overlay holds the main player');
  assert.equal(calls[0], 'hold:true', 'held first, then the page stops its countdowns (shadowing included)');
  ho.onLeave();
  assert.equal(heldRef.current, false, 'leaving: handed back');
});

// --- 返修 6：先读字幕小播放器还在等加载时进浮层：迟到的加载不再开播，暂停状态同步，回来再点播放从头播这句 ---
await section('返修 6', async () => {
  const C = await bundle("export { useReaderClip } from './pro/useReaderClip'; export * from 'react';", [
    [/utils\/storage$/, 'export const getAudioPaddingConfig = () => ({ startPadding: 0, endPadding: 0 }); export const formatTimeCode = s => String(s); export const getWatchPrefs = () => ({ autoClip: false }); export const saveWatchPrefs = () => {};'],
    [/utils\/readLooked$/, 'export const setReadPos = () => {};'],
    [/utils\/desktop$/, 'export const videoSrcFromPath = p => p; export const keptAudioPath = async f => f;'],
    [/utils\/tts\/route$/, 'export const isCustomTtsActive = () => false;'],
    [/utils\/i18n$/, 'export const useT = () => k => k;'],
  ]);
  const line = { id: 1, startTime: 4, endTime: 6, text: 'Hola.' };
  const v = { readyState: 0, paused: true, plays: 0, seeks: [], set currentTime(t) { this.seeks.push(t); }, get currentTime() { return 0; },
    play() { this.plays++; this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; } };
  C.reset();
  const render = () => { C.begin(); const c = C.useReaderClip({ recordId: 'r', videoPath: '/a.mp4', lines: [line], sections: [], resumeAt: null, jaVersion: 0, kana: false }); C.flush(); return c; };
  let c = render();
  c.video('x').props.ref.current = v;
  c.onListen(line); // the video isn't loaded yet: the start waits for it
  c = render();
  c.holdForTurn();
  c = render();
  assert.equal(c.paused, true, 'shown paused');
  v.readyState = 1;
  c.video('x').props.onLoadedMetadata(); // the load arrives while the overlay is open
  assert.equal(v.plays, 0, 'a late load never starts playback behind the overlay');
  c = render();
  c.togglePause();
  assert.deepEqual([v.plays, v.seeks.at(-1)], [1, 4], 'back: play starts the line from its start');
});

// --- 返修 7：Anki 借用主播放器：每次写 currentTime 之前先断曝光，借用前先结清正常播放的末段 ---
await section('返修 7', async () => {
  const A = await bundle("export { useAnkiIntegration } from './hooks/useAnkiIntegration'; export * from './utils/exposure'; export * from 'react';", [
    [/utils\/anki$/, 'export const getAnkiConfig = () => ({ url: "u", card: { fieldMapping: { f: "audio" } } }); export const addNote = async () => {};'],
    [/utils\/storage$/, 'export const getAudioPaddingConfig = () => ({ startPadding: 0, endPadding: 0 }); export const formatTimeCode = s => String(s);'],
    [/components\/Dialog$/, 'export const dialog = { alert: (...a) => { throw new Error("alert " + a.join(" ")); } };'],
    [/utils\/i18n$/, 'export const t = k => k;'],
    [/utils\/fileSystemAccess$/, 'export const getVideoFromDB = async () => null;'],
    [/utils\/deckLang$/, 'export const videoLang = () => "es";'],
    [/utils\/review$/, 'export const lineCardId = () => "c"; export const wordCardId = () => "w"; export const markAnkiSent = async () => {};'],
    [/utils\/(wordAudio|wordVoice|wordTimes)$/, 'export const wordClipB64 = async () => null; export const wordVoiceB64 = async () => null; export const loadWords = async () => null;'],
    [/picture\/ankiImage$/, 'export const desktopPictureAnkiBase64 = async () => null;'],
    [/picture\/ids$/, 'export const isPictureId = () => false; export const langFromPictureId = () => null;'],
  ]);
  globalThis.AudioContext = class {
    constructor() { this.destination = {}; }
    resume() { return Promise.resolve(); }
    createMediaElementSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {} }; }
    createMediaStreamDestination() { return { stream: {} }; }
  };
  globalThis.MediaRecorder = class { static isTypeSupported() { return false; } constructor() { this.state = 'inactive'; } start() { this.state = 'recording'; } stop() { this.state = 'inactive'; setTimeout(() => this.onstop?.(), 0); } };
  globalThis.FileReader = class { readAsDataURL() { this.result = 'data:audio/webm;base64,QUJD'; setTimeout(() => this.onloadend?.(), 0); } };
  const log = [];
  const video = { _t: 42, paused: false, playbackRate: 1, volume: 1, duration: 100, videoWidth: 0, dataset: {},
    get currentTime() { return this._t; }, set currentTime(v) { log.push(`set:${v}`); this._t = v; }, play() { return Promise.resolve(); }, pause() { this.paused = true; } };
  A.registerExposureBreak(video, () => log.push('break'));
  A.reset(); A.begin();
  const anki = A.useAnkiIntegration({ videoRef: { current: video }, videoFileName: 'x.mp4', videoId: 'v' });
  await anki.handleAddToAnki({ id: 1, startTime: 10, endTime: 10.1, text: 'Hola.' });
  await wait(250);
  const sets = log.map((x, i) => [x, i]).filter(([x]) => x.startsWith('set:'));
  assert.deepEqual(sets.map(([x]) => x), ['set:10', 'set:42'], 'the clip, then back where it was');
  assert.equal(log[0], 'break', 'what played before the borrow is settled first');
  sets.forEach(([x, i]) => assert.equal(log[i - 1], 'break', `${x}: exposure broken right before the jump`));
});

// --- 返修 8 / 9：useTurnHost ---
const H = await bundle("export { useTurnHost } from './hooks/useTurnHost'; export * from './utils/exposure'; export { setSpeakDrill, setTurnDrill } from './utils/storage'; export * from 'react';", [
  [/\/useExprHost$/, 'export const useExprHost = () => ({ on: false, keep: () => null, onAttempt: undefined, slot: undefined });'], // 「我的表达」is off here
  [/components\/TurnDrill$/, 'export default function TurnDrill() { return null; }'],
  [/utils\/keywordPrep$/, 'export const keywordLines = text => { globalThis.__kwCalls = (globalThis.__kwCalls ?? 0) + 1; return globalThis.__subs; };'],
  [/utils\/desktop$/, 'export const videoSrcFromPath = p => p; export const keptAudioPath = async f => f;'],
  [/utils\/mediaKind$/, 'export const mediaKindOf = () => "video";'],
]);
const L = texts => texts.map((text, i) => ({ id: i + 1, text, startTime: i * 3, endTime: i * 3 + 2.5 }));
globalThis.__subs = L(['Hola.', 'La verdad es que sí.', 'Me da igual.', 'Pues nada.', 'Vale, de acuerdo.', 'Echar de menos.', 'A ver qué pasa.']);
const P = (line, text, meaning) => ({ line, at: globalThis.__subs[line].text.indexOf(text), text, base: text.toLowerCase(), meaning, note: '' });
const data = { items: [P(1, 'La verdad es que', 'honestly'), P(2, 'Me da igual', 'I don\'t mind'), P(3, 'Pues nada', 'oh well'), P(4, 'de acuerdo', 'agreed'), P(5, 'Echar de menos', 'to miss')] };
const record = { id: 'v1', subtitleText: 'srt', videoPath: '/a.mp4' };
const host = () => { H.begin(); const h = H.useTurnHost({ record, data, lang: 'es', where: 'watch', onEnter() {}, onLeave() {} }); H.flush(); return h; };
const itemsOf = h => h.view?.props.children.props.items ?? null;

// 9. 「换一组」：本轮已给过的（义项）不再出，耗尽说「这些都练过了」（返回 false），点名的余量先出
await section('9. 「换一组」', async () => {
  H.setSpeakDrill(true); H.setTurnDrill(true);
  H.reset();
  let h = host();
  const key = H.exposureKey(record.id, globalThis.__subs);
  H.recordExposure(key, [0, 21]);
  assert.equal(h.start('pause'), true);
  h = host();
  const g1 = itemsOf(h).map(i => i.occurrenceId);
  assert.equal(g1.length, 3);
  const more = h.view.props.children.props.onMore;
  assert.equal(typeof more, 'function', 'the overlay gets "换一组"');
  assert.equal(more(), true);
  h = host();
  const g2 = itemsOf(h).map(i => i.occurrenceId);
  assert.equal(g2.length, 2);
  assert.ok(g2.every(id => !g1.includes(id)), 'a new group: none given before');
  assert.equal(h.view.props.children.props.onMore(), false, 'all given: "这些都练过了"');
  h = host();
  assert.deepEqual(itemsOf(h).map(i => i.occurrenceId), g2, 'exhausted: stays, never back to the first group');
  h.close(); h = host();
  // a fresh round starts over
  assert.equal(h.start('pause'), true); h = host();
  assert.deepEqual(itemsOf(h).map(i => i.occurrenceId), g1);
  h.close(); h = host();
  // named beyond the limit: the rest comes first on "换一组"
  const ph = data.items.map(p => ({ ...p }));
  assert.equal(h.tryPlace(ph[4]), true); h = host();
  assert.deepEqual(itemsOf(h).map(i => i.reason), ['chosen']);
  h.close(); h = host();
  H.unmount();
});
// 8. 开关由开变关：三个宿主都已卸载也立刻清空本会话曝光；关着时不做接话专属的字幕解析、候选、查词采集
await section('8. 开关由开变关', async () => {
  const key = H.exposureKey(record.id, globalThis.__subs);
  H.recordExposure(key, [0, 21]);
  H.setTurnDrill(false); // Settings → 开口说 → 「轮到你说」off, no host mounted
  assert.deepEqual(H.exposedSpans(key), [], 'switched off: this session\'s exposure is gone');
  H.setTurnDrill(true);
  H.recordExposure(key, [0, 21]);
  H.setSpeakDrill(false); // 开口练 off takes 「轮到你说」 with it
  assert.deepEqual(H.exposedSpans(key), [], 'speaking practice off: gone too');
  H.reset();
  globalThis.__kwCalls = 0;
  const h = host();
  h.noteLooked({ id: 2 }, 'verdad'); h.notePicked(data.items[0]);
  assert.equal(globalThis.__kwCalls, 0, 'off: no subtitle parsing for it');
  assert.equal(h.count(), 0);
  assert.equal(h.start('pause'), false);
  H.setSpeakDrill(true);
});

// A main player for the host tests: time moves only when told to.
class Player extends EventTarget {
  constructor() { super(); this._t = 0; this.paused = true; this.ended = false; this.seeking = false; this.playbackRate = 1; this.volume = 1; this.muted = false; this.readyState = 4; this.duration = 100; this.dataset = {}; this.log = []; }
  get currentTime() { return this._t; }
  set currentTime(v) { this.log.push(`seek:${v}`); this._t = v; this.fire('seeking'); this.fire('seeked'); }
  fire(ev) { this.dispatchEvent(new Event(ev)); }
  play() { this.log.push('play'); this.paused = false; this.fire('play'); this.fire('playing'); return Promise.resolve(); }
  pause() { this.log.push('pause'); if (!this.paused) { this.paused = true; this.fire('pause'); } }
}

// --- 第二轮返修 3：Anki 借用主播放器期间，任何入口（暂停入口、小结、拖选浮卡、词组浮卡）都进不了接话，主播放器不被暂停 / 快照 ---
await section('二轮 3. Anki 录制中不抢主播放器', async () => {
  const W = await bundle("export { useWatchTurn } from './hooks/useWatchTurn'; export * from './utils/exposure'; export { setSpeakDrill, setTurnDrill } from './utils/storage'; export * from 'react';", [
    [/\/useExprHost$/, 'export const useExprHost = () => ({ on: false, keep: () => null, onAttempt: undefined, slot: undefined });'], // 「我的表达」is off here
    [/components\/TurnDrill$/, 'export default function TurnDrill() { return null; }'],
    [/components\/(ui|MicIcon|TurnDrillParts)$/, 'export const Btn = () => null; export const MicIcon = () => null; export const shortKey = () => "k";'],
    [/utils\/i18n$/, 'export const useT = () => k => k;'],
    [/utils\/keywordPrep$/, 'export const keywordLines = () => globalThis.__subs;'],
    [/utils\/desktop$/, 'export const videoSrcFromPath = p => p; export const keptAudioPath = async f => f;'],
    [/utils\/mediaKind$/, 'export const mediaKindOf = () => "video";'],
  ]);
  W.setSpeakDrill(true); W.setTurnDrill(true);
  const video = new Player(); video._t = 12; video.paused = false;
  const held = { current: false };
  let busy = true, closed = 0;
  const pageLines = globalThis.__subs;
  const render = () => { W.begin(); const w = W.useWatchTurn({ record, lines: pageLines, data, foreign: false, lang: 'es', videoRef: { current: video }, busy: () => busy, holdStill() {}, held, blocked: false, summary: false, trans: null, closeDef: () => closed++ }); W.flush(); return w; };
  W.reset();
  let w = render();
  W.recordExposure(W.exposureKey(record.id, globalThis.__subs), [0, 21]);
  video.log = [];
  assert.equal(w.host.start('pause'), false, 'recording: the host refuses to start');
  assert.equal(w.host.start('summary'), false);
  assert.equal(w.host.tryPlace(data.items[1]), false, 'a phrase card\'s "try saying it" too');
  assert.equal(w.host.tryDrag(pageLines[2], 0, 11), false);
  w = render();
  assert.equal(w.open, false);
  assert.deepEqual(video.log, [], 'the main player is never paused / moved while the clip has it');
  assert.equal(held.current, false, 'never held');
  // the drag card's button: disabled, and a click does nothing
  w.noteDrag(pageLines[2], 0, 11);
  const btn = w.defFooter('Me da igual');
  assert.equal(btn?.props.disabled, true, 'the drag card\'s "try saying it" is disabled while recording');
  btn.props.onClick();
  w = render();
  assert.equal(w.open, false); assert.equal(closed, 0); assert.deepEqual(video.log, []);
  // the clip marks the player before the page re-renders as busy: refused too
  busy = false; video.dataset.ankiRec = '1';
  assert.equal(w.host.start('pause'), false, 'data-anki-rec on the player: refused');
  delete video.dataset.ankiRec;
  w = render();
  assert.equal(w.defFooter('Me da igual')?.props.disabled, false, 'not recording: the button works');
  assert.equal(w.host.start('pause'), true, 'not recording: starts as before');
  assert.ok(video.log.includes('pause'));
  W.unmount();
});

// --- 第二轮返修 4：宿主还挂着时关掉开关：现有追踪器作废，清理时不把末段写回 ---
await section('二轮 4. 宿主挂着时关开关', async () => {
  const realPerf = globalThis.performance;
  let wall = 0;
  Object.defineProperty(globalThis, 'performance', { value: { now: () => wall }, configurable: true });
  try {
    H.setSpeakDrill(true); H.setTurnDrill(true);
    H.reset();
    const media = new Player();
    const key = H.exposureKey(record.id, globalThis.__subs);
    H.clearExposure();
    const mounted = () => { H.begin(); const h = H.useTurnHost({ record, data, lang: 'es', where: 'watch', media: { current: media } }); H.flush(); return h; };
    mounted();
    media.play();
    wall = 1000; media._t = 1; media.fire('timeupdate');
    assert.deepEqual(H.exposedSpans(key), [[0, 1]], 'played to 1 s: recorded');
    wall = 1200; media._t = 1.2;
    H.setTurnDrill(false);
    assert.deepEqual(H.exposedSpans(key), [], 'switched off: cleared at once');
    mounted(); // the page re-renders: the tracker goes (its cleanup flushes)
    assert.deepEqual(H.exposedSpans(key), [], 'the tracker\'s last stretch is not written back');
    wall = 1400; media._t = 1.4; media.fire('timeupdate'); media.pause();
    assert.deepEqual(H.exposedSpans(key), [], 'nothing while off');
    H.setTurnDrill(true);
    mounted();
    assert.deepEqual(H.exposedSpans(key), [], 'switched on again: still nothing from before');
    // a normal unmount still settles the last stretch
    media.play(); wall = 1650; media._t = 1.65; media.fire('timeupdate');
    wall = 1800; media._t = 1.8;
    H.unmount();
    assert.deepEqual(H.exposedSpans(key), [[1.4, 1.8]], 'leaving the page: the last stretch counts');
  } finally {
    Object.defineProperty(globalThis, 'performance', { value: realPerf, configurable: true });
  }
});

// --- 第二轮返修 6：精听里音频还在加载时进浮层：迟到的加载既不续播定位也不开播；关浮层后保持暂停、续播位置补上 ---
await section('二轮 6. 精听迟到加载', async () => {
  // The real ListenPage with the real useTurnHost; everything else ListenPage imports is a stand-in.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('pro/ListenPage.tsx', 'utf8');
  const names = new Map(); // module spec → named imports
  for (const m of src.matchAll(/^import\s+(?:type\s+)?([\s\S]*?)\s+from\s+'([^']+)';/gm)) {
    const [, what, spec] = m;
    if (spec === 'react') continue;
    const list = names.get(spec) ?? { def: false, named: new Set() };
    const braces = what.match(/\{([\s\S]*)\}/);
    if (/^[A-Za-z_$][\w$]*/.test(what) && !what.startsWith('{')) list.def = true;
    braces?.[1].split(',').map(x => x.trim()).filter(x => x && !x.startsWith('type ')).forEach(x => list.named.add(x.split(/\s+as\s+/)[0]));
    names.set(spec, list);
  }
  const DEEP = `const deep = () => new Proxy(function () {}, { get: (t, k) => k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : k === Symbol.iterator ? function* () {} : deep(), apply: () => deep() });
    const withDeep = o => new Proxy(o, { get: (t, k) => (k in t ? t[k] : deep()) });`;
  const custom = {
    '../utils/storage': 'export const getWatchPrefs = () => ({ kana: false, listenSubs: "show", autoPause: false, listenThrough: false, listenTries: 2, listenPhraseMarks: true }); export const saveWatchPrefs = () => {}; export const getWatchPos = () => 0; export const setWatchPos = () => {};',
    '../utils/srtParser': null, // real
    '../hooks/useTurnHost': null, // real
    './useListenTurn': null, // real (the page's own hookup of the host)
    '../utils/sections': 'export const buildSections = lines => [{ subtitles: lines }]; export const sectionAt = () => 0; export const sectionStart = s => s?.subtitles[0]?.startTime ?? 0; export const sectionLengthOf = () => 0;',
    '../utils/loop': 'export const LOOP_GAP_MS = 0; export const loopMore = () => false; export const setLoopOn = () => {}; export const useLoop = () => ({ on: false });',
    '../utils/speedPref': 'export const useSpeed = () => [1, () => {}];',
    '../utils/i18n': 'export const useT = () => k => k;',
    './useListenCards': 'export const useListenCards = () => ({ blocking: { current: false }, open: false, intro: false, help() {}, closeIntro() {} });',
    './useLightPhrases': DEEP + ' export const LightToggle = () => null; export const lightMarks = () => deep(); export const useLightPhrases = o => { globalThis.__light = o; return withDeep({ data: globalThis.__listenData, foreign: false }); };',
    '../utils/resolveDictLang': 'export const resolveDictLang = () => "es";',
    '../utils/desktop': 'export const videoSrcFromPath = p => p; export const keptAudioPath = async f => f;',
  };
  const stubFor = spec => {
    if (spec in custom) return custom[spec];
    const n = names.get(spec);
    return DEEP + (n.def ? ' export default deep();' : '') + [...n.named].map(x => ` export const ${x} = deep();`).join('');
  };
  const out = join(tmpdir(), `turn-hold-${process.pid}-listen.mjs`);
  await build({
    stdin: { contents: "export { default as ListenPage } from './pro/ListenPage'; export * from './utils/exposure'; export { setSpeakDrill, setTurnDrill } from './utils/storage'; export * from 'react';", resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, format: 'esm', outfile: out, logLevel: 'error', jsx: 'transform',
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: 'react', namespace: 'stub' }));
        b.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide', namespace: 'stub' }));
        b.onResolve({ filter: /components\/TurnDrill$/ }, () => ({ path: 'turndrill', namespace: 'stub' }));
        b.onResolve({ filter: /\/useExprHost$/ }, () => ({ path: 'exprhost', namespace: 'stub' })); // 「我的表达」is off here
        b.onResolve({ filter: /utils\/keywordPrep$/ }, () => ({ path: 'kw', namespace: 'stub' }));
        b.onResolve({ filter: /utils\/mediaKind$/ }, () => ({ path: 'mk', namespace: 'stub' }));
        b.onResolve({ filter: /utils\/desktop$/ }, () => ({ path: 'desk', namespace: 'stub' }));
        b.onResolve({ filter: /^\./ }, a => (a.importer.endsWith('pro/ListenPage.tsx') && stubFor(a.path) !== null ? { path: `lp:${a.path}`, namespace: 'stub' } : undefined));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, a => ({
          loader: 'ts',
          contents: a.path === 'react' ? SHIM : a.path === 'lucide' ? 'export const ArrowDown = () => null;' : a.path === 'turndrill' ? 'export default function TurnDrill() { return null; }'
            : a.path === 'exprhost' ? 'export const useExprHost = () => ({ on: false, keep: () => null });'
            : a.path === 'kw' ? 'export const keywordLines = () => globalThis.__subs;' : a.path === 'mk' ? 'export const mediaKindOf = () => "audio";' : a.path === 'desk' ? 'export const videoSrcFromPath = p => p; export const keptAudioPath = async f => f;'
            : stubFor(a.path.slice(3)),
        }));
      },
    }],
  });
  const LP = await import(out);
  LP.setSpeakDrill(true); LP.setTurnDrill(true);
  const subs = globalThis.__subs;
  const ts = sec => `00:00:${String(Math.floor(sec)).padStart(2, '0')},${String(Math.round((sec % 1) * 1000)).padStart(3, '0')}`;
  const srt = subs.map((l, i) => `${i + 1}\n${ts(l.startTime)} --> ${ts(l.endTime)}\n${l.text}\n`).join('\n');
  globalThis.__listenData = data;
  const rec = { id: 'v1', subtitleText: 'srt', videoPath: '/a.mp3', lang: 'es' };
  const find = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (pred(node)) return node;
    const kids = node.props?.children;
    for (const k of Array.isArray(kids) ? kids.flat(Infinity) : [kids]) { const f = find(k, pred); if (f) return f; }
    return null;
  };
  const a = new Player(); a.readyState = 0;
  LP.reset();
  const page = () => { LP.begin(); const tree = LP.ListenPage({ record: { ...rec, subtitleText: srt }, startSec: 6, onExit() {}, onPractice() {} }); LP.flush(); return tree; };
  let tree = page();
  find(tree, n => n.type === 'audio').props.ref.current = a;
  tree = page();
  LP.recordExposure(LP.exposureKey(rec.id, subs), [0, 21]);
  // the phrase card's "try saying it" while the audio is still loading
  assert.equal(globalThis.__light.onTry(data.items[1]), true, 'the overlay opens');
  tree = page();
  const drill = find(tree, n => typeof n.props?.onClose === 'function' && Array.isArray(n.props?.items));
  assert.ok(drill, 'the overlay is up');
  a.log = [];
  a.readyState = 1;
  find(tree, n => n.type === 'audio').props.onLoadedMetadata(); // the load arrives behind the overlay
  assert.deepEqual(a.log.filter(x => x === 'play'), [], 'a late load never starts playback behind the overlay');
  assert.deepEqual(a.log.filter(x => x.startsWith('seek')), [], 'nor moves to the resume point behind it');
  drill.props.onClose();
  tree = page();
  assert.ok(a.paused, 'back: still paused');
  assert.ok(!a.log.includes('play'), 'leaving never plays');
  assert.equal(a.currentTime, 6, 'back: at the resume point, ready to play from there');
  LP.unmount();
});

if (failed.length) { console.error(`test-turn-hold: failed ${failed.join(', ')}`); process.exit(1); }
console.log('test-turn-hold: ok');
