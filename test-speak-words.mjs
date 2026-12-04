/**
 * Speak Drill "我的生词" (My Words) pure logic & read-only review DB test suite.
 * Run with: node test-speak-words.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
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
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!env.dbs.get(this.name)?.has(s) };
  }
  close() {}
  createObjectStore(storeName) { getStoreMap(this.name, storeName); return {}; }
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
            req.error = e; this.error = e; req.onerror?.({ target: req });
            this._finished = true; this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const map = () => {
          let dbMap = snap.dbs.get(this.name);
          if (!dbMap) { dbMap = new Map(); snap.dbs.set(this.name, dbMap); }
          let st = dbMap.get(storeName);
          if (!st) { st = new Map(); dbMap.set(storeName, st); }
          return st;
        };
        return {
          get: key => tx._schedule(() => clone(map().get(key))),
          getAll: () => tx._schedule(() => Array.from(map().values(), x => clone(x))),
          put: val => tx._schedule(() => { map().set(val.id, clone(val)); return val.id; }),
          delete: key => tx._schedule(() => { map().delete(key); }),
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
    queueMicrotask(() => {
      req.result = new FakeIDBDatabase(name);
      req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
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

const out = join(tmpdir(), `speak-words-test-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/speakDrill/index';
      export * from './utils/speakDrill/wordsPick';
      export * from './utils/speakDrill/schedule';
      export * from './utils/speakDrill/store';
      export { readSpeakPickTab, saveSpeakPickTab } from './hooks/useSpeakDrillWords';
      export * as Review from './utils/review';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, args => ({ path: args.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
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

const makeSrt = lines => lines
  .map((l, idx) => {
    const start = l.start ?? idx * 5;
    const end = l.end ?? start + 4;
    const fmt = s => {
      const h = String(Math.floor(s / 3600)).padStart(2, '0');
      const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
      const sec = String(Math.floor(s % 60)).padStart(2, '0');
      const ms = String(Math.round((s % 1) * 1000)).padStart(3, '0');
      return `${h}:${m}:${sec},${ms}`;
    };
    return `${idx + 1}\n${fmt(start)} --> ${fmt(end)}\n${l.text}`;
  })
  .join('\n\n');

const makeVideo = (id, displayName, lang, lines, extra = {}) => ({
  id,
  fileName: `${id}.mp4`,
  displayName,
  videoPath: `/tmp/${id}.mp4`,
  subtitleText: makeSrt(lines),
  lang,
  currentSectionIndex: 0,
  currentSubtitleIndex: 0,
  totalSections: 1,
  completionRate: 0,
  totalPracticeTime: 0,
  dateAdded: 1_000,
  lastPracticed: 1_000,
  ...extra,
});

const makeWordCard = (opts) => M.Review.newCard({
  id: opts.id ?? M.Review.wordCardId(opts.videoId, opts.start, opts.word),
  deck: 'word',
  videoId: opts.videoId,
  videoName: opts.videoName ?? 'Ep',
  text: opts.text,
  start: opts.start,
  end: opts.end ?? opts.start + 4,
  word: opts.word,
  ...(opts.mastered ? { mastered: opts.mastered } : {}),
}, 'lookup', opts.createdAt);

let passed = 0;
async function test(name, fn) {
  env = { dbs: new Map(), ls: new Map() };
  M.resetSpeakDrillStoreForTest?.();
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

await test('1. 按语言筛、新→旧排序、已掌握分组、原视频缺失标记', async () => {
  const enEp = makeVideo('v-en', 'Zoo Trip', 'en', [
    { start: 0, text: 'The cool thing about these guys is their really long trunks.' },
    { start: 5, text: 'We are right in front of the elephants today.' },
    { start: 10, text: 'That is pretty much all there is to say.' },
  ]);
  const jaEp = makeVideo('v-ja', '東京散歩', 'ja', [
    { start: 0, text: '今日は渋谷の駅前で友達と待ち合わせをしています。' },
  ]);

  const cards = [
    makeWordCard({ videoId: 'v-en', videoName: 'Zoo Trip', start: 0, word: 'trunks', text: 'The cool thing about these guys is their really long trunks.', createdAt: 100 }),
    makeWordCard({ videoId: 'v-en', videoName: 'Zoo Trip', start: 5, word: 'elephants', text: 'We are right in front of the elephants today.', createdAt: 300 }),
    makeWordCard({ videoId: 'v-en', videoName: 'Zoo Trip', start: 10, word: 'pretty', text: 'That is pretty much all there is to say.', createdAt: 400, mastered: 450 }),
    makeWordCard({ videoId: 'v-en', videoName: 'Zoo Trip', start: 0, word: 'cool', text: 'The cool thing about these guys is their really long trunks.', createdAt: 500, mastered: 550 }),
    // 原视频已删的英语孤儿卡（单句只有 1 个停用词也能归到 en）
    makeWordCard({ videoId: 'v-deleted', videoName: 'Deleted Ep', start: 2, word: 'awesome', text: 'That old movie brings back awesome nostalgia.', createdAt: 200 }),
    // 日语卡，不应出现在英语列表里
    makeWordCard({ videoId: 'v-ja', videoName: '東京散歩', start: 0, word: '待ち合わせ', text: '今日は渋谷の駅前で友達と待ち合わせをしています。', createdAt: 600 }),
    // 句子卡，不应出现
    M.Review.newCard({
      id: M.Review.lineCardId('v-en', 0),
      deck: 'line',
      videoId: 'v-en',
      videoName: 'Zoo Trip',
      text: 'The cool thing about these guys is their really long trunks.',
      start: 0,
      end: 4,
    }, 'saved', 700),
  ];

  const list = await M.listDrillWordsData('en', {
    listVideos: async () => [enEp, jaEp],
    getCards: async () => cards,
  });

  // 顺序：未掌握新→旧 (elephants 300, awesome 200, trunks 100)，然后已掌握新→旧 (cool 500, pretty 400)
  assert.deepEqual(list.map(x => x.word), ['elephants', 'awesome', 'trunks', 'cool', 'pretty']);
  assert.deepEqual(list.map(x => x.mastered), [false, false, false, true, true]);
  assert.deepEqual(list.map(x => x.videoMissing), [false, true, false, false, false]);
  assert.equal(list[1].sourceTitle, 'Deleted Ep');

  const jaList = await M.listDrillWordsData('ja', {
    listVideos: async () => [enEp, jaEp],
    getCards: async () => cards,
  });
  assert.deepEqual(jaList.map(x => x.word), ['待ち合わせ']);
});

await test('2. 同句去重合并角标 (a / b)、原视频缺失跳过、正确走 makeMaterialDrillItem', async () => {
  const ep = makeVideo('v1', 'Zoo', 'en', [
    { start: 1.5, end: 4.5, text: 'Here we are at the zoo.' },
    { start: 5.0, end: 9.2, text: 'The cool thing about elephants is their really long trunks.' },
    { start: 10.0, end: 13.0, text: 'And that is pretty much all.' },
  ]);
  const c1 = makeWordCard({ videoId: 'v1', start: 5.0, word: 'trunks', text: 'The cool thing about elephants is their really long trunks.', createdAt: 300 });
  const c2 = makeWordCard({ videoId: 'v1', start: 5.0, word: 'elephants', text: 'The cool thing about elephants is their really long trunks.', createdAt: 200 });
  const cDupCase = makeWordCard({ id: 'dup-case', videoId: 'v1', start: 5.0, word: 'Trunks', text: 'The cool thing about elephants is their really long trunks.', createdAt: 150 });
  const c3 = makeWordCard({ videoId: 'v1', start: 10.0, word: 'pretty', text: 'And that is pretty much all.', createdAt: 100 });
  const cDeleted = makeWordCard({ videoId: 'v-gone', start: 0, word: 'ghost', text: 'This is a deleted video sentence that should be skipped.', createdAt: 400 });

  const plan = await M.buildWordsRoundData('en', {
    cardIds: [c1.id, c2.id, cDupCase.id, c3.id, cDeleted.id],
    size: 10,
  }, {
    listVideos: async () => [ep],
    getCards: async () => [c1, c2, cDupCase, c3, cDeleted],
    readExcluded: async () => ({}),
    readTrans: async () => ['我们来到动物园。', '大象最酷的是它们很长的鼻子。', '差不多就是这些了。'],
    hasAi: () => false,
  });

  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].reason, 'word');
  assert.equal(plan.items[0].reasonLabel, 'trunks / elephants');
  assert.equal(plan.items[0].start, 5.0);
  assert.equal(plan.items[0].end, 9.2);
  assert.equal(plan.items[0].lineIndex, 1);
  assert.equal(plan.items[0].prev?.text, 'Here we are at the zoo.');
  assert.equal(plan.items[0].zh, '大象最酷的是它们很长的鼻子。');

  assert.equal(plan.items[1].reasonLabel, 'pretty');
  assert.equal(plan.items[1].start, 10.0);
  assert.equal(plan.items[1].lineIndex, 2);
});

await test('3. 没勾时取最近 X 个、同句合并仍凑满 X 句、全掌握兜底', async () => {
  const lines = Array.from({ length: 8 }, (_, i) => ({
    start: i * 5,
    end: i * 5 + 4,
    text: `Sentence number ${i + 1} has word${i + 1} inside it.`,
  }));
  const ep = makeVideo('v1', 'Episode 1', 'en', lines);

  // 7 张未掌握（其中最新 2 张同句 line 7），1 张原视频已删，1 张已掌握
  const cards = [
    makeWordCard({ videoId: 'v-gone', start: 0, word: 'missing', text: 'This sentence is from a deleted video.', createdAt: 900 }),
    makeWordCard({ videoId: 'v1', start: 35, word: 'word8', text: lines[7].text, createdAt: 800 }),
    makeWordCard({ videoId: 'v1', start: 35, word: 'number', text: lines[7].text, createdAt: 750 }),
    makeWordCard({ videoId: 'v1', start: 30, word: 'word7', text: lines[6].text, createdAt: 700 }),
    makeWordCard({ videoId: 'v1', start: 25, word: 'word6', text: lines[5].text, createdAt: 600 }),
    makeWordCard({ videoId: 'v1', start: 20, word: 'word5', text: lines[4].text, createdAt: 500 }),
    makeWordCard({ videoId: 'v1', start: 15, word: 'word4', text: lines[3].text, createdAt: 400 }),
    makeWordCard({ videoId: 'v1', start: 10, word: 'word3', text: lines[2].text, createdAt: 300 }),
    makeWordCard({ videoId: 'v1', start: 0, word: 'word1', text: lines[0].text, createdAt: 950, mastered: 960 }),
  ];

  const plan5 = await M.buildWordsRoundData('en', { size: 5 }, {
    listVideos: async () => [ep],
    getCards: async () => cards,
    readExcluded: async () => ({}),
    readTrans: async () => lines.map((_, i) => `中文 ${i + 1}`),
    hasAi: () => false,
  });

  // 同句合并后仍凑满 5 句，且不会混入已掌握的 word1
  assert.equal(plan5.items.length, 5);
  assert.deepEqual(
    plan5.items.map(it => it.reasonLabel),
    ['word8 / number', 'word7', 'word6', 'word5', 'word4'],
  );

  // 全都是已掌握时：没勾也兜底从已掌握里取
  const masteredOnly = [
    makeWordCard({ videoId: 'v1', start: 5, word: 'word2', text: lines[1].text, createdAt: 500, mastered: 510 }),
    makeWordCard({ videoId: 'v1', start: 0, word: 'word1', text: lines[0].text, createdAt: 200, mastered: 210 }),
  ];
  const fallbackPlan = await M.buildWordsRoundData('en', { size: 5 }, {
    listVideos: async () => [ep],
    getCards: async () => masteredOnly,
    readExcluded: async () => ({}),
    readTrans: async () => lines.map((_, i) => `中文 ${i + 1}`),
    hasAi: () => false,
  });
  assert.deepEqual(fallbackPlan.items.map(it => it.reasonLabel), ['word2', 'word1']);
});

await test('4. 黑名单生效、不按长度过滤、不按难度过滤、不受每集 ≤3 句和相邻句限制', async () => {
  const lines = [
    { start: 0, text: 'Hi.' }, // 超短 1 词
    { start: 5, text: 'Good point.' }, // 超短 2 词（与第 0 句相邻）
    { start: 10, text: 'This is an extraordinarily long English sentence with way more than fourteen words so regular length filtering would normally drop it immediately without hesitation.' }, // 超长 > 20 词
    { start: 15, text: 'This sentence is marked excluded in levels file.' },
    { start: 20, text: 'This sentence is blacklisted by the user explicitly.' },
    { start: 25, text: 'Fifth valid sentence in the same episode.' },
    { start: 30, text: 'Sixth valid sentence in the same episode.' },
  ];
  const ep = makeVideo('v1', 'Same Episode', 'en', lines);
  const cards = lines.map((l, i) =>
    makeWordCard({ videoId: 'v1', start: l.start, word: `w${i}`, text: l.text, createdAt: 1000 - i * 10 }),
  );

  const plan = await M.buildWordsRoundData('en', { size: 10 }, {
    listVideos: async () => [ep],
    getCards: async () => cards,
    readExcluded: async () => ({ [M.lineDrillKey('v1', 20)]: 12345 }),
    readLevels: async () => ['C2', 'C2', 'C2', 'x', 'B1', 'A1', 'C1'],
    readTrans: async () => lines.map((_, i) => `译文 ${i}`),
    hasAi: () => false,
  });

  // 除黑名单 line 4 (start=20) 外，其余 6 句全部保留：含超短、超长、level='x'、相邻句、同集 6 句
  assert.equal(plan.items.length, 6);
  assert.deepEqual(plan.items.map(it => it.lineIndex), [0, 1, 2, 3, 5, 6]);
});

await test('5. 缺中文时：有 AI 保留待补译；无 AI 跳过并计 skippedNoZh', async () => {
  const ep = makeVideo('v1', 'Ep', 'en', [
    { start: 0, text: 'First line has translation.' },
    { start: 5, text: 'Second line misses translation.' },
  ]);
  const cards = [
    makeWordCard({ videoId: 'v1', start: 0, word: 'First', text: 'First line has translation.', createdAt: 200 }),
    makeWordCard({ videoId: 'v1', start: 5, word: 'Second', text: 'Second line misses translation.', createdAt: 100 }),
  ];

  const withAi = await M.buildWordsRoundData('en', { size: 10 }, {
    listVideos: async () => [ep],
    getCards: async () => cards,
    readExcluded: async () => ({}),
    readTrans: async () => ['第一句有译文。', null],
    hasAi: () => true,
  });
  assert.equal(withAi.items.length, 2);
  assert.equal(withAi.missingZh, 1);
  assert.equal(withAi.skippedNoZh, 0);
  assert.equal(withAi.items[1].zh, null);

  const withoutAi = await M.buildWordsRoundData('en', { size: 10 }, {
    listVideos: async () => [ep],
    getCards: async () => cards,
    readExcluded: async () => ({}),
    readTrans: async () => ['第一句有译文。', null],
    hasAi: () => false,
  });
  assert.equal(withoutAi.items.length, 1);
  assert.equal(withoutAi.missingZh, 0);
  assert.equal(withoutAi.skippedNoZh, 1);
});

await test('6. 高亮词切分、搜索过滤、页签持久化、只读复习库保证', async () => {
  // 词边界优先：in 不误伤 think
  const seg1 = M.highlightWordSegments('I think in English.', 'in');
  assert.deepEqual(seg1, [
    { text: 'I think ', bold: false },
    { text: 'in', bold: true },
    { text: ' English.', bold: false },
  ]);
  // 词形变化退回子串
  const seg2 = M.highlightWordSegments('She was running fast.', 'run');
  assert.deepEqual(seg2, [
    { text: 'She was ', bold: false },
    { text: 'run', bold: true },
    { text: 'ning fast.', bold: false },
  ]);
  // 日语子串 + 正则特殊字符安全
  const seg3 = M.highlightWordSegments('駅で待ち合わせしよう。', '待ち合わせ');
  assert.deepEqual(seg3, [
    { text: '駅で', bold: false },
    { text: '待ち合わせ', bold: true },
    { text: 'しよう。', bold: false },
  ]);
  assert.deepEqual(M.highlightWordSegments('Use c++ here.', 'c++'), [
    { text: 'Use ', bold: false },
    { text: 'c++', bold: true },
    { text: ' here.', bold: false },
  ]);

  // 页签三项持久化
  assert.equal(M.readSpeakPickTab(), 'episode');
  M.saveSpeakPickTab('words');
  assert.equal(M.readSpeakPickTab(), 'words');
  assert.equal(localStorage.getItem('linguaclip_speak_pick_tab'), 'words');
  M.saveSpeakPickTab('scene');
  assert.equal(M.readSpeakPickTab(), 'scene');
  localStorage.setItem('linguaclip_speak_pick_tab', 'unknown');
  assert.equal(M.readSpeakPickTab(), 'episode');

  // 真实 FakeIDB 复习库只读验证
  const ep = makeVideo('v1', 'Zoo', 'en', [
    { start: 0, text: 'Elephants have really long trunks.' },
  ]);
  await M.Review.addWord({
    videoId: 'v1',
    videoName: 'Zoo',
    text: 'Elephants have really long trunks.',
    start: 0,
    end: 4,
  }, 'trunks', '长鼻', '');
  const before = JSON.stringify(await M.Review.getAllCards());
  const listed = await M.listDrillWordsData('en', { listVideos: async () => [ep] });
  assert.equal(listed.length, 1);
  assert.equal(M.filterDrillWords(listed, 'TRUNK').length, 1);
  assert.equal(M.filterDrillWords(listed, 'elephants').length, 1);
  assert.equal(M.filterDrillWords(listed, 'zzz').length, 0);

  const round = await M.buildWordsRoundData('en', { size: 5 }, {
    listVideos: async () => [ep],
    readTrans: async () => ['大象有很长的鼻子。'],
    hasAi: () => false,
  });
  assert.equal(round.items.length, 1);
  const after = JSON.stringify(await M.Review.getAllCards());
  assert.equal(after, before, 'review DB must stay completely untouched (read-only)');
});

await test('7. 字幕改动后按规范化原文核验与重定位；原句消失则灰掉跳过', async () => {
  // 字幕已被编辑：start=5 原先是 "We should grab coffee."，现在变成了另一句 "Completely different line here."；
  // 原句 "We should grab coffee." 被挪到了 start=15；另一张卡的原句 "Gone forever sentence." 已被删掉。
  const ep = makeVideo('v-edit', 'Edited Ep', 'en', [
    { start: 0, end: 4, text: 'Opening line stays here.' },
    { start: 5, end: 9, text: 'Completely different line here.' },
    { start: 15, end: 19, text: 'We should grab coffee!' }, // 标点不同，规范化原文一致
  ]);
  const cShifted = makeWordCard({
    videoId: 'v-edit',
    start: 5,
    word: 'coffee',
    text: 'We should grab coffee.',
    createdAt: 300,
  });
  const cMissing = makeWordCard({
    videoId: 'v-edit',
    start: 5,
    word: 'forever',
    text: 'Gone forever sentence.',
    createdAt: 200,
  });
  const cSameStart = makeWordCard({
    videoId: 'v-edit',
    start: 0,
    word: 'Opening',
    text: 'Opening line stays here.',
    createdAt: 100,
  });

  const listed = await M.listDrillWordsData('en', {
    listVideos: async () => [ep],
    getCards: async () => [cShifted, cMissing, cSameStart],
  });
  assert.deepEqual(listed.map(x => x.word), ['coffee', 'forever', 'Opening']);
  assert.deepEqual(listed.map(x => x.videoMissing), [false, false, false]);
  assert.deepEqual(listed.map(x => x.lineMissing), [false, true, false]);
  // 重定位后的 sentenceKey 与新开始秒（15s）一致，不误撞 start=5
  assert.equal(listed[0].start, 15);
  assert.equal(listed[0].sentenceKey, M.lineDrillKey('v-edit', 15));
  assert.equal(M.countUniqueWordSentences(listed), 2, 'lineMissing card excluded from unique count');

  const plan = await M.buildWordsRoundData('en', { size: 5 }, {
    listVideos: async () => [ep],
    getCards: async () => [cShifted, cMissing, cSameStart],
    readExcluded: async () => ({}),
    readTrans: async () => ['开场句。', '被替换的另一句。', '我们去喝杯咖啡吧。'],
    hasAi: () => false,
  });
  assert.equal(plan.items.length, 2, 'missing sentence skipped, shifted sentence relocated');
  assert.equal(plan.items[0].lineIndex, 2);
  assert.equal(plan.items[0].start, 15);
  assert.equal(plan.items[0].key, M.lineDrillKey('v-edit', 15));
  assert.equal(plan.items[0].text, 'We should grab coffee!');
  assert.equal(plan.items[1].lineIndex, 0);
});

await test('8. buildWordsRound 凑够 size 即停止读取后续集，且不影响无 AI 缺译文 skippedNoZh 统计', async () => {
  const videos = Array.from({ length: 8 }, (_, i) =>
    makeVideo(`ep-${i}`, `Episode ${i}`, 'en', [
      { start: 0, end: 4, text: `Episode ${i} unique target sentence alpha.` },
    ]),
  );
  const cards = videos.map((v, i) =>
    makeWordCard({
      videoId: v.id,
      start: 0,
      word: `word${i}`,
      text: `Episode ${i} unique target sentence alpha.`,
      createdAt: 1000 - i * 10,
    }),
  );

  const loadedIds = [];
  const plan = await M.buildWordsRoundData('en', { size: 2 }, {
    listVideos: async () => videos,
    getCards: async () => cards,
    readExcluded: async () => ({}),
    readTrans: async id => {
      loadedIds.push(id);
      return [`${id} 译文`];
    },
    hasAi: () => false,
  });
  assert.equal(plan.items.length, 2);
  assert.deepEqual(loadedIds, ['ep-0', 'ep-1'], 'must break immediately after filling size without reading later episodes');

  // 全部缺译文且无 AI 时未凑够 size，应扫完并准确统计 skippedNoZh
  const loadedNoZh = [];
  const noZhPlan = await M.buildWordsRoundData('en', { size: 2 }, {
    listVideos: async () => videos.slice(0, 3),
    getCards: async () => cards.slice(0, 3),
    readExcluded: async () => ({}),
    readTrans: async id => {
      loadedNoZh.push(id);
      return [null];
    },
    hasAi: () => false,
  });
  assert.equal(noZhPlan.items.length, 0);
  assert.equal(noZhPlan.skippedNoZh, 3);
  assert.equal(loadedNoZh.length, 3);
});

await test('9. 学后输出卡（text 是 AI 改写）按开始秒那行含该词时仍可练；凑满后同句的词照样合并进角标', async () => {
  const ep = makeVideo('v-out', 'Out Ep', 'en', [
    { start: 0, end: 4, text: 'Let us call it a day now.' },
    { start: 5, end: 9, text: 'Another line with breakfast.' },
  ]);
  const cOut = makeWordCard({ videoId: 'v-out', start: 0, word: 'call it a day', text: "Let's wrap up for today.", createdAt: 300 });
  const listed = await M.listDrillWordsData('en', { listVideos: async () => [ep], getCards: async () => [cOut] });
  assert.equal(listed[0].lineMissing, false, 'rewritten text falls back to the start line containing the word');

  const cA = makeWordCard({ videoId: 'v-out', start: 5, word: 'breakfast', text: 'Another line with breakfast.', createdAt: 200 });
  const cB = makeWordCard({ videoId: 'v-out', start: 5, word: 'Another', text: 'Another line with breakfast.', createdAt: 100 });
  const plan = await M.buildWordsRoundData('en', { size: 2 }, {
    listVideos: async () => [ep],
    getCards: async () => [cOut, cA, cB],
    readExcluded: async () => ({}),
    readTrans: async () => ['今天就到这吧。', '另一句有早餐。'],
    hasAi: () => false,
  });
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].lineIndex, 0);
  assert.equal(plan.items[1].reasonLabel, 'breakfast / Another', 'word on an already-picked sentence still merges after the round is full');
});

console.log(`ALL ${passed} TESTS PASSED`);
