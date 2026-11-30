/**
 * B2.2 Spaced Whole-Episode Relisten, Total-Order CRDT Merge, Comfort Picker & Sync tests.
 * Run with: node test-relisten.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
let dbs = new Map(), ls = new Map(), idbPutCount = 0;

function ensureStore(dbName, storeName) {
  let dbMap = dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
}

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  close() {}
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); }
          catch (e) { req.error = e; this.error = e; req.onerror?.({ target: req }); this._finished = true; this.onerror?.(); return; }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const getMap = () => ensureStore(this.name, storeName);
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: v => tx._schedule(() => { idbPutCount++; getMap().set(v.id, clone(v)); return v.id; }),
          delete: k => tx._schedule(() => { getMap().delete(k); }),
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
      const db = new FakeIDBDatabase(name);
      req.result = db;
      req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
    return req;
  },
};
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
  key: i => Array.from(ls.keys())[i] ?? null,
  get length() { return ls.size; },
};

const out = join(tmpdir(), `relisten-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/relisten';
      export * as Storage from './utils/storage';
      export * as VideoStorage from './utils/videoStorage';
      export * as SyncMerge from './utils/syncMerge';
      export * as SyncApply from './utils/syncApply';
      export * as Backup from './utils/backup';
      export * as SyncMeta from './utils/syncMeta';
      export { srtHash } from './utils/syncClock';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
});
const R = await import(out);

const DAY = R.RELISTEN_DAY_MS;
const BASE_SUB = '1\n00:00:01,000 --> 00:00:03,000\nHello world\n';
const makeRecord = (id, over = {}) => ({
  id, displayName: `Episode ${id}`, videoFileName: `${id}.mp3`, subtitleFileName: `${id}.srt`,
  videoPath: `/tmp/${id}.mp3`, subtitleText: BASE_SUB,
  currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 100,
  dateAdded: 1_000, lastPracticed: 1_000, totalPracticeTime: 600, ...over,
});

// 1. 1 / 3 / 7 / 21 day progression + comparison formatting
{
  assert.deepEqual([...R.RELISTEN_DAYS], [1, 3, 7, 21]);
  const t0 = 1_700_000_000_000;
  let rec = makeRecord('ep1');

  const r1 = R.recordEpisodeListenDone(rec, 14, t0);
  assert.equal(r1.intervalDays, 1);
  assert.deepEqual(r1.relisten, { round: 1, dueAt: t0 + 1 * DAY, lastMissed: 14 });
  assert.equal(r1.comparison, null);

  rec = { ...rec, relisten: r1.relisten };
  const t1 = t0 + 1 * DAY;
  const r2 = R.recordEpisodeListenDone(rec, 5, t1);
  assert.equal(r2.intervalDays, 3);
  assert.deepEqual(r2.relisten, { round: 2, dueAt: t1 + 3 * DAY, lastMissed: 5, prevMissed: 14 });
  assert.deepEqual(r2.comparison, { prevMissed: 14, lastMissed: 5, delta: -9 });
  assert.equal(R.formatRelistenComparison(r2.comparison, 'zh'), '上次 14 个难点 → 今天剩 5 个');
  assert.equal(R.formatRelistenComparison(r2.comparison, 'en'), 'Last time 14 hard → 5 left today');

  rec = { ...rec, relisten: r2.relisten };
  const t2 = t1 + 3 * DAY;
  const r3 = R.recordEpisodeListenDone(rec, 2, t2);
  assert.equal(r3.intervalDays, 7);
  assert.deepEqual(r3.relisten, { round: 3, dueAt: t2 + 7 * DAY, lastMissed: 2, prevMissed: 5 });

  rec = { ...rec, relisten: r3.relisten };
  const t3 = t2 + 7 * DAY;
  const r4 = R.recordEpisodeListenDone(rec, 0, t3);
  assert.equal(r4.intervalDays, 21);
  assert.deepEqual(r4.relisten, { round: 4, dueAt: t3 + 21 * DAY, lastMissed: 0, prevMissed: 2 });

  rec = { ...rec, relisten: r4.relisten };
  const r5 = R.recordEpisodeListenDone(rec, 0, t3 + 21 * DAY);
  assert.equal(r5.intervalDays, 0);
  assert.deepEqual(r5.relisten, { round: 5, dueAt: 0, lastMissed: 0, prevMissed: 0 });
}

// 2. Late completion has ZERO penalty (never resets interval back to 1d)
{
  const t0 = 1_700_000_000_000;
  const r1 = R.recordEpisodeListenDone(makeRecord('late'), 10, t0);
  const lateNow = t0 + 45 * DAY;
  const r2 = R.recordEpisodeListenDone({ relisten: r1.relisten }, 4, lateNow);
  assert.equal(r2.relisten.round, 2);
  assert.equal(r2.intervalDays, 3);
  assert.equal(r2.relisten.dueAt, lateNow + 3 * DAY);
}

// 3. Strictly bounded 4 scalar keys (NO arrays, NO unbounded history)
{
  const allowed = new Set(['round', 'dueAt', 'lastMissed', 'prevMissed']);
  let rec = makeRecord('bounded'), now = 1_700_000_000_000;
  for (let i = 0; i < 12; i++) {
    const res = R.recordEpisodeListenDone(rec, 20 - i, now);
    rec = { ...rec, relisten: res.relisten };
    const keys = Object.keys(res.relisten);
    assert.ok(keys.length <= 4);
    for (const k of keys) {
      assert.ok(allowed.has(k));
      assert.equal(typeof res.relisten[k], 'number');
      assert.equal(Array.isArray(res.relisten[k]), false);
    }
    now += 2 * DAY;
  }
  assert.deepEqual(
    R.sanitizeRelistenState({ round: 2, dueAt: 1000, lastMissed: 3, prevMissed: 8, history: [14, 8, 3], extra: 'nope' }),
    { round: 2, dueAt: 1000, lastMissed: 3, prevMissed: 8 },
  );
}

// 4. Total-order CRDT mergeRelistenState: commutativity, 3-device associativity, idempotency, skip & higher-round win
{
  const states = [
    undefined,
    { round: 1, dueAt: 2000, lastMissed: 10 },
    { round: 1, dueAt: 1500, lastMissed: 12 },
    { round: 1, dueAt: 1500, lastMissed: 8 },
    { round: 1, dueAt: 0, lastMissed: 10 }, // explicit skip at round 1
    { round: 2, dueAt: 5000, lastMissed: 4, prevMissed: 10 },
    { round: 2, dueAt: 5000, lastMissed: 4, prevMissed: 6 },
    { round: 2, dueAt: 0, lastMissed: 4, prevMissed: 10 }, // explicit skip at round 2
  ];
  for (const a of states) {
    assert.deepEqual(R.mergeRelistenState(a, a), a, 'idempotent');
    for (const b of states) {
      assert.deepEqual(R.mergeRelistenState(a, b), R.mergeRelistenState(b, a), 'commutative');
      for (const c of states) {
        assert.deepEqual(
          R.mergeRelistenState(R.mergeRelistenState(a, b), c),
          R.mergeRelistenState(a, R.mergeRelistenState(b, c)),
          'associative',
        );
      }
    }
  }
  assert.deepEqual(
    R.mergeRelistenState({ round: 1, dueAt: 2000, lastMissed: 10 }, { round: 1, dueAt: 0, lastMissed: 10 }),
    { round: 1, dueAt: 0, lastMissed: 10 },
    'explicit skip (dueAt=0) wins over active dueAt>0 at same round',
  );
  assert.deepEqual(
    R.mergeRelistenState({ round: 1, dueAt: 0, lastMissed: 10 }, { round: 2, dueAt: 5000, lastMissed: 4, prevMissed: 10 }),
    { round: 2, dueAt: 5000, lastMissed: 4, prevMissed: 10 },
    'higher round wins over lower-round skip',
  );
}

// 5. skipRelisten, pickDueRelisten, and Settings toggle ON / OFF
{
  const now = 1_700_000_000_000;
  const dueOld = makeRecord('old', { relisten: { round: 1, dueAt: now - 2 * DAY, lastMissed: 12 } });
  const dueNew = makeRecord('new', { relisten: { round: 2, dueAt: now - 1000, lastMissed: 6, prevMissed: 10 } });
  const future = makeRecord('fut', { relisten: { round: 1, dueAt: now + DAY, lastMissed: 4 } });
  const textOnly = makeRecord('art', { mediaKind: 'article', videoPath: undefined, videoFileName: 'a.txt', relisten: { round: 1, dueAt: now - 5 * DAY, lastMissed: 3 } });
  const importing = makeRecord('imp', { importJob: { stage: 'download', source: 'x' }, relisten: { round: 1, dueAt: now - 5 * DAY, lastMissed: 3 } });

  assert.equal(R.Storage.getRelistenOn(), true);
  assert.equal(R.pickDueRelisten([future, dueNew, dueOld, textOnly, importing], now)?.id, 'old');

  R.Storage.setPracticeFlag('relistenOn', false);
  assert.equal(R.Storage.getRelistenOn(), false);
  assert.equal(R.pickDueRelisten([dueOld, dueNew], now), null, 'hidden when relistenOn is OFF');
  R.Storage.setPracticeFlag('relistenOn', true);
  assert.equal(R.pickDueRelisten([dueOld, dueNew], now)?.id, 'old');

  const skipped = { ...dueOld, relisten: R.skipRelisten(dueOld) };
  assert.equal(skipped.relisten.dueAt, 0);
  assert.equal(R.pickDueRelisten([skipped], now + 100 * DAY), null);
  assert.equal(R.skipRelisten(makeRecord('none')), undefined);
}

// 6. Comfort-zone material picker (75% - 95% known %)
{
  const a = makeRecord('too-hard', { completionRate: 10 });
  const b = makeRecord('sweet', { completionRate: 20 });
  const c = makeRecord('edge', { completionRate: 20 });
  const d = makeRecord('done', { completionRate: 100 });
  const e = makeRecord('too-easy', { completionRate: 10 });
  const pcts = new Map([['too-hard', 62], ['sweet', 86], ['edge', 75], ['done', 85], ['too-easy', 98]]);
  assert.equal(R.pickComfortMaterial([a, c, b, d, e], pcts)?.record.id, 'sweet');
  assert.equal(R.pickComfortMaterial([a, c, b, d, e], pcts, new Set(['sweet']))?.record.id, 'edge');
  assert.equal(R.pickComfortMaterial([a, e], pcts), null);
}

// 7. IDB persistence + 3-device sync CRDT convergence + in-flight relisten skip/round preservation
{
  dbs = new Map();
  ls = new Map();
  const now = 1_700_000_000_000;
  const ep = makeRecord('ep-sync', { lastPracticed: now - 5000 });
  await R.VideoStorage.updateVideoRecord(ep);

  assert.equal(await R.persistEpisodeListenDone('deleted-id', 5, now), null);
  assert.equal(await R.VideoStorage.getVideoRecord('deleted-id'), null);

  const done1 = await R.persistEpisodeListenDone('ep-sync', 12, now);
  assert.equal(done1?.relisten.round, 1);
  assert.equal(await R.persistSkipRelisten('ep-sync', now + 1000), true);
  assert.equal(await R.persistSkipRelisten('ep-sync', now + 2000), true);
  const storedSkipped = await R.VideoStorage.getVideoRecord('ep-sync');
  assert.equal(storedSkipped?.relisten?.dueAt, 0);

  assert.equal(
    R.Backup.checkBackup(
      { format: 1, app: '0.12.0', createdAt: now, platform: 'mac', ownDir: '/tmp', videos: 1, cards: 0, hadLicense: false, files: false, clips: [] },
      { videos: [storedSkipped], cards: [], reviewMeta: [], localStorage: {} },
      '0.12.0',
    ),
    null,
  );

  // 3-device sync convergence: devA has newer lastPracticed + active round 1, devB has older lastPracticed + skip round 1, devC has round 2
  const makeHeader = (lastPracticed, relisten) => ({
    id: 'ep-sync', displayName: 'Ep', videoFileName: 'ep.mp3', subtitleFileName: 'ep.srt',
    srtHash: R.srtHash(BASE_SUB), currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1,
    completionRate: 100, dateAdded: 1_000, bornAt: 1_000, lastPracticed, totalPracticeTime: 600,
    ...(relisten ? { relisten } : {}),
  });
  const makeSnap = (devId, header) => ({
    v: R.SyncMerge.SYNC_FORMAT, devId, platform: 'mac', ownDir: '/a', exportedAt: now, lastMergedAt: now,
    videos: [header], cards: [], cardMeta: {}, tombstones: { videos: {}, cards: {} },
    daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
  });

  // Same-round skip (older lastPracticed) still beats active dueAt>0 (newer lastPracticed)
  const snapActiveNew = makeSnap('dev-a', makeHeader(now + 10_000, { round: 1, dueAt: now + DAY, lastMissed: 12 }));
  const snapSkipOld = makeSnap('dev-b', makeHeader(now + 1_000, { round: 1, dueAt: 0, lastMissed: 12 }));
  const skipMergeAB = R.SyncMerge.mergeSnapshots(snapActiveNew, [snapSkipOld], {
    localPlatform: 'mac', localOwnDir: '/a', now: now + 20_000, initialized: true, lastSyncAt: now,
  });
  const skipMergeBA = R.SyncMerge.mergeSnapshots(snapSkipOld, [snapActiveNew], {
    localPlatform: 'mac', localOwnDir: '/a', now: now + 20_000, initialized: true, lastSyncAt: now,
  });
  assert.equal(skipMergeAB.summary.updatedVideos, 1, 'summary detects skip relisten change');
  assert.deepEqual(skipMergeAB.snapshot.videos[0].relisten, { round: 1, dueAt: 0, lastMissed: 12 });
  assert.deepEqual(skipMergeAB.snapshot.videos[0].relisten, skipMergeBA.snapshot.videos[0].relisten, 'skip merge commutative');

  // 3-device all-order convergence when devC completes round 2
  const snapRound2 = makeSnap('dev-c', makeHeader(now + 500, { round: 2, dueAt: now + 3 * DAY, lastMissed: 4, prevMissed: 12 }));
  const m1 = R.SyncMerge.mergeSnapshots(snapActiveNew, [snapSkipOld, snapRound2], {
    localPlatform: 'mac', localOwnDir: '/a', now: now + 20_000, initialized: true, lastSyncAt: now,
  });
  const m2 = R.SyncMerge.mergeSnapshots(snapRound2, [snapActiveNew, snapSkipOld], {
    localPlatform: 'mac', localOwnDir: '/a', now: now + 20_000, initialized: true, lastSyncAt: now,
  });
  assert.deepEqual(m1.snapshot.videos[0].relisten, { round: 2, dueAt: now + 3 * DAY, lastMissed: 4, prevMissed: 12 });
  assert.deepEqual(m1.snapshot.videos[0].relisten, m2.snapshot.videos[0].relisten, '3-device convergence');

  // applyMergeToLocal preserves in-flight local relisten skip EVEN IF incoming peer has newer lastPracticed!
  const localInFlightSkip = { round: 2, dueAt: 0, lastMissed: 4, prevMissed: 12 };
  await R.VideoStorage.updateVideoRecord({ ...ep, lastPracticed: now - 1000, relisten: localInFlightSkip });
  await R.SyncApply.applyMergeToLocal({
    result: m1, downloadedSubs: { [R.srtHash(BASE_SUB)]: BASE_SUB }, platform: 'mac', localOwnDir: '/a',
  });
  const afterApply = await R.VideoStorage.getVideoRecord('ep-sync');
  assert.deepEqual(afterApply?.relisten, localInFlightSkip, 'in-flight local skip beats active same-round peer even with older lastPracticed');
}

// 8. OFF-state regression: relistenOn = false -> ZERO IDB writes, ZERO notifySyncDirty calls, returns null (no toast)
{
  dbs = new Map();
  ls = new Map();
  const now = 1_700_000_000_000;
  const fresh = makeRecord('ep-off-fresh', { lastPracticed: now - 5000 });
  const round1 = makeRecord('ep-off-r1', {
    lastPracticed: now - 5000,
    relisten: { round: 1, dueAt: now - 1000, lastMissed: 9 },
  });
  await R.VideoStorage.updateVideoRecord(fresh);
  await R.VideoStorage.updateVideoRecord(round1);

  R.Storage.setPracticeFlag('relistenOn', false);
  assert.equal(R.Storage.getRelistenOn(), false);

  let dirtyEvents = 0;
  const offDirty = R.SyncMeta.subscribeSyncDirty(() => { dirtyEvents++; });
  const putsBefore = idbPutCount;
  const genBefore = R.SyncMeta.getSyncDirtyGen();

  const resFresh = await R.persistEpisodeListenDone('ep-off-fresh', 7, now);
  const resR1 = await R.persistEpisodeListenDone('ep-off-r1', 3, now);
  offDirty();

  assert.equal(resFresh, null, 'persistEpisodeListenDone must return null when relistenOn is OFF');
  assert.equal(resR1, null, 'persistEpisodeListenDone must return null (no comparison toast) even for prior round-1 record when OFF');
  assert.equal(idbPutCount, putsBefore, 'ZERO IDB writes when relistenOn is OFF');
  assert.equal(dirtyEvents, 0, 'ZERO notifySyncDirty callbacks when relistenOn is OFF');
  assert.equal(R.SyncMeta.getSyncDirtyGen(), genBefore, 'ZERO sync dirty generation bumps when relistenOn is OFF');

  const storedFresh = await R.VideoStorage.getVideoRecord('ep-off-fresh');
  const storedR1 = await R.VideoStorage.getVideoRecord('ep-off-r1');
  assert.equal(storedFresh?.relisten, undefined, 'fresh record relisten untouched when OFF');
  assert.equal(storedFresh?.lastPracticed, now - 5000, 'fresh record lastPracticed untouched when OFF');
  assert.deepEqual(storedR1?.relisten, { round: 1, dueAt: now - 1000, lastMissed: 9 }, 'existing relisten untouched when OFF');

  // Re-enabling restores normal persistence
  R.Storage.setPracticeFlag('relistenOn', true);
  const genAfterToggle = R.SyncMeta.getSyncDirtyGen();
  const resOn = await R.persistEpisodeListenDone('ep-off-r1', 3, now);
  assert.equal(resOn?.relisten.round, 2);
  assert.deepEqual(resOn?.comparison, { prevMissed: 9, lastMissed: 3, delta: -6 });
  assert.equal(idbPutCount, putsBefore + 1);
  assert.ok(R.SyncMeta.getSyncDirtyGen() > genAfterToggle, 'sync dirty generation bumps once relistenOn is re-enabled');
}

// 9. D7: WatchPage in-place replay uses mine/looked baseline so second pass only counts new difficulties
{
  assert.equal(typeof R.computeWatchRelistenMissed, 'function', 'D7: computeWatchRelistenMissed exported');
  // Round 1: 0 saved, 5 looked -> 5
  assert.equal(R.computeWatchRelistenMissed(0, 5, { mine: 0, looked: 0 }), 5);
  // In-place restart captures baseline { mine: 0, looked: 5 }; Round 2 understands everything (0 new) -> 0
  const baseline = { mine: 0, looked: 5 };
  assert.equal(R.computeWatchRelistenMissed(0, 5, baseline), 0, 'D7: second pass with no new lookups reports 0, not 5');
  // Round 2 with 1 new saved + 2 new looked -> 3
  assert.equal(R.computeWatchRelistenMissed(1, 7, baseline), 3, 'D7: second pass counts only newly added mine + looked');
  // Unsaving a previously saved line clamps to 0 (never negative)
  assert.equal(R.computeWatchRelistenMissed(0, 5, { mine: 2, looked: 5 }), 0, 'D7: unsaving prior line clamps delta at 0');

  // End-to-end persistEpisodeListenDone comparison reflects 5 -> 0 (not 5 -> 5)
  dbs = new Map();
  ls = new Map();
  const now = 1_700_000_000_000;
  await R.VideoStorage.updateVideoRecord(makeRecord('ep-replay', { lastPracticed: now - 1000 }));
  const pass1 = await R.persistEpisodeListenDone('ep-replay', R.computeWatchRelistenMissed(0, 5, { mine: 0, looked: 0 }), now);
  assert.equal(pass1?.relisten.lastMissed, 5);
  const pass2 = await R.persistEpisodeListenDone('ep-replay', R.computeWatchRelistenMissed(0, 5, { mine: 0, looked: 5 }), now + 60_000);
  assert.deepEqual(pass2?.comparison, { prevMissed: 5, lastMissed: 0, delta: -5 }, 'D7: comparison shows 5 -> 0');
}

console.log('test-relisten: all passed');
