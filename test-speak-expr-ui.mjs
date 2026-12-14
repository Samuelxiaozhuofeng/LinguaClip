/**
 * 「我的表达」挂真宿主的界面自检（docs/sentence-mining.md「我的表达（C）」）：用 hooks 替身渲染真组件 / 真 hook，
 * 守住：跨素材 / 同素材切题时画面在新片段 seek 落地前绝不露出（媒体元素随地址换新）；浮卡不关连点两个词组，
 * 前一个的「已加入 · 撤销」不串到后一个；宿主的作答记录在写入事务里按表达查最新（别的窗口刚加的也记、没加的不写）；
 * 从 0 秒开播时曝光从 0 秒记起。内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。
 * Run with: node test-speak-expr-ui.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

// A React stand-in: hooks keep their slots across renders of one mounted "component" (as in test-turn-hold.mjs).
const SHIM = `
  let states = [], refs = [], deps = [], cleanups = [], effects = [], s = 0, r = 0, e = 0;
  export function begin() { s = 0; r = 0; e = 0; }
  export function flush() { const p = effects; effects = []; p.forEach(({ i, fn }) => { if (cleanups[i]) cleanups[i](); cleanups[i] = fn() || null; }); }
  export function reset() { cleanups.forEach(c => c && c()); states = []; refs = []; deps = []; cleanups = []; effects = []; }
  export const useState = init => { const i = s++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
  export const useRef = init => { const i = r++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
  export const useEffect = (fn, d) => { const i = e++; const p = deps[i]; if (!p || !d || d.length !== p.length || d.some((x, k) => !Object.is(x, p[k]))) { deps[i] = d ? d.slice() : null; effects.push({ i, fn }); } };
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
  export const useMemo = (fn, d) => { const i = r++; if (!(i in refs) || !same(refs[i].d, d)) refs[i] = { current: fn(), d }; return refs[i].current; };
  export const useCallback = (fn, d) => useMemo(() => fn, d);
  export const useSyncExternalStore = (_s, g) => g();
  export const useLayoutEffect = useEffect;
  export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
  export const Fragment = Symbol('fragment');
  export const jsx = (type, props, key) => ({ type, props: { ...(props || {}), ...(key !== undefined ? { key } : {}) } }), jsxs = jsx, jsxDEV = jsx;
  export default { createElement, Fragment };
`;
const STUBS = [
  [/^lucide-react$/, 'const I = () => null; export const Check = I, Plus = I, X = I, Play = I;'],
  [/components\/MicIcon$/, 'export const MicIcon = () => null;'],
  [/\/ui$/, 'export const Btn = p => ({ type: "button", props: p }); export const Stamp = () => null; export const toneBg = { white: "" };'],
  [/\/TurnDrillParts$/, 'export const TurnAsk = () => null, TurnCheck = () => null, TurnDone = () => null;'],
  [/utils\/i18n$/, 'export const useT = () => k => k;'],
  [/utils\/today$/, 'export const holdSkillClockPause = () => () => {};'],
  [/utils\/speakAsr$/, 'export const speakAsr = { getDrillAsrState: async () => ({ engine: "none" }), drillTranscribe: async () => "" };'],
  [/hooks\/useDrillRecorder$/, 'export const useDrillRecorder = () => ({ recording: false, starting: false, micError: null, start: async () => {}, stop: async () => {}, cancel: async () => {}, reset: () => {} });'],
];
const out = join(tmpdir(), `speak-expr-ui-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export { default as TurnDrill } from './components/TurnDrill';
      export { ExprKeepBtn } from './components/ExprKeepBtn';
      export { useExprHost } from './hooks/useExprHost';
      export { useExposure } from './hooks/useExposure';
      export { usePhrasePopover } from './pro/PhrasePopover';
      export { exposedSpans } from './utils/exposure';
      export * from './utils/speakDrill/exprStore';
      export * from './utils/speakDrill/exprRound';
      export { addSeen, seenSpans, mediaIdOf } from './utils/speakDrill/exprSeen';
      export { srtHash } from './utils/syncClock';
      export * from 'react';`,
    resolveDir: process.cwd(), loader: 'tsx',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error', jsx: 'transform',
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: 'react', namespace: 'stub' }));
      STUBS.forEach(([re], i) => b.onResolve({ filter: re }, () => ({ path: String(i), namespace: 'stub' })));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, a => ({ contents: a.path === 'react' ? SHIM : STUBS[+a.path][1], loader: 'ts' }));
    },
  }],
});

const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k), key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; } };
globalThis.window = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout };
globalThis.document = { hidden: false, activeElement: null, addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = () => 0; globalThis.cancelAnimationFrame = () => {};
let fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;
const U = await import(out);
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await wait(2); };

const find = (node, pred, acc = []) => {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) { node.forEach(x => find(x, pred, acc)); return acc; }
  if (pred(node)) acc.push(node);
  find(node.props?.children, pred, acc);
  return acc;
};
// A media element whose seeks land when told to.
function fakeMedia() {
  const ls = new Map();
  const el = {
    currentTime: 0, paused: true, readyState: 4, seeking: false, playbackRate: 1, ended: false, dataset: {},
    play: async () => { el.paused = false; }, pause: () => { el.paused = true; },
    addEventListener: (ev, fn) => ls.set(ev, [...(ls.get(ev) ?? []), fn]),
    removeEventListener: (ev, fn) => ls.set(ev, (ls.get(ev) ?? []).filter(x => x !== fn)),
    fire: ev => (ls.get(ev) ?? []).slice().forEach(fn => fn()),
  };
  return el;
}

let n = 0;
const failed = [];
async function test(name, fn) {
  U.reset(); fake = createTxIdb(); globalThis.indexedDB = fake.indexedDB; U.resetExprStoreForTest(); ls.clear();
  try { await fn(); n++; console.log(`  ok ${name}`); } catch (e) { failed.push(name); console.error(`✗ ${name}\n`, e); }
}

// --- Two materials: A seen around 05:40 (a real reply item with sound + picture); B's 00:00 never seen. ---
const linesA = [{ text: '¿Y qué haces aquí?', start: 340, end: 342 }, { text: 'La verdad es que trabajo aquí.', start: 342.5, end: 345 },
  ...['Bueno.', 'Vale.', 'Ya.', 'Claro.'].map((text, i) => ({ text, start: 396 + i, end: 396.5 + i })), { text: 'O sea, nada.', start: 402, end: 404 }];
const linesB = [{ text: 'Lo que pasa al final.', start: 0, end: 2 }, { text: 'Por cierto, hola.', start: 350, end: 353 }];
const mats = new Map([
  ['vA', { id: 'vA', srt: 'SA', media: 'MA', lines: linesA, src: 'asset://vA.mp4', video: true }],
  ['vB', { id: 'vB', srt: 'SB', media: 'MB', lines: linesB, src: 'asset://vB.mp4', video: true }],
]);
const seenA = U.addSeen(undefined, { srt: 'SA', media: 'MA' }, ['sound', 'picture'], [339, 405], 1);
const seenB = U.addSeen(undefined, { srt: 'SB', media: 'MB' }, ['sound', 'picture'], [349, 355], 1);
const seenOf = (vid, id, kinds) => U.seenSpans(vid === 'vA' ? seenA : vid === 'vB' ? seenB : undefined, id, kinds);
const ex = (id, vid, line, text, lines) => ({ id, key: id, lang: 'es', base: text.toLowerCase(), text, meaning: id, addedAt: 1, sched: { stage: 0, dueAt: 0 },
  sources: [{ videoId: vid, srt: vid === 'vA' ? 'SA' : 'SB', line, at: 0, len: text.length, start: lines[line].start, end: lines[line].end, text: lines[line].text }] });

// Mounts TurnDrill, plays item 1's question to the end of its seek, then skips to item 2. Returns item 2's media.
async function playThenNext(items) {
  const props = { items, lines: [], lang: 'es', src: null, picture: false, backLabel: 'turn.backText', exposure: () => [], onClose() {} };
  const render = () => { U.begin(); return U.TurnDrill(props); };
  let tree = render();
  const v1 = find(tree, x => x.type === 'video')[0];
  const el = fakeMedia();
  v1.props.ref.current = el;
  U.flush(); // opening item 1 plays its question: the seek starts
  el.currentTime = items[0].clip.start; el.fire('seeked');
  await wait(1);
  tree = render();
  const shown = find(tree, x => x.type === 'video')[0];
  assert.match(shown.props.className, /opacity-100/, 'item 1: its own seek landed, its picture shows');
  const s = find(tree, x => x.props?.s)[0].props.s;
  s.skip(); tree = render(); U.flush();
  find(tree, x => x.props?.s)[0].props.s.next(); tree = render(); U.flush();
  return { tree, first: v1 };
}
const pictureOf = tree => {
  const v = find(tree, x => x.type === 'video')[0];
  const box = find(tree, x => typeof x.props?.className === 'string' && x.props.className.includes('aspect-video'))[0];
  return { v, visible: !!v && !box.props.className.split(/\s+/).includes('hidden') && v.props.className.split(/\s+/).includes('opacity-100') };
};

await test('next item from another material (no clip): the old picture never shows; a new media element for the new address', async () => {
  const items = U.exprRoundItems([ex('eA', 'vA', 1, 'La verdad es que', linesA), ex('eB', 'vB', 1, 'Por cierto', linesB)], mats, seenOf);
  assert.equal(items[0].mode, 'reply'); assert.ok(items[0].clip);
  assert.equal(items[1].clip, null, 'B has no question seen');
  const { tree, first } = await playThenNext(items);
  const p = pictureOf(tree);
  assert.equal(p.v.props.src, 'asset://vB.mp4');
  assert.notEqual(p.v.props.key, first.props.key, 'a new element for the new address (never the old one\'s frame)');
  assert.match(p.v.props.className, /opacity-0/, 'veiled until a seek of its own lands');
  assert.equal(p.visible, false);
});

await test('same material, reply → situation: the previous question\'s frame does not stay on screen', async () => {
  const items = U.exprRoundItems([ex('eA', 'vA', 1, 'La verdad es que', linesA), ex('eC', 'vA', 6, 'O sea', linesA)], mats, seenOf);
  assert.equal(items[1].mode, 'situation');
  assert.equal(items[1].ctx.src, 'asset://vA.mp4', 'still the same material');
  const { tree } = await playThenNext(items);
  assert.equal(pictureOf(tree).visible, false);
});

await test('recording / leaving the window stop the sound but keep the frame (no box collapsing); moving on veils it', async () => {
  const items = U.exprRoundItems([ex('eA', 'vA', 1, 'La verdad es que', linesA), ex('eB', 'vB', 1, 'Por cierto', linesB)], mats, seenOf);
  const props = { items, lines: [], lang: 'es', src: null, picture: false, backLabel: 'turn.backText', exposure: () => [], onClose() {} };
  const render = () => { U.begin(); return U.TurnDrill(props); };
  let tree = render();
  const el = fakeMedia();
  find(tree, x => x.type === 'video')[0].props.ref.current = el;
  U.flush();
  el.currentTime = items[0].clip.start; el.fire('seeked');
  await wait(1);
  tree = render();
  const s = find(tree, x => x.props?.s)[0].props.s;
  s.media.stopAll({ type: 'blur' }); // what the blur listener / opening the mic call: an event arg is not a veil
  tree = render(); U.flush();
  assert.equal(pictureOf(tree).visible, true, 'the frame stays while recording / after a blur');
  s.media.stopAll(true);
  tree = render(); U.flush();
  assert.equal(pictureOf(tree).visible, false, 'veiled when asked to (moving to another item)');
});

await test('phrase card kept open, A added then B clicked: B is not "already added", and its undo never removes A', async () => {
  await U.loadExpr();
  const src = (line, text) => ({ videoId: 'v1', srt: 'S1', line, at: 0, len: text.length, start: line, end: line + 1, text });
  const a = { lang: 'es', base: 'la verdad es que', text: 'La verdad es que', meaning: 'honestly', source: src(1, 'La verdad es que sí.') };
  const b = { lang: 'es', base: 'por cierto', text: 'por cierto', meaning: 'by the way', source: src(5, 'por cierto, hola') };
  const render = input => { U.begin(); return U.ExprKeepBtn({ input, label: 'keep', pill: true }); };
  render(a).props.onClick({ detail: 0, currentTarget: { blur() {} } });
  await until(() => Object.keys(U.exprState().exprs).length === 1);
  await wait(5);
  assert.ok(find(render(a), x => x.props?.children === 'expr.undo').length, 'A: added, with its undo');
  const onB = render(b);
  assert.equal(find(onB, x => x.props?.children === 'expr.undo').length, 0, 'B: no undo of A\'s');
  assert.equal(onB.type, 'button', 'B: still offers 我也想这样说');
  assert.equal(Object.keys(U.exprState().exprs).length, 1, 'A is still there');
});

await test('host: an attempt on an expression another window added a moment ago is recorded; one not in the list writes nothing', async () => {
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: true, myExpr: true }));
  await U.loadExpr(); // this window's copy: empty
  const sub = '1\n00:00:01,000 --> 00:00:03,000\nLa verdad es que sí.\n';
  const record = { id: 'v1', subtitleText: sub, videoPath: '/m/v1.mp4' };
  U.begin();
  const host = U.useExprHost({ record, key: null, where: 'watch', parsed: [{ text: 'La verdad es que sí.', startTime: 1, endTime: 3 }], lang: 'es' });
  U.flush();
  const target = { id: '0|0', line: 0, at: 0, text: 'La verdad es que', base: 'la verdad es que', meaning: 'honestly', note: '', source: 'phrase' };
  const it = { occurrenceId: '0|0', mode: 'situation', reason: 'chosen', target, question: null, clip: null, answer: null, original: 0, originalSeen: true, intent: null };
  const attempt = { roundId: 'R1', occurrenceId: '0|0', attemptId: 'a1', way: 'spoken', hintLevel: 0, sawTranslation: false, sawExample: false, sawTarget: false, targetUse: 'used', evidence: 'user', again: false };
  host.onAttempt(it, attempt);
  await wait(50);
  assert.equal(fake.row('linguaclip_review', 'meta', 'speaking_expr_log'), undefined, 'not in the list: nothing written');
  fake.setRow('linguaclip_review', 'meta', { id: 'speaking_expr', v: 1, items: { e9: { ...ex('e9', 'v1', 0, 'La verdad es que', [{ start: 1, end: 3, text: 'La verdad es que sí.' }]), key: 'es\u0000la verdad es que\u0000honestly', meaning: 'honestly' } } });
  assert.equal(U.exprState().exprs.e9, undefined, 'this window has not seen it yet');
  host.onAttempt(it, { ...attempt, roundId: 'R2', attemptId: 'a2' });
  await until(() => !!fake.row('linguaclip_review', 'meta', 'speaking_expr_log'));
  assert.equal(fake.row('linguaclip_review', 'meta', 'speaking_expr_log')?.items.e9.entries.length, 1, 'found in the store as it is now: recorded');
});

await test('played from 0 s: the main player\'s exposure starts at 0 (the first line can be strictly covered)', async () => {
  let clock = 1000;
  Object.defineProperty(globalThis.performance, 'now', { value: () => clock, configurable: true });
  const el = fakeMedia();
  U.begin(); U.useExposure({ current: el }, 'exp-0'); U.flush();
  el.paused = false; el.currentTime = 0; el.fire('playing');
  for (const t of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25]) { clock += 250; el.currentTime = t; el.fire('timeupdate'); }
  assert.deepEqual(U.exposedSpans('exp-0'), [[0, 2.25]]);
});

await test('reader: opening a phrase card, moving it to another place, splitting it into words and 「我也想这样说」 all count the line as read', async () => {
  const seen = [];
  const sub = { id: 's1', startTime: 11, endTime: 13, text: 'La verdad es que sí.' }, sub2 = { id: 's2', startTime: 20, endTime: 21, text: 'La verdad es que no.' };
  U.begin();
  const pop = U.usePhrasePopover({ recordId: 'v1', liveSubText: 'x', activeSec: 0, by: 'section', marksOn: true, setActive() {}, clearFeedback() {}, groupOf: () => null,
    scroller: { current: null }, closeDef() {}, showLine() {}, dismissed: false, onSeen: l => seen.push(l.id) });
  U.flush();
  pop.onPhrase({ line: 0, at: 0, text: 'La verdad es que', sub }, { left: 0, right: 1, top: 0, bottom: 1 });
  pop.onNextPlace({ line: 1, at: 0, text: 'La verdad es que', sub: sub2 });
  assert.deepEqual(seen, ['s1', 's2'], 'the card\'s line, and the next place\'s line');
  // The button tells its host when it is pressed (the reader's host notes the line as read).
  let pressed = 0;
  U.reset(); await U.loadExpr(); U.begin();
  const btn = U.ExprKeepBtn({ input: { lang: 'es', base: 'x y', text: 'x y', meaning: 'm' }, label: 'keep', pill: true, onSave: () => pressed++ });
  btn.props.onClick({ detail: 0, currentTarget: { blur() {} } });
  assert.equal(pressed, 1);
  // The reader's wiring (its page is too large to mount here).
  const page = readFileSync('pro/ReaderPage.tsx', 'utf8'), host = readFileSync('hooks/useTurnHost.tsx', 'utf8');
  assert.match(page, /onSeen: turn\.noteText/, 'opening / moving the card');
  assert.match(page, /const onSplitWord = useCallback\(\(word: string, line: Subtitle\) => \{\s*closePhrasePopover\(\);\s*turn\.noteText\(line\);/, 'splitting into words');
  assert.match(host, /const read = where === 'reader' && parsed\[p\.line\] \? \(\) => noteText\(parsed\[p\.line\]\)/, '「我也想这样说」');
  assert.match(readFileSync('hooks/useExprHost.tsx', 'utf8'), /pill onSave=\{onSave\}/);
});

if (failed.length) { console.error(`test-speak-expr-ui: ${failed.length} failed`); process.exit(1); }
console.log(`test-speak-expr-ui: ${n} passed`);
