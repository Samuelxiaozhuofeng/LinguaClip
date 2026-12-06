/**
 * Behavioral tests for Picture-Word R2 fixes:
 * - Item 2: Review picture card lookup for a different word in example sentence does not dedup by slot
 * - Item 3: PicturePage lookup keep prefers user-selected definition and returns 'already_exists' on existing slot
 * - Item 4: Home continue/card mode label for picture records uses picture wording (zh & en), never dictation
 * - Item 1: Picture item draft controller (debounce, IME composition guard, blur/slot-switch/dispose flush, stale-prop guard)
 * - Item 5: Quiz order filters out blank-word boxes
 * - Item 6: Word pronunciation fallback uses system speech directly when wordVoiceUrl returns null (never re-runs paid TTS)
 * - Item 8: Delayed tap-quiz speak timer cancels cleanly on question advance / mode switch / unmount
 *
 * Run with: node test-picture-session.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

const state = { dbs: new Map(), ls: new Map() };
const resetEnv = () => { state.dbs.clear(); state.ls.clear(); };
const ensureStore = (dbName, storeName) => {
  let dbMap = state.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); state.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
};

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!state.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snapshots = new Map();
    for (const sName of names) {
      const st = ensureStore(this.name, sName);
      snapshots.set(sName, new Map(Array.from(st.entries(), ([k, v]) => [k, clone(v)])));
    }
    const rollback = () => {
      const dbMap = state.dbs.get(this.name);
      if (!dbMap) return;
      for (const [sName, snap] of snapshots) dbMap.set(sName, snap);
    };
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() {
        if (this._finished) return;
        this._finished = true;
        rollback();
        queueMicrotask(() => this.onabort?.());
      },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); }
          catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req });
            this._finished = true; rollback(); this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const getMap = () => state.dbs.get(this.name).get(storeName);
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: (v, k) => tx._schedule(() => {
            const key = k !== undefined ? k : v.id;
            getMap().set(key, clone(v));
            return key;
          }),
          delete: k => tx._schedule(() => { getMap().delete(k); }),
          clear: () => tx._schedule(() => { getMap().clear(); }),
        };
      },
    };
    queueMicrotask(() => { if (tx._pending === 0 && !tx._finished) { tx._finished = true; tx.oncomplete?.(); } });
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
  getItem: k => (state.ls.has(k) ? state.ls.get(k) : null),
  setItem: (k, v) => { state.ls.set(k, String(v)); },
  removeItem: k => { state.ls.delete(k); },
  clear: () => { state.ls.clear(); },
  key: i => Array.from(state.ls.keys())[i] ?? null,
  get length() { return state.ls.size; },
};

const out = join(tmpdir(), `picture-session-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './hooks/useWordMarks.ts';",
      "export * from './utils/picture/ids.ts';",
      "export * from './utils/picture/cards.ts';",
      "export * from './utils/picture/itemDraft.ts';",
      "export * from './utils/picture/sessionHelpers.ts';",
      "export * from './utils/mediaKind.ts';",
      "export * from './utils/lastWayCard.ts';",
      "export { getAllCards, getCard, removeCard, wordCardId } from './utils/review.ts';",
      "export { cardLangs } from './utils/deckLang.ts';",
      "export { setLang, t } from './utils/i18n.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        contents: [
          'const no = () => Promise.resolve(null);',
          'export const invoke = no, convertFileSrc = p => p, fetch = no;',
          'export const open = no, save = no, readTextFile = no, exists = no, readFile = no, listen = no;',
          'export const homeDir = no, join = no, getCurrentWebview = no, getCurrentWindow = no;',
          'export const openUrl = no, revealItemInDir = no, check = no, relaunch = no, getVersion = no;',
        ].join('\n'),
      }));
    },
  }],
});

const M = await import(out);
let passed = 0;
async function test(name, fn) {
  resetEnv();
  await fn();
  passed++;
}

// Item 2: Review picture card looking up a different word in example sentence
await test('Item 2: looking up another word in a picture card example sentence does not dedup by slot and saves cleanly', async () => {
  const picId = M.newPictureId('en');
  await M.addPictureCard(
    { id: picId, name: 'Kitchen', lang: 'en' },
    {
      slot: 0,
      word: 'kettle',
      meaning: '水壶',
      box: [100, 100, 300, 300],
      sentence: 'A silver kettle sits on the stove.',
      sentenceMeaning: '炉灶上放着一个银色水壶。',
    },
  );

  // Same word on review card still deduplicates by slot
  const sameCard = await M.findWordMarkCard({ videoId: picId, start: 0, slotWord: 'kettle' }, 'Kettle');
  assert.ok(sameCard, 'same word should still find existing slot card');
  assert.equal(sameCard.word, 'kettle');

  // Different word ("stove") in the example sentence MUST NOT match the kettle slot card
  const otherBefore = await M.findWordMarkCard({ videoId: picId, start: 0, slotWord: 'kettle' }, 'stove');
  assert.equal(otherBefore, null, 'different word in example sentence must not show as already kept');

  // Saving "stove" with slotWord='kettle' must succeed and create its own card
  const keepRes = await M.keepPictureLookupWord({
    videoId: picId,
    videoName: 'Kitchen',
    slot: 0,
    slotWord: 'kettle',
    word: 'stove',
    definition: '<b>stove</b><br/>炉灶',
    example: 'Turn off the stove.',
    sentence: 'A silver kettle sits on the stove.',
    lang: 'en',
  });
  assert.equal(keepRes, 'saved');
  const cards = await M.getAllCards();
  assert.equal(cards.length, 2, 'must save a second word card for stove');
  const stoveCard = cards.find(c => c.word === 'stove');
  assert.ok(stoveCard);
  assert.equal(stoveCard.definition, '<b>stove</b><br/>炉灶');
  const keptOrphans = JSON.parse(localStorage.getItem('linguaclip_kept_orphans') || '[]');
  assert.ok(keptOrphans.includes(stoveCard.id), 'new img- word card must be added to kept_orphans');

  // Reopening "stove" now finds the saved "stove" card
  const otherAfter = await M.findWordMarkCard({ videoId: picId, start: 0, slotWord: 'kettle' }, 'stove');
  assert.equal(otherAfter?.id, stoveCard.id);
});

// Item 3: PicturePage lookup keep prefers user-chosen definition and returns already_exists on existing slot
await test('Item 3: keepPictureLookupWord prefers user-selected definition over fallbackMeaning and returns already_exists for existing slot', async () => {
  const picId = M.newPictureId('en');
  const chosenDef = '<b>kettle</b><br/>a metal container used for boiling water';
  const res1 = await M.keepPictureLookupWord({
    videoId: picId,
    videoName: 'Kitchen',
    slot: 2,
    word: 'kettle',
    definition: chosenDef,
    fallbackMeaning: '水壶',
    fallbackPhonetic: '/ˈkɛtl/',
    example: 'Put the kettle on.',
    sentence: 'A silver kettle sits on the stove.',
    lang: 'en',
  });
  assert.equal(res1, 'saved');
  const cards = await M.getAllCards();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].definition, chosenDef, 'user-selected definition must win over item.meaning and not append raw phonetic');
  assert.equal(cards[0].example, 'Put the kettle on.');

  // Second save on same slot returns already_exists and leaves card unchanged
  const res2 = await M.keepPictureLookupWord({
    videoId: picId,
    videoName: 'Kitchen',
    slot: 2,
    word: 'kettle',
    definition: '<b>kettle</b><br/>another sense',
    fallbackMeaning: '水壶',
    lang: 'en',
  });
  assert.equal(res2, 'already_exists');
  assert.equal((await M.getAllCards())[0].definition, chosenDef);

  // Blank definition falls back to item meaning + phonetic
  const res3 = await M.keepPictureLookupWord({
    videoId: picId,
    videoName: 'Kitchen',
    slot: 3,
    word: 'mug',
    definition: '   ',
    fallbackMeaning: '马克杯',
    fallbackPhonetic: '/mʌɡ/',
    sentence: 'A blue mug.',
    lang: 'en',
  });
  assert.equal(res3, 'saved');
  const mug = (await M.getAllCards()).find(c => c.start === 3);
  assert.equal(mug?.definition, '马克杯 /mʌɡ/');
});

// Item 4: Home continue / card mode wording for picture records (zh & en)
await test('Item 4: picture records use picture wording instead of dictation in both zh and en', async () => {
  const picWithKind = {
    id: 'img-en-111',
    displayName: '厨房',
    mediaKind: 'image',
    videoFileName: '',
    videoPath: '',
    picture: { image: 'a.jpg', items: [], nextSlot: 0, rev: 0, level: 'daily' },
  };
  // Even if mediaKind were omitted on a picture record (only img- id / picture payload)
  const picWithoutKind = {
    id: 'img-en-222',
    displayName: '客厅',
    videoFileName: '',
    videoPath: '',
    picture: { image: 'b.jpg', items: [], nextSlot: 0, rev: 0, level: 'daily' },
  };
  const normalVideo = {
    id: 'vid-1',
    displayName: 'Zoo',
    mediaKind: 'video',
    videoFileName: 'zoo.mp4',
    videoPath: '/zoo.mp4',
  };

  assert.equal(M.isImage(picWithKind), true);
  assert.equal(M.isImage(picWithoutKind), true);
  assert.equal(M.cardModeKey(picWithKind, 'all', true), 'picture.cardMode');
  assert.equal(M.cardModeKey(picWithoutKind, 'all', true), 'picture.cardMode');
  assert.equal(M.cardModeKey(normalVideo, 'all', true), 'home.dictate');

  M.setLang('zh');
  assert.equal(M.continueModeLabel(picWithKind, M.t(M.cardModeKey(picWithKind, 'all', true)), M.t), '继续看图学词');
  assert.equal(M.continueModeLabel(picWithoutKind, M.t(M.cardModeKey(picWithoutKind, 'all', true)), M.t), '继续看图学词');
  assert.equal(M.continueModeLabel(normalVideo, M.t(M.cardModeKey(normalVideo, 'all', true)), M.t), '继续听写');

  M.setLang('en');
  assert.equal(M.continueModeLabel(picWithKind, M.t(M.cardModeKey(picWithKind, 'all', true)), M.t), 'Continue · Picture words');
  assert.equal(M.continueModeLabel(normalVideo, M.t(M.cardModeKey(normalVideo, 'all', true)), M.t), 'Continue · Dictate');
});

// Fake deterministic clock/timer harness for Items 1 & 8
function makeFakeTimers() {
  let now = 0;
  let seq = 1;
  const tasks = new Map();
  return {
    setTimer(fn, ms) {
      const id = seq++;
      tasks.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    advance(ms) {
      now += ms;
      while (true) {
        let nextId = null;
        let nextTask = null;
        for (const [id, t] of tasks) {
          if (t.at <= now && (!nextTask || t.at < nextTask.at)) {
            nextId = id;
            nextTask = t;
          }
        }
        if (nextId === null) break;
        tasks.delete(nextId);
        nextTask.fn();
      }
    },
    pendingCount() {
      return tasks.size;
    },
  };
}

// Item 1: Draft controller debounce, IME composition guard, mid-flight prop echo, blur/slot-switch/dispose flush
await test('Item 1: item draft controller debounces edits to 1 commit, guards IME composition, preserves draft on async prop echo, and flushes on blur/switch/dispose', async () => {
  const timers = makeFakeTimers();
  const commits = [];
  const ctrl = M.createItemDraftController({
    onCommit: (slot, patch) => commits.push({ slot, patch }),
    debounceMs: 300,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const item0 = { slot: 0, word: '', meaning: '', box: [10, 10, 200, 200] };
  const item1 = { slot: 1, word: 'mug', meaning: '马克杯', box: [300, 300, 450, 450] };
  ctrl.syncItem(item0);

  // Rapidly typing "kettle" (<300ms apart) produces 0 commits during typing, then 1 single commit after 300ms
  let typed = '';
  for (const ch of 'kettle') {
    typed += ch;
    ctrl.setField('word', typed);
    timers.advance(50);
  }
  assert.equal(ctrl.getDraft().word, 'kettle');
  assert.equal(commits.length, 0, 'no commit while actively typing');
  timers.advance(250);
  assert.equal(commits.length, 1, 'exactly 1 commit after 300ms pause (rev bumps once)');
  assert.deepEqual(commits[0], { slot: 0, patch: { word: 'kettle' } });

  // While async IDB commit for "kettle" is still in flight, user inserts "xx" in the middle -> "kexxttle"
  ctrl.setField('word', 'kexxttle');
  // Async prop echo for the earlier "kettle" commit arrives
  ctrl.syncItem({ ...item0, word: 'kettle' });
  assert.equal(ctrl.getDraft().word, 'kexxttle', 'stale prop echo must NOT overwrite newer local draft');

  // External AI fill arrives for non-dirty blank field ("meaning") -> updates draft without clobbering dirty "word"
  ctrl.syncItem({ ...item0, word: 'kettle', meaning: '水壶' });
  assert.equal(ctrl.getDraft().word, 'kexxttle');
  assert.equal(ctrl.getDraft().meaning, '水壶');

  // Switching selected box flushes slot 0's pending "kexxttle" before switching to slot 1
  ctrl.syncItem(item1);
  assert.equal(commits.length, 2);
  assert.deepEqual(commits[1], { slot: 0, patch: { word: 'kexxttle' } });
  assert.equal(ctrl.getDraft().word, 'mug');

  // IME composition: no commit fires even after 1000ms while composing
  ctrl.compositionStart();
  ctrl.setField('meaning', 'ま');
  ctrl.setField('meaning', 'まく');
  timers.advance(1000);
  assert.equal(commits.length, 2, 'must never commit during IME composition');
  ctrl.compositionEnd('meaning', '马克杯子');
  timers.advance(299);
  assert.equal(commits.length, 2);
  timers.advance(1);
  assert.equal(commits.length, 3);
  assert.deepEqual(commits[2], { slot: 1, patch: { meaning: '马克杯子' } });

  // Typing and reverting back to baseline before debounce produces NO commit
  ctrl.setField('phonetic', '/x/');
  ctrl.setField('phonetic', '');
  timers.advance(500);
  assert.equal(commits.length, 3, 'reverted no-op edit must not trigger commit');

  // Blur flushes immediately
  ctrl.setField('sentence', 'A hot mug.');
  assert.equal(commits.length, 3);
  assert.equal(ctrl.blur(), true);
  assert.equal(commits.length, 4);
  assert.deepEqual(commits[3], { slot: 1, patch: { sentence: 'A hot mug.' } });

  // Dispose (unmount) flushes remaining uncommitted draft
  ctrl.setField('sentenceMeaning', '一杯热饮。');
  assert.equal(ctrl.dispose(), true);
  assert.equal(commits.length, 5);
  assert.deepEqual(commits[4], { slot: 1, patch: { sentenceMeaning: '一杯热饮。' } });
});

// Item 5: Quiz order filters out blank-word boxes and gone items
await test('Item 5: buildQuizOrder includes only active boxes with non-empty word.trim()', async () => {
  const items = [
    { slot: 0, word: 'kettle', meaning: '水壶', box: [10, 10, 100, 100] },
    { slot: 1, word: '', meaning: '未填词', box: [110, 110, 200, 200] },
    { slot: 2, word: '   \t ', meaning: '纯空格', box: [210, 210, 300, 300] },
    { slot: 3, word: 'mug', meaning: '杯子', box: [310, 310, 400, 400], gone: true },
    { slot: 4, word: ' spoon ', meaning: '勺子', box: [410, 410, 500, 500] },
  ];
  const order = M.buildQuizOrder(items, () => 0.5);
  assert.deepEqual([...order].sort((a, b) => a - b), [0, 4]);

  // All blank boxes -> empty order (no blank questions drawn)
  const onlyBlank = [
    { slot: 1, word: '', meaning: '', box: [10, 10, 100, 100] },
    { slot: 2, word: '   ', meaning: '', box: [110, 110, 200, 200] },
  ];
  assert.deepEqual(M.buildQuizOrder(onlyBlank), []);
  M.setLang('zh');
  assert.ok(M.t('picture.quizNeedWords').length > 0);
  M.setLang('en');
  assert.ok(M.t('picture.quizNeedWords').length > 0);
});

// Item 6: Word voice fallback goes straight to system speech when wordVoiceUrl returns null (never re-runs paid TTS)
await test('Item 6: speakPictureWordOnce falls back directly to system speech without re-invoking TTS', async () => {
  let fetchCount = 0;
  const sysSpoken = [];
  const resNull = await M.speakPictureWordOnce('kettle', 'img-en-1', 'en', {
    fetchWordUrl: async () => { fetchCount++; return null; },
    playAudioUrl: async () => { throw new Error('should not play null url'); },
    speakSystem: (text, lang) => sysSpoken.push({ text, lang }),
    isCurrent: () => true,
  });
  assert.equal(resNull, 'system');
  assert.equal(fetchCount, 1, 'must call wordVoiceUrl only once, never fall back to paid TTS again');
  assert.deepEqual(sysSpoken, [{ text: 'kettle', lang: 'en' }]);

  // Playback failure on returned URL also falls back directly to system speech without re-fetching
  fetchCount = 0;
  sysSpoken.length = 0;
  const resFailPlay = await M.speakPictureWordOnce('mug', 'img-en-1', 'en', {
    fetchWordUrl: async () => { fetchCount++; return 'blob:fake'; },
    playAudioUrl: async () => false,
    speakSystem: (text, lang) => sysSpoken.push({ text, lang }),
    isCurrent: () => true,
  });
  assert.equal(resFailPlay, 'system');
  assert.equal(fetchCount, 1);
  assert.deepEqual(sysSpoken, [{ text: 'mug', lang: 'en' }]);

  // Superseded call (stopped/unmounted while in flight) stays completely silent
  sysSpoken.length = 0;
  let current = true;
  const resStale = await M.speakPictureWordOnce('spoon', 'img-en-1', 'en', {
    fetchWordUrl: async () => { current = false; return null; },
    playAudioUrl: async () => true,
    speakSystem: (text, lang) => sysSpoken.push({ text, lang }),
    isCurrent: () => current,
  });
  assert.equal(resStale, 'skipped');
  assert.deepEqual(sysSpoken, []);
});

// Item 8: Delayed tap-quiz speak timer clears cleanly on question advance / unmount
await test('Item 8: delayed speak timer cancels cleanly on question switch and unmount', async () => {
  const timers = makeFakeTimers();
  const task = M.createDelayedTask(timers.setTimer, timers.clearTimer);
  const spoken = [];

  // Schedule Q1 speak (200ms), then advance to Q2 at 100ms -> Q1 must never speak, only Q2
  task.schedule(() => spoken.push('q1'), 200);
  assert.equal(task.isPending(), true);
  timers.advance(100);
  task.schedule(() => spoken.push('q2'), 200);
  timers.advance(150);
  assert.deepEqual(spoken, [], 'q1 timer must have been cancelled when q2 was scheduled');
  timers.advance(50);
  assert.deepEqual(spoken, ['q2']);
  assert.equal(task.isPending(), false);

  // Schedule Q3 speak (200ms), then cancel on unmount at 50ms -> Q3 must never speak
  task.schedule(() => spoken.push('q3'), 200);
  timers.advance(50);
  task.cancel();
  assert.equal(task.isPending(), false);
  assert.equal(timers.pendingCount(), 0);
  timers.advance(500);
  assert.deepEqual(spoken, ['q2']);
});

// Item 1 (R4): example-sentence word from a picture card uses non-slot position (-1), never steals slot or blocks re-adding
await test('Item 1 (R4): example-sentence word uses start=-1, never collides with cardForSlot or blocks re-adding after slot delete', async () => {
  const picId = M.newPictureId('en');
  const tableItem = {
    slot: 2,
    word: 'table',
    meaning: '桌子',
    box: [100, 100, 300, 300],
    sentence: 'The apple is on the table.',
    sentenceMeaning: '苹果在桌子上。',
  };
  const tableCard = await M.addPictureCard({ id: picId, name: 'Room', lang: 'en' }, tableItem);
  assert.ok(tableCard);
  assert.equal(tableCard.start, 2);

  // Look up "apple" (different word in example sentence) while reviewing "table"
  const res = await M.keepPictureLookupWord({
    videoId: picId,
    videoName: 'Room',
    slot: 2,
    slotWord: 'table',
    word: 'apple',
    definition: '<b>apple</b><br/>苹果',
    example: '苹果在桌子上。',
    sentence: 'The apple is on the table.',
    lang: 'en',
  });
  assert.equal(res, 'saved');

  const all = await M.getAllCards();
  const appleCard = all.find(c => c.word === 'apple');
  assert.ok(appleCard, 'apple card must be saved');
  assert.equal(appleCard.start, -1, 'example-sentence word must use non-slot start=-1');
  assert.equal(appleCard.end, -1, 'example-sentence word must use non-slot end=-1');

  // Even when sorted by id (where "apple" sorts before "table"), cardForSlot(slot=2) must return ONLY table
  const sortedById = [...all].sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(M.cardForSlot(sortedById, picId, 2)?.id, tableCard.id);
  assert.equal(M.cardForSlot(sortedById, picId, -1), undefined, 'cardForSlot must reject negative slots');
  assert.equal(M.countPictureReviewSlots(sortedById, picId), 1, 'review slot count must exclude example-sentence word');

  // Language still resolves from img-en- prefix
  assert.equal(M.cardLangs(all, []).get(appleCard.id), 'en');

  // findWordMarkCard finds apple from table's review context AND from apple's own review context
  assert.equal((await M.findWordMarkCard({ videoId: picId, start: 2, slotWord: 'table' }, 'apple'))?.id, appleCard.id);
  assert.equal((await M.findWordMarkCard({ videoId: picId, start: -1, slotWord: 'apple' }, 'apple'))?.id, appleCard.id);

  // Deleting table frees slot 2 completely even though apple card remains
  await M.removeCard(tableCard.id);
  const afterDel = await M.getAllCards();
  assert.equal(afterDel.length, 1);
  assert.equal(afterDel[0].id, appleCard.id);
  assert.equal(M.cardForSlot(afterDel, picId, 2), undefined, 'slot 2 must be free after deleting slot card');
  assert.equal(M.countPictureReviewSlots(afterDel, picId), 0, 'review slot count must drop to 0 after deleting slot card');

  // Re-adding table to slot 2 succeeds cleanly
  const readded = await M.addPictureCard({ id: picId, name: 'Room', lang: 'en' }, tableItem);
  assert.ok(readded);
  assert.equal(readded.start, 2);
  assert.equal(M.cardForSlot(await M.getAllCards(), picId, 2)?.id, readded.id);
});

await test('isSameLookupWord, keepPictureLookupWord, and itemDraft preserve & strip article cleanly', async () => {
  assert.equal(M.isSameLookupWord('der Tisch', 'Tisch', 'de'), true);
  assert.equal(M.isSameLookupWord("l'armoire", 'armoire', 'fr'), true);
  assert.equal(M.isSameLookupWord('ei seng', 'seng', 'no'), true);
  assert.equal(M.isSameLookupWord('der Stuhl', 'Tisch', 'de'), false);

  const deId = M.newPictureId('de');
  const keepRes = await M.keepPictureLookupWord({
    videoId: deId,
    videoName: 'Zimmer',
    slot: 1,
    word: 'Tisch',
    article: 'der',
    definition: '<b>Tisch</b><br/>桌子',
    example: '桌子',
    sentence: 'Der Tisch ist aus Holz.',
    lang: 'de',
  });
  assert.equal(keepRes, 'saved');
  const savedCard = (await M.getAllCards()).find(c => c.videoId === deId);
  assert.equal(savedCard?.word, 'der Tisch');

  const dupRes = await M.keepPictureLookupWord({
    videoId: deId,
    videoName: 'Zimmer',
    slot: 1,
    word: 'Tisch',
    article: 'der',
    definition: '桌子',
    example: '桌子',
    sentence: 'Der Tisch ist aus Holz.',
    lang: 'de',
  });
  assert.equal(dupRes, 'already_exists');

  const timers = makeFakeTimers();
  const commits = [];
  const ctrl = M.createItemDraftController({
    onCommit: (slot, patch) => commits.push([slot, patch]),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  ctrl.syncItem({ slot: 0, word: 'Tisch', article: 'der', meaning: '桌子', box: [0, 0, 100, 100] });
  ctrl.setField('article', 'ein');
  ctrl.blur();
  assert.equal(commits.some(([slot, p]) => slot === 0 && p.article === 'ein'), true);
  ctrl.setField('article', '');
  ctrl.dispose();
  assert.equal(commits.some(([slot, p]) => slot === 0 && p.article === ''), true);
});

console.log(`test-picture-session: ${passed} passed`);
