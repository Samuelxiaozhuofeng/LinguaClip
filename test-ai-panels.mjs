/**
 * AI 追问面板（电脑抽屉 AiTutorDrawer / 手机抽屉 AiTutorSheet）与开口说面板
 * （电脑弹窗 SpeakOutputModal / 手机抽屉 SpeakOutputSheet）的用户可见行为，两端各跑一遍：
 * - 追问：点快捷问题发问、流式逐字出现、最多 6 轮（只带最近 5 轮历史）、切句/关闭立即中止且迟到的字不显示、
 *   「记到这张卡」存进对应句子、自动生成字幕不让记卡；电脑 Esc 关 / 多行输入，手机返回键关 / 单行输入。
 * - 开口说：30 秒计时开始/暂停/重置、造句拿 AI 改法、存卡；电脑凭字幕找回那一集、找不到就不给存卡。
 * Run with: node test-ai-panels.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
};
// Fake window: capture keydown listeners & a manual timer queue (so the 30s countdown can be stepped).
let listeners = [];
let timers = [];
let timerSeq = 0;
globalThis.window = {
  addEventListener: (type, fn) => { listeners.push({ type, fn }); },
  removeEventListener: (type, fn) => { listeners = listeners.filter(l => !(l.type === type && l.fn === fn)); },
  setTimeout: (fn) => { const id = ++timerSeq; timers.push({ id, fn }); return id; },
  clearTimeout: (id) => { timers = timers.filter(x => x.id !== id); },
};
const fireKey = (key) => {
  const ev = { key, keyCode: 0, isComposing: false, preventDefault() {}, stopPropagation() {} };
  for (const l of listeners.filter(x => x.type === 'keydown')) l.fn(ev);
};
const runTimers = () => { const due = timers; timers = []; due.forEach(x => x.fn()); };

const P = {
  asks: [], notes: [], noteResult: true,
  speakCalls: [], saveCalls: [], allRecords: [],
};
globalThis.__PANELS__ = P;

const out = join(tmpdir(), `ai-panels-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { default as AiTutorDrawer } from './components/AiTutorDrawer.tsx';
      export { AiTutorSheet } from './mobile/AiTutorSheet.tsx';
      export { default as SpeakOutputModal } from './components/SpeakOutputModal.tsx';
      export { SpeakOutputSheet } from './mobile/SpeakOutputSheet.tsx';
      export { closeTopOnBack } from './mobile/backClose.ts';
      export { MAX_TUTOR_TURNS } from './utils/aiTutor.ts';
      export * as R from 'react';
      export { t } from './utils/i18n.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'tsx',
  },
  bundle: true,
  format: 'esm',
  jsx: 'automatic',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'ai-panels-harness',
    setup(b) {
      // Tiny single-component hook runtime: state persists across manual re-renders, effects run
      // after render when deps change (previous cleanup first), unmount runs all cleanups.
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({
        contents: `
          const Fragment = Symbol('Fragment');
          let slots = [], i = 0, queued = [];
          export function reset() { unmount(); slots = []; i = 0; queued = []; }
          export function begin() { i = 0; queued = []; }
          export function flush() {
            for (const { slot, fn } of queued) { slot.cleanup?.(); const c = fn(); slot.cleanup = typeof c === 'function' ? c : null; }
            queued = [];
          }
          export function unmount() { for (const s of slots) if (s && s.cleanup) { const c = s.cleanup; s.cleanup = null; c(); } }
          const slot = (init) => { const k = i++; if (!(k in slots)) slots[k] = init(); return slots[k]; };
          const same = (a, b) => a && b && a.length === b.length && a.every((d, j) => Object.is(d, b[j]));
          const useState = (init) => {
            const s = slot(() => ({ v: typeof init === 'function' ? init() : init }));
            if (!s.set) s.set = (v) => { s.v = typeof v === 'function' ? v(s.v) : v; };
            return [s.v, s.set];
          };
          const useRef = (init) => slot(() => ({ current: init }));
          const useEffect = (fn, deps) => {
            const s = slot(() => ({ deps: undefined, cleanup: null }));
            if (!s.ran || !deps || !same(deps, s.deps)) { s.ran = true; s.deps = deps; queued.push({ slot: s, fn }); }
          };
          const useMemo = (fn, deps) => {
            const s = slot(() => ({}));
            if (!s.has || !deps || !same(deps, s.deps)) { s.has = true; s.deps = deps; s.v = fn(); }
            return s.v;
          };
          const useCallback = (fn, deps) => useMemo(() => fn, deps);
          const useSyncExternalStore = (_sub, snap) => snap();
          const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
          export { Fragment, createElement, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
          export default { Fragment, createElement, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
        `,
      }));
      b.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'react-dom', namespace: 'rdom' }));
      b.onLoad({ filter: /.*/, namespace: 'rdom' }, () => ({ contents: 'export const createPortal = (n) => n;' }));
      b.onResolve({ filter: /^react\/jsx-(dev-)?runtime$/ }, () => ({ path: 'jsx', namespace: 'jsx-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'jsx-shim' }, () => ({
        contents: `export const Fragment = Symbol('Fragment');
          export const jsx = (type, props) => ({ type, props: props || {} }); export const jsxs = jsx; export const jsxDEV = jsx;`,
      }));
      b.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide', namespace: 'lucide-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'lucide-shim' }, () => ({
        contents: `const Icon = () => null;
          export const ArrowRight = Icon, BookmarkCheck = Icon, BookmarkPlus = Icon, Loader2 = Icon, MessageSquare = Icon,
            Pause = Icon, Play = Icon, RotateCcw = Icon, Volume2 = Icon, X = Icon, Send = Icon, Square = Icon, Trash2 = Icon;`,
      }));
      // AI / storage / audio boundaries → test doubles (whoever imports them).
      b.onResolve({ filter: /^\.\.\/utils\/aiTutor$/ }, () => ({ path: 'mock-tutor', namespace: 'mock' }));
      b.onResolve({ filter: /^\.\.\/utils\/reviewNotes$/ }, () => ({ path: 'mock-notes', namespace: 'mock' }));
      b.onResolve({ filter: /^\.\.\/utils\/speakOutput$/ }, () => ({ path: 'mock-speak', namespace: 'mock' }));
      b.onResolve({ filter: /^\.\.\/utils\/(keywordPrep|phrasePrep)$/ }, () => ({ path: 'mock-prep', namespace: 'mock' }));
      b.onResolve({ filter: /^\.\.\/utils\/speech$/ }, () => ({ path: 'mock-speech', namespace: 'mock' }));
      b.onResolve({ filter: /^\.\.\/utils\/videoStorage$/ }, () => ({ path: 'mock-vs', namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, a => ({
        resolveDir: process.cwd(),
        contents: {
          'mock-tutor': `export { MAX_TUTOR_TURNS, tutorQuickPrompts } from './utils/aiTutor.ts';
            export const canAskTutor = () => true;
            export const askTutorStream = (o) => new Promise((resolve, reject) => { globalThis.__PANELS__.asks.push({ opts: o, resolve, reject }); });`,
          'mock-notes': `export const saveTutorNote = async (o) => { globalThis.__PANELS__.notes.push(o); return globalThis.__PANELS__.noteResult; };`,
          'mock-speak': `export { estimateSpeakTokens, pickOutputPrompts } from './utils/speakOutput.ts';
            export const requestSpeakFeedback = (o) => new Promise((resolve, reject) => { globalThis.__PANELS__.speakCalls.push({ opts: o, resolve, reject }); });
            export const saveSpeakCard = async (o) => { globalThis.__PANELS__.saveCalls.push(o); return 'saved'; };`,
          'mock-prep': `export const readKeywords = async () => null; export const readPhrases = async () => null;`,
          'mock-speech': `export const loadClip = async () => ({}); export const playClip = () => {}; export const stopClip = () => {}; export const releaseClip = () => {};`,
          'mock-vs': `export const getAllVideoRecords = async () => globalThis.__PANELS__.allRecords;`,
        }[a.path],
      }));
      b.onResolve({ filter: /^@pro$/ }, () => ({ path: 'pro-stub', namespace: 'pro-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'pro-stub' }, () => ({ contents: 'export {};' }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        contents: `const no = () => Promise.resolve(null);
          export const fetch = no, open = no, save = no, readTextFile = no, exists = no, readFile = no, listen = async () => () => {},
            homeDir = no, join = no, getCurrentWebview = no, getCurrentWindow = no, openUrl = no, revealItemInDir = no,
            check = no, relaunch = no, getVersion = async () => '0', invoke = no, convertFileSrc = p => p;
          export class Channel { constructor(cb) { this.onmessage = cb; } }`,
      }));
    },
  }],
});

const M = await import(out);
const { t, R } = M;

const renderFlat = (node) => {
  if (node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(renderFlat);
  if (typeof node.type === 'function') return renderFlat(node.type(node.props));
  const ch = node.props?.children;
  return { ...node, props: { ...node.props, children: ch === undefined ? undefined : renderFlat(ch) } };
};
const findAll = (node, pred, acc = []) => {
  if (node == null || typeof node !== 'object') return acc;
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, acc)); return acc; }
  if (pred(node)) acc.push(node);
  findAll(node.props?.children, pred, acc);
  return acc;
};
const textOf = (node) => {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.props?.children);
  return '';
};
const tick = () => new Promise(r => setTimeout(r, 0));
const clickEv = { currentTarget: { blur() {} }, stopPropagation() {} };
const button = (tree, pred) => findAll(tree, n => n.type === 'button' && pred(n))[0];
const btnText = (tree, s) => button(tree, n => textOf(n).includes(s));
const btnLabel = (tree, s) => button(tree, n => n.props['aria-label'] === s);
const sendBtn = (tree) => btnLabel(tree, t('tutor.send')) ?? btnText(tree, t('tutor.send'));

ls.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o-mini' }));

const mkMount = (Comp) => {
  R.reset();
  let props;
  const draw = (p) => {
    if (p) props = p;
    R.begin();
    const tree = renderFlat(Comp(props));
    R.flush();
    return tree;
  };
  return draw;
};

// ---------------- AI 追问 ----------------
const line1 = { id: 11, startTime: 3, endTime: 6.5, text: 'Let us call it a day.' };
const line2 = { id: 12, startTime: 7, endTime: 9, text: 'See you tomorrow.' };
const baseTarget = (over = {}) => ({
  recordId: 'rec-1', videoName: 'ep1.mp4', videoPath: '/v/ep1.mp4', title: 'Ep 1', lang: 'en',
  line: line1, before: ['Hi.'], after: ['Bye.'], ...over,
});

async function tutorCase(name, Comp, kind) {
  const isDesk = kind === 'desktop';
  // 1) Empty state shows quick prompts; clicking one asks with sentence context; streamed text appears live.
  P.asks = []; P.notes = []; listeners = [];
  let closed = 0;
  const onClose = () => { closed++; };
  let draw = mkMount(Comp);
  let tree = draw({ target: baseTarget(), onClose });
  assert.ok(textOf(tree).includes(t('tutor.emptyHint')), `${name}: empty hint`);
  assert.ok(textOf(tree).includes(t('tutor.turns', { n: 0, max: M.MAX_TUTOR_TURNS })), `${name}: 0/6 turns`);
  const quick = findAll(tree, n => n.type === 'button' && n.props.className?.includes('text-left'));
  assert.ok(quick.length > 0, `${name}: quick prompts`);
  const quickText = textOf(quick[0]);
  quick[0].props.onClick(clickEv);
  assert.equal(P.asks.length, 1, `${name}: quick prompt asks`);
  const a1 = P.asks[0];
  assert.equal(a1.opts.question, quickText);
  assert.equal(a1.opts.context.lineText, line1.text);
  assert.equal(a1.opts.context.title, 'Ep 1');
  assert.deepEqual(a1.opts.history, []);
  tree = draw();
  assert.ok(btnText(tree, t('tutor.stop')), `${name}: stop button while streaming`);
  a1.opts.onDelta('Calling it ');
  tree = draw();
  assert.ok(textOf(tree).includes('Calling it '), `${name}: first delta visible`);
  a1.opts.onDelta('a day means stop.');
  tree = draw();
  assert.ok(textOf(tree).includes('Calling it a day means stop.'), `${name}: deltas accumulate`);
  assert.equal(btnText(tree, t('tutor.saveToCard')), undefined, `${name}: no save while streaming`);
  a1.resolve({ content: 'Calling it a day means stop working.' });
  await tick();
  tree = draw();
  assert.ok(textOf(tree).includes('Calling it a day means stop working.'), `${name}: final reply`);
  assert.ok(!btnText(tree, t('tutor.stop')), `${name}: stop gone after reply`);

  // 2) 记到这张卡
  await btnText(tree, t('tutor.saveToCard')).props.onClick(clickEv);
  await tick();
  assert.equal(P.notes.length, 1, `${name}: save note called`);
  assert.deepEqual(P.notes[0].ref, { videoId: 'rec-1', videoName: 'ep1.mp4', videoPath: '/v/ep1.mp4', text: line1.text, start: 3, end: 6.5 });
  assert.equal(P.notes[0].note, 'Calling it a day means stop working.');
  tree = draw();
  const savedBtn = btnText(tree, t('tutor.savedToCard'));
  assert.ok(savedBtn && savedBtn.props.disabled, `${name}: saved state shown & disabled`);

  // 3) Typing + Enter sends; Shift+Enter (desktop) does not.
  const field = () => findAll(draw(), n => n.type === (isDesk ? 'textarea' : 'input'))[0];
  assert.ok(field(), `${name}: ${isDesk ? 'multi-line textarea' : 'single-line input'}`);
  field().props.onChange({ target: { value: 'Q2' } });
  if (isDesk) {
    field().props.onKeyDown({ key: 'Enter', shiftKey: true, keyCode: 13, nativeEvent: {}, preventDefault() {} });
    assert.equal(P.asks.length, 1, `${name}: Shift+Enter does not send`);
  }
  field().props.onKeyDown({ key: 'Enter', shiftKey: false, keyCode: 13, nativeEvent: {}, preventDefault() {} });
  assert.equal(P.asks.length, 2, `${name}: Enter sends`);
  assert.equal(P.asks[1].opts.history.length, 2, `${name}: history carries the first pair`);
  P.asks[1].resolve({ content: 'A2' });
  await tick();

  // 4) Up to 6 turns: after many questions only the last 5 complete pairs are sent as history.
  for (let k = 3; k <= 8; k++) {
    field().props.onChange({ target: { value: `Q${k}` } });
    sendBtn(draw()).props.onClick(clickEv);
    const call = P.asks[P.asks.length - 1];
    assert.ok(call.opts.history.length <= (M.MAX_TUTOR_TURNS - 1) * 2, `${name}: history capped`);
    call.resolve({ content: `A${k}` });
    await tick();
  }
  const last = P.asks[P.asks.length - 1];
  assert.equal(last.opts.history.length, (M.MAX_TUTOR_TURNS - 1) * 2, `${name}: exactly 5 prior pairs`);
  assert.equal(last.opts.history[0].content, 'Q3', `${name}: oldest kept pair is Q3`);
  tree = draw();
  assert.ok(textOf(tree).includes(t('tutor.turns', { n: M.MAX_TUTOR_TURNS, max: M.MAX_TUTOR_TURNS })), `${name}: shows 6/6`);
  assert.ok(!textOf(tree).includes('Calling it a day means stop working.'), `${name}: oldest turn dropped from view`);

  // 5) Clear button only on desktop.
  if (isDesk) {
    btnLabel(tree, t('tutor.clear')).props.onClick(clickEv);
    tree = draw();
    assert.ok(textOf(tree).includes(t('tutor.emptyHint')), `${name}: clear empties chat`);
  } else {
    assert.equal(btnLabel(tree, t('tutor.clear')), undefined, `${name}: no clear button on phone`);
  }

  // 6) Switching line mid-stream aborts immediately; late deltas never show; chat resets.
  field().props.onChange({ target: { value: 'Mid' } });
  sendBtn(draw()).props.onClick(clickEv);
  const inflight = P.asks[P.asks.length - 1];
  inflight.opts.onDelta('PARTIAL');
  draw();
  tree = draw({ target: baseTarget({ line: line2 }), onClose });
  assert.equal(inflight.opts.signal.aborted, true, `${name}: line switch aborts stream`);
  inflight.opts.onDelta('LATE');
  inflight.reject(Object.assign(new Error('aborted'), { code: 'aborted' }));
  await tick();
  tree = draw();
  assert.ok(!textOf(tree).includes('LATE') && !textOf(tree).includes('PARTIAL'), `${name}: nothing from old line`);
  assert.ok(textOf(tree).includes(t('tutor.emptyHint')), `${name}: reset for new line`);
  assert.ok(textOf(tree).includes(line2.text), `${name}: shows new line`);

  // 7) Error reply shows a message and drops the empty bubble.
  field().props.onChange({ target: { value: 'Err' } });
  sendBtn(draw()).props.onClick(clickEv);
  P.asks[P.asks.length - 1].reject(new Error('HTTP 500 boom'));
  await tick();
  tree = draw();
  assert.ok(textOf(tree).includes('HTTP 500 boom'), `${name}: error shown`);

  // 8) Closing mid-stream (Esc on desktop / system back on phone) aborts and calls onClose.
  field().props.onChange({ target: { value: 'Close' } });
  sendBtn(draw()).props.onClick(clickEv);
  const beforeClose = P.asks[P.asks.length - 1];
  if (isDesk) fireKey('Escape');
  else assert.equal(M.closeTopOnBack(), true, `${name}: back key handled by sheet`);
  assert.equal(closed, 1, `${name}: closed via ${isDesk ? 'Esc' : 'back key'}`);
  assert.equal(beforeClose.opts.signal.aborted, true, `${name}: close aborts stream`);
  if (isDesk) assert.equal(M.closeTopOnBack(), false, `${name}: desktop does not use back key`);
  R.unmount();
  if (!isDesk) assert.equal(M.closeTopOnBack(), false, `${name}: back handler removed on unmount`);

  // 9) Auto-generated subtitles cannot save to card.
  P.asks = [];
  draw = mkMount(Comp);
  tree = draw({ target: baseTarget({ generated: true }), onClose });
  findAll(tree, n => n.type === 'button' && n.props.className?.includes('text-left'))[0].props.onClick(clickEv);
  P.asks[0].resolve({ content: 'Answer' });
  await tick();
  tree = draw();
  assert.ok(textOf(tree).includes(t('tutor.saveCardUnavailable')), `${name}: generated → unavailable hint`);
  assert.equal(btnText(tree, t('tutor.saveToCard')), undefined, `${name}: generated → no save button`);
  R.unmount();
  listeners = [];
}

await tutorCase('AiTutorDrawer', M.AiTutorDrawer, 'desktop');
await tutorCase('AiTutorSheet', M.AiTutorSheet, 'phone');

// ---------------- 开口说 ----------------
const srt = '1\n00:00:01,000 --> 00:00:04,000\nTake a rain check or call it a day.\n';
const rec = { id: 'rec-sp', displayName: 'Ep 1', videoFileName: 'ep1.mp4', subtitleText: srt, lang: 'en' };
const lines = [{ id: 1, startTime: 1, endTime: 4, text: 'Take a rain check or call it a day.' }];
const looked = [{ word: 'take a rain check', line: lines[0] }, { word: 'call it a day', line: lines[0] }];

async function speakCase(name, Comp, kind) {
  const isDesk = kind === 'desktop';
  P.speakCalls = []; P.saveCalls = []; listeners = []; timers = [];
  let closed = 0;
  const draw = mkMount(Comp);
  let tree = draw({ title: 'Ep 1', record: rec, lang: 'en', looked, lines, onClose: () => { closed++; } });
  await tick();
  tree = draw();
  // Step 1: 30s retell timer.
  assert.ok(textOf(tree).includes('30s'), `${name}: starts at 30s`);
  btnText(tree, t('speak.timerStart')).props.onClick(clickEv);
  tree = draw();
  assert.ok(btnText(tree, t('speak.timerPause')), `${name}: running shows pause`);
  runTimers(); tree = draw();
  runTimers(); tree = draw();
  assert.ok(textOf(tree).includes('28s'), `${name}: counts down`);
  btnText(tree, t('speak.timerPause')).props.onClick(clickEv);
  tree = draw();
  runTimers(); tree = draw();
  assert.ok(textOf(tree).includes('28s'), `${name}: paused holds`);
  btnText(tree, t('speak.timerReset')).props.onClick(clickEv);
  tree = draw();
  assert.ok(textOf(tree).includes('30s'), `${name}: reset to 30s`);
  btnText(tree, t('speak.timerStart')).props.onClick(clickEv);
  tree = draw();
  for (let k = 0; k < 35; k++) { runTimers(); tree = draw(); }
  assert.ok(textOf(tree).includes('0s') && btnText(tree, t('speak.timerStart')), `${name}: stops at 0s`);
  const retell = findAll(tree, n => n.type === 'textarea')[0];
  retell.props.onChange({ target: { value: 'my retell' } });
  btnText(draw(), t('speak.toStep2')).props.onClick(clickEv);

  // Step 2: first phrase auto-picked; write sentence, get the natural rewrite, save it.
  tree = draw(); tree = draw();
  const chip = button(tree, n => textOf(n).trim() === 'take a rain check');
  assert.ok(chip && chip.props.className.includes('bg-accent'), `${name}: first phrase preselected`);
  findAll(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'I take a rain check.' } });
  const p = btnText(draw(), t('speak.getNatural')).props.onClick(clickEv);
  tree = draw();
  assert.ok(textOf(tree).includes(t('speak.checking')), `${name}: checking state`);
  assert.equal(P.speakCalls.length, 1);
  assert.equal(P.speakCalls[0].opts.phrase, 'take a rain check');
  assert.equal(P.speakCalls[0].opts.lang, 'en');
  P.speakCalls[0].resolve({ natural: 'Can I take a rain check?', why: 'polite' });
  await p; await tick();
  tree = draw();
  assert.ok(textOf(tree).includes('Can I take a rain check?') && textOf(tree).includes('polite'), `${name}: rewrite shown`);
  await btnText(tree, t('speak.saveCard')).props.onClick(clickEv);
  await tick();
  assert.equal(P.saveCalls.length, 1, `${name}: save called`);
  assert.equal(P.saveCalls[0].record.id, 'rec-sp');
  assert.equal(P.saveCalls[0].userSentence, 'I take a rain check.');
  tree = draw();
  assert.ok(textOf(tree).includes(t('speak.savedBtn')), `${name}: saved state`);
  btnText(tree, t('speak.backStep1')).props.onClick(clickEv);
  tree = draw();
  assert.ok(findAll(tree, n => n.type === 'textarea')[0].props.value === 'my retell', `${name}: back to step 1 keeps retell`);

  if (isDesk) fireKey('Escape');
  else assert.equal(M.closeTopOnBack(), true);
  assert.equal(closed, 1, `${name}: closes via ${isDesk ? 'Esc' : 'back key'}`);
  R.unmount();
  listeners = [];
}

await speakCase('SpeakOutputModal', M.SpeakOutputModal, 'desktop');
await speakCase('SpeakOutputSheet', M.SpeakOutputSheet, 'phone');

// Desktop only: no record passed → find the episode by subtitle; unknown episode → no save button.
for (const [label, all, expectSave] of [['matched', [rec], true], ['unmatched', [], false]]) {
  P.speakCalls = []; P.saveCalls = []; P.allRecords = all;
  const draw = mkMount(M.SpeakOutputModal);
  let tree = draw({ title: 'Ep 1', looked, lines, onClose: () => {} });
  await tick();
  tree = draw();
  btnText(tree, t('speak.toStep2')).props.onClick(clickEv);
  tree = draw(); tree = draw();
  findAll(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'I take a rain check.' } });
  const p = btnText(draw(), t('speak.getNatural')).props.onClick(clickEv);
  assert.equal(P.speakCalls[0].opts.lang, 'en', `desktop ${label}: language guessed`);
  P.speakCalls[0].resolve({ natural: 'Can I take a rain check?', why: '' });
  await p; await tick();
  tree = draw();
  assert.ok(textOf(tree).includes('Can I take a rain check?'));
  assert.equal(!!btnText(tree, t('speak.saveCard')), expectSave, `desktop ${label}: save button ${expectSave ? 'shown' : 'hidden'}`);
  R.unmount();
}

console.log('test-ai-panels: all passed');
