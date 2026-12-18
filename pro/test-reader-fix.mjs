// 桌面阅读器 Bug 回归自检（A7-1 按段白屏、A7-2 无 AI 现成译文、A7-5 改字幕清词组高亮、A7-6 改字幕更新查词与加卡时间）。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};
globalThis.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (...a) => globalThis.clearTimeout(...a),
};
globalThis.document = {
  addEventListener: () => {},
  removeEventListener: () => {},
};
globalThis.requestAnimationFrame = fn => globalThis.setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => globalThis.clearTimeout(id);

globalThis.__rfCache = new Map();
globalThis.__rfFetch = async () => { throw new Error('unexpected AI fetch'); };
globalThis.__rfLookupCalls = [];
globalThis.__rfSaveCalls = [];
globalThis.__rfDef = { word: null, loading: false, dict: null, data: null };

const reactShimSrc = `
  let states = [], refs = [], memos = [], cbs = [], effects = [], si = 0, ri = 0, mi = 0, ci = 0, ei = 0;
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
  export const __reset = () => {
    for (const e of effects) e?.cleanup?.();
    states = []; refs = []; memos = []; cbs = []; effects = []; si = ri = mi = ci = ei = 0;
  };
  export const __render = (fn) => {
    si = ri = mi = ci = ei = 0;
    let out = fn();
    let dirty = false;
    for (const e of effects) {
      if (e && e.pending) { e.pending = false; e.cleanup?.(); e.cleanup = e.cb() || undefined; dirty = true; }
    }
    if (dirty) { si = ri = mi = ci = ei = 0; out = fn(); }
    return out;
  };
  export const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.length <= 1 ? children[0] : children },
  });
  export const Fragment = Symbol.for('react.fragment');
  export const memo = (c) => c;
  export const createContext = (v) => ({ _v: v, Provider: ({ children }) => children });
  export const useContext = (c) => c?._v ?? null;
  export const useState = init => {
    const i = si++;
    if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
    return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
  };
  export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
  export const useMemo = (fn, deps) => {
    const i = mi++;
    if (memos[i] && same(deps, memos[i].deps)) return memos[i].val;
    const val = fn();
    memos[i] = { val, deps };
    return val;
  };
  export const useCallback = (fn, deps) => {
    const i = ci++;
    if (cbs[i] && same(deps, cbs[i].deps)) return cbs[i].fn;
    cbs[i] = { fn, deps };
    return fn;
  };
  export const useEffect = (cb, deps) => {
    const i = ei++;
    const prev = effects[i];
    if (!prev || !deps || !same(deps, prev.deps)) effects[i] = { cb, deps, cleanup: prev?.cleanup, pending: true };
  };
  export const useLayoutEffect = useEffect;
  export const useSyncExternalStore = (_s, g) => g();
  export default { createElement, Fragment, memo, createContext, useContext, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore };
`;

const jsxRuntimeSrc = `
  import { createElement, Fragment } from 'react';
  export { Fragment };
  export const jsx = (type, props) => createElement(type, props, props?.children);
  export const jsxs = jsx;
  export const jsxDEV = jsx;
`;

const out = join(tmpdir(), `reader-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { default as ReaderPage } from './pro/ReaderPage.tsx';
      export { useDesktopReadTrans } from './pro/useReaderTools.ts';
      export { usePhrases } from './pro/ReaderPhrases.tsx';
      export { useReaderLookup } from './pro/useReaderLookup.ts';
      export { writeTransCache } from './pro/transPrep.ts';
      export { hashSrt } from './utils/aiDrills.ts';
      export { setLang } from './utils/i18n.ts';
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
    name: 'stub-reader-fix',
    setup(b) {
      const stub = (filter, name, contents) => {
        b.onResolve({ filter }, () => ({ path: name, namespace: 'stub' }));
        b.onLoad({ filter: new RegExp(`^${name}$`), namespace: 'stub' }, () => ({ loader: 'js', contents }));
      };
      stub(/^react$/, 'react', reactShimSrc);
      stub(/^react\/jsx-runtime$/, 'jsx-runtime', jsxRuntimeSrc);
      stub(/^lucide-react$/, 'lucide', `const I = () => null; export { I as ArrowLeft, I as Loader2, I as Play, I as Volume2, I as X, I as Check, I as Plus, I as ChevronLeft, I as Clapperboard, I as MoreHorizontal, I as Star, I as AudioLines };`);
      stub(/\/desktop$|^@tauri-apps\//, 'desktop', `
        export const readCacheText = async (id, kind) => globalThis.__rfCache.get(id + '.' + kind) ?? null;
        export const writeCacheText = async (id, kind, text) => { globalThis.__rfCache.set(id + '.' + kind, text); };
        export const removeCacheText = async (id, kind) => { globalThis.__rfCache.delete(id + '.' + kind); };
        export const fetch = (...a) => globalThis.__rfFetch(...a);
        export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
        export const readBinaryFile = async () => new Uint8Array();
        export const installJaDict = async () => {};
        export const removeJaDict = async () => {};
        export const onJaDictProgress = async () => () => {};
        export const abortAiChat = async () => {};
        export const isAudioRecord = (r) => /\.mp3$/i.test(r?.videoFileName ?? '');
        export const streamAiChat = async () => { throw new Error('no stream'); };
        const noop = async () => null;
        export { noop as dictCheck, noop as dictDownload, noop as dictImport, noop as dictList, noop as dictLookup, noop as dictMove, noop as dictRemove, noop as dictUpdate, noop as onDictProgress, noop as pickDictZip };
      `);
      stub(/components\/ui$/, 'ui', `
        export const Btn = (p) => ({ type: 'Btn', props: p });
        export const Seg = (p) => ({ type: 'Seg', props: p });
        export const useToast = () => ({ say: () => {}, view: null });
      `);
      stub(/components\/BookTocModal$/, 'book', `
        export default function BookTocModal() { return null; }
        export const BookChapterBar = () => null;
        export const BookHeaderControls = () => null;
        export const useBookChapters = () => ({ bookGroup: null, prevChapter: null, nextChapter: null });
      `);
      stub(/components\/(WayBar|WatchSummary|ReviewSession|AiTutorDrawer|SubtitleEditModal|JaSetup)$|\/ReaderPip$|utils\/importEpub$/, 'noop', `
        export default function Stub() { return null; }
        export const JaBanner = () => null;
        export const requestOpenBookChapter = () => {};
      `);
      stub(/hooks\/useTurnHost$/, 'turn-host', `export const useTurnHost = (o) => { globalThis.__rfTurnOpts = o; return { on: false, open: false, view: null, noteText: () => {}, tryPlace: () => {} }; };`);
      stub(/\/ReaderLine$/, 'reader-line', `const ReaderLine = (p) => ({ type: 'ReaderLine', props: p }); ReaderLine.displayName = 'ReaderLine'; export default ReaderLine;`);
      stub(/components\/DefinitionPanel$/, 'def-panel', `
        export default function DefinitionPanel() { return null; }
        export const aiNoteOf = () => '';
        export const keepFields = (d) => (d.dict ? { definition: 'def:' + d.word, example: '', ai: '' } : null);
      `);
      stub(/hooks\/useSavedLines$/, 'saved', `export const useSavedLines = () => ({ savedIds: new Set(), savedItems: [], toggleSave: () => {} });`);
      stub(/\/useReaderClip$/, 'clip', `
        export const useReaderClip = () => ({
          scroller: { current: null }, noteRef: { current: null }, video: () => null,
          clip: null, paused: false, done: false, playingId: null, status: '',
          autoClip: false, setAutoClipPref: () => {}, size: 'm', setSizePref: () => {}, asideW: '380px',
          lineClip: () => {}, onListen: () => {}, onView: () => {}, playOn: () => {},
          playSection: () => {}, closePlayer: () => {}, togglePause: () => {},
          touched: () => {}, onScroll: () => {}, jumpTo: () => {}, scrollToLine: () => {},
          scrollToSection: () => {}, flushPlace: () => {}, leaveForWay: () => 0,
          holdForTurn: () => { globalThis.__rfHold = (globalThis.__rfHold ?? 0) + 1; },
        });
      `);
      stub(/\/useReaderAudio$/, 'audio', `
        export const useReaderAudio = () => ({
          ttsBusy: false, ttsProg: null, ttsMsg: null, setTtsMsg: () => {},
          listenLine: () => {}, generateAudio: async () => {},
        });
      `);
      stub(/hooks\/useLookup$/, 'lookup', `
        export const aroundOf = (lines, i) => i < 0 ? '' : [lines[i - 1]?.text, lines[i + 1]?.text].filter(Boolean).join('\\n');
        export const useLookup = () => ({
          def: globalThis.__rfDef,
          lookup: (word, line, around) => { globalThis.__rfLookupCalls.push({ word, line, around }); },
          explain: undefined,
          closeDef: () => {},
        });
      `);
      stub(/utils\/storyStudio$/, 'story', `export const saveWordGuarded = async (arg) => { globalThis.__rfSaveCalls.push(arg); return 'saved'; };`);
      stub(/utils\/review$/, 'review', `export const lineCardsFor = async () => []; export const getAllCards = async () => []; export const wordCardId = (v, s, w) => v + '|' + s.toFixed(2) + '|' + w.toLowerCase();`);
      stub(/utils\/today$/, 'today', `export const recordLedgerMetric = async () => {}; export const usePracticeClock = () => {};`);
      stub(/utils\/jaSegments$/, 'jaseg', `export const settleSplits = async () => {};`);
      stub(/utils\/japanese$/, 'ja', `export const useJaVersion = () => 0; export const hasKana = () => false; export const jaLemma = (w) => w;`);
    },
  }],
});

const M = await import(out);

function walk(node, outList = []) {
  if (!node || typeof node !== 'object') return outList;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, outList);
    return outList;
  }
  outList.push(node);
  if (node.props && 'children' in node.props) walk(node.props.children, outList);
  return outList;
}

const mkRecord = (id, subtitleText, extra = {}) => ({
  id,
  displayName: id,
  videoFileName: `${id}.mp3`,
  videoPath: `/tmp/${id}.mp3`,
  subtitleFileName: `${id}.srt`,
  subtitleText,
  currentSubtitleIndex: 0,
  currentSectionIndex: 0,
  totalSubtitles: 2,
  completionRate: 0,
  dateAdded: 1,
  lastPracticed: 1,
  totalPracticeTime: 0,
  ...extra,
});

const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`${name} ok`);
  } catch (err) {
    failures.push(`${name}: ${err?.message ?? err}`);
    console.error(`[FAIL ${name}]`, err?.message ?? err);
  }
}

// --- A7-1: Section mode must not crash when section count shrinks (2 -> 1 with old sec=1, and -> 0) ---
await check('A7-1', async () => {
  store.clear();
  globalThis.__rfCache.clear();
  const srt2Sections =
    '1\n00:00:01,000 --> 00:00:05,000\nFirst part line.\n\n' +
    '2\n00:06:00,000 --> 00:06:05,000\nSecond part line.';
  const srt1Section =
    '1\n00:00:01,000 --> 00:00:05,000\nOnly one section left.';

  const rec2 = mkRecord('a7-1', srt2Sections);
  const rec1 = mkRecord('a7-1', srt1Section);
  const rec0 = mkRecord('a7-1', '');

  M.__reset();
  // Mount at startSec=360 so sec initializes to 1 (section 2 of 2).
  const tree2 = M.__render(() => M.ReaderPage({ record: rec2, by: 'section', startSec: 360, onExit: () => {} }));
  const secs2 = walk(tree2).filter(n => n.type === 'section');
  assert.equal(secs2.length, 1, 'A7-1: initially renders 1 visible section');
  assert.equal(secs2[0].props['data-section'], 1, 'A7-1: initial sec is index 1 (second section)');

  // Shrink from 2 sections -> 1 section while sec was 1: must NOT throw TypeError (white screen).
  const tree1 = M.__render(() => M.ReaderPage({ record: rec1, by: 'section', startSec: 360, onExit: () => {} }));
  const secs1 = walk(tree1).filter(n => n.type === 'section');
  assert.equal(secs1.length, 1, 'A7-1: renders clamped section 0 after shrinking 2 -> 1');
  assert.equal(secs1[0].props['data-section'], 0, 'A7-1: active section clamped to 0');

  // Growing back to 2 sections should stay at clamped 0 (not snap back to stale sec=1).
  const treeBack = M.__render(() => M.ReaderPage({ record: rec2, by: 'section', startSec: 360, onExit: () => {} }));
  const secsBack = walk(treeBack).filter(n => n.type === 'section');
  assert.equal(secsBack[0].props['data-section'], 0, 'A7-1: sec state was clamped back to 0');

  // Empty subtitles -> 0 sections: must render 0 <section> nodes and not throw.
  const tree0 = M.__render(() => M.ReaderPage({ record: rec0, by: 'section', startSec: 360, onExit: () => {} }));
  const secs0 = walk(tree0).filter(n => n.type === 'section');
  assert.equal(secs0.length, 0, 'A7-1: empty subtitles renders no section without crashing');
});

// --- A7-2: Desktop reader shows ready-made starter translations from <id>.trans.json even without AI ---
await check('A7-2', async () => {
  store.clear(); // No AI config -> aiRouter('translate') === null
  M.setLang('zh');
  globalThis.__rfCache.clear();
  let fetchCalls = 0;
  globalThis.__rfFetch = async () => { fetchCalls++; throw new Error('should not call AI without config'); };

  const srt =
    '1\n00:00:01,000 --> 00:00:03,000\nWelcome to the starter podcast.\n\n' +
    '2\n00:00:04,000 --> 00:00:06,000\nToday we talk about coffee.';
  await M.writeTransCache('starter-1', ['Welcome to the starter podcast.', 'Today we talk about coffee.'], 'zh', [
    '欢迎收听入门播客。',
    '今天我们聊聊咖啡。',
  ]);
  const rec = mkRecord('starter-1', srt, {
    podcast: { show: 'Starter', feed: 'linguaclip:starter', guid: 'en-1@1', name: 'Starter' },
  });

  M.__reset();
  M.__render(() => M.ReaderPage({ record: rec, by: 'all', onExit: () => {} }));
  await new Promise(r => setTimeout(r, 20));
  const tree = M.__render(() => M.ReaderPage({ record: rec, by: 'all', onExit: () => {} }));
  const nodes = walk(tree);
  // Lines render inside paragraphs (ReaderParagraph); a paragraph's translation comes from transOf(line).
  const paraNodes = nodes.filter(n => n.type?.name === 'ReaderParagraph');
  const paraLines = paraNodes.flatMap(n => n.props.lines);
  assert.equal(paraLines.length, 2, 'A7-2: renders 2 lines');
  const transBtn = () => nodes.find(n => n.type === 'button' && n.props?.children === '显示中文');
  assert.ok(transBtn(), 'A7-2: body shows "显示中文" without AI when cached translations exist');
  assert.equal(paraNodes[0].props.transOf(paraLines[0]), null, 'A7-2: translations folded until asked');
  transBtn().props.onClick();
  const opened = walk(M.__render(() => M.ReaderPage({ record: rec, by: 'all', onExit: () => {} }))).filter(n => n.type?.name === 'ReaderParagraph');
  assert.deepEqual(opened[0].props.transOf(paraLines[0]), { text: '欢迎收听入门播客。', pending: false }, 'A7-2: cached starter translation shown under its paragraph');
  assert.deepEqual(opened[0].props.transOf(paraLines[1]), { text: '今天我们聊聊咖啡。', pending: false });
  assert.equal(fetchCalls, 0, 'A7-2: 0 AI calls made');

  // Without AI and without any cached trans: button stays hidden and hasTrans=false.
  const recNoCache = mkRecord('starter-none', srt);
  M.__reset();
  M.__render(() => M.ReaderPage({ record: recNoCache, by: 'all', onExit: () => {} }));
  await new Promise(r => setTimeout(r, 20));
  const treeNone = M.__render(() => M.ReaderPage({ record: recNoCache, by: 'all', onExit: () => {} }));
  const nodesNone = walk(treeNone);
  const parasNone = nodesNone.filter(n => n.type?.name === 'ReaderParagraph');
  const noBtn = nodesNone.find(n => n.type === 'button' && n.props?.children === '显示中文');
  assert.equal(noBtn, undefined, 'A7-2: without AI and without cache, no "显示中文"');
  assert.equal(parasNone[0].props.transOf(parasNone[0].props.lines[0]), null, 'A7-2: without AI and without cache, no translation');

  // Only the cloze feature has a model, translate has none: translating is what transPrep
  // gates on aiRouter('translate'), so the reader must not offer it either.
  store.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123456', model: '', featureModels: { cloze: 'm' } }));
  M.__reset();
  M.__render(() => M.ReaderPage({ record: recNoCache, by: 'all', onExit: () => {} }));
  await new Promise(r => setTimeout(r, 20));
  const nodesCloze = walk(M.__render(() => M.ReaderPage({ record: recNoCache, by: 'all', onExit: () => {} })));
  assert.equal(nodesCloze.find(n => n.type === 'button' && n.props?.children === '显示中文'), undefined, 'A7-2: translate route unset -> no translation offered even if cloze is set');
  assert.equal(fetchCalls, 0);
});

// --- 「轮到你说」进浮层：小播放器走「暂停并撤销待播」（迟到的加载不在浮层期间开播，见 test-turn-hold.mjs 返修 6） ---
await check('turn-hold', async () => {
  const rec = mkRecord('turn-1', '1\n00:00:01,000 --> 00:00:03,000\nHola.');
  M.__reset();
  M.__render(() => M.ReaderPage({ record: rec, by: 'all', onExit: () => {} }));
  globalThis.__rfHold = 0;
  globalThis.__rfTurnOpts.onEnter();
  assert.equal(globalThis.__rfHold, 1, 'entering the overlay holds the small player (drops a pending start)');
});

// --- A7-5: Editing subtitles clears stale active phrase highlight & stale items in desktop usePhrases ---
await check('A7-5', async () => {
  store.clear();
  globalThis.__rfCache.clear();
  // Enable autoPhrases, no AI key so edited subtitles won't start a new AI job
  store.set('linguaclip_ai_config', JSON.stringify({ autoPhrases: true }));
  const srt1 = '1\n00:00:01,000 --> 00:00:03,000\nI picked it up on the way.';
  const srt2 = '1\n00:00:01,000 --> 00:00:03,000\nCompletely different subtitle line.';
  const lines1 = [{ id: 1, startTime: 1, endTime: 3, text: 'I picked it up on the way.' }];
  const lines2 = [{ id: 1, startTime: 1, endTime: 3, text: 'Completely different subtitle line.' }];
  const srtHash1 = M.hashSrt(lines1.map(l => l.text).join('\n'));
  globalThis.__rfCache.set('ph-1.phrases', JSON.stringify({
    v: 1,
    srt: srtHash1,
    lang: 'zh',
    items: [{ line: 0, start: 1, text: 'picked it up', at: 2, base: 'pick up', meaning: '顺路买了', note: '' }],
  }));

  const rec1 = mkRecord('ph-1', srt1);
  const rec2 = mkRecord('ph-1', srt2);

  M.__reset();
  M.__render(() => M.usePhrases(rec1, lines1));
  await new Promise(r => setTimeout(r, 20));
  let ph = M.__render(() => M.usePhrases(rec1, lines1));
  assert.ok(Array.isArray(ph.state) && ph.state.length === 1, 'A7-5: initial cached phrase loaded');
  ph.setActive(ph.state[0].places[0]);
  ph = M.__render(() => M.usePhrases(rec1, lines1));
  assert.ok(ph.marks.get(1)?.some(m => m.hot), 'A7-5: active phrase highlight present before edit');

  // Edit subtitles: active highlight and stale items must be cleared!
  ph = M.__render(() => M.usePhrases(rec2, lines2));
  await new Promise(r => setTimeout(r, 20));
  ph = M.__render(() => M.usePhrases(rec2, lines2));
  assert.equal(ph.active, null, 'A7-5: active phrase cleared after subtitle edit');
  assert.equal(ph.state, null, 'A7-5: stale phrase items cleared after subtitle edit');
  assert.equal(ph.marks.size, 0, 'A7-5: stale phrase marks cleared after subtitle edit');
});

// --- A7-6: After subtitle edit (hasMedia unchanged), summary card uses new line times, missing line refuses stale card, and onWord uses new lines ---
await check('A7-6', async () => {
  store.clear();
  globalThis.__rfLookupCalls.length = 0;
  globalThis.__rfSaveCalls.length = 0;
  globalThis.__rfDef = { word: null, loading: false, dict: null, data: null };

  const rec = mkRecord('lk-1', '');
  const lines1 = [
    { id: 1, startTime: 1, endTime: 3, text: 'Alpha original' },
    { id: 2, startTime: 4, endTime: 7, text: 'Beta target original' },
    { id: 3, startTime: 8, endTime: 10, text: 'Gamma original' },
  ];
  const lines2 = [
    { id: 1, startTime: 1, endTime: 3, text: 'Alpha edited' },
    { id: 2, startTime: 14, endTime: 19, text: 'Beta target edited' },
    { id: 3, startTime: 20, endTime: 23, text: 'Gamma edited' },
  ];
  const lines3 = [
    { id: 99, startTime: 0, endTime: 2, text: 'Replacement line only' },
  ];
  const activity = { current: 0 };
  const lineClip = () => {};

  M.__reset();
  let lk = M.__render(() => M.useReaderLookup({
    record: rec, lines: lines1, dictLang: 'en', ja: false, hasMedia: true, autoClip: false, lineClip, activity,
  }));
  // Look up "target" on line 2 (startTime=4, endTime=7).
  lk.onWord('target', lines1[1]);
  globalThis.__rfDef = {
    word: 'target',
    loading: false,
    context: lines1[1].text,
    dict: [{ word: 'target', senses: [{ text: ['目标'] }] }],
    data: null,
  };
  lk = M.__render(() => M.useReaderLookup({
    record: rec, lines: lines1, dictLang: 'en', ja: false, hasMedia: true, autoClip: false, lineClip, activity,
  }));
  assert.equal(lk.words.length, 1);
  assert.ok(lk.words[0].fields, 'A7-6: lookup fields recorded');

  // Edit subtitles (same hasMedia=true): line id 2 now has startTime=14, endTime=19, text='Beta target edited'.
  lk = M.__render(() => M.useReaderLookup({
    record: rec, lines: lines2, dictLang: 'en', ja: false, hasMedia: true, autoClip: false, lineClip, activity,
  }));
  assert.equal(lk.words[0].line.startTime, 14, 'A7-6: words[0].line mapped to new startTime');
  assert.equal(lk.words[0].line.endTime, 19, 'A7-6: words[0].line mapped to new endTime');
  assert.equal(lk.words[0].line.text, 'Beta target edited', 'A7-6: words[0].line mapped to new text');

  // Keep card from summary -> must save with NEW line times & text, NOT old 4..7!
  lk.keepOne(lk.words[0]);
  assert.equal(globalThis.__rfSaveCalls.length, 1, 'A7-6: keepOne saved card');
  assert.equal(globalThis.__rfSaveCalls[0].ref.start, 14, 'A7-6: card saved with new startTime');
  assert.equal(globalThis.__rfSaveCalls[0].ref.end, 19, 'A7-6: card saved with new endTime');
  assert.equal(globalThis.__rfSaveCalls[0].ref.text, 'Beta target edited', 'A7-6: card saved with new text');

  // Calling onWord after subtitle edit (hasMedia unchanged!) must see new `lines2` for aroundOf!
  globalThis.__rfLookupCalls.length = 0;
  lk.onWord('edited', lines2[1]);
  assert.equal(globalThis.__rfLookupCalls.length, 1);
  assert.equal(
    globalThis.__rfLookupCalls[0].around,
    'Alpha edited\nGamma edited',
    'A7-6: onWord closure updated with new lines for aroundOf',
  );

  // If line id 2 disappears completely in lines3, keepOne / keepAll / keepWord must NOT save with stale times!
  globalThis.__rfSaveCalls.length = 0;
  lk = M.__render(() => M.useReaderLookup({
    record: rec, lines: lines3, dictLang: 'en', ja: false, hasMedia: true, autoClip: false, lineClip, activity,
  }));
  assert.equal(lk.words[0].stale, true, 'A7-6: word whose line disappeared is marked stale');
  lk.keepOne(lk.words[0]);
  lk.keepAll();
  lk.keepWord('target', 'def', '', '');
  assert.equal(globalThis.__rfSaveCalls.length, 0, 'A7-6: refuses to create card with stale timestamps when line id is gone');
});

if (failures.length > 0) {
  throw new Error(`reader-fix failed (${failures.length}):\n` + failures.join('\n'));
}
console.log('reader-fix: all checks passed');
