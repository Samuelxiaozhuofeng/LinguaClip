/**
 * Unit tests for mobile M2.3 reader & touch long-press phrase selection pure logic
 * (mobile/reader/phrasePick.ts) and picked-sense card extraction (mobile/useWordLookup.ts).
 * Run with: node mobile/test-reader-phone.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `mobile-reader-phone-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './mobile/reader/phrasePick';
      export { tokenizeText, TokenType } from './utils/textTokenizer';
      export { firstFields, phraseSaveFields } from './mobile/useWordLookup';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  alias: {
    '@tauri-apps/plugin-http': './mobile/platform/http.ts',
  },
});

const {
  normalizeRange,
  expandRangeByHandle,
  extractPhraseText,
  selectedWordCount,
  isIndexInRange,
  isPhraseText,
  sliceTextByMarks,
  tokenizeText,
  TokenType,
  firstFields,
  phraseSaveFields,
} = await import(out);

const toPickTokens = line =>
  tokenizeText(line).map(t => ({ text: t.value, isWord: t.type === TokenType.WORD }));

// 1. normalizeRange bounds & ordering
assert.deepEqual(normalizeRange(4, 2, 10), [2, 4]);
assert.deepEqual(normalizeRange(-3, 99, 5), [0, 4]);
assert.equal(normalizeRange(0, 1, 0), null);
assert.equal(normalizeRange(1.5, 2, 5), null);

// 2. expandRangeByHandle normal drag & crossing flip
assert.deepEqual(expandRangeByHandle([2, 4], 'end', 6, 8), [2, 6]);
assert.deepEqual(expandRangeByHandle([2, 4], 'start', 0, 8), [0, 4]);
assert.deepEqual(expandRangeByHandle([2, 4], 'start', 6, 8), [4, 6], 'start dragged past end flips cleanly');
assert.deepEqual(expandRangeByHandle([2, 4], 'end', 0, 8), [0, 2], 'end dragged before start flips cleanly');
assert.deepEqual(expandRangeByHandle([2, 4], 'end', 99, 5), [2, 4], 'clamped to token count');

// 3. extractPhraseText preserves exact original substring (spaces, apostrophes, punctuation inside)
const enLine = "I couldn't figure it out, honestly.";
const enTokens = toPickTokens(enLine);
// Tokens: 0:"I", 1:" ", 2:"couldn't", 3:" ", 4:"figure", 5:" ", 6:"it", 7:" ", 8:"out", 9:",", 10:" ", 11:"honestly", 12:"."
assert.equal(extractPhraseText(enTokens, 4, 8), 'figure it out');
assert.equal(extractPhraseText(enTokens, 8, 4), 'figure it out', 'reversed indices produce same phrase');
assert.equal(extractPhraseText(enTokens, 2, 4), "couldn't figure");
assert.equal(selectedWordCount(enTokens, 4, 8), 3);
assert.equal(selectedWordCount(enTokens, 4, 4), 1);
assert.equal(isIndexInRange(6, [4, 8]), true);
assert.equal(isIndexInRange(2, [4, 8]), false);
assert.equal(isIndexInRange(4, null), false);

// 4. Japanese substring extraction without inserting spaces
const jaTokens = [
  { text: '気', isWord: true },
  { text: 'を', isWord: true },
  { text: 'つけて', isWord: true },
  { text: 'ね', isWord: true },
];
assert.equal(extractPhraseText(jaTokens, 0, 2), '気をつけて');
assert.equal(selectedWordCount(jaTokens, 0, 2), 3);

// 5. isPhraseText detection
assert.equal(isPhraseText('figure out', false), true);
assert.equal(isPhraseText('figure', false), false);
assert.equal(isPhraseText('  pick up  ', false), true);
assert.equal(isPhraseText('', false), false);

// 6. sliceTextByMarks: hot phrase + passive mark + partial overlap
const segs = sliceTextByMarks('picked it up quickly', 10, [
  { from: 10, to: 22, hot: true },
  { from: 23, to: 30, hot: false },
]);
assert.deepEqual(segs, [
  { text: 'picked it up', hot: true, marked: true },
  { text: ' ', hot: false, marked: false },
  { text: 'quickly', hot: false, marked: true },
]);
assert.deepEqual(sliceTextByMarks('hello', 0, []), [{ text: 'hello', hot: false, marked: false }]);

// 7. firstFields prefers AI-picked sense over sense #1, and falls back to AI when dict is null
const mockLine = { id: 1, startTime: 0, endTime: 2, text: 'We have to figure it out.' };
const mockDict = [{
  word: 'figure out',
  source: 'youdao',
  senses: [
    { pos: 'v.', text: ['to calculate'], examples: [] },
    { pos: 'v.', text: ['to understand or solve'], examples: [] },
  ],
}];
const pickedCard = firstFields({
  word: 'figure out',
  line: mockLine,
  around: '',
  lang: 'en',
  phrase: true,
  loading: false,
  dict: mockDict,
  ai: null,
  aiBusy: false,
  aiError: '',
  picked: 2,
  pickNote: '这里是“弄明白、解决”的意思',
  pickCulture: '口语常用短语。',
  error: '',
});
assert.ok(pickedCard.definition.includes('understand or solve'), 'picked sense #2 chosen');
assert.ok(pickedCard.ai.includes('弄明白') && pickedCard.ai.includes('口语常用短语'));

const aiOnlyCard = firstFields({
  word: 'break a leg',
  line: mockLine,
  around: '',
  lang: 'en',
  phrase: true,
  loading: false,
  dict: null,
  ai: { word: 'break a leg', partOfSpeech: 'idiom', definition: '祝你好运', culture: '源自戏剧界迷信说法。' },
  aiBusy: false,
  aiError: '',
  picked: null,
  error: 'notFound',
});
assert.ok(aiOnlyCard.definition.includes('祝你好运'));
assert.equal(aiOnlyCard.ai, '源自戏剧界迷信说法。');

// 8. phraseSaveFields allows saving a dragged phrase with empty definition when neither dict nor AI answered
const basePhraseDef = {
  word: 'come what may',
  line: mockLine,
  around: '',
  lang: 'en',
  phrase: true,
  loading: false,
  dict: null,
  ai: null,
  aiBusy: false,
  aiError: '',
  picked: null,
  error: 'notFound',
};
assert.equal(phraseSaveFields({ ...basePhraseDef, phrase: false }), null, 'non-phrase returns null');
assert.equal(phraseSaveFields({ ...basePhraseDef, loading: true }), null, 'still loading disables save');
assert.equal(phraseSaveFields({ ...basePhraseDef, aiBusy: true }), null, 'AI still busy disables save');
assert.deepEqual(
  phraseSaveFields(basePhraseDef),
  { definition: '', example: '', ai: '' },
  'finished phrase lookup with no dict and no AI still yields saveable empty fields',
);
assert.ok(
  phraseSaveFields({ ...basePhraseDef, dict: mockDict })?.definition.includes('calculate'),
  'phraseSaveFields still prefers dict/AI meaning when present',
);

// 9. Item 1 (Mobile reader): useLineTools calls patchTransCacheOnTextEdit, immediately nulls edited line in trans,
//    rejects stale TransJob on srt/to mismatch, and upgrades legacy cache missing lineHashes on exact hit.
{
  const ls = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = { getItem: k => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) };
  ls.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123456', model: 'm' }));
  globalThis.__mCache = new Map();
  globalThis.__mFetch = async () => ({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['新译1'] }) } }] }) });

  const hookOut = join(tmpdir(), `mobile-reader-tools-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `
        export { useLineTools, useReadTrans } from './mobile/reader/useLineTools';
        export * from './pro/transPrep';
        export { __reset, __render } from 'react';
      `,
      resolveDir: '.',
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: hookOut,
    logLevel: 'error',
    plugins: [{
      name: 'stub-mobile-reader-env',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'shim' }));
        b.onLoad({ filter: /^react-shim$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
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
            export const createContext = (v) => ({ _v: v });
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
            export const useSyncExternalStore = (_s, g) => g();
          `,
        }));
        b.onResolve({ filter: /\/desktop$|^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'desktop-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'desktop-stub' }, () => ({
          loader: 'js',
          contents: `
            export const readCacheText = async (id, kind) => globalThis.__mCache.get(id + '.' + kind) ?? null;
            export const writeCacheText = async (id, kind, text) => { globalThis.__mCache.set(id + '.' + kind, text); };
            export const fetch = (...a) => globalThis.__mFetch(...a);
            export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
            export const readBinaryFile = async () => new Uint8Array();
            export const installJaDict = async () => {};
            export const removeJaDict = async () => {};
            export const onJaDictProgress = async () => () => {};
            export const abortAiChat = async () => {};
            export const streamAiChat = async () => { throw new Error('no stream'); };
          `,
        }));
        b.onResolve({ filter: /backClose$/ }, () => ({ path: 'back-stub', namespace: 'back-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'back-stub' }, () => ({ loader: 'js', contents: 'export const useBackClose = () => {};' }));
        b.onResolve({ filter: /WordSheet$/ }, () => ({ path: 'ws-stub', namespace: 'ws-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'ws-stub' }, () => ({ loader: 'js', contents: 'export const MobileTutorContext = { _v: null };' }));
      },
    }],
  });

  const MH = await import(hookOut);
  try {
    const srt1 = '1\n00:00:00,000 --> 00:00:02,000\nAlpha line\n\n2\n00:00:02,000 --> 00:00:04,000\nBeta line\n\n3\n00:00:04,000 --> 00:00:06,000\nGamma line';
    const srt2 = '1\n00:00:00,000 --> 00:00:02,000\nAlpha line\n\n2\n00:00:02,000 --> 00:00:04,000\nBeta edited\n\n3\n00:00:04,000 --> 00:00:06,000\nGamma line';
    const rec = { id: 'm-rec1', displayName: 'ep1', videoFileName: 'ep1.mp3', subtitleFileName: 'ep1.srt', subtitleText: srt1, currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 3, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0 };

    // Legacy trans.json without lineHashes
    await MH.writeTransCache('m-rec1', ['Alpha line', 'Beta line', 'Gamma line'], 'zh', ['甲', '乙', '丙']);
    const legacy = JSON.parse(globalThis.__mCache.get('m-rec1.trans'));
    delete legacy.lineHashes;
    globalThis.__mCache.set('m-rec1.trans', JSON.stringify(legacy));

    let aiSentLines = [];
    globalThis.__mFetch = async (_u, init) => {
      const n = (JSON.parse(init.body).messages[0].content.match(/^\d+\t/gm) ?? []).length;
      aiSentLines.push(n);
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['乙改'] }) } }] }) };
    };

    MH.__reset();
    let res = MH.__render(() => {
      const tools = MH.useLineTools({ record: rec, dictLang: 'en', onPause: () => {} });
      const tr = MH.useReadTrans(rec.id, tools.lines, 'zh', true);
      return { tools, tr };
    });
    await new Promise(r => setTimeout(r, 20));
    res = MH.__render(() => {
      const tools = MH.useLineTools({ record: rec, dictLang: 'en', onPause: () => {} });
      const tr = MH.useReadTrans(rec.id, tools.lines, 'zh', true);
      return { tools, tr };
    });
    assert.deepEqual(res.tr.trans, ['甲', '乙', '丙'], 'Item1 mobile: legacy cache loaded');
    assert.equal(aiSentLines.length, 0, 'Item1 mobile: 0 AI calls on exact legacy hit');
    const upgradedMobile = JSON.parse(globalThis.__mCache.get('m-rec1.trans'));
    assert.ok(Array.isArray(upgradedMobile.lineHashes) && upgradedMobile.lineHashes.length === 3, 'Item1 mobile: legacy cache upgraded with lineHashes');

    // Edit line 1 via useLineTools.onSavedEdit -> edited line immediately nulled in UI trans & only 1 line sent to AI
    res.tools.startEdit(res.tools.lines[1]);
    res = MH.__render(() => {
      const tools = MH.useLineTools({ record: rec, dictLang: 'en', onPause: () => {} });
      const tr = MH.useReadTrans(rec.id, tools.lines, 'zh', true);
      return { tools, tr };
    });
    const nextLines = res.tools.lines.map((l, i) => (i === 1 ? { ...l, text: 'Beta edited' } : l));
    // Hold AI response so we can inspect trans right after edit before AI finishes
    let releaseEditAi;
    globalThis.__mFetch = (_u, init) => new Promise(resolve => {
      const n = (JSON.parse(init.body).messages[0].content.match(/^\d+\t/gm) ?? []).length;
      aiSentLines.push(n);
      releaseEditAi = () => resolve({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['乙改'] }) } }] }) });
    });
    res.tools.onSavedEdit({ ok: true, subtitleText: srt2, lines: nextLines, subsAt: 10, subsBy: 'dev', remapped: false });
    res = MH.__render(() => {
      const tools = MH.useLineTools({ record: rec, dictLang: 'en', onPause: () => {} });
      const tr = MH.useReadTrans(rec.id, tools.lines, 'zh', true);
      return { tools, tr };
    });
    assert.deepEqual(res.tr.trans, ['甲', null, '丙'], 'Item1 mobile: edited line immediately nulled in displayed trans while untouched lines stay');
    await new Promise(r => setTimeout(r, 30));
    assert.deepEqual(aiSentLines, [1], 'Item1 mobile: only the 1 edited line sent to AI');
    releaseEditAi?.();
    await new Promise(r => setTimeout(r, 20));
    res = MH.__render(() => {
      const tools = MH.useLineTools({ record: rec, dictLang: 'en', onPause: () => {} });
      const tr = MH.useReadTrans(rec.id, tools.lines, 'zh', true);
      return { tools, tr };
    });
    assert.deepEqual(res.tr.trans, ['甲', '乙改', '丙'], 'Item1 mobile: translated edited line merged cleanly');
  } finally {
    MH.__reset();
    globalThis.localStorage = prevLS;
  }
}

// 10. A7-3 (mobile/ways/Read.tsx honors manual record.lang via resolveDictLang) & A7-7 (KeywordsCard hides cached keywords when autoKeywords is default off)
{
  const ls = new Map();
  const prevLS = globalThis.localStorage;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.localStorage = {
    getItem: k => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => { ls.set(k, String(v)); },
    removeItem: k => { ls.delete(k); },
  };
  globalThis.window = {
    setTimeout: (...a) => globalThis.setTimeout(...a),
    clearTimeout: (...a) => globalThis.clearTimeout(...a),
  };
  globalThis.requestAnimationFrame = fn => globalThis.setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = id => globalThis.clearTimeout(id);
  globalThis.__mrCache = new Map();
  globalThis.__mrLookupLangs = [];

  const phoneFixOut = join(tmpdir(), `mobile-reader-fix-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `
        export { ReadWay } from './mobile/ways/Read.tsx';
        export { KeywordsCard } from './mobile/reader/KeywordsCard.tsx';
        export { hashSrt } from './utils/aiDrills.ts';
        export { __reset, __render } from 'react';
      `,
      resolveDir: '.',
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    outfile: phoneFixOut,
    logLevel: 'error',
    plugins: [{
      name: 'stub-mobile-read-fix',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'shim' }));
        b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx-runtime', namespace: 'shim' }));
        b.onLoad({ filter: /^react$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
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
            export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
            export const Fragment = Symbol.for('react.fragment');
            export const memo = c => c;
            export const createContext = v => ({ _v: v });
            export const useContext = c => c?._v ?? null;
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
            export const useSyncExternalStore = (_s, g) => g();
            export default { createElement, Fragment, memo, createContext, useContext, useState, useRef, useMemo, useCallback, useEffect, useSyncExternalStore };
          `,
        }));
        b.onLoad({ filter: /^jsx-runtime$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `import { createElement, Fragment } from 'react'; export { Fragment }; export const jsx = (t, p) => createElement(t, p, p?.children); export const jsxs = jsx; export const jsxDEV = jsx;`,
        }));
        b.onResolve({ filter: /\/desktop$|^@tauri-apps\// }, a => ({ path: a.path, namespace: 'desktop-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'desktop-stub' }, () => ({
          loader: 'js',
          contents: `
            export const readCacheText = async (id, kind) => globalThis.__mrCache.get(id + '.' + kind) ?? null;
            export const writeCacheText = async (id, kind, text) => { globalThis.__mrCache.set(id + '.' + kind, text); };
            export const fetch = async () => ({ ok: false, status: 500, text: async () => '' });
            export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
            export const readBinaryFile = async () => new Uint8Array();
            export const installJaDict = async () => {};
            export const removeJaDict = async () => {};
            export const onJaDictProgress = async () => () => {};
            export const abortAiChat = async () => {};
            export const streamAiChat = async () => { throw new Error('no stream'); };
            const noop = async () => null;
            export { noop as dictCheck, noop as dictDownload, noop as dictImport, noop as dictList, noop as dictLookup, noop as dictMove, noop as dictRemove, noop as dictUpdate, noop as onDictProgress, noop as pickDictZip };
          `,
        }));
        b.onResolve({ filter: /mobile\/useWordLookup$|\.\.\/useWordLookup$/ }, () => ({ path: 'wlookup', namespace: 'stub' }));
        b.onLoad({ filter: /^wlookup$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            export const useWordLookup = (lang) => {
              globalThis.__mrLookupLangs.push(lang);
              return { def: null, lookup: async () => {}, explain: undefined, close: () => {}, keep: async () => 'saved' };
            };
            export const saveWordCard = async () => 'saved';
          `,
        }));
        b.onResolve({ filter: /mobile\/platform\/wordPlatform$|\.\.\/platform\/wordPlatform$/ }, () => ({ path: 'wplat', namespace: 'stub' }));
        b.onLoad({ filter: /^wplat$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `export const CAN_SPEAK_WORD = false; export const speakWordAux = async () => false;`,
        }));
        b.onResolve({ filter: /utils\/review$/ }, () => ({ path: 'rev', namespace: 'stub' }));
        b.onLoad({ filter: /^rev$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `export const getAllCards = async () => []; export const wordCardId = (v, s, w) => v + '|' + s.toFixed(2) + '|' + w.toLowerCase();`,
        }));
        b.onResolve({ filter: /hooks\/useSavedLines$/ }, () => ({ path: 'saved', namespace: 'stub' }));
        b.onLoad({ filter: /^saved$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `export const useSavedLines = () => ({ savedIds: new Set(), toggleSave: () => {} });`,
        }));
        b.onResolve({ filter: /utils\/japanese$/ }, () => ({ path: 'ja', namespace: 'stub' }));
        b.onLoad({ filter: /^ja$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `export const downloadJa = async () => {}; export const loadJa = async () => false; export const useJaState = () => ({ ready: false, running: false, pct: 0 }); export const useJaVersion = () => 0; export const hasKana = () => false; export const jaLemma = w => w;`,
        }));
        b.onResolve({ filter: /utils\/jaSegments$/ }, () => ({ path: 'jaseg', namespace: 'stub' }));
        b.onLoad({ filter: /^jaseg$/, namespace: 'stub' }, () => ({ loader: 'js', contents: `export const settleSplits = async () => {};` }));
        b.onResolve({ filter: /utils\/today$/ }, () => ({ path: 'today', namespace: 'stub' }));
        b.onLoad({ filter: /^today$/, namespace: 'stub' }, () => ({ loader: 'js', contents: `export const recordLedgerMetric = async () => {}; export const getToday = () => ({ date: '', lines: 0, sec: 0 });` }));
        b.onResolve({ filter: /mobile\/reader\/useReaderPlayer$|\.\.\/reader\/useReaderPlayer$/ }, () => ({ path: 'rplayer', namespace: 'stub' }));
        b.onLoad({ filter: /^rplayer$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            export const ReaderAudio = () => null;
            export const useReaderPlayer = () => ({ current: 0, playing: false, ready: true, mode: 'continuous', rate: 1, errorCode: '', holdEndCount: 0, pause: () => {}, toggle: () => {}, setMode: () => {}, setRate: () => {}, focusLine: () => {}, playLine: () => {} });
          `,
        }));
        b.onResolve({ filter: /mobile\/ShadowingBar$|\.\.\/ShadowingBar$/ }, () => ({ path: 'shadow', namespace: 'stub' }));
        b.onLoad({ filter: /^shadow$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `export const MobileShadowingBar = () => null; export const useMobileShadowing = () => ({ enabled: false, gapOn: false });`,
        }));
        b.onResolve({ filter: /mobile\/reader\/(ReaderDock|PhrasesCard|ReadLine)$|\.\.\/reader\/(ReaderDock|PhrasesCard|ReadLine)$|mobile\/WordSheet$|\.\.\/WordSheet$|mobile\/ways\/BreakdownSheet$|\.\/BreakdownSheet$|components\/SubtitleEditModal$|mobile\/backClose$|\.\.\/backClose$/ }, a => ({ path: a.path, namespace: 'ui-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'ui-stub' }, () => ({
          loader: 'js',
          contents: `
            export default function Stub() { return null; }
            export const ReaderDock = () => null;
            export const PhrasesCard = () => null;
            export const useReaderPhrases = () => ({ state: null, active: null, setActive: () => {}, marks: new Map(), marksOn: false, setMarks: () => {}, retry: () => {} });
            export const ReadLine = () => null;
            export const WordSheet = () => null;
            export const MobileTutorContext = { _v: null };
            export const BreakdownSheet = () => null;
            export const useBackClose = () => {};
          `,
        }));
      },
    }],
  });

  const MF = await import(phoneFixOut);
  const errs = [];
  try {
    // A7-3: English subtitles that detectLang guesses as 'en', but user manually set record.lang = 'no'
    try {
      const enSrt =
        '1\n00:00:01,000 --> 00:00:03,000\nThe quick brown fox is in the house and with a friend.\n\n' +
        '2\n00:00:04,000 --> 00:00:06,000\nThat was for you and we have to go to the park.';
      const manualRec = {
        id: 'm-lang-1', displayName: 'Manual Lang', videoFileName: 'ep.mp3', subtitleFileName: 'ep.srt',
        subtitleText: enSrt, lang: 'no', currentSubtitleIndex: 0, currentSectionIndex: 0,
        totalSubtitles: 2, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
      };
      globalThis.__mrLookupLangs.length = 0;
      MF.__reset();
      MF.__render(() => MF.ReadWay({ record: manualRec, startSec: 0, onPos: () => {}, noAudio: true }));
      assert.equal(globalThis.__mrLookupLangs.at(-1), 'no', 'A7-3 mobile Read: manual record.lang ("no") wins over detectLang ("en")');
    } catch (e) { errs.push(e); console.error('[FAIL A7-3 mobile Read]', e?.message ?? e); }

    // A7-7: KeywordsCard must NOT show cached keywords when autoKeywords is unset (default off) or false; shows only when true
    try {
      const kwSrt = '1\n00:00:01,000 --> 00:00:03,000\nShe ran to the station quickly.';
      const kwLines = [{ id: 1, startTime: 1, endTime: 3, text: 'She ran to the station quickly.' }];
      const kwRec = {
        id: 'm-kw-1', displayName: 'KW', videoFileName: 'ep.mp3', subtitleFileName: 'ep.srt',
        subtitleText: kwSrt, currentSubtitleIndex: 0, currentSectionIndex: 0,
        totalSubtitles: 1, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
      };
      globalThis.__mrCache.set('m-kw-1.keywords', JSON.stringify({
        v: 1,
        srt: MF.hashSrt(kwLines.map(l => l.text).join('\n')),
        lang: 'zh',
        summary: 'A cached summary.',
        words: [{ line: 0, start: 1, word: 'station', at: 15, meaning: '车站', note: '' }],
      }));

      // Default off (autoKeywords undefined): must stay hidden (return null)!
      ls.clear();
      MF.__reset();
      MF.__render(() => MF.KeywordsCard({ record: kwRec, lines: kwLines, lang: 'en', onJumpLine: () => {} }));
      await new Promise(r => setTimeout(r, 20));
      const treeDefault = MF.__render(() => MF.KeywordsCard({ record: kwRec, lines: kwLines, lang: 'en', onJumpLine: () => {} }));
      assert.equal(treeDefault, null, 'A7-7: KeywordsCard stays hidden when autoKeywords is default off (undefined)');

      // Explicitly off (autoKeywords: false): must stay hidden!
      ls.set('linguaclip_ai_config', JSON.stringify({ autoKeywords: false }));
      MF.__reset();
      MF.__render(() => MF.KeywordsCard({ record: kwRec, lines: kwLines, lang: 'en', onJumpLine: () => {} }));
      await new Promise(r => setTimeout(r, 20));
      const treeOff = MF.__render(() => MF.KeywordsCard({ record: kwRec, lines: kwLines, lang: 'en', onJumpLine: () => {} }));
      assert.equal(treeOff, null, 'A7-7: KeywordsCard stays hidden when autoKeywords is false');

      // Explicitly on (autoKeywords: true): shows cached keywords!
      ls.set('linguaclip_ai_config', JSON.stringify({ autoKeywords: true }));
      MF.__reset();
      MF.__render(() => MF.KeywordsCard({ record: kwRec, lines: kwLines, lang: 'en', onJumpLine: () => {} }));
      await new Promise(r => setTimeout(r, 20));
      const treeOn = MF.__render(() => MF.KeywordsCard({ record: kwRec, lines: kwLines, lang: 'en', onJumpLine: () => {} }));
      assert.equal(treeOn?.props?.['data-testid'], 'reader-keywords-card', 'A7-7: KeywordsCard renders cached keywords when autoKeywords is true');
    } catch (e) { errs.push(e); console.error('[FAIL A7-7]', e?.message ?? e); }

    if (errs.length) throw errs[0];
  } finally {
    MF.__reset();
    globalThis.localStorage = prevLS;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
}

console.log('mobile reader phone ok');
