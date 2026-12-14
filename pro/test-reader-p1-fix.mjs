// 读字幕方案 A 三条 P1 回归自检：部分下划线词块不截断普通查词、长字幕顶部「…」菜单按触发按钮可用空间展开、点「下一处」后失效 rAF 不重开浮卡。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: k => { store.delete(k); } };
globalThis.window = {
  innerWidth: 1280,
  innerHeight: 900,
  addEventListener: () => {},
  removeEventListener: () => {},
  getComputedStyle: el => el?.__style ?? { overflowY: 'visible' },
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (...a) => globalThis.clearTimeout(...a),
};
globalThis.document = { addEventListener: () => {}, removeEventListener: () => {} };

let rafQueue = [];
let rafSeq = 1;
globalThis.requestAnimationFrame = fn => { const id = rafSeq++; rafQueue.push({ id, fn }); return id; };
globalThis.cancelAnimationFrame = id => { rafQueue = rafQueue.filter(r => r.id !== id); };
const flushRafOnce = () => { const batch = rafQueue; rafQueue = []; for (const r of batch) r.fn(); };

const reactShimSrc = `
  let states = [], refs = [], memos = [], cbs = [], effects = [], si = 0, ri = 0, mi = 0, ci = 0, ei = 0;
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
  export const __reset = () => { for (const e of effects) e?.cleanup?.(); states = []; refs = []; memos = []; cbs = []; effects = []; si = ri = mi = ci = ei = 0; };
  export const __unmount = () => { for (const e of effects) e?.cleanup?.(); };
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
  export const useId = () => 'id-p1';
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

const out = join(tmpdir(), `reader-p1-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { default as ReaderLine } from './pro/ReaderLine.tsx';
      export { usePhrasePopover } from './pro/PhrasePopover.tsx';
      export { __reset, __render, __unmount } from 'react';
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
    name: 'stub-p1',
    setup(b) {
      const stub = (filter, name, contents) => {
        b.onResolve({ filter }, () => ({ path: name, namespace: 'stub' }));
        b.onLoad({ filter: new RegExp(`^${name}$`), namespace: 'stub' }, () => ({ loader: 'js', contents }));
      };
      stub(/^react$/, 'react', reactShimSrc);
      stub(/^react\/jsx-runtime$/, 'jsx-runtime', jsxRuntimeSrc);
      stub(/^lucide-react$/, 'lucide', `const I = () => null; export { I as Check, I as Plus, I as X, I as Clapperboard, I as MoreHorizontal, I as Star, I as Volume2 };`);
      stub(/components\/ui$/, 'ui', `export const Menu = (p) => ({ type: 'Menu', props: p });`);
      stub(/hooks\/usePhraseDrag$/, 'drag', `export const usePhraseDrag = () => ({ bind: (i) => ({ 'data-phrase': 'p', 'data-phrase-i': i }), inSel: () => false });`);
      stub(/utils\/vocabBrain$/, 'vocab', `export const ensureVocabLoaded = async () => {}; export const getVocabMarkKindAutoSync = () => null; export const useVocabVersion = () => 0;`);
    },
  }],
});

const M = await import(out);

function walk(node, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) { for (const x of node) walk(x, acc); return acc; }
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

const failures = [];
function runCase(name, fn) {
  try { fn(); console.log(`${name} ok`); }
  catch (err) { failures.push(`${name}: ${err?.message ?? err}`); console.error(`[FAIL ${name}]`, err?.message ?? err); }
}

// P1-1: Contiguous CJK word group with partial phrase mark ("我们打退堂鼓了", only "打退堂鼓" marked)
// Clicking unmarked "我们" (outer button) must call onWord; clicking marked span "打退堂鼓" must call onPhrase only.
runCase('P1-1 partial mark dispatch', () => {
  const sub = { id: 1, startTime: 1, endTime: 4, text: '我们打退堂鼓了' };
  const place = { line: 0, start: 1, text: '打退堂鼓', at: 2, base: '打退堂鼓', meaning: '临阵退缩', note: '', sub };
  const marks = [{ from: 2, to: 6, hot: false, place }];
  const wordClicks = [];
  const phraseClicks = [];

  M.__reset();
  const tree = M.__render(() => M.ReaderLine({
    line: sub, ja: false, jaVersion: 0, kana: false, looked: new Set(),
    playing: false, saved: false, hasTrans: false, canTranslate: false, transOpen: false, transText: null, transPending: false,
    onWord: (w, l) => wordClicks.push({ w, id: l.id }),
    onPhrase: (p, rect) => phraseClicks.push({ base: p.base, rect }),
    onListen: () => {}, onTrans: () => {}, onSave: () => {}, marks,
  }));
  const nodes = walk(tree);
  const wordBtn = nodes.find(n => n.type === 'button' && n.props?.['data-phrase'] === 'p');
  assert.ok(wordBtn, 'outer word button rendered with usePhraseDrag binding');
  assert.equal(wordBtn.props['data-phrase-mark'], undefined, 'partially marked word button must NOT bind data-phrase-mark to whole word');

  const fakeEvt = () => {
    let stopped = false;
    return {
      stopPropagation: () => { stopped = true; },
      get stopped() { return stopped; },
      currentTarget: { blur: () => {}, closest: () => null, getBoundingClientRect: () => ({ left: 50, right: 120, top: 200, bottom: 230 }) },
    };
  };

  // Clicking unmarked part ("我们") hits outer button -> triggers onWord, NOT onPhrase!
  wordBtn.props.onClick(fakeEvt());
  assert.equal(wordClicks.length, 1, 'clicking unmarked substring falls through to onWord');
  assert.equal(wordClicks[0].w, '我们打退堂鼓了');
  assert.equal(phraseClicks.length, 0, 'clicking unmarked substring must NOT trigger onPhrase');

  // Clicking marked substring span ("打退堂鼓") triggers onPhrase and stops propagation!
  const markedSpan = nodes.find(n => n.type === 'span' && textOf(n) === '打退堂鼓');
  assert.ok(markedSpan, 'marked substring rendered as span');
  assert.equal(markedSpan.props['data-phrase-mark'], '2:6', 'marked substring carries data-phrase-mark');
  assert.equal(typeof markedSpan.props.onClick, 'function', 'marked substring handles onClick directly');
  const e2 = fakeEvt();
  markedSpan.props.onClick(e2);
  assert.equal(e2.stopped, true, 'marked substring stops propagation so outer button onWord does not fire');
  assert.equal(phraseClicks.length, 1, 'clicking marked substring triggers onPhrase');
  assert.equal(phraseClicks[0].base, '打退堂鼓');
});

// P1-2 (listening page rows, the only ones with a `···` menu now): tall multi-line subtitle scrolled to top of scroll container:
// `···` trigger is at the top of the row (lots of space below, almost none above) -> menu MUST open downward (up=false), NOT upward!
runCase('P1-2 tall row top menu direction', () => {
  const sub = { id: 2, startTime: 5, endTime: 15, text: 'A very long subtitle wrapping across many lines.' };
  const scrollBox = {
    __style: { overflowY: 'auto' },
    parentElement: null,
    getBoundingClientRect: () => ({ top: 64, bottom: 900, left: 0, right: 900 }),
  };
  const fakeTrigger = {
    parentElement: scrollBox,
    blur: () => {},
    getBoundingClientRect: () => ({ top: 66, bottom: 94, left: 680, right: 708 }),
  };
  const fakeRow = {
    getBoundingClientRect: () => ({ top: 80, bottom: 820, left: 100, right: 720 }),
  };

  M.__reset();
  let tree = M.__render(() => M.ReaderLine({
    line: sub, ja: false, jaVersion: 0, kana: false, looked: new Set(),
    playing: true, saved: false, hasTrans: false, canTranslate: false, transOpen: false, transText: null, transPending: false,
    onWord: () => {}, onListen: () => {}, onTrans: () => {}, onSave: () => {},
    onAskTutor: () => {}, onSimplify: () => {}, onEditLine: () => {}, onPick: () => {},
  }));
  // Attach mock rowRef (tall row whose bottom=820 > 900-190=710)
  if (tree.props.ref) tree.props.ref.current = fakeRow;
  let menuNode = walk(tree).find(n => n.type?.name === 'Menu');
  assert.ok(menuNode, 'Menu rendered');
  const triggerBtn = menuNode.props.trigger(false, () => {});
  triggerBtn.props.onClick({ currentTarget: fakeTrigger });

  tree = M.__render(() => M.ReaderLine({
    line: sub, ja: false, jaVersion: 0, kana: false, looked: new Set(),
    playing: true, saved: false, hasTrans: false, canTranslate: false, transOpen: false, transText: null, transPending: false,
    onWord: () => {}, onListen: () => {}, onTrans: () => {}, onSave: () => {},
    onAskTutor: () => {}, onSimplify: () => {}, onEditLine: () => {}, onPick: () => {},
  }));
  menuNode = walk(tree).find(n => n.type?.name === 'Menu');
  assert.equal(menuNode.props.up, false, 'Tall row at top of scroll container must open Menu downward (not clipped at top)');

  // Trigger near bottom of scroll container (bottom=880 of 900, top=852) -> must flip upward (up=true)
  const bottomTrigger = {
    parentElement: scrollBox,
    blur: () => {},
    getBoundingClientRect: () => ({ top: 852, bottom: 880, left: 680, right: 708 }),
  };
  menuNode.props.trigger(false, () => {}).props.onClick({ currentTarget: bottomTrigger });
  tree = M.__render(() => M.ReaderLine({
    line: sub, ja: false, jaVersion: 0, kana: false, looked: new Set(),
    playing: true, saved: false, hasTrans: false, canTranslate: false, transOpen: false, transText: null, transPending: false,
    onWord: () => {}, onListen: () => {}, onTrans: () => {}, onSave: () => {},
    onAskTutor: () => {}, onSimplify: () => {}, onEditLine: () => {}, onPick: () => {},
  }));
  menuNode = walk(tree).find(n => n.type?.name === 'Menu');
  assert.equal(menuNode.props.up, true, 'Trigger near bottom of scroll container must flip Menu upward');
});

// P1-3: Clicking "next occurrence" then pressing Esc / closing / switching section / unmounting within 3 rAFs
// must NOT reopen the popover when stale rAFs flush!
runCase('P1-3 stale rAF after onNextPlace invalidated', () => {
  rafQueue = [];
  const sub1 = { id: 1, startTime: 1, endTime: 3, text: 'por cierto one' };
  const sub2 = { id: 2, startTime: 10, endTime: 13, text: 'por cierto two' };
  const p1 = { line: 0, start: 1, text: 'por cierto', at: 0, base: 'por cierto', meaning: '顺便', note: '', sub: sub1 };
  const p2 = { line: 1, start: 10, text: 'por cierto', at: 0, base: 'por cierto', meaning: '顺便', note: '', sub: sub2 };
  const group = { base: 'por cierto', places: [p1, p2] };
  const fakeScroller = {
    querySelectorAll: () => [{ getBoundingClientRect: () => ({ left: 100, right: 200, top: 300, bottom: 330, width: 100, height: 30 }) }],
  };
  const baseOpts = {
    recordId: 'v1', liveSubText: 'srt', activeSec: 0, by: 'all', marksOn: true,
    setActive: () => {}, clearFeedback: () => {},
    groupOf: p => ({ group, nth: group.places.indexOf(p), total: 2 }),
    scroller: { current: fakeScroller }, closeDef: () => {}, showLine: () => {}, dismissed: false,
  };

  // Case 3a: closePopover (Esc) after 1 frame cancels pending rAF
  M.__reset();
  let pop = M.__render(() => M.usePhrasePopover(baseOpts));
  pop.onPhrase(p1, { left: 10, right: 80, top: 20, bottom: 50 });
  pop = M.__render(() => M.usePhrasePopover(baseOpts));
  pop.onNextPlace(p2);
  flushRafOnce(); // frame 1 of 3
  pop.closePopover(); // user presses Esc before frame 3!
  pop = M.__render(() => M.usePhrasePopover(baseOpts));
  assert.equal(pop.popover, null, 'popover closed immediately on Esc');
  flushRafOnce(); // frame 2
  flushRafOnce(); // frame 3
  pop = M.__render(() => M.usePhrasePopover(baseOpts));
  assert.equal(pop.popover, null, 'stale rAF from onNextPlace must NOT reopen popover after Esc/close');

  // Case 3b: cross-section onNextPlace (activeSec changes during jump without manual clear) STILL succeeds
  rafQueue = [];
  M.__reset();
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, by: 'section', activeSec: 0 }));
  pop.onPhrase(p1, { left: 10, right: 80, top: 20, bottom: 50 });
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, by: 'section', activeSec: 0 }));
  pop.onNextPlace(p2);
  // Section flips to 1 as a result of showLine(p2.sub)
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, by: 'section', activeSec: 1 }));
  flushRafOnce(); flushRafOnce(); flushRafOnce();
  pop = M.__render(() => M.usePhrasePopover({ ...baseOpts, by: 'section', activeSec: 1 }));
  assert.equal(pop.popover?.place, p2, 'valid cross-section onNextPlace re-anchors popover to p2');

  // Case 3c: unmount before rAF finishes does not throw or re-open
  rafQueue = [];
  M.__reset();
  pop = M.__render(() => M.usePhrasePopover(baseOpts));
  pop.onNextPlace(p2);
  M.__unmount();
  flushRafOnce(); flushRafOnce(); flushRafOnce();
  pop = M.__render(() => M.usePhrasePopover(baseOpts));
  assert.equal(pop.popover, null, 'unmounted component ignores stale rAF');
});

if (failures.length > 0) {
  throw new Error(`reader-p1-fix failed (${failures.length}):\n` + failures.join('\n'));
}
console.log('reader-p1-fix: all checks passed');
