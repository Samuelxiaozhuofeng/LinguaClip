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

console.log('mobile reader phone ok');
