/**
 * Component regression tests for:
 * - A7: SpeakOutputModal & SpeakOutputSheet bind feedback to submitted phrase/sentence
 *       and discard in-flight responses / clear save state on input or phrase change.
 * - A8: AI Story Studio toggle (`storyStudio`, default ON) hides entries in AddMenu & ReviewPage when OFF.
 * Run with: node test-speak-output.mjs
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
globalThis.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  setTimeout,
  clearTimeout,
};

let mockSpeakCalls = [];
let mockSaveCalls = [];

globalThis.__SPEAK_UI_MOCKS__ = {
  requestSpeakFeedback: async (opts) => new Promise((resolve, reject) => {
    mockSpeakCalls.push({ opts, resolve, reject });
  }),
  saveSpeakCard: async (opts) => {
    mockSaveCalls.push(opts);
    return 'saved';
  },
};

const out = join(tmpdir(), `speak-output-ui-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { default as SpeakOutputModal } from './components/SpeakOutputModal.tsx';
      export { SpeakOutputSheet } from './mobile/SpeakOutputSheet.tsx';
      export { default as AddMenu } from './components/AddMenu.tsx';
      export { default as ReviewPage } from './components/ReviewPage.tsx';
      export * as ReactHooks from 'react';
      export { setPracticeFlag, getStoryStudio } from './utils/storage.ts';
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
    name: 'speak-ui-harness',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({
        contents: `
          const Fragment = Symbol('Fragment');
          let states = [];
          let refs = [];
          let sIdx = 0;
          let rIdx = 0;
          export function resetHooks() { states = []; refs = []; sIdx = 0; rIdx = 0; }
          export function beginRender() { sIdx = 0; rIdx = 0; }
          const createElement = (type, props, ...children) => ({
            type,
            props: { ...(props || {}), children: children.length <= 1 ? children[0] : children },
          });
          const useState = (init) => {
            const idx = sIdx++;
            if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
            const setter = (v) => {
              states[idx] = typeof v === 'function' ? v(states[idx]) : v;
            };
            return [states[idx], setter];
          };
          const useRef = (init) => {
            const idx = rIdx++;
            if (!(idx in refs)) refs[idx] = { current: init };
            return refs[idx];
          };
          const useEffect = () => {};
          const useMemo = (fn) => fn();
          const useCallback = (fn) => fn;
          const useSyncExternalStore = (_sub, snap) => snap();
          export { Fragment, createElement, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
          export default { Fragment, createElement, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
        `,
      }));
      b.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'react-dom', namespace: 'rdom' }));
      b.onLoad({ filter: /.*/, namespace: 'rdom' }, () => ({
        contents: 'export const createPortal = (n) => n;',
      }));
      b.onResolve({ filter: /^react\/jsx-(dev-)?runtime$/ }, () => ({ path: 'jsx', namespace: 'jsx-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'jsx-shim' }, () => ({
        contents: `
          export const Fragment = Symbol('Fragment');
          export const jsx = (type, props) => ({ type, props: props || {} });
          export const jsxs = jsx;
          export const jsxDEV = jsx;
        `,
      }));
      b.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide', namespace: 'lucide-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'lucide-shim' }, () => ({
        contents: `
          const Icon = () => null;
          export const ArrowRight = Icon, BookmarkCheck = Icon, BookmarkPlus = Icon, Loader2 = Icon,
            MessageSquare = Icon, Pause = Icon, Play = Icon, RotateCcw = Icon, Volume2 = Icon, X = Icon,
            BookMarked = Icon, BookOpen = Icon, ChevronDown = Icon, Film = Icon, Headphones = Icon,
            Plus = Icon, Crop = Icon, Keyboard = Icon, Mic = Icon, Star = Icon, Sparkles = Icon, Youtube = Icon, Square = Icon, Check = Icon, Search = Icon,
            SlidersHorizontal = Icon, Trash2 = Icon, ArrowUpRight = Icon, Filter = Icon, MoreHorizontal = Icon,
            Upload = Icon, Send = Icon, Eye = Icon, EyeOff = Icon, ChevronLeft = Icon, ChevronRight = Icon,
            Image = Icon, ImageOff = Icon, CheckCircle2 = Icon, Pencil = Icon, RefreshCw = Icon, Settings = Icon, VolumeX = Icon;
        `,
      }));
      // 「我的表达」 is its own lazy block (off by default); not what this test is about.
      b.onResolve({ filter: /^\.\/MyExprSlot$/ }, () => ({ path: 'expr-slot', namespace: 'expr-slot' }));
      b.onLoad({ filter: /.*/, namespace: 'expr-slot' }, () => ({ contents: 'export const MyExprSlot = () => null;' }));
      // 「写一句」entry (docs/expr-write.md) is its own block on the review page; not what this test is about.
      b.onResolve({ filter: /^\.\/ExprWriteEntry$/ }, () => ({ path: 'ew-entry', namespace: 'ew-entry' }));
      b.onLoad({ filter: /.*/, namespace: 'ew-entry' }, () => ({ contents: 'export default () => null;' }));
      b.onResolve({ filter: /^\.\.\/utils\/speakOutput$/ }, a =>
        (a.importer.endsWith('SpeakOutputModal.tsx') || a.importer.endsWith('SpeakOutputSheet.tsx') || a.importer.endsWith('useSpeakOutput.ts'))
          ? { path: 'mock-speak-output', namespace: 'mock-so' }
          : null);
      b.onLoad({ filter: /.*/, namespace: 'mock-so' }, () => ({
        resolveDir: process.cwd(),
        contents: `
          export { estimateSpeakTokens, pickOutputPrompts } from './utils/speakOutput.ts';
          export const requestSpeakFeedback = (o) => globalThis.__SPEAK_UI_MOCKS__.requestSpeakFeedback(o);
          export const saveSpeakCard = (o) => globalThis.__SPEAK_UI_MOCKS__.saveSpeakCard(o);
        `,
      }));
      b.onResolve({ filter: /^@pro$/ }, () => ({ path: 'pro-stub', namespace: 'pro-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'pro-stub' }, () => ({
        contents: 'export const Listen = null; export const cancelTrans = async () => {}; export const HomeStarter = null;',
      }));
      b.onResolve({ filter: /^\.\/(CardsPage|ReviewSession|StoryStudioModal|Dialog)$/ }, a =>
        ({ path: a.path, namespace: 'child-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'child-stub' }, () => ({
        contents: 'export default () => null; export const dialog = { alert: () => {}, confirm: async () => false };',
      }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        contents: `const no = () => Promise.resolve(null);
          export const fetch = (...a) => globalThis.fetch(...a), open = no, save = no, readTextFile = no,
            exists = no, readFile = no, listen = async () => () => {}, homeDir = no, join = no,
            getCurrentWebview = no, getCurrentWindow = no, openUrl = no, revealItemInDir = no,
            check = no, relaunch = no, getVersion = async () => '0.12.0', invoke = no, convertFileSrc = p => p;
          export class Channel { constructor(cb) { this.onmessage = cb; } }`,
      }));
    },
  }],
});

const UI = await import(out);

const renderFlat = (node) => {
  if (node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(renderFlat);
  if (typeof node.type === 'function') return renderFlat(node.type(node.props));
  const ch = node.props?.children;
  return { ...node, props: { ...node.props, children: ch === undefined ? undefined : renderFlat(ch) } };
};
const findAll = (node, pred, out = []) => {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, out)); return out; }
  if (pred(node)) out.push(node);
  findAll(node.props?.children, pred, out);
  return out;
};
const textOf = (node) => {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.props?.children);
  return '';
};
const tick = () => new Promise(r => setTimeout(r, 0));

const setAiCfg = () => {
  ls.set('linguaclip_ai_config', JSON.stringify({
    baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o-mini',
  }));
};

const sampleRecord = {
  id: 'rec-speak-1',
  displayName: 'Ep 1',
  videoFileName: 'ep1.mp4',
  subtitleFileName: 'ep1.srt',
  subtitleText: '1\n00:00:01,000 --> 00:00:04,000\nTake a rain check or call it a day.\n',
  currentSubtitleIndex: 0,
  currentSectionIndex: 0,
  totalSubtitles: 1,
  completionRate: 0,
  dateAdded: 1,
  lastPracticed: 1,
  totalPracticeTime: 0,
  lang: 'en',
};
const sampleLines = [{ id: 1, startTime: 1, endTime: 4, text: 'Take a rain check or call it a day.' }];
const sampleLooked = [
  { word: 'take a rain check', line: sampleLines[0] },
  { word: 'call it a day', line: sampleLines[0] },
];

async function testSpeakComponent(name, renderComp) {
  setAiCfg();
  mockSpeakCalls = [];
  mockSaveCalls = [];
  UI.ReactHooks.resetHooks();

  const draw = () => {
    UI.ReactHooks.beginRender();
    return renderFlat(renderComp());
  };

  // Advance from Step 1 to Step 2
  const clickEv = { currentTarget: { blur: () => {} } };
  let tree = draw();
  const nextBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes(UI.t('speak.toStep2')))[0];
  assert.ok(nextBtn, `${name}: next step button found`);
  nextBtn.props.onClick(clickEv);

  // Select phrase A and type sentence 1
  tree = draw();
  const phraseABtn = findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'take a rain check')[0];
  assert.ok(phraseABtn, `${name}: phrase A button found`);
  phraseABtn.props.onClick(clickEv);

  tree = draw();
  let textarea = findAll(tree, n => n.type === 'textarea')[0];
  textarea.props.onChange({ target: { value: 'I want take a rain check.' } });

  // Case 1: In-flight request -> user edits sentence -> stale response must be discarded & signal aborted
  tree = draw();
  let submitBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes(UI.t('speak.getNatural')))[0];
  const req1Promise = submitBtn.props.onClick(clickEv);
  await tick();
  assert.equal(mockSpeakCalls.length, 1, `${name}: first request started`);
  const call1 = mockSpeakCalls[0];

  tree = draw();
  textarea = findAll(tree, n => n.type === 'textarea')[0];
  textarea.props.onChange({ target: { value: 'Edited while loading.' } });
  assert.equal(call1.opts.signal?.aborted, true, `${name}: editing input aborts in-flight request`);
  call1.resolve({ natural: 'STALE_EDIT_REPLY', why: 'stale', usage: { input: 1, output: 1, est: false } });
  await req1Promise;
  await tick();
  tree = draw();
  assert.ok(!textOf(tree).includes('STALE_EDIT_REPLY'), `${name}: stale reply after edit must not render`);

  // Case 2: In-flight request -> user switches phrase -> stale response discarded & signal aborted
  submitBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes(UI.t('speak.getNatural')))[0];
  const req2Promise = submitBtn.props.onClick(clickEv);
  await tick();
  assert.equal(mockSpeakCalls.length, 2);
  const call2 = mockSpeakCalls[1];

  tree = draw();
  const phraseBBtn = findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'call it a day')[0];
  assert.ok(phraseBBtn, `${name}: phrase B button found`);
  phraseBBtn.props.onClick(clickEv);
  assert.equal(call2.opts.signal?.aborted, true, `${name}: switching phrase aborts in-flight request`);
  call2.resolve({ natural: 'STALE_PHRASE_REPLY', why: 'stale', usage: { input: 1, output: 1, est: false } });
  await req2Promise;
  await tick();
  tree = draw();
  assert.ok(!textOf(tree).includes('STALE_PHRASE_REPLY'), `${name}: stale reply after phrase switch must not render`);

  // Case 3: Feedback received on phrase B -> switch back to phrase A -> feedback & save button cleared!
  submitBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes(UI.t('speak.getNatural')))[0];
  const req3Promise = submitBtn.props.onClick(clickEv);
  await tick();
  assert.equal(mockSpeakCalls.length, 3);
  mockSpeakCalls[2].resolve({ natural: 'Let us call it a day.', why: 'more natural', usage: { input: 1, output: 1, est: false } });
  await req3Promise;
  await tick();
  tree = draw();
  assert.ok(textOf(tree).includes('Let us call it a day.'), `${name}: fresh feedback renders`);
  assert.ok(
    findAll(tree, n => n.type === 'button' && textOf(n).includes(UI.t('speak.saveCard'))).length === 1,
    `${name}: save button shown for matching feedback`,
  );

  // Switch phrase to phrase A -> feedback and save button must disappear
  const phraseABtn2 = findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'take a rain check')[0];
  phraseABtn2.props.onClick(clickEv);
  tree = draw();
  assert.ok(!textOf(tree).includes('Let us call it a day.'), `${name}: switching phrase clears old feedback`);
  assert.equal(
    findAll(tree, n => n.type === 'button' && textOf(n).includes(UI.t('speak.saveCard'))).length,
    0,
    `${name}: save button cleared on phrase switch`,
  );
}

// Run A7 checks on BOTH desktop SpeakOutputModal and mobile SpeakOutputSheet
await testSpeakComponent('SpeakOutputModal', () =>
  UI.SpeakOutputModal({
    title: 'Ep 1', record: sampleRecord, lang: 'en', looked: sampleLooked, lines: sampleLines, onClose: () => {},
  }));
await testSpeakComponent('SpeakOutputSheet', () =>
  UI.SpeakOutputSheet({
    title: 'Ep 1', record: sampleRecord, lang: 'en', looked: sampleLooked, lines: sampleLines, onClose: () => {},
  }));

// A8: Story Studio switch hides entries in AddMenu & ReviewPage when OFF (default ON)
{
  ls.clear();
  assert.equal(UI.getStoryStudio(), true, 'storyStudio defaults to ON');

  // AddMenu ON -> renders story menu item
  UI.ReactHooks.resetHooks();
  UI.ReactHooks.beginRender();
  let addTree = renderFlat(UI.AddMenu({ onAddLocal: () => {} }));
  const trigger = findAll(addTree, n => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  trigger.props.onClick({ currentTarget: { blur: () => {} } });
  UI.ReactHooks.beginRender();
  addTree = renderFlat(UI.AddMenu({ onAddLocal: () => {} }));
  assert.ok(textOf(addTree).includes(UI.t('home.addStoryMenu')), 'AddMenu shows AI Story Studio when ON');

  // ReviewPage ON -> renders story entry button
  UI.ReactHooks.resetHooks();
  UI.ReactHooks.beginRender();
  let revTree = renderFlat(UI.ReviewPage({}));
  assert.ok(textOf(revTree).includes(UI.t('story.entryBtn')), 'ReviewPage shows AI Story Studio when ON');

  // Turn OFF -> both entries vanish completely
  UI.setPracticeFlag('storyStudio', false);
  assert.equal(UI.getStoryStudio(), false);

  UI.ReactHooks.resetHooks();
  UI.ReactHooks.beginRender();
  addTree = renderFlat(UI.AddMenu({ onAddLocal: () => {} }));
  const triggerOff = findAll(addTree, n => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
  triggerOff.props.onClick({ currentTarget: { blur: () => {} } });
  UI.ReactHooks.beginRender();
  addTree = renderFlat(UI.AddMenu({ onAddLocal: () => {} }));
  assert.ok(!textOf(addTree).includes(UI.t('home.addStoryMenu')), 'AddMenu hides AI Story Studio when OFF');

  UI.ReactHooks.resetHooks();
  UI.ReactHooks.beginRender();
  revTree = renderFlat(UI.ReviewPage({}));
  assert.ok(!textOf(revTree).includes(UI.t('story.entryBtn')), 'ReviewPage hides AI Story Studio when OFF');
}

console.log('test-speak-output: all passed');
