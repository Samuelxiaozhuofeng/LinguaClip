// 读字幕「文章」排版（每句是段落里的行内 span、查过的词默认不标、句尾 ★、标点不与词断开）与下划线词组浮卡自检（精听不回归、词组直点与拖选不冲突、浮卡避让、共享加卡与过期写拦截）。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: k => { store.delete(k); } };
globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {}, setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a) };
globalThis.document = { addEventListener: () => {}, removeEventListener: () => {} };
globalThis.requestAnimationFrame = fn => globalThis.setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => globalThis.clearTimeout(id);
globalThis.__roCount = 0;
globalThis.ResizeObserver = class { constructor(cb) { this.cb = cb; globalThis.__lastRo = this; } observe() { globalThis.__roCount++; } disconnect() {} };

globalThis.__rpCache = new Map();
globalThis.__rpSaveCalls = [];
globalThis.__rpSaveImpl = async (arg) => { globalThis.__rpSaveCalls.push(arg); return 'saved'; };
globalThis.__rpCards = [];
globalThis.__rpDragCb = null;

const reactShimSrc = `
  let states = [], refs = [], memos = [], cbs = [], effects = [], si = 0, ri = 0, mi = 0, ci = 0, ei = 0;
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
  export const __reset = () => { for (const e of effects) e?.cleanup?.(); states = []; refs = []; memos = []; cbs = []; effects = []; si = ri = mi = ci = ei = 0; };
  export const __render = (fn) => {
    si = ri = mi = ci = ei = 0;
    let out = fn(), dirty = false;
    for (const e of effects) if (e && e.pending) { e.pending = false; e.cleanup?.(); e.cleanup = e.cb() || undefined; dirty = true; }
    if (dirty) { si = ri = mi = ci = ei = 0; out = fn(); }
    return out;
  };
  export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
  export const Fragment = Symbol.for('react.fragment');
  export const memo = (c) => c;
  export const createContext = (v) => ({ _v: v, Provider: ({ children }) => children });
  export const useContext = (c) => c?._v ?? null;
  export const useId = () => 'id-1';
  export const useState = init => { const i = si++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
  export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
  export const useMemo = (fn, deps) => { const i = mi++; if (memos[i] && same(deps, memos[i].deps)) return memos[i].val; const val = fn(); memos[i] = { val, deps }; return val; };
  export const useCallback = (fn, deps) => { const i = ci++; if (cbs[i] && same(deps, cbs[i].deps)) return cbs[i].fn; cbs[i] = { fn, deps }; return fn; };
  export const useEffect = (cb, deps) => { const i = ei++; const prev = effects[i]; if (!prev || !deps || !same(deps, prev.deps)) effects[i] = { cb, deps, cleanup: prev?.cleanup, pending: true }; };
  export const useLayoutEffect = useEffect;
  export const useSyncExternalStore = (_s, g) => g();
  export default { createElement, Fragment, memo, createContext, useContext, useId, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore };
`;

const jsxRuntimeSrc = `
  import { createElement, Fragment } from 'react';
  export { Fragment };
  export const jsx = (type, props) => createElement(type, props, props?.children);
  export const jsxs = jsx;
  export const jsxDEV = jsx;
`;

const out = join(tmpdir(), `reader-phrases-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { default as PhrasePopover, findPhraseMarkAt, splitPhraseWords, computePopoverPos, usePhrasePopover, phraseMarkKey } from './pro/PhrasePopover.tsx';
      export { placeBeside } from './components/cardPlace.ts';
      export { default as ReaderLine, glueRuns } from './pro/ReaderLine.tsx';
      export { getWatchPrefs } from './utils/storage.ts';
      export { usePhrases, phraseGroups } from './pro/ReaderPhrases.tsx';
      export { default as WatchLine } from './components/WatchLine.tsx';
      export { hashSrt } from './utils/aiDrills.ts';
      export { __reset, __render } from 'react';
    `,
    resolveDir: process.cwd(),
    loader: 'tsx',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-reader-phrases',
    setup(b) {
      const stub = (filter, name, contents) => {
        b.onResolve({ filter }, () => ({ path: name, namespace: 'stub' }));
        b.onLoad({ filter: new RegExp(`^${name}$`), namespace: 'stub' }, () => ({ loader: 'js', contents }));
      };
      stub(/^react$/, 'react', reactShimSrc);
      stub(/^react\/jsx-runtime$/, 'jsx-runtime', jsxRuntimeSrc);
      stub(/^lucide-react$/, 'lucide', `const I = () => null; export { I as Check, I as Plus, I as X, I as Clapperboard, I as MoreHorizontal, I as Star, I as Volume2, I as GripHorizontal, I as Pause, I as Play, I as RotateCcw };`);
      stub(/\/desktop$|^@tauri-apps\//, 'desktop', `
        export const readCacheText = async (id, kind) => globalThis.__rpCache.get(id + '.' + kind) ?? null;
        export const writeCacheText = async (id, kind, text) => { globalThis.__rpCache.set(id + '.' + kind, text); };
        export const removeCacheText = async (id, kind) => { globalThis.__rpCache.delete(id + '.' + kind); };
        export const fetch = async () => { throw new Error('unexpected AI fetch'); };
        export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
        export const readBinaryFile = async () => new Uint8Array();
        export const installJaDict = async () => {};
        export const removeJaDict = async () => {};
        export const onJaDictProgress = async () => () => {};
      `);
      stub(/components\/ui$/, 'ui', `
        export const Menu = (p) => ({ type: 'Menu', props: p });
        export const Btn = (p) => ({ type: 'Btn', props: p });
        export const Seg = (p) => ({ type: 'Seg', props: p });
      `);
      stub(/hooks\/usePhraseDrag$/, 'drag', `
        export const usePhraseDrag = (onPhrase) => {
          globalThis.__rpDragCb = onPhrase;
          return { bind: (i) => ({ 'data-phrase': 'p', 'data-phrase-i': i }), inSel: () => false };
        };
      `);
      stub(/utils\/storyStudio$/, 'story', `export const saveWordGuarded = (arg) => globalThis.__rpSaveImpl(arg);`);
      stub(/utils\/review$/, 'review', `
        export const getAllCards = async () => globalThis.__rpCards;
        export const wordCardId = (v, s, w) => v + '|' + s.toFixed(2) + '|' + w.toLowerCase();
      `);
      stub(/utils\/vocabBrain$/, 'vocab', `
        export const ensureVocabLoaded = async () => {};
        export const getVocabMarkKindAutoSync = () => null;
        export const useVocabVersion = () => 0;
        export const inferVideoLang = () => 'es';
      `);
      stub(/hooks\/useClip$/, 'clip', `export const useClip = () => ({ play: () => {}, stop: () => {}, video: () => null, ref: { current: null } });`);
    },
  }],
});

const M = await import(out);

function walk(node, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, acc);
    return acc;
  }
  acc.push(node);
  if (node.props && 'children' in node.props) walk(node.props.children, acc);
  return acc;
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
}

// 1. findPhraseMarkAt & splitPhraseWords
{
  const sub = { id: 5, startTime: 60, endTime: 63, text: 'empezó a caer un diluvio descomunal, me quedé empapado.' };
  const place1 = { line: 0, start: 60, text: 'me quedé empapado', at: 37, base: 'quedarse empapado', meaning: '淋得浑身湿透', note: '', sub };
  const place2 = { line: 0, start: 60, text: 'quedé empapado', at: 40, base: 'quedar empapado', meaning: '湿透', note: '', sub };
  const marks = [
    { from: 37, to: 54, hot: false, place: place1 },
    { from: 40, to: 54, hot: true, place: place2 },
  ];
  assert.equal(M.findPhraseMarkAt(marks, 0, 6), null, 'word outside phrase returns null');
  assert.equal(M.findPhraseMarkAt(marks, 37, 39)?.place, place1, 'first word hits non-overlapping mark');
  assert.equal(M.findPhraseMarkAt(marks, 40, 45)?.place, place2, 'overlap prefers hot mark');
  assert.equal(M.findPhraseMarkAt([{ from: 0, to: 5, hot: false }], 0, 5), null, 'mark without place returns null');

  assert.deepEqual(M.splitPhraseWords('me quedé empapado'), ['me', 'quedé', 'empapado']);
  assert.deepEqual(M.splitPhraseWords('picked it up'), ['picked', 'it', 'up']);
  assert.deepEqual(M.splitPhraseWords('Day by day!'), ['Day', 'by']);
  assert.deepEqual(M.splitPhraseWords("don't give up"), ["don't", 'give', 'up']);
  assert.deepEqual(M.splitPhraseWords('... , !'), []);
}

// 3. computePopoverPos: below default, flips above near bottom, clamps right/left edges
{
  const normal = M.computePopoverPos({ left: 300, right: 420, top: 200, bottom: 230 }, 332, 190, 1280, 800);
  assert.equal(normal.flipped, false);
  assert.equal(normal.left, 300);
  assert.equal(normal.top, 240);

  const nearBottom = M.computePopoverPos({ left: 300, right: 420, top: 680, bottom: 710 }, 332, 200, 1280, 800);
  assert.equal(nearBottom.flipped, true, 'flips above when overflowing bottom');
  assert.equal(nearBottom.top, 470);

  const nearRight = M.computePopoverPos({ left: 1120, right: 1240, top: 200, bottom: 230 }, 332, 190, 1280, 800);
  assert.equal(nearRight.left, 1280 - 332 - 12, 'clamped inside right viewport edge');

  const nearLeft = M.computePopoverPos({ left: 2, right: 80, top: 200, bottom: 230 }, 332, 190, 1280, 800);
  assert.equal(nearLeft.left, 12, 'clamped inside left viewport edge');

  const tinyViewport = M.computePopoverPos({ left: 100, right: 180, top: 100, bottom: 130 }, 332, 240, 1280, 260);
  assert.ok(tinyViewport.top >= 12, 'never overflows above top margin');

  // Neither card ever covers the clicked row: top / middle / bottom of the window, short and tall cards
  const apart = (row, top, h, what) => assert.ok(top >= row.bottom + 4 || top + h <= row.top - 4,
    `${what}: card ${Math.round(top)}-${Math.round(top + h)} covers the row ${row.top}-${row.bottom}`);
  for (const y of [70, 120, 400, 700, 750]) {
    const row = { left: 400, right: 470, top: y, bottom: y + 36, width: 70 };
    for (const h of [190, 250, 420, 700]) {
      const p = M.computePopoverPos(row, 332, h, 1280, 800);
      const shown = Math.min(h, p.maxHeight ?? h);
      apart(row, p.top, shown, `phrase card h=${h} at y=${y}`);
      assert.ok(p.top >= 12 && p.top + shown <= 788, `phrase card h=${h} at y=${y} stays in the window`);
      const d = M.placeBeside(row, 1280, 800);
      const dTop = d.top ?? 800 - d.bottom - Math.min(h, d.maxHeight);
      apart(row, dTop, Math.min(h, d.maxHeight), `word card h=${h} at y=${y}`);
    }
  }
  const tall = M.computePopoverPos({ left: 300, right: 420, top: 300, bottom: 330 }, 332, 500, 1280, 800);
  assert.equal(tall.top, 340, 'too tall for both sides: the roomier side (below), not slid over the phrase');
  assert.equal(tall.maxHeight, 800 - 12 - 340, 'and capped to scroll inside');
}

// 4. ReaderLine: Scheme A (no timestamp, floating capsule, saved indicators, phrase click vs word click vs drag) & ListenPage (timestamp preserved)
{
  const sub = { id: 5, startTime: 60, endTime: 63, text: 'que por cierto, tifones' };
  const place = { line: 0, start: 60, text: 'por cierto', at: 4, base: 'por cierto', meaning: '顺便说一句', note: '高频口语', sub };
  const marks = [{ from: 4, to: 14, hot: false, place }];
  const wordClicks = [];
  const phraseClicks = [];

  M.__reset();
  const readerTree = M.__render(() => M.ReaderLine({
    line: sub, ja: false, jaVersion: 0, kana: false, looked: new Set(['tifones']), markLooked: false,
    playing: false, saved: true, hasTrans: true, canTranslate: true, transOpen: false, transText: '顺便说一句，台风', transPending: false,
    onWord: (w, l) => wordClicks.push({ w, id: l.id }),
    onPhrase: (p, rect) => phraseClicks.push({ base: p.base, rect }),
    onListen: () => {}, onView: () => {}, onTrans: () => {}, onSave: () => {},
    marks, onAskTutor: () => {}, onSimplify: () => {}, onEditLine: () => {},
  }));
  const readerDragCb = globalThis.__rpDragCb;
  const rNodes = walk(readerTree);
  assert.equal(readerTree.type, 'span', 'Reader line is an inline span inside its paragraph');
  assert.equal(readerTree.props['data-line'], 5, 'Reader span keeps data-line for locating / highlight / resume');
  assert.ok(!textOf(readerTree).includes('01:00'), 'Reader mode hides timestamp');
  assert.ok(!rNodes.some(n => n.props?.['data-line-capsule']), 'Reader line has no hover toolbar (actions moved to the definition card)');
  assert.ok(!rNodes.some(n => n.props?.['data-saved-bar']), 'No left bar for a saved line');
  assert.ok(rNodes.some(n => n.props?.['data-saved-star']), 'Saved line ends in a small star');
  assert.ok(!String(readerTree.props.className).includes('bg-accent-soft'), 'Not playing: no tint');
  assert.ok(!rNodes.some(n => String(n.props?.className ?? '').includes('border-dotted')), '「标出查过的词」off: looked-up word not underlined');

  // Word buttons inside phrase mark fire onPhrase; outside fire onWord; space inside phrase fires onPhrase
  const buttons = rNodes.filter(n => n.type === 'button' && n.props?.['data-phrase'] === 'p');
  const fakeEvent = () => ({
    stopPropagation: () => {},
    currentTarget: { blur: () => {}, closest: () => null, getBoundingClientRect: () => ({ left: 100, right: 160, top: 200, bottom: 230 }) },
  });
  const queBtn = buttons.find(b => textOf(b) === 'que');
  const porBtn = buttons.find(b => textOf(b) === 'por');
  const tifonesBtn = buttons.find(b => textOf(b) === 'tifones');
  assert.ok(queBtn && porBtn && tifonesBtn);

  porBtn.props.onClick(fakeEvent());
  assert.equal(phraseClicks.length, 1, 'Clicking word inside phrase mark opens PhrasePopover');
  assert.equal(phraseClicks[0].base, 'por cierto');
  assert.equal(wordClicks.length, 0, 'Clicking phrase mark does NOT trigger single-word DefinitionPanel');

  tifonesBtn.props.onClick(fakeEvent());
  assert.equal(wordClicks.length, 1, 'Clicking normal word outside phrase triggers onWord');
  assert.equal(wordClicks[0].w, 'tifones');

  // Space inside phrase mark is also clickable
  const phraseSpace = rNodes.find(n => n.type === 'span' && n.props?.['data-phrase-mark'] === '4:14');
  assert.ok(phraseSpace, 'Space inside underlined phrase carries data-phrase-mark');
  phraseSpace.props.onClick(fakeEvent());
  assert.equal(phraseClicks.length, 2, 'Clicking underlined space inside phrase opens PhrasePopover');

  // Multi-word drag triggers onWord with dragged span and suppresses stray click onPhrase
  assert.equal(typeof readerDragCb, 'function');
  readerDragCb(0, 2); // "que por"
  assert.equal(wordClicks.length, 2, 'Multi-word drag fires onWord');
  assert.equal(wordClicks[1].w, 'que por');
  porBtn.props.onClick(fakeEvent());
  assert.equal(phraseClicks.length, 2, 'Stray click immediately after drag does NOT open PhrasePopover');
  await new Promise(r => setTimeout(r, 5));

  // Playing line: only its own span is tinted; 「标出查过的词」on: the looked-up word gets the dotted underline
  M.__reset();
  const playingTree = M.__render(() => M.ReaderLine({
    line: sub, ja: false, jaVersion: 0, kana: false, looked: new Set(['tifones']), markLooked: true,
    playing: true, saved: false, hasTrans: false, canTranslate: false, transOpen: false, transText: null, transPending: false,
    onWord: () => {}, onListen: () => {}, onTrans: () => {}, onSave: () => {},
  }));
  assert.ok(String(playingTree.props.className).includes('bg-accent-soft'), 'Playing sentence span is tinted');
  const dotted = walk(playingTree).filter(n => String(n.props?.className ?? '').includes('border-dotted'));
  assert.deepEqual(dotted.map(textOf), ['tifones'], 'Looked-up word underlined when the switch is on');

  // ListenPage (with onPick): preserves clickable timestamp button & grid layout, no floating capsule
  const picked = [];
  M.__reset();
  const listenTree = M.__render(() => M.ReaderLine({
    line: sub, ja: false, jaVersion: 0, kana: false, looked: new Set(),
    playing: false, saved: false, hasTrans: false, canTranslate: false, transOpen: false, transText: null, transPending: false,
    onWord: () => {}, onListen: () => {}, onTrans: () => {}, onSave: () => {},
    onPick: l => picked.push(l.id),
  }));
  const lNodes = walk(listenTree);
  assert.ok(String(listenTree.props.className).includes('grid-cols-[52px_minmax(0,1fr)_162px]'), 'ListenPage keeps original grid layout');
  assert.ok(!lNodes.some(n => n.props?.['data-line-capsule']), 'ListenPage does not render Scheme A floating capsule');
  const timeBtn = lNodes.find(n => n.type === 'button' && textOf(n) === '01:00');
  assert.ok(timeBtn, 'ListenPage preserves clickable timestamp button');
  timeBtn.props.onClick(fakeEvent());
  assert.deepEqual(picked, [5], 'Clicking timestamp button in ListenPage triggers onPick');
  M.__reset();
  const listenLooked = M.__render(() => M.ReaderLine({
    line: sub, ja: false, jaVersion: 0, kana: false, looked: new Set(['tifones']),
    playing: false, saved: true, hasTrans: false, canTranslate: false, transOpen: false, transText: null, transPending: false,
    onWord: () => {}, onListen: () => {}, onTrans: () => {}, onSave: () => {}, onPick: () => {},
  }));
  assert.ok(walk(listenLooked).some(n => String(n.props?.className ?? '').includes('border-dotted')), 'ListenPage still underlines looked-up words');
  assert.ok(!walk(listenLooked).some(n => n.props?.['data-saved-star']), 'ListenPage keeps its own star button, no inline star');
  assert.ok(!walk(listenLooked).some(n => n.props?.className === 'whitespace-nowrap'), 'ListenPage word wrapping untouched');

  // Reader: a word and the punctuation touching it are glued (no orphan "." / "¿" on a new row); spaces and CJK split runs
  assert.deepEqual(M.glueRuns(['¿', 'Qué', ' ', 'pasa', '?']), [[0, 2], [2, 3], [3, 5]]);
  assert.deepEqual(M.glueRuns(['redes', ' ', 'artificiales', '.']), [[0, 1], [1, 2], [2, 4]]);
  assert.deepEqual(M.glueRuns(['今日', 'は', 'いい', '天気', '。']), [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]], 'Japanese never glued (would stop wrapping)');
}

// 4b. Reader prefs: new switches default off, stored values still read (no migration)
{
  store.clear();
  let p = M.getWatchPrefs();
  assert.equal(p.lookedMarks, false, 'lookedMarks defaults off');
  assert.equal(p.readerPhraseMarks, false, 'desktop reader phrase underline defaults off');
  assert.equal(p.phraseMarks, true, 'the phone reader keeps its own default (on)');
  assert.equal(p.readerFont, 'm');
  assert.equal(p.readerWidth, 'm', 'column width defaults to medium');
  store.set('linguaclip_watch_prefs', JSON.stringify({ phraseMarks: true, kana: false, autoClip: true, readerSize: 'l' }));
  p = M.getWatchPrefs();
  assert.equal(p.phraseMarks, true, 'the phone switch is read as stored');
  assert.equal(p.readerPhraseMarks, false, 'an old user who stored phraseMarks=true still gets no phrase underline in the desktop reader');
  assert.equal(p.kana, false); assert.equal(p.autoClip, true); assert.equal(p.readerSize, 'l');
  assert.equal(p.readerFont, 'm', 'legacy readerSize (video size) is not reused as the text size');
  store.set('linguaclip_watch_prefs', JSON.stringify({ lookedMarks: true, readerFont: 'l' }));
  p = M.getWatchPrefs();
  assert.equal(p.lookedMarks, true); assert.equal(p.readerFont, 'l');
  assert.equal(p.readerWidth, 'm', 'old storage without readerWidth reads as medium');
  store.set('linguaclip_watch_prefs', JSON.stringify({ readerWidth: 'n' }));
  assert.equal(M.getWatchPrefs().readerWidth, 'n'); store.set('linguaclip_watch_prefs', JSON.stringify({ readerWidth: 'w' }));
  assert.equal(M.getWatchPrefs().readerWidth, 'w'); store.set('linguaclip_watch_prefs', JSON.stringify({ readerWidth: 'x' }));
  assert.equal(M.getWatchPrefs().readerWidth, 'm', 'junk falls back to medium');
  store.clear();
}

// 5. usePhrases: shared kept sync, no duplicate writes, and stale async write guard across video switch
{
  store.clear();
  store.set('linguaclip_ai_config', JSON.stringify({ autoPhrases: true }));
  store.set('linguaclip_watch_prefs', JSON.stringify({ readerPhraseMarks: true }));
  globalThis.__rpCache.clear();
  globalThis.__rpCards = [];
  globalThis.__rpSaveCalls = [];

  const mkRec = (id, srt) => ({
    id, displayName: id, videoFileName: `${id}.mp4`, videoPath: `/tmp/${id}.mp4`,
    subtitleFileName: `${id}.srt`, subtitleText: srt, currentSubtitleIndex: 0,
    currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
  });
  const srt1 = '1\n00:00:01,000 --> 00:00:03,000\nme quedé empapado.';
  const lines1 = [{ id: 1, startTime: 1, endTime: 3, text: 'me quedé empapado.' }];
  const srt2 = '1\n00:00:01,000 --> 00:00:03,000\npor cierto, hola.';
  const lines2 = [{ id: 1, startTime: 1, endTime: 3, text: 'por cierto, hola.' }];

  globalThis.__rpCache.set('v1.phrases', JSON.stringify({
    v: 1, srt: M.hashSrt(lines1[0].text), lang: 'zh',
    items: [{ line: 0, start: 1, text: 'me quedé empapado', at: 0, base: 'quedarse empapado', meaning: '淋透', note: '' }],
  }));
  globalThis.__rpCache.set('v2.phrases', JSON.stringify({
    v: 1, srt: M.hashSrt(lines2[0].text), lang: 'zh',
    items: [{ line: 0, start: 1, text: 'por cierto', at: 0, base: 'por cierto', meaning: '顺便说', note: '' }],
  }));

  const rec1 = mkRec('v1', srt1);
  const rec2 = mkRec('v2', srt2);

  // An old user with the phone's phraseMarks:true stored: the desktop reader still draws no phrase underlines.
  store.set('linguaclip_watch_prefs', JSON.stringify({ phraseMarks: true }));
  M.__reset();
  M.__render(() => M.usePhrases(rec1, lines1));
  await new Promise(r => setTimeout(r, 20));
  const oldUser = M.__render(() => M.usePhrases(rec1, lines1));
  assert.equal(oldUser.marksOn, false, 'old phraseMarks:true does not turn on desktop reader underlines');
  assert.equal(oldUser.marks.size, 0, 'no underlined phrase marks by default');
  store.set('linguaclip_watch_prefs', JSON.stringify({ readerPhraseMarks: true }));

  M.__reset();
  M.__render(() => M.usePhrases(rec1, lines1));
  await new Promise(r => setTimeout(r, 20));
  let ph = M.__render(() => M.usePhrases(rec1, lines1));
  assert.ok(Array.isArray(ph.state) && ph.state.length === 1);
  const place1 = ph.state[0].places[0];
  assert.equal(ph.marks.get(1)?.[0]?.place, place1, 'marks carry PhrasePlace when marksOn=true');
  assert.equal(ph.isKept(place1), false);

  // Keep once -> updates shared kept state; second click is ignored (no duplicate write)
  let releaseSave;
  globalThis.__rpSaveImpl = (arg) => {
    globalThis.__rpSaveCalls.push(arg);
    return new Promise(r => { releaseSave = () => r('saved'); });
  };
  ph.keepPlace(place1);
  ph = M.__render(() => M.usePhrases(rec1, lines1));
  assert.equal(ph.isBusy(place1), true);
  ph.keepPlace(place1); // duplicate click while in flight
  assert.equal(globalThis.__rpSaveCalls.length, 1, 'In-flight duplicate keep is blocked');
  releaseSave();
  await new Promise(r => setTimeout(r, 15));
  ph = M.__render(() => M.usePhrases(rec1, lines1));
  assert.equal(ph.isKept(place1), true, 'Shared kept state flips to true for both popover and sidebar');
  assert.equal(ph.marks.get(1)?.[0]?.kept, true, 'Mark reflects kept=true');
  // A phrase already kept as a word card is no resident mark either: with the switch off, nothing is drawn
  ph.setMarks(false);
  ph = M.__render(() => M.usePhrases(rec1, lines1));
  assert.equal(ph.marksOn, false);
  assert.equal(ph.marks.size, 0, 'switch off: a kept phrase gets no underline');
  ph.setMarks(true);
  ph = M.__render(() => M.usePhrases(rec1, lines1));
  ph.keepPlace(place1); // second click after kept
  assert.equal(globalThis.__rpSaveCalls.length, 1, 'Already-kept phrase refuses duplicate write');

  // Stale async save guard: start save on v1 (new phrase), switch to v2 before it finishes -> must NOT pollute v2
  let releaseStale;
  globalThis.__rpSaveCalls = [];
  globalThis.__rpSaveImpl = (arg) => {
    globalThis.__rpSaveCalls.push(arg);
    return new Promise(r => { releaseStale = () => r('already_exists'); });
  };
  globalThis.__rpCards = [];
  M.__reset();
  M.__render(() => M.usePhrases(rec1, lines1));
  await new Promise(r => setTimeout(r, 20));
  ph = M.__render(() => M.usePhrases(rec1, lines1));
  const v1Place = ph.state[0].places[0];
  ph.keepPlace(v1Place);
  // Switch to v2 while v1's save is still in flight
  M.__render(() => M.usePhrases(rec2, lines2));
  await new Promise(r => setTimeout(r, 20));
  ph = M.__render(() => M.usePhrases(rec2, lines2));
  const v2Place = ph.state[0].places[0];
  // Now v1's old save finishes late
  releaseStale();
  await new Promise(r => setTimeout(r, 15));
  ph = M.__render(() => M.usePhrases(rec2, lines2));
  assert.equal(ph.isKept(v2Place), false, 'Late resolution from v1 does not touch v2 kept state');
  assert.equal(ph.feedbackOf(v2Place), null, 'Late feedback from v1 does not leak onto v2');
  // Attempting to keep stale v1Place while viewing v2 is rejected
  const beforeCalls = globalThis.__rpSaveCalls.length;
  ph.keepPlace(v1Place);
  assert.equal(globalThis.__rpSaveCalls.length, beforeCalls, 'Refuses to save stale phrase from another episode');
}

// 6. usePhrasePopover lifecycle: toggle, section switch, marksOn off, dismissed by DefinitionPanel
{
  const sub = { id: 1, startTime: 1, endTime: 3, text: 'por cierto' };
  const place = { line: 0, start: 1, text: 'por cierto', at: 0, base: 'por cierto', meaning: '顺便说', note: '', sub };
  const group = { base: 'por cierto', places: [place] };
  let active = null;
  let closeDefCalls = 0;
  const baseOpts = {
    recordId: 'v1',
    liveSubText: 'srt-1',
    activeSec: 0,
    by: 'section',
    marksOn: true,
    setActive: p => { active = p; },
    clearFeedback: () => {},
    groupOf: p => (p === place ? { group, nth: 0, total: 1 } : null),
    scroller: { current: null },
    closeDef: () => { closeDefCalls++; },
    showLine: () => {},
    dismissed: false,
  };

  M.__reset();
  let pop = M.__render(() => M.usePhrasePopover(baseOpts));
  assert.equal(pop.popover, null);

  // Open popover
  pop.onPhrase(place, { left: 100, right: 200, top: 150, bottom: 180 });
  pop = M.__render(() => M.usePhrasePopover(baseOpts));
  assert.equal(pop.popover?.place, place);
  assert.equal(active, place);
  assert.equal(closeDefCalls, 1, 'Opening phrase popover closes any open single-word DefinitionPanel');

  // Clicking same phrase again toggles closed
  pop.onPhrase(place, { left: 100, right: 200, top: 150, bottom: 180 });
  pop = M.__render(() => M.usePhrasePopover(baseOpts));
  assert.equal(pop.popover, null);
  assert.equal(active, null);

  // Re-open then switch section -> auto closes
  pop.onPhrase(place, { left: 100, right: 200, top: 150, bottom: 180 });
  pop = M.__render(() => M.usePhrasePopover(baseOpts));
  assert.ok(pop.popover);
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, activeSec: 1 }));
  assert.equal(pop.popover, null, 'Switching section closes phrase popover');

  // Re-open then turn off marksOn -> auto closes & clears active
  pop.onPhrase(place, { left: 100, right: 200, top: 150, bottom: 180 });
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, activeSec: 1 }));
  assert.ok(pop.popover);
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, activeSec: 1, marksOn: false }));
  assert.equal(pop.popover, null, 'Turning off marksOn closes phrase popover');
  assert.equal(active, null, 'Turning off marksOn clears active phrase');

  // Re-open then dismissed=true (e.g. DefinitionPanel/summary opened) -> auto closes
  pop.onPhrase(place, { left: 100, right: 200, top: 150, bottom: 180 });
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, activeSec: 1, marksOn: true }));
  assert.ok(pop.popover);
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, activeSec: 1, marksOn: true, dismissed: true }));
  assert.equal(pop.popover, null, 'Opening DefinitionPanel or modal dismisses phrase popover');
}

// 7. PhrasePopover rendering: base, meaning, note, keep button, next occurrence button, split-word chips
{
  const sub = { id: 5, startTime: 60, endTime: 63, text: 'me quedé empapado.' };
  const place = {
    line: 0, start: 60, text: 'me quedé empapado', at: 0,
    base: 'quedarse empapado', meaning: '淋得浑身湿透', note: '强调突然进入某种状态', sub,
  };
  let keptClicks = 0, nextClicks = 0, closeClicks = 0;
  const splitClicks = [];
  M.__reset();
  const tree = M.__render(() => M.PhrasePopover({
    place,
    anchor: { left: 260, right: 420, top: 300, bottom: 332 },
    nth: 0,
    total: 2,
    kept: false,
    canKeep: true,
    busy: false,
    cardsUnreadable: false,
    failed: false,
    alreadyHint: false,
    onKeep: () => { keptClicks++; },
    onNext: () => { nextClicks++; },
    onSplitWord: (w, l) => splitClicks.push({ w, id: l.id }),
    onClose: () => { closeClicks++; },
  }));
  const nodes = walk(tree);
  const fullText = textOf(tree);
  assert.ok(fullText.includes('quedarse empapado'), 'Shows phrase base form');
  assert.ok(fullText.includes('淋得浑身湿透'), 'Shows contextual meaning');
  assert.ok(fullText.includes('强调突然进入某种状态'), 'Shows usage note');
  const btns = nodes.filter(n => n.type === 'button');
  const fakeClick = { detail: 0, currentTarget: { blur: () => {} } };
  const splitBtn = btns.find(b => textOf(b) === 'empapado');
  assert.ok(splitBtn, 'Renders split-word chip for empapado');
  splitBtn.props.onClick(fakeClick);
  assert.deepEqual(splitClicks, [{ w: 'empapado', id: 5 }], 'Clicking split-word chip routes to single-word lookup');
  const occBtn = btns.find(b => textOf(b).includes('1/2'));
  assert.ok(occBtn, 'Renders multi-occurrence jump button');
  occBtn.props.onClick(fakeClick);
  assert.equal(nextClicks, 1, 'Clicking occurrence button jumps to next place');
  const keepBtn = btns.find(b => String(b.props?.['aria-label'] ?? '').includes('me quedé empapado'));
  assert.ok(keepBtn, 'Renders add-to-card button');
  keepBtn.props.onClick(fakeClick);
  assert.equal(keptClicks, 1, 'Clicking add-to-card triggers onKeep');
  const closeBtn = btns.find(b => b.props?.['aria-label'] && b !== keepBtn);
  assert.ok(closeBtn, 'Renders close button');
  closeBtn.props.onClick(fakeClick);
  assert.equal(closeClicks, 1);
}

// Same base form, different meaning in context: two groups (pick up = collect someone / learn), never merged.
{
  const lines = [{ id: 1, startTime: 0, endTime: 1, text: 'I will pick up Ana.' }, { id: 2, startTime: 2, endTime: 3, text: 'Kids pick up words fast.' }, { id: 3, startTime: 4, endTime: 5, text: 'Pick up Ana at six.' }];
  const srt = lines.map((l, i) => `${i + 1}\n00:00:0${l.startTime},000 --> 00:00:0${l.endTime},000\n${l.text}`).join('\n\n');
  const P = (line, at, meaning) => ({ line, start: lines[line].startTime, text: line === 2 ? 'Pick up' : 'pick up', at, base: 'pick up', meaning, note: '' });
  const groups = M.phraseGroups([P(0, 7, '接人'), P(1, 5, '学会'), P(2, 0, '接人')], lines, srt);
  assert.equal(groups.length, 2, 'same form, different meaning: separate groups');
  assert.deepEqual(groups.map(g => g.places.length), [2, 1], 'same meaning: one group with both places');
}

// Meanings written in another interface language: none shown, an offer to redo instead; no card from them.
{
  const place = { line: 0, start: 1, text: 'pick up', at: 0, base: 'pick up', meaning: '接人', note: '开车去接', sub: { id: 1, startTime: 1, endTime: 2, text: 'pick up Ana' } };
  let relang = 0;
  const tree = M.__render(() => M.PhrasePopover({ place, anchor: { left: 10, right: 60, top: 100, bottom: 120 }, nth: 0, total: 1, kept: false, canKeep: false, busy: false,
    cardsUnreadable: false, failed: false, alreadyHint: false, onKeep: () => {}, onSplitWord: () => {}, onClose: () => {}, foreign: true, onRelang: () => { relang++; } }));
  const text = textOf(tree);
  assert.ok(!text.includes('接人') && !text.includes('开车去接'), 'foreign: meaning and note not shown');
  const btns = walk(tree).filter(n => n.type === 'button');
  const redo = btns.find(b => b.props.onClick && !b.props['aria-label'] && !b.props.disabled && textOf(b).length > 0 && !textOf(b).includes('pick'));
  assert.ok(redo, 'foreign: a redo button');
  redo.props.onClick({ detail: 0, currentTarget: { blur: () => {} } });
  assert.equal(relang, 1);
  const keep = btns.find(b => String(b.props['aria-label'] ?? '').includes('pick up'));
  assert.equal(keep.props.disabled, true, 'foreign: the + is greyed out');
}

// Watch line hint: drawn and clickable on a shown line; on a hidden / blurred one, nothing (no mark, no hover text).
{
  const place = { line: 0, start: 1, text: 'picked it up', at: 2, base: 'pick up', meaning: '买', note: '', sub: { id: 1, startTime: 1, endTime: 2, text: 'I picked it up today.' } };
  const opened = [];
  const base = { videoId: 'w1', ja: false, text: place.sub.text, revealed: false, onReveal: () => {}, onWord: w => opened.push(['word', w]),
    mark: { from: 2, to: 14, hot: false, place }, onPhrase: (p, a) => opened.push(['phrase', p.base, typeof a.left]) };
  M.__reset();
  const shown = M.__render(() => M.WatchLine({ ...base, subs: 'show' }));
  const marked = walk(shown).filter(n => n.props?.['data-phrase-mark']);
  assert.ok(marked.length >= 3, 'shown: the phrase stretch is marked (words and the spaces between)');
  assert.equal(textOf(shown).replace(/\s+/g, ' ').trim(), 'I picked it up today.', 'the text is unchanged');
  const pickedBtn = walk(shown).find(n => n.type === 'button' && textOf(n) === 'picked');
  const fake = { stopPropagation: () => {}, currentTarget: { closest: () => null, blur: () => {}, getBoundingClientRect: () => ({ left: 1, right: 2, top: 3, bottom: 4 }) } };
  pickedBtn.props.onClick(fake);
  assert.deepEqual(opened.at(-1), ['phrase', 'pick up', 'number'], 'a click on the underline opens the phrase card');
  const todayBtn = walk(shown).find(n => n.type === 'button' && textOf(n) === 'today');
  todayBtn.props.onClick({ currentTarget: { blur: () => {} } });
  assert.deepEqual(opened.at(-1), ['word', 'today'], 'other words still look up');
  for (const subs of ['hide', 'blur']) {
    M.__reset();
    const tree = M.__render(() => M.WatchLine({ ...base, subs }));
    const nodes = walk(tree);
    assert.equal(nodes.some(n => n.props?.['data-phrase-mark']), false, `${subs}: no mark`);
    assert.equal(nodes.some(n => String(n.props?.title ?? '').includes('pick up')), false, `${subs}: no hover text`);
  }
}

console.log('reader-phrases: all checks passed');
