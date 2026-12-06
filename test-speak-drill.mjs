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
      export * from './utils/speakDrill/topics';
      export * from './utils/speakDrill/episodePick';
      export * from './utils/speakDrill/level';
      export * as Storage from './utils/storage';
      export * as SyncSettings from './utils/syncSettingsApply';
      export { AiError } from './utils/aiClient';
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
    now: () => NOW, uiLang: 'zh', hasAi: () => true, overCap: () => false,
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

// 10. Short episode threshold & 3-segment time split (no-AI mode)
{
  assert.equal(M.isShortEpisode(0), true);
  assert.equal(M.isShortEpisode(24), true);
  assert.equal(M.isShortEpisode(25), false);
  assert.equal(M.isShortEpisode(80), false);

  // 30 lines spanning 0..300s (each 10s): 0-99s -> seg 0 (10), 100-199s -> seg 1 (10), 200-299s -> seg 2 (10)
  const lines = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    startTime: i * 10,
    endTime: i * 10 + 9,
    text: `Could you help me check sentence number ${i + 1} today?`,
  }));
  const eligible = lines.map((_, i) => i).filter(i => i % 2 === 0); // 15 eligible lines: 5 per segment
  const segs = M.computeTimeSegments(lines, eligible);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs.map(s => s.index), [0, 1, 2]);
  assert.deepEqual(segs.map(s => s.eligibleCount), [5, 5, 5]);
  assert.ok(segs[0].startSec === 0 && segs[0].endSec <= segs[1].startSec + 1 && segs[2].endSec >= 298);
}

// 11. Topic AI response validation (bad JSON, out-of-range, filtered lines, <2 lines dropped, max 5, all empty = throw)
{
  const lines = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1,
    startTime: i * 5 + 1,
    endTime: i * 5 + 4,
    text: `Could you please help me check item ${i + 1} today?`,
  }));
  // Lines 0, 1 are filtered out (not in eligibleSet)
  const eligibleSet = new Set(Array.from({ length: 18 }, (_, i) => i + 2));

  assert.throws(() => M.parseTopicsResponse('not json at all', lines, eligibleSet), 'bad JSON throws');
  assert.throws(() => M.parseTopicsResponse('{"summary":"ok","topics":"bad"}', lines, eligibleSet), 'bad shape throws');
  assert.throws(
    () => M.parseTopicsResponse(JSON.stringify({
      summary: '一集关于做饭的视频。',
      topics: [
        { title: '全越界', desc: '无效', lines: [-1, 99, 0, 1] },
        { title: '只剩一句', desc: '不够两句', lines: [2, 2, 999, 1.5] },
      ],
    }), lines, eligibleSet),
    'all topics dropped -> throws as failure',
  );

  // 6 valid topics -> capped at 5; bad/filtered/duplicate lines dropped; <2-line topic dropped; zh collected
  const validJson = JSON.stringify({
    summary: '主厨带着团队准备晚宴。',
    topics: [
      { title: '太短丢弃', desc: '只有1句有效', lines: [0, 2, 2, 99], zh: { '2': '会被丢弃的话题' } },
      { title: '话题一', desc: '说明一', lines: [-1, 1, 2, 4, 4, 25], zh: { '2': '第二句中文', '4': '第四句中文', '1': '被过滤不采用' } },
      { title: '话题二', desc: '说明二', lines: [6, 8], zh: { '6': '第六句中文', '8': '第八句中文' } },
      { title: '话题三', desc: '说明三', lines: [10, 12], zh: { '10': '第十句中文', '12': '第十二句中文' } },
      { title: '话题四', desc: '说明四', lines: [14, 16], zh: { '14': '第十四句', '16': '第十六句' } },
      { title: '话题五', desc: '说明五', lines: [17, 18], zh: { '17': '第十七句', '18': '第十八句' } },
      { title: '话题六超出', desc: '应截断', lines: [18, 19], zh: { '18': '不进', '19': '不进' } },
    ],
  });
  const parsed = M.parseTopicsResponse(validJson, lines, eligibleSet);
  assert.equal(parsed.summary, '主厨带着团队准备晚宴。');
  assert.equal(parsed.topics.length, 5, 'capped at max 5 topics');
  assert.deepEqual(parsed.topics.map(t => t.title), ['话题一', '话题二', '话题三', '话题四', '话题五']);
  assert.deepEqual(parsed.topics[0].lines.map(l => l.line), [2, 4], 'filtered, out-of-range, and duplicate lines removed');
  assert.equal(parsed.zhByLine[2], '第二句中文');
  assert.equal(parsed.zhByLine[1], undefined, 'filtered line zh is not adopted');
  assert.equal(parsed.zhByLine[19], undefined, '6th topic zh ignored');

  // Missing zh on lines with no local trans -> dropped; topic with <2 remaining dropped; existingTrans keeps line
  const partialZhJson = JSON.stringify({
    summary: '部分行缺少译文。',
    topics: [
      { title: '全缺译文', desc: '应丢弃', lines: [2, 4, 6], zh: { '2': '只给了一句' } },
      { title: '靠本地译文补齐', desc: '应保留', lines: [8, 10, 12], zh: { '10': 'AI给的第十句' } },
    ],
  });
  const localTrans = lines.map((_, i) => (i === 8 ? '本地已有第八句' : null));
  const parsedPartial = M.parseTopicsResponse(partialZhJson, lines, eligibleSet, localTrans);
  assert.equal(parsedPartial.topics.length, 1, 'topic with <2 translated lines is dropped');
  assert.equal(parsedPartial.topics[0].title, '靠本地译文补齐');
  assert.deepEqual(parsedPartial.topics[0].lines.map(l => l.line), [8, 10], 'line 12 with neither local trans nor AI zh is stripped');

  // All topics missing zh and no local trans -> throws TopicsParseError
  assert.throws(
    () => M.parseTopicsResponse(JSON.stringify({
      summary: '没给译文。',
      topics: [{ title: '无译文话题', desc: '缺zh', lines: [2, 4, 6] }],
    }), lines, eligibleSet, null),
    err => err instanceof M.TopicsParseError,
    'all topics without zh/local trans throws TopicsParseError',
  );
}

// 12. Topics cache: srt hash mismatch / lang mismatch / corrupt / timestamp drift returns null; valid returns cache
{
  const lines = Array.from({ length: 6 }, (_, i) => ({
    id: i + 1,
    startTime: i * 5 + 1,
    endTime: i * 5 + 4,
    text: `Can we talk about topic line ${i + 1} right now?`,
  }));
  const srt = M.srtHashOf(lines);
  const goodCache = JSON.stringify({
    v: 1,
    srt,
    lang: 'zh',
    summary: '摘要',
    topics: [{ title: '点咖啡', desc: '怎么点单', lines: [{ line: 0, start: 1 }, { line: 2, start: 11 }] }],
  });
  const hit = M.parseTopicsCache(goodCache, lines, undefined, 'zh');
  assert.ok(hit && hit.topics.length === 1 && hit.topics[0].lines.length === 2);
  assert.equal(M.parseTopicsCache(goodCache, lines, undefined, 'en'), null, 'lang mismatch treated as cache miss');

  // Hash mismatch when subtitle changed
  const changedLines = lines.map((l, i) => (i === 0 ? { ...l, text: 'Something completely different here today.' } : l));
  assert.equal(M.parseTopicsCache(goodCache, changedLines), null, 'srt hash mismatch treated as cache miss');
  assert.equal(M.parseTopicsCache('{broken', lines), null, 'corrupt JSON treated as cache miss');

  // Hydrate samples: prefer existing trans.json over AI fallback
  const hydrated = M.hydrateTopicsWithSamples(hit, ['现有译文0', null, null], { 0: 'AI译文0', 2: 'AI译文2' });
  assert.deepEqual(hydrated.topics[0].samples, ['现有译文0', 'AI译文2']);
}

// 13. pickTopicLines: round-robin across topics, non-adjacent, top-up from episode rest, size cap
{
  const allEligible = Array.from({ length: 16 }, (_, i) => ({
    lineIndex: i,
    text: `Could you check distinct sentence number ${i + 1} please?`,
    tier: 3,
    score: 40 - i,
    reason: 'recent',
    hasZh: true,
  }));
  const res = M.pickTopicLines({
    topics: [
      { title: '话题A', lineIndices: [0, 1, 4, 8] }, // 1 is adjacent to 0 -> must be skipped
      { title: '话题B', lineIndices: [2, 6] },
    ],
    allEligible,
    size: 6,
    hasAi: true,
  });
  assert.equal(res.picked.length, 6, 'capped & topped up to requested size 6');
  // Round-robin: A(0), B(2), A(4), B(6), A(8), then top-up from rest of episode (no topicLabel)
  assert.deepEqual(res.picked.slice(0, 5), [
    { lineIndex: 0, topicLabel: '话题A' },
    { lineIndex: 2, topicLabel: '话题B' },
    { lineIndex: 4, topicLabel: '话题A' },
    { lineIndex: 6, topicLabel: '话题B' },
    { lineIndex: 8, topicLabel: '话题A' },
  ]);
  assert.equal(res.picked[5].topicLabel, undefined, '6th line topped up from episode rest without topicLabel');
  const sortedIdx = res.picked.map(p => p.lineIndex).sort((a, b) => a - b);
  for (let k = 1; k < sortedIdx.length; k++) {
    assert.ok(sortedIdx[k] - sortedIdx[k - 1] > 1, 'all picked lines non-adjacent');
  }

  // Size limit strictly enforced when topics have more lines than size
  const capped = M.pickTopicLines({
    topics: [
      { title: 'A', lineIndices: [0, 4, 8, 12] },
      { title: 'B', lineIndices: [2, 6, 10, 14] },
    ],
    allEligible,
    size: 5,
    hasAi: true,
  });
  assert.equal(capped.picked.length, 5);
  assert.deepEqual(capped.picked.map(p => p.topicLabel), ['A', 'B', 'A', 'B', 'A']);
}

// 14. End-to-end episodePick API: analyzeEpisodeTopics (retry + cache + non-overwriting trans merge), buildTopicRound, buildSegmentRound, searchEpisodeCustom
{
  resetEnv();
  const linesA = Array.from({ length: 30 }, (_, i) =>
    i % 3 === 0
      ? `Could you pass me pan number ${i + 1} right now?`
      : i % 3 === 1
        ? `Let us taste sauce number ${i + 1} and add lemon.`
        : `We need to talk with supplier number ${i + 1} soon.`,
  );
  const linesB = Array.from({ length: 10 }, (_, i) => `Could you pass me another pan ${i + 1} in the other show?`);
  const recA = makeRec('epA', linesA, { displayName: 'Chef Show', totalPracticeTime: 200, lastPracticed: NOW - DAY });
  const recB = makeRec('epB', linesB, { displayName: 'Other Show', totalPracticeTime: 10, lastPracticed: NOW - 3 * DAY });
  const topicsStore = new Map();
  const transStore = new Map([['epA', linesA.map((_, i) => (i === 0 ? '已有译文第0句' : null))]]);
  let chatCalls = 0;

  const api = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => true, overCap: () => false,
    listVideos: async () => [recA, recB],
    getVideo: async id => (id === 'epA' ? recA : id === 'epB' ? recB : null),
    getCards: async () => [], readSched: async () => ({}), readExcluded: async () => ({}),
    readLevels: async () => null, readPhrases: async () => [], readKeywordsSummary: async () => '',
    readTrans: async id => transStore.get(id) ?? null,
    mergeTrans: async (id, texts, _to, patch) => {
      const cur = transStore.get(id) ?? texts.map(() => null);
      const next = cur.map((v, idx) => (v ?? (typeof patch[idx] === 'string' ? patch[idx] : null)));
      transStore.set(id, next);
      return next;
    },
    readTopicsRaw: async id => topicsStore.get(id) ?? null,
    writeTopicsRaw: async (id, text) => { topicsStore.set(id, text); },
    getWatchPos: () => 50, getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
    runChat: async opts => {
      chatCalls++;
      const body = opts.messages[0].content;
      if (body.includes('整理这集里能练的')) {
        if (chatCalls === 1) return { content: 'broken json', usage: { input: 20, output: 5, est: false } };
        return {
          content: JSON.stringify({
            summary: '主厨团队备餐与试味。',
            topics: [
              { title: '厨房指挥', desc: '递东西催进度', lines: [0, 6, 12], zh: { '0': 'AI不该覆盖第0句', '6': '把锅递给我7', '12': '把锅递给我13' } },
              { title: '调酱试味', desc: '品尝与调味', lines: [2, 8, 14], zh: { '2': '尝尝酱汁3', '8': '尝尝酱汁9', '14': '尝尝酱汁15' } },
            ],
          }),
          usage: { input: 80, output: 60, est: false },
        };
      }
      if (body.includes('目标语言代码')) {
        return { content: '{"target":["supplier","talk"],"zh":["供应商"]}', usage: { input: 30, output: 20, est: false } };
      }
      return { content: '{"indices":[0,1,2]}', usage: { input: 30, output: 10, est: false } };
    },
  });

  const epList = await api.listDrillEpisodes('en');
  assert.equal(epList.length, 2);
  assert.equal(epList[0].id, 'epA');
  assert.equal(epList[0].studied, true);

  const infoBefore = await api.getEpisodePickInfo('epA');
  assert.ok(infoBefore && !infoBefore.isShort && infoBefore.cachedTopics === null);
  assert.equal(chatCalls, 0, 'opening episode page never calls AI');

  const shortInfo = await api.getEpisodePickInfo('epB');
  assert.ok(shortInfo && shortInfo.isShort === true);

  // First analyze: retries bad JSON once, succeeds on 2nd call, merges zh only on null lines
  const analyzed = await api.analyzeEpisodeTopics('epA');
  assert.equal(chatCalls, 2, 'retried bad JSON once');
  assert.equal(analyzed.topics.length, 2);
  assert.deepEqual(analyzed.topics[0].samples, ['已有译文第0句', '把锅递给我7'], 'existing trans preserved over AI zh');
  assert.equal(transStore.get('epA')[0], '已有译文第0句', 'mergeTrans never overwrites existing line');
  assert.equal(transStore.get('epA')[6], '把锅递给我7', 'mergeTrans filled previously null line');

  // Re-opening episode returns cached topics instantly with zero extra AI calls
  const callsAfterAnalyze = chatCalls;
  const infoAfter = await api.getEpisodePickInfo('epA');
  assert.ok(infoAfter?.cachedTopics && infoAfter.cachedTopics.topics.length === 2);
  const analyzedAgain = await api.analyzeEpisodeTopics('epA');
  assert.equal(chatCalls, callsAfterAnalyze, 'cached topics do not call AI again');
  assert.equal(analyzedAgain.summary, '主厨团队备餐与试味。');

  // Topic round: all topic lines have zh already + topicLabel set + topped up to 5
  const topicPlan = await api.buildTopicRound('epA', {
    topics: analyzed.topics.map(t => ({ title: t.title, lineIndices: t.lines.map(l => l.line) })),
    size: 5,
  });
  assert.equal(topicPlan.items.length, 5);
  assert.equal(topicPlan.items.filter(i => i.topicLabel).length, 5);
  assert.equal(topicPlan.missingZh, 0, 'all topic lines already have zh from analyze');

  // Custom search scoped strictly to epA
  const customHits = await api.searchEpisodeCustom('epA', '和供应商沟通');
  assert.ok(customHits.length > 0);
  assert.ok(customHits.every(it => it.videoId === 'epA' && it.topicLabel === '和供应商沟通'));

  // Segment round (only segment 2 = ending)
  const segPlan = await api.buildSegmentRound('epA', [2], 5);
  assert.ok(segPlan.items.length >= 4 && segPlan.items.length <= 5, 'picks maximal non-adjacent lines in segment 2');
  assert.ok(segPlan.items.every(it => it.lineIndex >= 20), 'segment 2 only picks lines from final third');
}

// 15. analyzeEpisodeTopics outer retry policy (only parse error & empty retry once; timeout/network fail immediately) & cache lang isolation
{
  resetEnv();
  const jaLines = Array.from({ length: 28 }, (_, i) => `すみません、おすすめの料理を教えてもらえますか、その${i + 1}番です。`);
  const recJa = makeRec('epJa', jaLines, { displayName: 'Tokyo Food', lang: 'ja', totalPracticeTime: 100 });
  const topicsStore = new Map();

  const makeRetryApi = (runChat, uiLang = 'zh') => M.createSpeakDrillApi({
    now: () => NOW, uiLang, hasAi: () => true, overCap: () => false,
    listVideos: async () => [recJa],
    getVideo: async id => (id === 'epJa' ? recJa : null),
    getCards: async () => [], readSched: async () => ({}), readExcluded: async () => ({}),
    readLevels: async () => null, readPhrases: async () => [], readTrans: async () => null,
    readTopicsRaw: async id => topicsStore.get(id) ?? null,
    writeTopicsRaw: async (id, text) => { topicsStore.set(id, text); },
    mergeTrans: async () => jaLines.map(() => null),
    runChat,
  });

  // timeout -> NO outer retry (called once)
  let timeoutCalls = 0;
  const timeoutApi = makeRetryApi(async () => {
    timeoutCalls++;
    throw new M.AiError('timeout', 'timed out');
  });
  await assert.rejects(() => timeoutApi.analyzeEpisodeTopics('epJa'), err => err instanceof M.AiError && err.code === 'timeout');
  assert.equal(timeoutCalls, 1, 'timeout does not trigger outer retry');

  // network -> NO outer retry (called once)
  let netCalls = 0;
  const netApi = makeRetryApi(async () => {
    netCalls++;
    throw new M.AiError('network', 'offline');
  });
  await assert.rejects(() => netApi.analyzeEpisodeTopics('epJa'), err => err instanceof M.AiError && err.code === 'network');
  assert.equal(netCalls, 1, 'network error does not trigger outer retry');

  // empty -> retries ONCE and succeeds on 2nd call
  let emptyCalls = 0;
  const emptyApi = makeRetryApi(async () => {
    emptyCalls++;
    if (emptyCalls === 1) throw new M.AiError('empty', 'empty body');
    return {
      content: JSON.stringify({
        summary: '东京美食探店。',
        topics: [{ title: '点菜提问', desc: '问招牌菜', lines: [0, 4, 8], zh: { '0': '译0', '4': '译4', '8': '译8' } }],
      }),
      usage: { input: 40, output: 30, est: false },
    };
  }, 'zh');
  const zhRes = await emptyApi.analyzeEpisodeTopics('epJa');
  assert.equal(emptyCalls, 2, 'empty error triggers 1 outer retry');
  assert.equal(zhRes.lang, 'zh');

  // Switching UI lang to 'en' treats 'zh' cache as miss and allows re-analysis
  let enCalls = 0;
  const enApi = makeRetryApi(async () => {
    enCalls++;
    return {
      content: JSON.stringify({
        summary: 'Exploring Tokyo food spots.',
        topics: [{ title: 'Ordering food', desc: 'Ask for recommendations', lines: [0, 4, 8], zh: { '0': 'Tr0', '4': 'Tr4', '8': 'Tr8' } }],
      }),
      usage: { input: 40, output: 30, est: false },
    };
  }, 'en');
  const enInfo = await enApi.getEpisodePickInfo('epJa');
  assert.equal(enInfo?.cachedTopics, null, 'zh cache ignored when uiLang is en');
  const enRes = await enApi.analyzeEpisodeTopics('epJa');
  assert.equal(enCalls, 1, 're-analyzes in en when cached lang was zh');
  assert.equal(enRes.lang, 'en');
  assert.equal(enRes.topics[0].title, 'Ordering food');
}

// 16. User level & Speak Drill band: targetLevelsFor, storage sync, level filtering (auto/episode/topic/segment), exemptions, levels.json > topics.json, mode display
{
  resetEnv();
  // 16a. Band computation edge cases
  assert.equal(M.targetLevelsFor(null, 'below'), null);
  assert.equal(M.targetLevelsFor(null, 'above'), null);
  assert.deepEqual(M.targetLevelsFor('A1', 'below'), ['A1'], 'A1 below = only A1');
  assert.deepEqual(M.targetLevelsFor('C2', 'above'), ['C2'], 'C2 above = only C2');
  assert.deepEqual(M.targetLevelsFor('B2', 'below'), ['B1', 'B2']);
  assert.deepEqual(M.targetLevelsFor('B2', 'same'), ['B2']);
  assert.deepEqual(M.targetLevelsFor('B2', 'above'), ['B2', 'C1']);
  assert.deepEqual(M.targetLevelsFor('A1', 'above'), ['A1', 'A2']);
  assert.deepEqual(M.targetLevelsFor('C2', 'below'), ['C1', 'C2']);

  // 16b. Storage: my level shares practice_config.custom.level; speakDrillBand defaults to 'below' and persists
  assert.equal(M.Storage.getUserLevel(), null);
  assert.equal(M.Storage.getSpeakDrillBand(), 'below');
  M.Storage.setUserLevel('B2');
  assert.equal(M.Storage.getCustomConfig().level, 'B2', 'setUserLevel syncs with custom.level');
  M.Storage.saveCustomConfig({ ...M.Storage.getCustomConfig(), level: 'C1' });
  assert.equal(M.Storage.getUserLevel(), 'C1', 'saveCustomConfig syncs back to getUserLevel');
  M.Storage.setSpeakDrillBand('above');
  assert.equal(M.Storage.getSpeakDrillBand(), 'above');
  assert.equal(M.Storage.getPracticeConfig().speakDrillBand, 'above');
  M.Storage.setUserLevel(null);
  M.Storage.setSpeakDrillBand('below');

  // 16c. Mode (dominantTopicLevel) & mergeLineLevels (levels.json > topics.json)
  assert.equal(M.dominantTopicLevel([]), null);
  assert.equal(M.dominantTopicLevel([null, undefined, 'x']), null);
  assert.equal(M.dominantTopicLevel(['B1', 'B2', 'B1', null]), 'B1');
  assert.equal(M.dominantTopicLevel(['B2', 'B1']), 'B1', 'tie breaks deterministically to lower level');
  assert.deepEqual(
    M.mergeLineLevels(4, ['A1', null, 'x', null], { 0: 'C2', 1: 'B1', 2: 'B2' }),
    ['A1', 'B1', 'x', null],
    'levels.json takes precedence over topics.json including x, null falls back to topics.json',
  );

  // 16d. Topics response with levels & old cache without levels
  const tLines = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1,
    startTime: i * 5 + 1,
    endTime: i * 5 + 4,
    text: `Could you help me practice level sentence number ${i + 1} today?`,
  }));
  const tEligible = new Set(tLines.map((_, i) => i));
  const withLevelsJson = JSON.stringify({
    summary: '关于工作与生活的对话。',
    topics: [
      {
        title: '日常寒暄',
        desc: '打招呼与近况',
        lines: [0, 2, 4, 6],
        zh: { '0': '句0', '2': '句2', '4': '句4', '6': '句6' },
        levels: { '0': 'B1', '2': 'B1', '4': 'B2', '6': 'BAD' },
      },
      {
        title: '高阶讨论',
        desc: '深度议题',
        lines: [8, 10],
        zh: { '8': '句8', '10': '句10' },
        levels: { '8': 'C1', '10': 'C2' },
      },
    ],
  });
  const parsedWithLv = M.parseTopicsResponse(withLevelsJson, tLines, tEligible);
  assert.deepEqual(
    parsedWithLv.topics[0].lines.map(l => l.level ?? null),
    ['B1', 'B1', 'B2', null],
    'valid CEFR levels kept, invalid level omitted without dropping line',
  );
  const srtHash = M.srtHashOf(tLines);
  const savedCacheStr = JSON.stringify({ v: 1, srt: srtHash, lang: 'zh', summary: parsedWithLv.summary, topics: parsedWithLv.topics });
  const reloadedCache = M.parseTopicsCache(savedCacheStr, tLines, tEligible, 'zh');
  assert.ok(reloadedCache);
  assert.equal(reloadedCache.topics[0].lines[0].level, 'B1');
  const hydratedNew = M.hydrateTopicsWithSamples(reloadedCache, null, parsedWithLv.zhByLine);
  assert.equal(hydratedNew.topics[0].dominantLevel, 'B1');
  assert.equal(hydratedNew.topics[1].dominantLevel, 'C1');

  // Old cache (no level field anywhere) parses cleanly without version bump, dominantLevel omitted
  const oldCacheStr = JSON.stringify({
    v: 1,
    srt: srtHash,
    lang: 'zh',
    summary: '旧缓存摘要',
    topics: [{ title: '旧话题', desc: '无等级', lines: [{ line: 0, start: 1 }, { line: 2, start: 11 }] }],
  });
  const oldHit = M.parseTopicsCache(oldCacheStr, tLines, tEligible, 'zh');
  assert.ok(oldHit && oldHit.topics.length === 1);
  assert.equal(oldHit.topics[0].lines[0].level, undefined);
  const oldHydrated = M.hydrateTopicsWithSamples(oldHit, tLines.map((_, i) => `旧译${i}`));
  assert.equal(oldHydrated.topics[0].dominantLevel, undefined);

  // 16e. End-to-end level filtering: in-band first, unknown second, out-of-band dropped, due/saved/word exempt, band switching, topics.json fallback
  // Use even indices (0, 2, 4, 6, 8, 10, 12, 14, 16, 18) spaced apart so adjacency never interferes with level priority checks.
  const lvLines = Array.from({ length: 20 }, (_, i) => `Could you explain chapter detail number ${i + 1} clearly please?`);
  const lvRec = makeRec('lvEp', lvLines, { displayName: 'Level Ep', totalPracticeTime: 180, lastPracticed: NOW - DAY });
  // Line levels:
  // 0: A1 (due -> EXEMPT!)
  // 2: C2 (saved -> EXEMPT!)
  // 4: C2 (word -> EXEMPT!)
  // 6: B1 (in for B2 below; out for B2 above)
  // 8: B2 (in for B2 below/same/above)
  // 10: C1 (out for B2 below; in for B2 above)
  // 12: C2 (out for B2 below/same/above)
  // 14: null (unknown -> fallback after in-band)
  // 16: null (unknown, will be given 'B1' via topics.json fallback in second check!)
  // 18: A2 (out for B2 below/same/above)
  // Odd lines: all C2 (out-of-band) so only our controlled even lines are candidates.
  const levelsArr = lvLines.map((_, i) => {
    const map = { 0: 'A1', 2: 'C2', 4: 'C2', 6: 'B1', 8: 'B2', 10: 'C1', 12: 'C2', 14: null, 16: null, 18: 'A2' };
    return i in map ? map[i] : 'C2';
  });
  const lvTrans = lvLines.map((_, i) => `译文-${i}`);
  const lvCards = [
    { id: 'lvEp|11.00', deck: 'line', videoId: 'lvEp', start: 11, saved: true, mastered: false },   // line 2 (start = 2*5+1 = 11)
    { id: 'lvEp|21.00|w|detail', deck: 'word', videoId: 'lvEp', start: 21, word: 'detail', mastered: false }, // line 4 (start = 4*5+1 = 21)
  ];
  const lvSched = {
    [M.lineDrillKey('lvEp', 1)]: { box: 0, dueAt: NOW - DAY, lastAt: NOW - 2 * DAY }, // line 0 (start = 1)
  };
  let curLevel = 'B2';
  let curBand = 'below';
  let lvTopicsRaw = null;

  const lvApi = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => true,
    listVideos: async () => [lvRec],
    getVideo: async id => (id === 'lvEp' ? lvRec : null),
    getCards: async () => lvCards,
    readSched: async () => lvSched,
    readExcluded: async () => ({}),
    readAiItems: async () => [],
    readTrans: async () => lvTrans,
    readLevels: async () => levelsArr,
    readTopicsRaw: async () => lvTopicsRaw,
    readPhrases: async () => [],
    getWatchPos: () => 100, getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
    getUserLevel: () => curLevel,
    getSpeakDrillBand: () => curBand,
  });

  // B2 + below (B1-B2): auto round picks due(0/A1), saved(2/C2), word(4/C2), then B1(6)/B2(8), then unknown(14,16); NEVER picks C1(10)/C2(12)/A2(18)!
  const autoBelow = await lvApi.buildAutoRound({ lang: 'en', size: 10 });
  const autoBelowIdx = autoBelow.items.map(i => i.lineIndex);
  assert.ok(autoBelowIdx.includes(0), 'due A1 line exempt');
  assert.ok(autoBelowIdx.includes(2), 'saved C2 line exempt');
  assert.ok(autoBelowIdx.includes(4), 'word C2 line exempt');
  assert.ok(autoBelowIdx.includes(6) && autoBelowIdx.includes(8), 'B1 & B2 in-band lines included');
  assert.ok(autoBelowIdx.includes(14) && autoBelowIdx.includes(16), 'unknown lines included after in-band');
  for (const outIdx of [10, 12, 18]) {
    assert.ok(!autoBelowIdx.includes(outIdx), `out-of-band line ${outIdx} must not be picked`);
  }
  // In-band (6, 8) must come BEFORE unknown (14, 16)
  assert.ok(
    Math.max(autoBelowIdx.indexOf(6), autoBelowIdx.indexOf(8)) < Math.min(autoBelowIdx.indexOf(14), autoBelowIdx.indexOf(16)),
    'in-band lines precede unknown lines in auto round',
  );

  // Episode direct round with size=5: picks 0(due), 2(saved), 4(word), 6(B1), 8(B2) — in-band beats unknown!
  const epBelow5 = await lvApi.buildEpisodeRound('lvEp', 5);
  assert.deepEqual(epBelow5.items.map(i => i.lineIndex).sort((a, b) => a - b), [0, 2, 4, 6, 8]);

  // Switch to B2 + above (B2-C1): now 8(B2) & 10(C1) are in-band, 6(B1) is OUT!
  curBand = 'above';
  const epAbove = await lvApi.buildEpisodeRound('lvEp', 10);
  const epAboveIdx = epAbove.items.map(i => i.lineIndex);
  assert.ok(epAboveIdx.includes(8) && epAboveIdx.includes(10), 'B2 & C1 in-band for B2 above');
  assert.ok(!epAboveIdx.includes(6), 'B1 excluded for B2 above');
  assert.ok(!epAboveIdx.includes(12) && !epAboveIdx.includes(18), 'C2 & A2 excluded for B2 above');
  assert.ok(epAboveIdx.includes(0) && epAboveIdx.includes(2) && epAboveIdx.includes(4), 'exempt lines still kept');

  // Switch to null ("不限"): out-of-band lines (e.g. 6, 10, 12, 18) are all allowed again!
  curLevel = null;
  const epAny = await lvApi.buildEpisodeRound('lvEp', 10);
  assert.equal(epAny.items.length, 10, 'unlimited level restores full 10 lines');

  // Topics fallback & topic round + segment round filtering
  curLevel = 'B2';
  curBand = 'below';
  const lvSubs = lvLines.map((text, i) => ({ id: i + 1, startTime: i * 5 + 1, endTime: i * 5 + 4, text }));
  lvTopicsRaw = JSON.stringify({
    v: 1,
    srt: M.srtHashOf(lvSubs),
    lang: 'zh',
    summary: '测试分级话题',
    topics: [
      {
        title: '话题甲',
        desc: '混合等级',
        // line 14 unknown, line 16 gets C2 from topics.json (should be dropped!), line 6 is B1 (in-band, must beat unknown 14!), line 10 is C1 (out)
        lines: [
          { line: 14, start: 14 * 5 + 1 },
          { line: 16, start: 16 * 5 + 1, level: 'C2' },
          { line: 6, start: 6 * 5 + 1, level: 'B1' },
          { line: 10, start: 10 * 5 + 1, level: 'C1' },
        ],
      },
    ],
  });
  const pickInfo = await lvApi.getEpisodePickInfo('lvEp');
  assert.ok(pickInfo?.cachedTopics);
  // Line 16 was null in levels.json -> got C2 from topics.json -> excluded from pickable!
  assert.deepEqual(
    pickInfo.cachedTopics.topics[0].lines.map(l => l.line),
    [14, 6],
    'topic card hides out-of-band lines (including line 16 graded via topics.json fallback)',
  );
  // Topic round: line 6 (in-band B1) must be picked BEFORE line 14 (unknown), and 10(C1) & 16(C2 via topics.json) must NEVER be picked
  const tPlan = await lvApi.buildTopicRound('lvEp', {
    topics: [{ title: '话题甲', lineIndices: [14, 16, 6, 10] }],
    size: 2,
  });
  assert.deepEqual(tPlan.items.map(i => i.lineIndex), [6, 14], 'topic round picks in-band before unknown and drops out-of-band');

  // Segment round (ending segment 2 = lines 14..19): only line 14 (unknown) is pickable; 16 is C2 via topics.json, 18 is A2, odd are C2
  const sPlan = await lvApi.buildSegmentRound('lvEp', [2], 5);
  assert.deepEqual(sPlan.items.map(i => i.lineIndex), [14], 'segment round filters out known out-of-band lines including topics.json fallback');
}

// 17. Due short sentences (e.g. from "我的生词") bypass length filter in auto round & episode round, while respecting blacklist
{
  resetEnv();
  const shortLines = [
    'Nice catch!',                                          // 0: 2 words, due -> must be picked
    'Good call!',                                           // 1: 2 words, due + blacklisted -> must be excluded
    'No way!',                                              // 2: 2 words, NOT due -> filtered by length
    'Could you tell me where the nearest coffee shop is?',  // 3: normal length
  ];
  const ep = makeRec('vShortDue', shortLines, { totalPracticeTime: 60, lastPracticed: NOW - DAY });
  const dueSched = {
    [M.lineDrillKey('vShortDue', 1)]: { box: 0, dueAt: NOW - DAY, lastAt: NOW - 2 * DAY },
    [M.lineDrillKey('vShortDue', 6)]: { box: 0, dueAt: NOW - DAY, lastAt: NOW - 2 * DAY },
  };
  const excl = {
    [M.lineDrillKey('vShortDue', 6)]: NOW - 1000,
  };
  const api = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => false,
    listVideos: async () => [ep],
    getVideo: async id => (id === 'vShortDue' ? ep : null),
    getCards: async () => [],
    readSched: async () => dueSched,
    readExcluded: async () => excl,
    readAiItems: async () => [],
    readTrans: async () => ['好眼力！', '好判断！', '不可能！', '请问最近的咖啡店在哪？'],
    readLevels: async () => null,
    readPhrases: async () => [],
    getWatchPos: () => 20, getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
  });

  assert.equal(M.isEligibleLine({ text: 'Nice catch!', lang: 'en', lineIndex: 0, totalLines: 4, sourceKind: 'video' }), false);
  assert.equal(M.isEligibleLine({ text: 'Nice catch!', lang: 'en', lineIndex: 0, totalLines: 4, sourceKind: 'video', skipLength: true }), true);
  assert.equal(M.isEligibleLine({ text: 'Good call!', lang: 'en', lineIndex: 1, totalLines: 4, sourceKind: 'video', excluded: true, skipLength: true }), false);

  const autoPlan = await api.buildAutoRound({ lang: 'en', size: 5 });
  assert.deepEqual(autoPlan.items.map(i => i.lineIndex), [0, 3], 'auto round includes due short line and skips blacklisted/non-due short lines');
  assert.equal(autoPlan.items[0].reason, 'due');

  const epPlan = await api.buildEpisodeRound('vShortDue', 5);
  assert.deepEqual(epPlan.items.map(i => i.lineIndex), [0, 3], 'episode direct round includes due short line');

  const info = await api.getEpisodePickInfo('vShortDue');
  assert.equal(info?.summary.eligibleLines, 2, 'episode pick info counts due short line in eligibleLines');
}

// 18. Episode pick target count includes exempt "自己说" custom lines even when whole episode is out-of-band
{
  resetEnv();
  assert.equal(
    M.computeEpisodeTopicTargetCount({
      eligibleLines: 0,
      pickableLines: [],
      customSelected: true,
      customLineIndices: [2, 6, 10],
      roundSize: 10,
    }),
    3,
    'selected custom lines make button enabled with count 3 when eligibleLines is 0',
  );
  assert.equal(
    M.computeEpisodeTopicTargetCount({
      eligibleLines: 0,
      pickableLines: [],
      customSelected: false,
      customLineIndices: [2, 6, 10],
      roundSize: 10,
    }),
    0,
    'unselected custom lines do not inflate count',
  );
  assert.equal(
    M.computeEpisodeTopicTargetCount({
      eligibleLines: 2,
      pickableLines: [0, 4],
      customSelected: true,
      customLineIndices: [4, 8],
      roundSize: 10,
    }),
    3,
    'overlapping custom line is deduplicated against pickableLines',
  );
  assert.equal(
    M.computeEpisodeTopicTargetCount({
      eligibleLines: 0,
      pickableLines: [],
      customSelected: true,
      customLineIndices: [0, 2, 4, 6, 8, 10],
      roundSize: 5,
    }),
    5,
    'capped by roundSize',
  );

  // End-to-end: all lines are C2 (out-of-band for B1 below), custom exempt lines still build a round
  const c2Lines = Array.from({ length: 8 }, (_, i) => `Could you elucidate theoretical paradigm number ${i + 1} concisely?`);
  const c2Rec = makeRec('epC2', c2Lines, { totalPracticeTime: 100 });
  const c2Api = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'zh', hasAi: () => false,
    listVideos: async () => [c2Rec],
    getVideo: async id => (id === 'epC2' ? c2Rec : null),
    getCards: async () => [],
    readSched: async () => ({}),
    readExcluded: async () => ({}),
    readTrans: async () => c2Lines.map((_, i) => `译文 ${i}`),
    readLevels: async () => c2Lines.map(() => 'C2'),
    readTopicsRaw: async () => null,
    readPhrases: async () => [],
    getUserLevel: () => 'B1',
    getSpeakDrillBand: () => 'below',
  });
  const c2Info = await c2Api.getEpisodePickInfo('epC2');
  assert.equal(c2Info?.summary.eligibleLines, 0);
  assert.deepEqual(c2Info?.pickableLines, []);
  const customPlan = await c2Api.buildTopicRound('epC2', {
    topics: [{ title: '学术表达', lineIndices: [1, 5], exemptLevel: true }],
    size: 10,
  });
  assert.deepEqual(customPlan.items.map(i => i.lineIndex), [1, 5]);
}

// 19. Sync consistency: both user level (custom) and speakDrillBand stay device-local (never synced or overwritten)
{
  resetEnv();
  // Fresh device: setting level & band produces nothing to sync
  M.Storage.setUserLevel('B2');
  M.Storage.setSpeakDrillBand('above');
  assert.deepEqual(M.SyncSettings.collectSafeSettings({}, 'dev1', NOW), {}, 'fresh device local level/band never creates sync payload');

  // Existing synced settings: custom & speakDrillBand stripped from collectSafeSettings
  localStorage.setItem('linguaclip_practice_config', JSON.stringify({ sectionLength: 4, clozeLevel: 'easy' }));
  const before = M.SyncSettings.collectSafeSettings({}, 'dev1', NOW);
  M.Storage.setUserLevel('C1');
  M.Storage.setSpeakDrillBand('same');
  const after = M.SyncSettings.collectSafeSettings({}, 'dev1', NOW);
  assert.deepEqual(after, before, 'changing level/band leaves synced practice config and timestamps untouched');
  const exported = JSON.parse(after.linguaclip_practice_config.value);
  assert.equal('custom' in exported, false, 'custom never leaks into synced settings');
  assert.equal('speakDrillBand' in exported, false, 'speakDrillBand never leaks into synced settings');

  // Incoming remote settings carrying custom/speakDrillBand must NOT overwrite local values
  await M.SyncSettings.applyLiveLocalStorageMerge({
    result: {
      snapshot: {
        devId: 'dev2',
        tombstones: { videos: {} },
        positions: { watch: {}, custom: {}, read: {}, lastWay: {} },
        posAt: {},
        readLooked: {},
        readGloss: {},
        settings: {
          linguaclip_practice_config: {
            value: JSON.stringify({ sectionLength: 8, clozeLevel: 'medium', custom: { on: true, minutes: 5, level: 'A1', others: 'skip' }, speakDrillBand: 'below' }),
            at: NOW + 1000,
            by: 'dev2',
          },
        },
      },
      keptOrphans: [],
    },
    devId: 'dev1',
    liveVideoIds: new Set(),
    readyRekeys: [],
  });
  assert.equal(M.Storage.getPracticeConfig().sectionLength, 8, 'synced field sectionLength applied');
  assert.equal(M.Storage.getUserLevel(), 'C1', 'local user level preserved across remote merge');
  assert.equal(M.Storage.getSpeakDrillBand(), 'same', 'local speakDrillBand preserved across remote merge');
}

console.log('test-speak-drill: all passed');
