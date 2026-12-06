// 复习排期与时钟偏差自检：看图例句词卡可复习（A3-1/A5-1）、FSRS 倒拨时钟钳制（A3-2）、听懂了与进度单调时钟（A1-6/A3-4）。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

let env = { dbs: new Map(), ls: new Map() };
const resetEnv = () => { env = { dbs: new Map(), ls: new Map() }; };

function getStoreMap(dbName, storeName) {
  let dbMap = env.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); env.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
}

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!env.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) {
    getStoreMap(this.name, storeName);
    return {};
  }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snapEnv = env;
    const tx = {
      error: null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      _pending: 0,
      _finished: false,
      abort() {
        this._finished = true;
        queueMicrotask(() => this.onabort?.());
      },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try {
            req.result = work();
            req.onsuccess?.({ target: req });
          } catch (e) {
            req.error = e;
            this.error = e;
            req.onerror?.({ target: req });
            this._finished = true;
            this.onerror?.();
            return;
          }
          if (--this._pending === 0 && !this._finished) {
            this._finished = true;
            this.oncomplete?.();
          }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const map = () => {
          let dbMap = snapEnv.dbs.get(this.name);
          if (!dbMap) { dbMap = new Map(); snapEnv.dbs.set(this.name, dbMap); }
          let st = dbMap.get(storeName);
          if (!st) { st = new Map(); dbMap.set(storeName, st); }
          return st;
        };
        return {
          get: key => tx._schedule(() => clone(map().get(key))),
          getAll: () => tx._schedule(() => Array.from(map().values(), clone)),
          put: val => tx._schedule(() => { map().set(val.id, clone(val)); return val.id; }),
          delete: key => tx._schedule(() => { map().delete(key); }),
          clear: () => tx._schedule(() => { map().clear(); }),
        };
      },
    };
    queueMicrotask(() => {
      if (tx._pending === 0 && !tx._finished) {
        tx._finished = true;
        tx.oncomplete?.();
      }
    });
    return tx;
  }
}

globalThis.indexedDB = {
  open(name) {
    const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      const db = new FakeIDBDatabase(name);
      req.result = db;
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

const out = join(tmpdir(), `review-clock-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export { hasAudio, inReview, isDue, isRemembered, dueQueue, deckCounts, newCard, schedule, previewDue, wordCardId } from './utils/reviewSchedule';",
      "export { getCard, readAll, recordOutcome, setMastered, replaceAll } from './utils/review';",
      "export { mergeCard } from './utils/syncCardMerge';",
      "export { META_SYNC_CARDS, recordRevLog } from './utils/syncMeta';",
      "export { updateProgress, patchVideoRecord, getVideoRecord } from './utils/videoStorage';",
      "export { saveVideoToDB } from './utils/fileSystemAccess';",
      "export { mergeTwoVideos } from './utils/syncRekey';",
      "export { cardHasAudio } from './utils/mediaKind';",
      "export { PICTURE_EXAMPLE_SLOT, isPictureSlotCard } from './utils/picture/cards';",
      "export { isCardListPlayable } from './utils/picture/crossModule';",
      "export { cardScheduleLabel } from './mobile/review/cardFilter';",
    ].join('\n'),
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
});
const M = await import(out);

const DAY = 86_400_000;
const HOUR = 3_600_000;
const BASE_NOW = Date.parse('2026-10-10T10:00:00Z');

const withMockNow = async (fakeNow, fn) => {
  const realNow = Date.now;
  Date.now = () => fakeNow;
  try { return await fn(); } finally { Date.now = realNow; }
};

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}\n  ${err?.stack || err}`);
    failed++;
  }
}

// =========================================================================
// A3-1 / A5-1: Picture example sentence word cards (start === PICTURE_EXAMPLE_SLOT)
// =========================================================================
await test('A3-1/A5-1: picture example word card (start=-1) enters review without claiming video audio', () => {
  const picId = 'img-en-11111111-2222-3333-4444-555555555555';
  const picExample = M.newCard({
    id: M.wordCardId(picId, M.PICTURE_EXAMPLE_SLOT, 'kettle'),
    deck: 'word',
    videoId: picId,
    videoName: 'Kitchen',
    text: 'Boil water in the kettle.',
    start: M.PICTURE_EXAMPLE_SLOT,
    end: M.PICTURE_EXAMPLE_SLOT,
    word: 'kettle',
    definition: '水壶',
  }, 'lookup', BASE_NOW);

  assert.equal(M.PICTURE_EXAMPLE_SLOT, -1);
  assert.equal(M.hasAudio(picExample), true, 'picture example word card should be reviewable');
  assert.equal(M.inReview(picExample), true, 'picture example word card should be inReview');
  assert.equal(M.isDue(picExample, BASE_NOW), true, 'picture example word card should be due');
  assert.deepEqual(M.dueQueue([picExample], 'word', BASE_NOW, 15, {}).map(c => c.id), [picExample.id]);
  assert.deepEqual(M.dueQueue([picExample], 'all', BASE_NOW, 15, {}).map(c => c.id), [picExample.id]);
  assert.equal(M.deckCounts([picExample], BASE_NOW).word.due, 1);
  assert.equal(M.isRemembered(picExample), false, 'word card never counts as remembered line');
  assert.equal(M.cardScheduleLabel(picExample, BASE_NOW).kind, 'dueNow', 'mobile label should be dueNow, not noAudio');

  // Never treated as having a video/audio clip or picture bounding-box slot
  const imgRec = { id: picId, mediaKind: 'image', videoFileName: '', videoPath: '' };
  assert.equal(M.cardHasAudio(picExample, imgRec), false);
  assert.equal(M.cardHasAudio(picExample, null), false);
  assert.equal(M.isPictureSlotCard(picExample), false);
  assert.equal(M.isCardListPlayable(picExample, imgRec), true);

  // Mastered picture example card still exits review
  assert.equal(M.inReview({ ...picExample, mastered: BASE_NOW }), false);
  assert.equal(M.isDue({ ...picExample, mastered: BASE_NOW }, BASE_NOW), false);

  // Unchanged rules: normal video start < 0, sourceless old bookmark, and other negative picture start
  const legacySilent = M.newCard({
    id: 'vid-1|-1.00|w|hello',
    deck: 'word',
    videoId: 'vid-1',
    videoName: 'v.mp4',
    text: 'Hello',
    start: -1,
    end: -1,
    word: 'hello',
  }, 'saved', BASE_NOW);
  assert.equal(M.hasAudio(legacySilent), false);
  assert.equal(M.inReview(legacySilent), false);
  assert.equal(M.isDue(legacySilent, BASE_NOW), false);

  const noSource = M.newCard({
    id: '|-1.00',
    deck: 'line',
    videoId: '',
    videoName: '',
    text: 'Old bookmark',
    start: -1,
    end: -1,
  }, 'saved', BASE_NOW);
  assert.equal(M.hasAudio(noSource), false);
  assert.equal(M.inReview(noSource), false);

  const badNegPic = { ...picExample, start: -2, end: -2 };
  assert.equal(M.hasAudio(badNegPic), false);
  assert.equal(M.inReview(badNegPic), false);
});

// =========================================================================
// A3-2: FSRS backwards-clock clamping (schedule, previewDue, recordOutcome, syncCardMerge)
// =========================================================================
await test('A3-2: schedule and previewDue clamp backwards clock to last_review', () => {
  const fresh = M.newCard({
    id: 'v1|1.00',
    deck: 'line',
    videoId: 'v1',
    videoName: 'a.mp4',
    text: 'Hello there.',
    start: 1,
    end: 3,
  }, 'wrong', BASE_NOW);
  const reviewed = M.schedule(fresh, 3, BASE_NOW);
  assert.equal(reviewed.fsrs.last_review, BASE_NOW);

  for (const backwardNow of [BASE_NOW - 3 * DAY, BASE_NOW - HOUR]) {
    const shown = M.previewDue(reviewed, backwardNow);
    const expectedShown = M.previewDue(reviewed, BASE_NOW);
    assert.deepEqual(shown, expectedShown, `previewDue should clamp ${backwardNow} to last_review`);

    for (const g of [1, 2, 3, 4]) {
      const next = M.schedule(reviewed, g, backwardNow);
      const expected = M.schedule(reviewed, g, BASE_NOW);
      assert.deepEqual(next.fsrs, expected.fsrs, `schedule(grade=${g}) should clamp to last_review`);
      assert.equal(next.fsrs.due, shown[g], 'previewDue and schedule due dates stay identical');
      assert.equal(next.fsrs.last_review, BASE_NOW + 1, 'a new rating lands just after last_review, never before');
    }
  }
});

await test('A3-2: recordOutcome writes clamped timestamp to both FSRS and revlog', async () => {
  resetEnv();
  const fresh = M.newCard({
    id: 'v1|2.00',
    deck: 'line',
    videoId: 'v1',
    videoName: 'a.mp4',
    text: 'Second line.',
    start: 2,
    end: 4,
  }, 'wrong', BASE_NOW);
  const reviewed = M.schedule(fresh, 3, BASE_NOW);
  await M.replaceAll([reviewed], [{ id: 'migrated', at: BASE_NOW }]);

  const backwardNow = BASE_NOW - 5 * DAY;
  await M.recordOutcome(reviewed, 3, backwardNow);

  const stored = await M.getCard(reviewed.id);
  const expected = M.schedule(reviewed, 3, BASE_NOW);
  assert.ok(stored, 'card should exist');
  assert.deepEqual(stored.fsrs, expected.fsrs, 'stored FSRS should match clamped schedule');
  assert.equal(stored.fsrs.last_review, BASE_NOW + 1);

  const { meta } = await M.readAll();
  const syncRow = meta.find(r => r.id === M.META_SYNC_CARDS);
  const logs = syncRow?.map?.[reviewed.id]?.logs ?? [];
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1], 3);
  assert.equal(logs[0][2], BASE_NOW + 1, 'revlog timestamp must match clamped FSRS timestamp');
});

await test('A3-2: syncCardMerge replayOne clamps backwards-clock revlog entries deterministically', () => {
  const baseCard = M.newCard({
    id: 'v1|3.00',
    deck: 'line',
    videoId: 'v1',
    videoName: 'a.mp4',
    text: 'Merge line.',
    start: 3,
    end: 5,
  }, 'wrong', BASE_NOW);
  const commonBase = M.schedule(baseCard, 3, BASE_NOW).fsrs;

  const logA = ['aaaa1111', 3, BASE_NOW + 2 * DAY];
  const logB = ['bbbb2222', 2, BASE_NOW - 4 * DAY]; // backwards by 4 days vs commonBase.last_review
  const cardA = { ...baseCard, fsrs: M.schedule({ ...baseCard, fsrs: commonBase }, 3, BASE_NOW + 2 * DAY).fsrs };
  const cardB = { ...baseCard, fsrs: M.schedule({ ...baseCard, fsrs: commonBase }, 2, BASE_NOW).fsrs };
  const metaA = { bornAt: BASE_NOW, base: commonBase, logs: [logA] };
  const metaB = { bornAt: BASE_NOW, base: commonBase, logs: [logB] };

  const ab = M.mergeCard(cardA, metaA, 'devA', cardB, metaB, 'devB');
  const ba = M.mergeCard(cardB, metaB, 'devB', cardA, metaA, 'devA');
  assert.deepEqual(ab.card.fsrs, ba.card.fsrs, 'merge must be commutative under backwards-clock revlog');
  assert.equal(ab.card.fsrs.reps, commonBase.reps + 2);
  assert.equal(ab.card.fsrs.last_review, BASE_NOW + 2 * DAY);

  // Also cover >8 merged logs (replayAndTrim folding excess with backwards-clock entry)
  const manyA = Array.from({ length: 5 }, (_, i) => [`a000000${i}`, 3, BASE_NOW + (i + 1) * DAY]);
  const manyB = [
    ['b0000000', 3, BASE_NOW - 3 * DAY],
    ...Array.from({ length: 4 }, (_, i) => [`b000000${i + 1}`, 3, BASE_NOW + (i + 1) * DAY + 1000]),
  ];
  const mTrim = M.mergeCard(cardA, { bornAt: BASE_NOW, base: commonBase, logs: manyA }, 'devA', cardB, { bornAt: BASE_NOW, base: commonBase, logs: manyB }, 'devB');
  assert.equal(mTrim.meta.logs.length, 8);
  assert.equal(mTrim.card.fsrs.reps, commonBase.reps + 10);
});

await test('A3-2: local rating folding a 9th log older than base never throws', () => {
  const fresh = M.newCard({ id: 'v1|4.00', deck: 'line', videoId: 'v1', videoName: 'a.mp4', text: 'Fold line.', start: 4, end: 6 }, 'wrong', BASE_NOW);
  const base = M.schedule(fresh, 3, BASE_NOW).fsrs; // last_review = BASE_NOW
  // Eight imported logs, the oldest 9 days before base.last_review (e.g. synced from a slow-clock peer)
  const logs = Array.from({ length: 8 }, (_, i) => [`c000000${i}`, 3, BASE_NOW - (9 - i) * DAY]);
  const next = M.recordRevLog({ bornAt: BASE_NOW, base, logs }, base, 3, BASE_NOW + DAY);
  assert.equal(next.logs.length, 8);
  assert.ok(next.base.last_review >= base.last_review, 'folded base never moves backwards');
  assert.equal(next.base.reps, base.reps + 1);
});

await test('A3-2: ratings after a backwards clock keep their order through merge', async () => {
  resetEnv();
  const fresh = M.newCard({ id: 'v1|5.00', deck: 'line', videoId: 'v1', videoName: 'a.mp4', text: 'Order line.', start: 5, end: 7 }, 'wrong', BASE_NOW - DAY);
  await M.replaceAll([fresh], [{ id: 'migrated', at: BASE_NOW }]);
  await M.recordOutcome(fresh, 3, BASE_NOW); // Good
  const afterGood = await M.getCard(fresh.id);
  const shown = M.previewDue(afterGood, BASE_NOW - HOUR);
  await M.recordOutcome(afterGood, 1, BASE_NOW - HOUR); // clock went back an hour: Again
  const stored = await M.getCard(fresh.id);
  assert.equal(stored.fsrs.due, shown[1], 'preview and stored due stay identical after a backwards clock');
  const { meta } = await M.readAll();
  const local = meta.find(r => r.id === M.META_SYNC_CARDS).map[fresh.id];
  assert.equal(local.logs.length, 2);
  assert.ok(local.logs[1][2] > local.logs[0][2], `second rating must be stamped strictly later: ${local.logs[1][2]} <= ${local.logs[0][2]}`);
  // Worst-case ids: the later rating sorts first on an id tie-break
  local.logs[0][0] = 'ffffffff';
  local.logs[1][0] = '00000000';
  const peerMeta = { ...local, logs: [...local.logs, ['77777777', 4, BASE_NOW + DAY]] };
  const peerFsrs = M.schedule(stored, 4, BASE_NOW + DAY).fsrs;
  const merged = M.mergeCard(stored, local, 'devLocal', { ...stored, fsrs: peerFsrs }, peerMeta, 'devPeer');
  assert.deepEqual(merged.meta.logs.map(l => l[1]), [3, 1, 4], 'merge must replay Good -> Again -> Easy');
});

// =========================================================================
// A1-6 / A3-4: Monotonic timestamps (bumpTs) for setMastered & updateProgress
// =========================================================================
await test('A1-6/A3-4: setMastered bumps past peer future unmasteredAt / mastered and survives merge', async () => {
  resetEnv();
  const localNow = BASE_NOW;
  const peerFuture = BASE_NOW + 6 * HOUR;
  const clip = { kind: 'video', file: 'v1_10.mp4', from: 10 };
  const card = {
    ...M.newCard({
      id: 'v1|10.00',
      deck: 'line',
      videoId: 'v1',
      videoName: 'a.mp4',
      text: 'Got it line.',
      start: 10,
      end: 12,
    }, 'wrong', localNow - DAY),
    clip,
  };
  const peerMeta = { bornAt: localNow - DAY, unmasteredAt: peerFuture };
  await M.replaceAll([card], [
    { id: 'migrated', at: localNow },
    { id: M.META_SYNC_CARDS, map: { [card.id]: peerMeta } },
  ]);

  await withMockNow(localNow, () => M.setMastered(card.id, true));

  const updated = await M.getCard(card.id);
  assert.ok(updated?.mastered && updated.mastered > peerFuture, `expected mastered (${updated?.mastered}) > peerFuture (${peerFuture})`);
  assert.deepEqual(updated.clip, clip, 'setMastered must preserve clip');

  const merged = M.mergeCard(updated, peerMeta, 'devLocal', card, peerMeta, 'devPeer');
  assert.equal(merged.card.mastered, updated.mastered, 'mastered must survive sync merge against fast peer');

  // Re-mastering when existing mastered is already ahead never goes backwards
  await withMockNow(localNow, () => M.setMastered(card.id, true));
  const updated2 = await M.getCard(card.id);
  assert.ok(updated2.mastered > updated.mastered, 'mastered must stay strictly monotonic');

  // Even when only an Again/Hard revlog entry carries a future timestamp, setMastered still beats it
  const logCard = M.newCard({
    id: 'v1|11.00',
    deck: 'line',
    videoId: 'v1',
    videoName: 'a.mp4',
    text: 'Again log line.',
    start: 11,
    end: 13,
  }, 'wrong', localNow - DAY);
  const logPeerMeta = { bornAt: localNow - DAY, base: logCard.fsrs, logs: [['deadbeef', 1, peerFuture]] };
  await M.replaceAll([logCard], [
    { id: 'migrated', at: localNow },
    { id: M.META_SYNC_CARDS, map: { [logCard.id]: logPeerMeta } },
  ]);
  await withMockNow(localNow, () => M.setMastered(logCard.id, true));
  const logUpdated = await M.getCard(logCard.id);
  const logMerged = M.mergeCard(logUpdated, logPeerMeta, 'devLocal', logCard, logPeerMeta, 'devPeer');
  assert.equal(logMerged.card.mastered, logUpdated.mastered, 'mastered must beat future Again/Hard log');
});

await test('A1-6/A3-4: updateProgress and patchVideoRecord bump lastPracticed past fast peer', async () => {
  resetEnv();
  const localNow = BASE_NOW;
  const peerFuture = BASE_NOW + 6 * HOUR;
  const srt = [
    '1\n00:00:01,000 --> 00:00:02,000\nLine one',
    '2\n00:00:03,000 --> 00:00:04,000\nLine two',
    '3\n00:00:05,000 --> 00:00:06,000\nLine three',
    '4\n00:00:07,000 --> 00:00:08,000\nLine four',
  ].join('\n\n');
  const rec = {
    id: 'vid-clock-1',
    displayName: 'Ep 1',
    videoFileName: 'ep1.mp4',
    subtitleFileName: 'ep1.srt',
    subtitleText: srt,
    currentSubtitleIndex: 1,
    currentSectionIndex: 0,
    totalSubtitles: 4,
    completionRate: 25,
    dateAdded: localNow - DAY,
    lastPracticed: peerFuture,
    totalPracticeTime: 60,
    learningMode: 'dictation',
    blurPlaybackMode: 'sentence',
  };
  await M.saveVideoToDB(rec);

  // Opening the video with a slower local clock must not pull lastPracticed backwards
  await M.patchVideoRecord(rec.id, { lastPracticed: localNow });
  const afterOpen = await M.getVideoRecord(rec.id);
  assert.ok(afterOpen.lastPracticed > peerFuture, `patchVideoRecord pulled lastPracticed backwards: ${afterOpen.lastPracticed} <= ${peerFuture}`);

  // Updating progress with slower local clock must bump past previous lastPracticed and win sync merge
  await withMockNow(localNow, () => M.updateProgress(rec.id, 3, 0, 3));
  const afterProg = await M.getVideoRecord(rec.id);
  assert.ok(afterProg.lastPracticed > afterOpen.lastPracticed, `updateProgress must advance lastPracticed: ${afterProg.lastPracticed} <= ${afterOpen.lastPracticed}`);
  assert.equal(afterProg.currentSubtitleIndex, 3);
  assert.equal(afterProg.completionRate, 75);

  const peerHeader = {
    id: rec.id,
    displayName: rec.displayName,
    videoFileName: rec.videoFileName,
    subtitleFileName: rec.subtitleFileName,
    srtHash: 'h',
    currentSubtitleIndex: 1,
    currentSectionIndex: 0,
    totalSubtitles: 4,
    completionRate: 25,
    dateAdded: rec.dateAdded,
    lastPracticed: peerFuture,
    totalPracticeTime: 60,
    learningMode: 'dictation',
    blurPlaybackMode: 'sentence',
  };
  const localHeader = {
    ...peerHeader,
    currentSubtitleIndex: afterProg.currentSubtitleIndex,
    completionRate: afterProg.completionRate,
    lastPracticed: afterProg.lastPracticed,
  };
  const merged = M.mergeTwoVideos(localHeader, 'devLocal', peerHeader, 'devPeer');
  assert.equal(merged.currentSubtitleIndex, 3, 'local progress must win merge instead of rolling back');
  assert.equal(merged.completionRate, 75);
});

console.log(`test-review-clock: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
