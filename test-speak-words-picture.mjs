/**
 * Verifies Speak Drill ("我的生词") picture-word support:
 * - Picture cards with sentence+meaning selectable; without labeled `图片词，没有例句` (never `原视频已删`)
 * - `start = -1` lookup cards match by sentence BEFORE same-word items and never borrow dict HTML/examples
 * - Non-default single-language picture libraries (e.g. `fr` in `zh` UI) auto-select their own lang
 * - Enter inside `emptyLibrary` words panel runs words drill instead of opening starter material
 * Run with: node test-speak-words-picture.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
let env = { dbs: new Map(), ls: new Map() };
const getStoreMap = (dbName, storeName) => {
  let dbMap = env.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); env.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
};
class FakeIDBDatabase {
  constructor(name) { this.name = name; this.objectStoreNames = { contains: s => !!env.dbs.get(this.name)?.has(s) }; }
  close() {}
  createObjectStore(s) { getStoreMap(this.name, s); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snap = env;
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() { this._finished = true; queueMicrotask(() => this.onabort?.()); },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); } catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req }); this._finished = true; this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: s => {
        if (!names.includes(s)) throw new Error(`Store ${s} missing`);
        const map = () => getStoreMap(this.name, s);
        return {
          get: k => tx._schedule(() => clone(map().get(k))),
          getAll: () => tx._schedule(() => Array.from(map().values(), clone)),
          put: v => tx._schedule(() => { map().set(v.id, clone(v)); return v.id; }),
          delete: k => tx._schedule(() => { map().delete(k); }),
          clear: () => tx._schedule(() => { map().clear(); }),
        };
      },
    };
    return tx;
  }
}
globalThis.indexedDB = {
  open(name) {
    const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => { req.result = new FakeIDBDatabase(name); req.onupgradeneeded?.({ target: req }); req.onsuccess?.({ target: req }); });
    return req;
  },
};
globalThis.localStorage = {
  getItem: k => (env.ls.has(k) ? env.ls.get(k) : null),
  setItem: (k, v) => { env.ls.set(k, String(v)); },
  removeItem: k => { env.ls.delete(k); },
  clear: () => { env.ls.clear(); },
  key: i => Array.from(env.ls.keys())[i] ?? null,
  get length() { return env.ls.size; },
};

const out = join(tmpdir(), `speak-words-pic-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/speakDrill/index';
      export * from './utils/speakDrill/wordsPick';
      export * from './utils/speakDrill/picker';
      export * from './utils/speakDrill/pictureWords';
      export * from './utils/speakDrill/schedule';
      export * from './utils/speakDrill/store';
      export { findPictureItemForCard } from './utils/picture/crossModule';
      export * as Review from './utils/review';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const invoke = async () => { throw new Error('no-tauri'); };
          export const convertFileSrc = p => p;
          export const listen = async () => () => {};
          export const open = async () => null;
          export const save = async () => null;
          export const readTextFile = async () => '';
          export const readFile = async () => new Uint8Array();
          export const writeTextFile = async () => {};
          export const exists = async () => false;
          export const appDataDir = async () => '/tmp';
          export const homeDir = async () => '/tmp';
          export const join = async (...p) => p.join('/');
          export const openUrl = async () => {};
          export const revealItemInDir = async () => {};
          export const getVersion = async () => '0.10.0';
          export const getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: async () => {} });
          export const getCurrentWebview = () => ({ setZoom: async () => {} });
          export const check = async () => null;
          export const relaunch = async () => {};
          export const fetch = globalThis.fetch;
        `,
        loader: 'js',
      }));
    },
  }],
});

const M = await import(out);
const makeWordCard = ({ videoId = 'img-en-kitchen', videoName = 'Kitchen Scene', start = 2, end = 2, word = 'kettle', text = 'kettle', example = '', createdAt = 100 }) => {
  const card = M.Review.newCard({ id: `${videoId}|${start}|w|${word}`, deck: 'word', videoId, videoName, text, start, end, word, definition: word, example }, 'lookup', createdAt);
  card.createdAt = createdAt;
  return card;
};
const kitchenRec = {
  id: 'img-en-kitchen',
  displayName: 'Kitchen Scene',
  fileName: '', videoFileName: '', videoPath: '', subtitleText: '',
  mediaKind: 'image', lang: 'en',
  currentSectionIndex: 0, currentSubtitleIndex: 0, totalSections: 0, completionRate: 0,
  dateAdded: 1_000, lastPracticed: 1_000, totalPracticeTime: 0,
  picture: {
    image: '11111111111111111111111111111111.jpg', level: 'daily', rev: 1, nextSlot: 6,
    items: [
      { slot: 2, word: 'kettle', meaning: '水壶', box: [100, 200, 300, 400], sentence: 'Boil water in the kettle.', sentenceMeaning: '用电水壶烧水。' },
      { slot: 3, word: 'cup', meaning: '杯子', box: [50, 50, 150, 150], sentence: 'Pass me the blue cup.', sentenceMeaning: '把蓝杯子递给我。' },
      { slot: 5, word: 'fork', meaning: '餐叉', box: [400, 500, 600, 700] },
    ],
  },
};

// 1. Listing & merging + pictureNoSentence + start=-1 dict HTML / orphan handling
{
  const cKettle = makeWordCard({ start: 2, end: 2, word: 'kettle', text: 'Boil water in the kettle.', example: '用电水壶烧水。', createdAt: 500 });
  const cBoil = makeWordCard({ start: -1, end: -1, word: 'boil', text: 'Boil water in the kettle.', example: '<i>Boil an egg.</i> 煮个蛋。', createdAt: 450 });
  const cFork = makeWordCard({ start: 5, end: 5, word: 'fork', text: 'fork', createdAt: 400 });
  const cOrphanExSlot = makeWordCard({ videoId: 'img-en-gone', videoName: 'Old', start: -1, end: -1, word: 'carefully', text: 'Check the toast carefully.', example: '<i>Drive carefully.</i>', createdAt: 350 });
  const cOrphanPlain = makeWordCard({ videoId: 'img-en-gone', videoName: 'Old', start: 1, end: 1, word: 'toast', text: 'Check the toast carefully.', example: '仔细看着烤面包。', createdAt: 300 });
  const cOrphanNoEx = makeWordCard({ videoId: 'img-en-gone', videoName: 'Old', start: 2, end: 2, word: 'mug', text: 'mug', createdAt: 200 });

  const listed = await M.listDrillWordsData('en', {
    listVideos: async () => [kitchenRec],
    getCards: async () => [cKettle, cBoil, cFork, cOrphanExSlot, cOrphanPlain, cOrphanNoEx],
  });
  assert.equal(listed.some(x => x.videoMissing), false, 'never mark picture card videoMissing');
  assert.deepEqual(
    listed.map(x => [x.word, Boolean(x.pictureNoSentence), x.start]),
    [['kettle', false, 2], ['boil', false, 2], ['fork', true, 5], ['carefully', true, -1], ['toast', false, 1], ['mug', true, 2]],
  );

  const plan = await M.buildWordsRoundData('en', { size: 10 }, {
    listVideos: async () => [kitchenRec],
    getCards: async () => [cKettle, cBoil, makeWordCard({ start: 3, end: 3, word: 'cup', text: 'Pass me the blue cup.', createdAt: 420 }), cFork, cOrphanPlain],
    readExcluded: async () => ({ [M.lineDrillKey('img-en-kitchen', 3)]: 999 }),
    hasAi: () => false,
    uiLang: 'zh', // Chinese hints are shown as-is in the Chinese UI (en UI re-makes them: test-speak-drill-cap.mjs)
  });
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].kind, 'picture');
  assert.equal(plan.items[0].reasonLabel, 'kettle / boil');
  assert.equal(plan.items[0].zh, '用电水壶烧水。');
  assert.equal(plan.items[0].pictureImage, '11111111111111111111111111111111.jpg');
  assert.deepEqual(plan.items[0].pictureBox, [100, 200, 300, 400]);
  assert.equal(plan.items[1].zh, '仔细看着烤面包。');
  assert.equal(plan.items[1].pictureImage, undefined);

  let cardNoteCalls = 0;
  const api = M.createSpeakDrillApi({ now: () => 12345, saveCardNote: async () => { cardNoteCalls++; return true; } });
  await api.saveComment(plan.items[0], { verdict: 'natural', note: 'good', phrase: 'boil water', phraseZh: '烧水' });
  assert.equal(cardNoteCalls, 0);
  const notes = await M.readSpeakNotes();
  assert.equal(notes[plan.items[0].key]?.[0]?.note, 'good');
}

// 2. Astra P2 #3 & #4 regressions: sentence-first match on start=-1 & reject dict example fallback when sentenceMeaning missing
{
  const frRec = {
    id: 'img-fr-table', displayName: 'Table', fileName: '', videoFileName: '', videoPath: '', subtitleText: '',
    mediaKind: 'image', lang: 'fr', currentSectionIndex: 0, currentSubtitleIndex: 0, totalSections: 0, completionRate: 0,
    dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
    picture: {
      image: '22222222222222222222222222222222.jpg', level: 'daily', rev: 1, nextSlot: 5,
      items: [
        { slot: 1, word: 'tasse', meaning: '杯子', box: [10, 10, 100, 100], sentence: 'Verse de l’eau dans la tasse.' },
        { slot: 2, word: 'eau', meaning: '水', box: [200, 200, 400, 400], sentence: 'Je bois de l’eau.', sentenceMeaning: '我喝水。' },
      ],
    },
  };
  const eauFromTasse = makeWordCard({ videoId: 'img-fr-table', videoName: 'Table', start: -1, end: -1, word: 'eau', text: 'Verse de l’eau dans la tasse.', example: 'Une tasse de thé. 一杯茶。' });
  const matched = M.findPictureItemForCard(frRec, eauFromTasse);
  assert.equal(matched?.slot, 1, 'start=-1 lookup matches sentence item 1 before unrelated item 2 with same word');
  assert.equal(M.resolvePictureWordDrill(eauFromTasse, frRec).hasSentence, false, 'live item without sentenceMeaning must NOT borrow dict card.example');

  const slotCardNoMeaning = makeWordCard({ videoId: 'img-fr-table', videoName: 'Table', start: 1, end: 1, word: 'tasse', text: 'Verse de l’eau dans la tasse.', example: 'Une tasse de thé. 一杯茶。' });
  assert.equal(M.resolvePictureWordDrill(slotCardNoMeaning, frRec).hasSentence, false, 'live slot item missing sentenceMeaning stays pictureNoSentence');
  assert.equal(M.resolvePictureWordDrill(slotCardNoMeaning, undefined).hasSentence, false, 'orphan card with bilingual dict example rejected by isPlainPictureMeaning');

  // Astra Round 2 P2 #3: single-sentence plain French dictionary example on orphan card MUST also be rejected
  const orphanPlainDict = makeWordCard({ videoId: 'img-fr-gone', videoName: 'Café', start: 1, end: 1, word: 'tasse', text: 'Voici ma tasse.', example: 'Une tasse est tombée.' });
  assert.equal(M.resolvePictureWordDrill(orphanPlainDict, undefined, 'zh').hasSentence, false, 'single-sentence French dict example without Chinese must NOT become zh prompt');
  const orphanHtmlDef = { ...orphanPlainDict, definition: '<b>tasse</b><br/>杯子' };
  assert.equal(M.resolvePictureWordDrill(orphanHtmlDef, undefined, 'zh').hasSentence, false, 'HTML definition dict card on orphan rejects card.example');

  // If original item 1 was deleted, start=-1 sentence card must NOT hijack item 2 ('eau')
  const withoutTasse = { ...frRec, picture: { ...frRec.picture, items: [frRec.picture.items[1]] } };
  assert.equal(M.findPictureItemForCard(withoutTasse, eauFromTasse), undefined);
}

// 3. Astra P1 #2 & P2 #5 regressions: French-only picture cards select `fr` in `zh` UI & Enter on word row precedes starter
{
  const frCard = makeWordCard({ videoId: 'img-fr-cafe', videoName: 'Café', start: 0, end: 0, word: 'tasse', text: 'Voici une tasse.', example: '这是一个杯子。', createdAt: 900 });
  const langs = await M.listDrillLangsData({ uiLang: 'zh', listVideos: async () => [], getCards: async () => [frCard] });
  assert.deepEqual(langs, [{ lang: 'fr', count: 1 }]);
  const plan = await M.buildAutoRoundData({}, {
    uiLang: 'zh', listVideos: async () => [], getCards: async () => [frCard],
    readSched: async () => ({}), readExcluded: async () => ({}), readAiItems: async () => [],
  });
  assert.equal(plan.lang, 'fr', 'French-only picture library must resolve plan.lang to fr, not en');

  const roundSrc = readFileSync('components/SpeakDrillRound.tsx', 'utf8');
  const wordsIdx = roundSrc.indexOf('if (wordsEnterStart)');
  const starterIdx = roundSrc.indexOf('if (cur.plan.emptyLibrary && HomeStarterComp)');
  assert.ok(wordsIdx > 0 && starterIdx > wordsIdx, 'wordsEnterStart must be checked before emptyLibrary starter on Enter');
  const wordsHookSrc = readFileSync('hooks/useSpeakDrillWords.ts', 'utf8');
  assert.ok(/triggerEnterStart\s*=\s*useCallback\(\s*\(panelMounted\s*=\s*false\)/.test(wordsHookSrc), 'triggerEnterStart supports mounted emptyLibrary words panel');
}

console.log('test-speak-words-picture: all passed');
