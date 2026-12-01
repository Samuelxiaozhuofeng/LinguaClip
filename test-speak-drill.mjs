/**
 * Speak Drill ("开口练") pure logic & IndexedDB persistence test suite.
 * Run with: node test-speak-drill.mjs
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

const out = join(tmpdir(), `speak-drill-test-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/speakDrill/index';
      export * from './utils/speakDrill/schedule';
      export * from './utils/speakDrill/store';
      export * from './utils/speakDrill/picker';
      export * from './utils/speakDrill/scenes';
      export * as Backup from './utils/backup';
      export * as Review from './utils/review';
      export * as Ledger from './utils/growthLedger';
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
          export const fetch = async () => { throw new Error('no-fetch'); };
        `,
      }));
    },
  }],
});

const M = await import(out);
const DAY = M.DAY_MS;
const NOW = 1_750_000_000_000;

function resetEnv() {
  env = { dbs: new Map(), ls: new Map() };
  M.resetSpeakDrillStoreForTest();
  M.Review.resetReviewDbForTest?.();
}

function makeSrt(lines) {
  return lines.map((text, i) => {
    const s = i * 5 + 1, e = s + 4;
    const fmt = sec => `00:${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')},000`;
    return `${i + 1}\n${fmt(s)} --> ${fmt(e)}\n${text}\n`;
  }).join('\n');
}

function makeRec(id, lines, over = {}) {
  return {
    id, displayName: `Episode ${id}`, videoFileName: `${id}.mp4`, subtitleFileName: `${id}.srt`,
    subtitleText: makeSrt(lines), videoPath: `/tmp/${id}.mp4`,
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: lines.length, completionRate: 0,
    dateAdded: NOW - 2 * DAY, lastPracticed: NOW - 1 * DAY, totalPracticeTime: 0, ...over,
  };
}

// 1. Filtering: Latin 4-14 words, CJK 8-32 chars, SFX/♪, levels='x', excluded, podcast head/tail 5% (>=40 lines)
{
  const ok = o => M.isEligibleLine({ lineIndex: 5, totalLines: 20, sourceKind: 'video', lang: 'en', ...o });
  assert.equal(ok({ text: 'Too short.' }), false);
  assert.equal(ok({ text: 'I really think we should grab coffee before the meeting starts.' }), true);
  assert.equal(ok({ text: 'This single sentence is deliberately way too long for a quick spoken drill practice round today in class.' }), false);
  assert.equal(ok({ text: '♪ Singing along with the radio tonight ♪' }), false);
  assert.equal(ok({ text: '[laughter]' }), false);
  assert.equal(ok({ text: 'I think we should go now [music]' }), false);
  assert.equal(ok({ text: 'I think we should leave right now.', level: 'x' }), false);
  assert.equal(ok({ text: 'I think we should leave right now.', excluded: true }), false);
  assert.equal(ok({ text: 'ありがとう！', lang: 'ja' }), false);
  assert.equal(ok({ text: 'すみません、お会計をお願いできますか？', lang: 'ja' }), true);
  assert.equal(ok({ text: '今日は朝からずっと雨が降っていて電車もすごく混んでいたので会社に着くころにはもうすっかり疲れてしまいました。', lang: 'ja' }), false);
  assert.equal(ok({ text: 'Welcome back to our weekly podcast show.', lineIndex: 1, totalLines: 40, sourceKind: 'podcast' }), false);
  assert.equal(ok({ text: 'Could you tell me how that happened?', lineIndex: 2, totalLines: 40, sourceKind: 'podcast' }), true);
  assert.equal(ok({ text: 'Thanks for listening and subscribe next week.', lineIndex: 38, totalLines: 40, sourceKind: 'podcast' }), false);
  assert.equal(ok({ text: 'Could you tell me how that happened?', lineIndex: 0, totalLines: 20, sourceKind: 'podcast' }), true);
}

// 2. Weighting: video > podcast > article; dialogue > narration
{
  const sVid = M.scoreLine('The train arrived at noon yesterday.', 'en', 'video');
  const sPod = M.scoreLine('The train arrived at noon yesterday.', 'en', 'podcast');
  const sArt = M.scoreLine('The train arrived at noon yesterday.', 'en', 'article');
  assert.ok(sVid > sPod && sPod > sArt);
  assert.ok(M.scoreLine("Could you tell me where you're going?", 'en', 'video') > M.scoreLine('The bridge stood over the quiet river.', 'en', 'video'));
}

// 3. Leitner 1/3/7/21 step-by-step progression & 2000-entry pruning
{
  assert.equal(M.nextScheduleEntry(undefined, 1, NOW).dueAt, NOW + 1 * DAY);
  assert.equal(M.nextScheduleEntry(undefined, 2, NOW).dueAt, NOW + 3 * DAY);
  const s1 = M.nextScheduleEntry(undefined, 4, NOW);
  assert.deepEqual([s1.box, s1.dueAt], [1, NOW + 3 * DAY], 'first 4 does not jump straight to 21d');
  const s2 = M.nextScheduleEntry(s1, 3, NOW + 3 * DAY);
  assert.deepEqual([s2.box, s2.dueAt], [2, NOW + 10 * DAY]);
  const s3 = M.nextScheduleEntry(s2, 4, NOW + 10 * DAY);
  assert.deepEqual([s3.box, s3.dueAt], [3, NOW + 31 * DAY]);
  assert.equal(M.nextScheduleEntry(s3, 1, NOW + 31 * DAY).box, 0);

  const big = Object.fromEntries(Array.from({ length: 2050 }, (_, i) => [`v|${i}.00`, { box: 1, dueAt: NOW + DAY, lastAt: i }]));
  const pruned = M.pruneSchedule(big, 2000);
  assert.equal(Object.keys(pruned).length, 2000);
  assert.equal(pruned['v|0.00'], undefined);
  assert.ok(pruned['v|2049.00']);
}

// 4. Auto round & Episode round: anti-domination (<=3/ep, non-adjacent), truly studied vs lastPracticed, AI <=2
{
  resetEnv();
  const mkLines = tag => Array.from({ length: 12 }, (_, i) => `Can you help me check ${tag} item number ${i + 1} today?`);
  const v1 = makeRec('v1', mkLines('alpha'), { totalPracticeTime: 120, lastPracticed: NOW - 2 * DAY });
  const v2 = makeRec('v2', mkLines('beta'), { totalPracticeTime: 60, lastPracticed: NOW - 1 * DAY });
  const v3 = makeRec('v3', mkLines('gamma'), { totalPracticeTime: 90, lastPracticed: NOW - 3 * DAY });
  const v4 = makeRec('v4', mkLines('delta'), { totalPracticeTime: 0, completionRate: 0, lastPracticed: NOW });
  const vGen = makeRec('vGen', mkLines('story'), { generated: true, totalPracticeTime: 300 });
  const vTextOnly = makeRec('vText', mkLines('article'), { mediaKind: 'article', videoPath: undefined, totalPracticeTime: 300 });
  const vZh = makeRec('vZh', ['今天天气真不错，我们一起去公园散步吧。', '请问附近有没有好吃的拉面馆可以推荐？'], { totalPracticeTime: 100 });
  const allVideos = [v1, v2, v3, v4, vGen, vTextOnly, vZh];
  const transMap = new Map(allVideos.map(v => [v.id, Array.from({ length: v.totalSubtitles }, (_, i) => `译文 ${v.id}-${i}`)]));
  const aiItems = Array.from({ length: 5 }, (_, i) => ({
    id: `ai_${i}`, lang: 'en', text: `Could I please get coffee cup ${i + 1}?`, zh: `咖啡 ${i + 1}`, aiGroup: '点餐', createdAt: NOW - 5 * DAY,
  }));
  const sched = Object.fromEntries(aiItems.map(a => [`ai:${a.id}`, { box: 0, dueAt: NOW - DAY, lastAt: NOW - 2 * DAY }]));

  const api = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => true,
    listVideos: async () => allVideos, getVideo: async id => allVideos.find(v => v.id === id) ?? null,
    getCards: async () => [], readSched: async () => sched, readExcluded: async () => ({}), readAiItems: async () => aiItems,
    readTrans: async id => transMap.get(id) ?? null, readLevels: async () => null, readPhrases: async () => [],
    getWatchPos: id => (id === 'v1' ? 12 : id === 'v2' ? 26 : id === 'v3' ? 26 : 0),
    getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
  });

  assert.deepEqual(await api.listDrillLangs(), [{ lang: 'en', count: 4 }]);
  const plan = await api.buildAutoRound({ lang: 'en', size: 10 });
  assert.equal(plan.emptyLibrary, false);
  assert.equal(plan.items.length, 10);
  assert.ok(plan.items.filter(i => i.kind === 'ai').length <= 2, 'AI items <= 2');

  const perEp = new Map();
  for (const it of plan.items) {
    if (!it.videoId) continue;
    assert.ok(it.videoId !== 'vGen' && it.videoId !== 'vText');
    perEp.set(it.videoId, [...(perEp.get(it.videoId) ?? []), it.lineIndex]);
  }
  for (const [vid, idxs] of perEp) {
    assert.ok(idxs.length <= 3, `${vid} <= 3 lines`);
    const sorted = [...idxs].sort((a, b) => a - b);
    for (let k = 1; k < sorted.length; k++) assert.ok(sorted[k] - sorted[k - 1] > 1, `${vid} non-adjacent`);
  }
  for (const it of plan.items.filter(x => x.videoId === 'v4')) assert.equal(it.reason, 'fallback');
  for (const it of plan.items.filter(x => x.videoId === 'v1' && x.reason === 'recent')) assert.ok(it.lineIndex <= 2);

  // Episode round: 5 non-adjacent lines from v2
  const epPlan = await api.buildEpisodeRound('v2', 5);
  assert.equal(epPlan.items.length, 5);
  const epSorted = epPlan.items.map(i => i.lineIndex).sort((a, b) => a - b);
  for (let k = 1; k < epSorted.length; k++) assert.ok(epSorted[k] - epSorted[k - 1] > 1, 'episode round non-adjacent');

  // Episode round applies same isEligibleRecord(record, uiLang) filter (skips uiLang === material lang)
  const zhEpPlan = await api.buildEpisodeRound('vZh', 5);
  assert.equal(zhEpPlan.items.length, 0, 'buildEpisodeRound skips episode whose language equals uiLang (zh)');
  assert.equal(zhEpPlan.emptyLibrary, true);

  const enUiApi = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'en', hasAi: () => true,
    listVideos: async () => allVideos, getVideo: async id => allVideos.find(v => v.id === id) ?? null,
    getCards: async () => [], readSched: async () => ({}), readExcluded: async () => ({}), readAiItems: async () => [],
    readTrans: async id => transMap.get(id) ?? null, readLevels: async () => null, readPhrases: async () => [],
    getWatchPos: () => 26, getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
  });
  const enUiEpPlan = await enUiApi.buildEpisodeRound('v2', 5);
  assert.equal(enUiEpPlan.items.length, 0, 'buildEpisodeRound skips en episode when uiLang is en');
  assert.equal(enUiEpPlan.emptyLibrary, true);
}

// 4b. Auto round NEVER picks scheduled items whose dueAt is in the future (across saved/word/phrase/recent/fallback/ai)
{
  resetEnv();
  const lines = [
    'Could you tell me where the station is today?',     // 0: saved (future)
    'I really need a quick cup of coffee now.',          // 1: word (future)
    'Do you happen to know what time it opens?',         // 2: phrase (future)
    'Let me check my schedule before we meet up.',       // 3: recent (future)
    'Maybe we should take the early train tomorrow.',    // 4: fallback (future)
    'Would you mind helping me carry this heavy bag?',   // 5: due (past)
  ];
  const ep = makeRec('vSched', lines, { totalPracticeTime: 100, lastPracticed: NOW - DAY });
  const cards = [
    { id: 'vSched|1.00', deck: 'line', videoId: 'vSched', start: 1, saved: true, mastered: false },
    { id: 'vSched|6.00|coffee', deck: 'word', videoId: 'vSched', start: 6, word: 'coffee', mastered: false },
  ];
  const phrases = [{ line: 2, text: 'happen to know', base: 'happen to know' }];
  const sched = {
    [M.lineDrillKey('vSched', 1)]: { box: 1, dueAt: NOW + 2 * DAY, lastAt: NOW - DAY },
    [M.lineDrillKey('vSched', 6)]: { box: 1, dueAt: NOW + 2 * DAY, lastAt: NOW - DAY },
    [M.lineDrillKey('vSched', 11)]: { box: 1, dueAt: NOW + 2 * DAY, lastAt: NOW - DAY },
    [M.lineDrillKey('vSched', 16)]: { box: 1, dueAt: NOW + 2 * DAY, lastAt: NOW - DAY },
    [M.lineDrillKey('vSched', 21)]: { box: 1, dueAt: NOW + 2 * DAY, lastAt: NOW - DAY },
    [M.lineDrillKey('vSched', 26)]: { box: 0, dueAt: NOW - DAY, lastAt: NOW - 2 * DAY },
    'ai:ai_future': { box: 1, dueAt: NOW + 3 * DAY, lastAt: NOW - DAY },
    'ai:ai_due': { box: 0, dueAt: NOW - DAY, lastAt: NOW - 2 * DAY },
  };
  const aiItems = [
    { id: 'ai_future', lang: 'en', text: 'Could I have the check please?', zh: '买单。', aiGroup: '点餐', createdAt: NOW - 5 * DAY },
    { id: 'ai_due', lang: 'en', text: 'Could we get a table for two?', zh: '两位。', aiGroup: '点餐', createdAt: NOW - 5 * DAY },
  ];
  const api = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => true,
    listVideos: async () => [ep], getVideo: async () => ep,
    getCards: async () => cards, readSched: async () => sched, readExcluded: async () => ({}), readAiItems: async () => aiItems,
    readTrans: async () => lines.map((_, i) => `译${i}`), readLevels: async () => null, readPhrases: async () => phrases,
    getWatchPos: () => 16, getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
  });
  const plan = await api.buildAutoRound({ lang: 'en', size: 10 });
  const keys = plan.items.map(i => i.key).sort();
  assert.deepEqual(keys, ['ai:ai_due', M.lineDrillKey('vSched', 26)], 'only due items picked; future dueAt items excluded from all tiers');
  assert.ok(plan.items.every(i => i.reason === 'due'));

  // Empty material library with only future-scheduled AI items returns no future AI items
  const aiOnlyApi = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => true,
    listVideos: async () => [], getCards: async () => [],
    readSched: async () => sched, readExcluded: async () => ({}), readAiItems: async () => aiItems,
  });
  const aiOnlyPlan = await aiOnlyApi.buildAutoRound({ lang: 'en', size: 10 });
  assert.deepEqual(aiOnlyPlan.items.map(i => i.key), ['ai:ai_due'], 'AI-only fallback also skips future dueAt items');
}

// 5. Empty library, no-AI skippedNoZh, and fillMissingZh grouping/drop
{
  resetEnv();
  const emptyApi = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => false,
    listVideos: async () => [], getCards: async () => [],
    readSched: async () => ({}), readExcluded: async () => ({}), readAiItems: async () => [],
  });
  assert.equal((await emptyApi.buildAutoRound()).emptyLibrary, true);

  const vNoZh = makeRec('vNoZh', [
    'Could you tell me where the station is?',
    'I really need a quick cup of coffee now.',
    'Do you happen to know what time it opens?',
  ], { totalPracticeTime: 50 });
  const noAiApi = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => false,
    listVideos: async () => [vNoZh], getCards: async () => [],
    readSched: async () => ({}), readExcluded: async () => ({}), readAiItems: async () => [],
    readTrans: async () => null, readLevels: async () => null, readPhrases: async () => [],
    getWatchPos: () => 20, getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
  });
  const noZhPlan = await noAiApi.buildAutoRound({ lang: 'en', size: 5 });
  assert.equal(noZhPlan.emptyLibrary, false);
  assert.equal(noZhPlan.items.length, 0);
  assert.equal(noZhPlan.missingZh, 0);
  assert.ok(noZhPlan.skippedNoZh >= 2);

  const calls = [];
  const fillApi = M.createSpeakDrillApi({
    translateLines: async (recordId, indices) => {
      calls.push([recordId, indices]);
      if (recordId === 'epB') throw new Error('network failed');
      return { 0: '车站怎么走？', 2: '几点开门？' };
    },
  });
  const filled = await fillApi.fillMissingZh([
    { key: 'epA|1.00', kind: 'video', reason: 'recent', lang: 'en', text: 'Where is the station?', zh: null, videoId: 'epA', lineIndex: 0, start: 1, end: 4, sourceTitle: 'A' },
    { key: 'epB|1.00', kind: 'video', reason: 'recent', lang: 'en', text: 'Drop me.', zh: null, videoId: 'epB', lineIndex: 1, start: 1, end: 4, sourceTitle: 'B' },
    { key: 'epA|11.00', kind: 'video', reason: 'recent', lang: 'en', text: 'What time does it open?', zh: null, videoId: 'epA', lineIndex: 2, start: 11, end: 14, sourceTitle: 'A' },
    { key: 'epC|1.00', kind: 'video', reason: 'saved', lang: 'en', text: 'Already translated line.', zh: '已有译文', videoId: 'epC', lineIndex: 0, start: 1, end: 4, sourceTitle: 'C' },
  ]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.find(c => c[0] === 'epA')[1], [0, 2]);
  assert.deepEqual(filled.map(i => i.zh), ['车站怎么走？', '几点开门？', '已有译文']);
}

// 6. Scene search: 6 chips × 6 langs + fallback lang, local kw, AI expand+rerank
{
  resetEnv();
  assert.equal(M.SCENE_CHIPS.length, 6);
  for (const chip of M.SCENE_CHIPS) {
    for (const lang of ['en', 'ja', 'es', 'fr', 'de', 'ko']) {
      const t = M.sceneTermsFor(chip, lang);
      assert.ok(t.target.length >= 10 && t.zh.length >= 10);
    }
    assert.deepEqual(M.sceneTermsFor(chip, 'no').target, M.sceneTermsFor(chip, 'en').target);
  }

  const vCafe = makeRec('cafe', [
    'Could I see the menu and order a coffee please?',
    'The weather outside looks really bright today.',
    'Actually we are ready for the check whenever you are.',
    'Can we split the bill or pay separately today?',
  ], { totalPracticeTime: 40 });
  const vJa = makeRec('jaCafe', [
    'すみません、メニューを見せてもらえますか？',
    '今日はとてもいい天気ですね、散歩しましょう。',
    'お会計は別々にお願いできますでしょうか？',
  ], { totalPracticeTime: 40 });

  const baseDeps = {
    now: () => NOW, uiLang: 'zh', listVideos: async () => [vCafe, vJa], getCards: async () => [],
    readExcluded: async () => ({}), readLevels: async () => null, readPhrases: async () => [], readKeywordsSummary: async () => '',
    readTrans: async id => (id === 'cafe'
      ? ['能看看菜单点杯咖啡吗？', '今天外面天气真好。', '我们准备好结账了。', '我们可以分开买单吗？']
      : ['请问能看一下菜单吗？', '今天天气真好，去散步吧。', '请问可以分开结账吗？']),
    getWatchPos: () => 20, getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
  };

  const localSceneApi = M.createSpeakDrillApi({ ...baseDeps, hasAi: () => false });
  assert.equal((await localSceneApi.searchScene('点餐', 'en')).mode, 'chip');
  assert.ok((await localSceneApi.searchScene('点餐', 'en')).items.length >= 2);
  assert.ok((await localSceneApi.searchScene('点餐', 'ja')).items.length >= 2);
  const kwRes = await localSceneApi.searchScene('coffee', 'en');
  assert.equal(kwRes.mode, 'kw');
  assert.equal(kwRes.items.length, 1);

  let aiCalls = 0;
  const aiSceneApi = M.createSpeakDrillApi({
    ...baseDeps, hasAi: () => true, overCap: () => false,
    runChat: async () => (++aiCalls === 1
      ? { content: '{"target":["menu","check","bill"],"zh":["结账","买单"]}', usage: { input: 50, output: 30, est: false } }
      : { content: '{"indices":[1,0]}', usage: { input: 50, output: 10, est: false } }),
  });
  const aiRes = await aiSceneApi.searchScene('和朋友AA结账', 'en');
  assert.equal(aiRes.mode, 'ai');
  assert.ok(aiRes.items.length >= 1);
}

// 7. generateScene (TTS valid Rust id + fallback + abort cleanup, NEVER VideoRecord/ReviewCard), commentOn, clearSceneGroup
{
  resetEnv();
  const isRustValidId = id => typeof id === 'string' && id.length > 0 && id.length <= 80 && /^[0-9a-fA-F-]+$/.test(id);
  const trashed = [];
  const synthIds = [];
  let synthIdx = 0;
  const genApi = M.createSpeakDrillApi({
    now: () => NOW, hasAi: () => true, overCap: () => false,
    runChat: async opts => {
      if (opts.messages[0].content.includes('用户刚才说')) {
        return { content: '{"verdict":"natural","note":"很地道！","phrase":"running late","phraseZh":"要迟到了"}', usage: { input: 60, output: 40, est: false } };
      }
      return {
        content: JSON.stringify({
          items: [
            { text: "Sorry, I'm running a bit late today.", zh: '不好意思，我今天有点迟到了。' },
            { text: 'Could we push the meeting back ten minutes?', zh: '我们能把会议推迟十分钟吗？' },
          ],
        }),
        usage: { input: 80, output: 60, est: false },
      };
    },
    synthesizeLine: async id => {
      synthIds.push(id);
      if (++synthIdx === 2) throw new Error('403 Edge TTS blocked');
      return `/tmp/own/${id}.mp3`;
    },
    trashFile: async p => { trashed.push(p); },
  });

  const items = await genApi.generateScene('开会迟到', 'en');
  assert.equal(items.length, 2);
  assert.equal(synthIds.length, 2);
  for (const id of synthIds) {
    assert.ok(isRustValidId(id), `TTS id "${id}" must match Rust cache::valid_id (hex + hyphens, len <= 80)`);
  }
  assert.equal(items.filter(i => i.audioPath).length, 1, '1 TTS ok, 1 fell back without audioPath');
  assert.equal((await M.readSpeakAiItems()).length, 2);
  assert.equal((await M.Review.getAllCards()).length, 0, 'AI items never enter ReviewCard');
  assert.equal(env.dbs.has('VideoDictationDB'), false, 'AI items never write VideoRecord');

  const comment = await genApi.commentOn(items[0], "Sorry, I'm running late.");
  assert.equal(comment.verdict, 'natural');
  assert.equal(comment.phrase, 'running late');

  await genApi.clearSceneGroup('开会迟到');
  assert.equal((await M.readSpeakAiItems()).length, 0);
  assert.equal(trashed.length, 1);

  // 7b. Aborting generateScene mid-TTS cleans up all already-synthesized mp3 files (no orphans)
  resetEnv();
  const abortTrashed = [];
  const ac = new AbortController();
  let abortSynthCount = 0;
  const abortApi = M.createSpeakDrillApi({
    now: () => NOW, hasAi: () => true, overCap: () => false,
    runChat: async () => ({
      content: JSON.stringify({
        items: [
          { text: 'First generated sentence right here.', zh: '第一句。' },
          { text: 'Second generated sentence right here.', zh: '第二句。' },
          { text: 'Third generated sentence right here.', zh: '第三句。' },
          { text: 'Fourth generated sentence right here.', zh: '第四句。' },
        ],
      }),
      usage: { input: 50, output: 50, est: false },
    }),
    synthesizeLine: async id => {
      assert.ok(isRustValidId(id), `aborted TTS id "${id}" is Rust-valid`);
      const n = ++abortSynthCount;
      if (n === 1) {
        await Promise.resolve();
        ac.abort();
        return `/tmp/own/${id}.mp3`;
      }
      if (n === 2) {
        await new Promise(r => setTimeout(r, 10));
        return `/tmp/own/${id}.mp3`;
      }
      return `/tmp/own/${id}.mp3`;
    },
    trashFile: async p => { abortTrashed.push(p); },
  });
  await assert.rejects(() => abortApi.generateScene('取消测试', 'en', ac.signal), err => err?.code === 'aborted');
  assert.equal(abortSynthCount, 2, 'remaining sentences are not synthesized after abort');
  assert.equal(abortTrashed.length, 2, 'both completed and in-flight mp3s must be trashed on abort');
  assert.equal((await M.readSpeakAiItems()).length, 0, 'aborted generateScene saves no items');
}

// 8. rateItem, blacklist, saveComment (ReviewCard preserving clip vs speaking_notes), recordSpoken, deleteVideoCards -> purgeVideo
{
  resetEnv();
  const clip = { kind: 'video', file: 'v9_1.00.mp4', from: 0 };
  await M.Review.addLine({ videoId: 'v9', videoName: 'Demo', videoPath: '/tmp/v9.mp4', text: 'I should head out soon.', start: 1, end: 4 }, 'saved');
  await M.Review.setClip(['v9|1.00'], clip);

  const itemWithCard = { key: 'v9|1.00', kind: 'video', reason: 'saved', lang: 'en', text: 'I should head out soon.', zh: '我该走了。', videoId: 'v9', lineIndex: 0, start: 1, end: 4, sourceTitle: 'Demo' };
  const itemNoCard = { key: 'v9|6.00', kind: 'video', reason: 'recent', lang: 'en', text: 'Let me check my schedule first.', zh: '我先看看日程。', videoId: 'v9', lineIndex: 1, start: 6, end: 9, sourceTitle: 'Demo' };
  const itemOtherVid = { key: 'vKeep|1.00', kind: 'video', reason: 'recent', lang: 'en', text: 'Keep this schedule intact.', zh: '保留。', videoId: 'vKeep', lineIndex: 0, start: 1, end: 4, sourceTitle: 'Keep' };

  const api = M.createSpeakDrillApi({ now: () => NOW });
  await api.rateItem(itemWithCard, 3);
  await api.rateItem(itemOtherVid, 2);
  await api.excludeItem(itemNoCard);
  assert.ok((await M.readSpeakExcluded())['v9|6.00']);
  await api.unexcludeItem(itemNoCard);
  assert.equal((await M.readSpeakExcluded())['v9|6.00'], undefined);
  await api.excludeItem(itemNoCard);

  const comment = { verdict: 'stiff', note: '用 head out 更自然。', phrase: 'head out', phraseZh: '动身离开' };
  await api.saveComment(itemWithCard, comment);
  const updatedCard = await M.Review.getCard('v9|1.00');
  assert.ok(updatedCard.ai.includes('head out'), 'wrote to existing ReviewCard.ai');
  assert.deepEqual(updatedCard.clip, clip, 'preserved ReviewCard.clip');
  assert.equal((await M.readSpeakNotes())['v9|1.00'], undefined);

  await api.saveComment(itemNoCard, comment);
  assert.equal((await M.readSpeakNotes())['v9|6.00'].length, 1);

  api.recordSpoken(itemWithCard, 12);
  await new Promise(r => setTimeout(r, 30));
  const ledgerSnap = await M.Ledger.loadLedger();
  const tuple = Object.values(Object.values(Object.values(ledgerSnap.ledger)[0])[0])[0];
  assert.equal(tuple[M.Ledger.SKILL_INDEX.speak], 12, 'speak seconds recorded');
  assert.equal(tuple[M.Ledger.METRIC_INDEX.spokenLines], 1, 'spokenLines recorded');

  await M.Review.deleteVideoCards('v9');
  await new Promise(r => setTimeout(r, 30));
  assert.equal((await M.readSpeakSchedule())['v9|1.00'], undefined, 'v9 sched purged');
  assert.ok((await M.readSpeakSchedule())['vKeep|1.00'], 'other video kept');
  assert.equal((await M.readSpeakExcluded())['v9|6.00'], undefined, 'v9 blacklist purged');
  assert.equal((await M.readSpeakNotes())['v9|6.00'], undefined, 'v9 notes purged');
}

// 9. Backup recognizes speaking_* meta
{
  assert.equal(M.Backup.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'speaking_sched', entries: {} }] }), false);
}

console.log('test-speak-drill: all passed');
