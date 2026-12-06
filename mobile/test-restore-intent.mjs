/**
 * Regression checks for mobile restore fixes:
 * - A2-1: Undo intent ('换回上一份') is persisted in PENDING_KEY so a cold kill mid-undo followed
 *         by clicking '退回恢复前' (restorePre) preserves the swap copy as `pre` instead of deleting it;
 *         legacy markers without `intent` keep existing behavior; clearing pending clears intent.
 * - A2-5 (mobile): Mobile restore / undo / restorePre all call markSyncDirty() before reload.
 *
 * Run with: node mobile/test-restore-intent.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function clone(v) {
  return v === undefined ? undefined : structuredClone(v);
}

const env = {
  dbs: new Map(),
  ls: new Map(),
  ss: new Map(),
  reloads: 0,
  onReload: null,
  failReplaceVideosOnce: false,
  failPutPreOnce: false,
  crashOnClearPendingOnce: false,
  reset() {
    this.dbs.clear();
    this.ls.clear();
    this.ss.clear();
    this.reloads = 0;
    this.onReload = null;
    this.failReplaceVideosOnce = false;
    this.failPutPreOnce = false;
    this.crashOnClearPendingOnce = false;
  },
};

function ensureStore(dbName, storeName) {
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
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null,
      _pending: 0, _finished: false,
      abort() { this._finished = true; queueMicrotask(() => this.onabort?.()); },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try {
            req.result = work();
            req.onsuccess?.({ target: req });
          } catch (e) {
            req.error = e; this.error = e;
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
        const getMap = () => ensureStore(this.name, storeName);
        return {
          get: key => tx._schedule(() => clone(getMap().get(key))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          getAllKeys: () => tx._schedule(() => Array.from(getMap().keys())),
          put: (val, key) => tx._schedule(() => {
            if (this.name === 'linguaclip_db' && storeName === 'videos' && env.failReplaceVideosOnce) {
              env.failReplaceVideosOnce = false;
              throw new Error('simulated crash mid-restore');
            }
            if (this.name === 'linguaclip_audio' && storeName === 'pre' && key === 'pre' && env.failPutPreOnce) {
              env.failPutPreOnce = false;
              throw new Error('injected quota');
            }
            const k = key !== undefined ? key : val.id;
            getMap().set(k, clone(val));
            return k;
          }),
          delete: key => tx._schedule(() => { getMap().delete(key); }),
          clear: () => tx._schedule(() => { getMap().clear(); }),
        };
      },
    };
    queueMicrotask(() => {
      if (tx._pending === 0 && !tx._finished) { tx._finished = true; tx.oncomplete?.(); }
    });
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

const makeStorageProxy = getMap => new Proxy({}, {
  get(_t, prop) {
    if (prop === 'getItem') return k => (getMap().has(String(k)) ? getMap().get(String(k)) : null);
    if (prop === 'setItem') return (k, v) => { getMap().set(String(k), String(v)); };
    if (prop === 'removeItem') return k => {
      if (env.crashOnClearPendingOnce && String(k) === 'linguaclip_restore_pending') {
        env.crashOnClearPendingOnce = false;
        throw new Error('simulated kill before pending cleared');
      }
      getMap().delete(String(k));
    };
    if (prop === 'clear') return () => { getMap().clear(); };
    if (prop === 'key') return i => Array.from(getMap().keys())[i] ?? null;
    if (prop === 'length') return getMap().size;
    return getMap().get(String(prop));
  },
  ownKeys: () => Array.from(getMap().keys()),
  getOwnPropertyDescriptor(_t, prop) {
    if (!getMap().has(String(prop))) return undefined;
    return { enumerable: true, configurable: true, value: getMap().get(String(prop)) };
  },
});

globalThis.localStorage = makeStorageProxy(() => env.ls);
globalThis.sessionStorage = makeStorageProxy(() => env.ss);
globalThis.location = {
  reload() {
    env.reloads++;
    env.onReload?.();
    throw new Error('__RELOAD__');
  },
};
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });

const out = join(tmpdir(), `mobile-restore-intent-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './mobile/restore';
      export * from './mobile/restorePlan';
      export { makeBackup } from './mobile/backup';
      export { getCopy, putCopy, deleteCopy } from './mobile/store';
      export { PENDING_KEY } from './utils/backup';
      export { getSyncState, saveSyncState, createFreshSyncState, SYNC_STATE_KEY } from './utils/syncConfig';
      export { getAllVideosFromDB, replaceAllVideos } from './utils/fileSystemAccess';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
});
const M = await import(out);

const video = (id, name = id) => ({
  id, displayName: name, videoFileName: `${id}.mp3`, subtitleFileName: `${id}.srt`,
  subtitleText: '1\n00:00:00,000 --> 00:00:01,000\nhi\n', videoPath: `blob:${id}`,
});
const snapA = M.makeBackup({ videos: [video('va', 'Older Copy A')], cards: [], meta: [], local: {}, cache: {} }, 1700000010000);
const snapB = M.makeBackup({ videos: [video('vb', 'Current State B')], cards: [], meta: [], local: {}, cache: {} }, 1700000020000);

const failures = [];
async function runCase(label, fn) {
  try {
    await fn();
    console.log(`PASS ${label}`);
  } catch (e) {
    failures.push({ label, err: e });
    console.error(`FAIL ${label}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// =========================================================================
// Test 1 (A2-1): Cold kill mid-undo ('换回上一份') + restorePre ('退回恢复前')
//                preserves `staged` (snapA) as the new `pre`!
// =========================================================================
await runCase('A2-1 cold kill mid-undo preserves staged as pre', async () => {
  env.reset();
  M.saveSyncState({ ...M.createFreshSyncState('k'), initialized: true, dirty: false });
  await M.replaceAllVideos(snapB.videos);
  await M.putCopy('pre', snapA);

  // User taps '换回上一份' -> undoLastRestore writes staged=snapA, pre=snapB, PENDING_KEY with intent='undo'
  await assert.rejects(() => M.undoLastRestore(), /__RELOAD__/);
  const rawPending = env.ls.get(M.PENDING_KEY);
  assert.ok(rawPending, 'PENDING_KEY must be written');
  const parsedPending = JSON.parse(rawPending);
  assert.equal(parsedPending.intent, 'undo', 'A2-1: undo intent must be persisted inside PENDING_KEY');

  // Simulate app killed right after bootRestore increments tries=1 (AND sessionStorage wiped by cold restart!)
  env.failReplaceVideosOnce = true;
  const crashBoot = await M.bootRestore();
  assert.equal(crashBoot.ok, false);
  assert.equal(crashBoot.pending?.tries, 1);

  // Cold restart: wipe sessionStorage completely!
  env.ss.clear();

  // Reopen app: bootRestore sees tries >= 1 and renders RestoreFailed
  const coldBoot = await M.bootRestore();
  assert.equal(coldBoot.ok, false);
  assert.equal(coldBoot.pending?.use, 'staged');
  assert.equal(coldBoot.pending?.tries, 1);
  assert.equal(coldBoot.pending?.intent, 'undo', 'A2-1: cold restart must read intent="undo" from PENDING_KEY');

  // User taps '退回恢复前' (restorePre):
  // Should restore state B (pre), AND keep older copy A (was staged) in `pre` so '换回上一份' still works!
  let dirtyBeforeReload = null;
  env.onReload = () => { dirtyBeforeReload = M.getSyncState().dirty; };
  await assert.rejects(() => M.restorePre(), /__RELOAD__/);

  assert.equal(env.ls.has(M.PENDING_KEY), false, 'A2-1: PENDING_KEY (and its intent) must be cleared on completion');
  assert.equal(await M.getCopy('staged'), null, 'staged copy must be cleaned up');
  const preservedPre = await M.getCopy('pre');
  assert.ok(preservedPre !== null, 'A2-1: older copy A MUST be preserved in `pre` instead of deleted!');
  assert.deepEqual(preservedPre.videos.map(v => v.id), ['va'], 'A2-1: preserved `pre` must be snapA');
  assert.deepEqual((await M.getAllVideosFromDB()).map(v => v.id), ['vb'], 'live DB restored back to state B');
  assert.equal(dirtyBeforeReload, true, 'A2-5 mobile: restorePre must call markSyncDirty() before reload');
});

// =========================================================================
// Test 2 (A2-1): Even if restorePre itself fails once and user taps retryRestore
//                after another cold restart, intent='undo' survives!
// =========================================================================
await runCase('A2-1 intent survives restorePre failure & retry', async () => {
  env.reset();
  await M.replaceAllVideos(snapB.videos);
  await M.putCopy('pre', snapA);
  await assert.rejects(() => M.undoLastRestore(), /__RELOAD__/);
  env.ss.clear(); // cold kill

  // First attempt at restorePre crashes mid-way
  env.failReplaceVideosOnce = true;
  await assert.rejects(() => M.restorePre(), /simulated crash/);
  env.ss.clear(); // second cold kill!

  const afterCrash = M.currentPending();
  assert.equal(afterCrash?.use, 'pre');
  assert.equal(afterCrash?.tries, 1);
  assert.equal(afterCrash?.intent, 'undo', 'A2-1: intent="undo" must survive into restorePre retry marker');

  // User taps retryRestore -> succeeds and still preserves snapA in `pre`!
  await assert.rejects(() => M.retryRestore(), /__RELOAD__/);
  const preservedPre = await M.getCopy('pre');
  assert.ok(preservedPre !== null, 'A2-1: snapA must still be preserved after retrying restorePre');
  assert.deepEqual(preservedPre.videos.map(v => v.id), ['va']);
  assert.equal(env.ls.has(M.PENDING_KEY), false);
});

// =========================================================================
// Test 3 (A2-1): Backward compatibility for legacy PENDING_KEY without `intent`
//                and normal restore (`intent: 'restore'`)
// =========================================================================
await runCase('A2-1 legacy pending compat & normal restore rollback', async () => {
  // 3a. Legacy pending without `intent` + empty sessionStorage -> restorePre deletes both staged & pre (existing behavior)
  env.reset();
  await M.putCopy('staged', snapA);
  await M.putCopy('pre', snapB);
  env.ls.set(M.PENDING_KEY, JSON.stringify({ use: 'staged', tries: 1 }));
  await assert.rejects(() => M.restorePre(), /__RELOAD__/);
  assert.equal(await M.getCopy('staged'), null);
  assert.equal(await M.getCopy('pre'), null, 'A2-1 compat: legacy pending without intent deletes pre on restorePre');
  assert.equal(env.ls.has(M.PENDING_KEY), false);

  // 3b. Normal restore (`intent: 'restore'`) -> restorePre deletes both staged & pre
  env.reset();
  await M.replaceAllVideos(snapB.videos);
  await assert.rejects(() => M.startRestore(snapA), /__RELOAD__/);
  assert.equal(JSON.parse(env.ls.get(M.PENDING_KEY)).intent, 'restore');
  env.ss.clear();
  await assert.rejects(() => M.restorePre(), /__RELOAD__/);
  assert.equal(await M.getCopy('staged'), null);
  assert.equal(await M.getCopy('pre'), null, 'A2-1: normal restore rollback deletes pre');
});

// =========================================================================
// Test 4 (A2-5 mobile): Normal bootRestore and undo bootRestore call markSyncDirty()
// =========================================================================
await runCase('A2-5 mobile bootRestore & undo markSyncDirty', async () => {
  env.reset();
  M.saveSyncState({ ...M.createFreshSyncState('k'), initialized: true, dirty: false });
  await M.replaceAllVideos(snapB.videos);
  await assert.rejects(() => M.startRestore(snapA), /__RELOAD__/);

  let dirtyAtReload = null;
  let syncStateKeys = null;
  env.onReload = () => {
    dirtyAtReload = M.getSyncState().dirty;
    syncStateKeys = Object.keys(JSON.parse(env.ls.get(M.SYNC_STATE_KEY))).sort();
  };
  const res = await M.bootRestore();
  assert.equal(res.ok, false); // threw __RELOAD__
  assert.equal(dirtyAtReload, true, 'A2-5 mobile: bootRestore must markSyncDirty() before reload');
  assert.deepEqual(
    syncStateKeys,
    Object.keys({ ...M.createFreshSyncState('k'), dirty: true }).sort(),
    'A2-5 mobile: sync_state structure must remain unchanged',
  );
  assert.deepEqual((await M.getAllVideosFromDB()).map(v => v.id), ['va']);

  // Reset dirty=false, then complete undo via bootRestore -> dirty must become true again!
  M.saveSyncState({ ...M.getSyncState(), dirty: false });
  env.onReload = null;
  await assert.rejects(() => M.undoLastRestore(), /__RELOAD__/);
  dirtyAtReload = null;
  env.onReload = () => { dirtyAtReload = M.getSyncState().dirty; };
  await M.bootRestore();
  assert.equal(dirtyAtReload, true, 'A2-5 mobile: undo bootRestore must markSyncDirty() before reload');
});

// =========================================================================
// Test 5 (A2-1): abandonRestore clears PENDING_KEY (and intent)
// =========================================================================
await runCase('A2-1 abandonRestore clears pending & intent', async () => {
  env.reset();
  await M.putCopy('staged', snapA);
  await M.putCopy('pre', snapB);
  env.ls.set(M.PENDING_KEY, JSON.stringify({ use: 'staged', tries: 1, intent: 'undo' }));
  await assert.rejects(() => M.abandonRestore(), /__RELOAD__/);
  assert.equal(env.ls.has(M.PENDING_KEY), false);
  assert.equal(await M.getCopy('staged'), null);
});

// =========================================================================
// Test 6 (A2-1): Going back to B after a failed swap: if writing the older copy A into `pre`
//                fails, A must stay in `staged` and the marker must stay so it can be retried.
// =========================================================================
await runCase('A2-1 failed pre write keeps older copy and retry finishes', async () => {
  env.reset();
  await M.replaceAllVideos(snapB.videos);
  await M.putCopy('pre', snapA);
  await assert.rejects(() => M.undoLastRestore(), /__RELOAD__/);
  env.failReplaceVideosOnce = true;
  await M.bootRestore();
  env.ss.clear();
  env.failPutPreOnce = true;
  await assert.rejects(() => M.restorePre(), /injected quota/);
  const staged = await M.getCopy('staged');
  assert.ok(staged !== null, 'A2-1: older copy A must survive in `staged` when the pre write fails');
  assert.deepEqual(staged.videos.map(v => v.id), ['va']);
  assert.ok(env.ls.has(M.PENDING_KEY), 'A2-1: marker must stay so the move can be retried');
  assert.deepEqual((await M.getAllVideosFromDB()).map(v => v.id), ['vb'], 'live DB already back to B');
  env.ss.clear();
  await assert.rejects(() => M.retryRestore(), /__RELOAD__/);
  assert.equal(env.ls.has(M.PENDING_KEY), false);
  assert.equal(await M.getCopy('staged'), null);
  assert.deepEqual((await M.getCopy('pre')).videos.map(v => v.id), ['va'], 'A2-1: retry moves A into pre');
  assert.deepEqual((await M.getAllVideosFromDB()).map(v => v.id), ['vb'], 'retry must not restore A');
});

// =========================================================================
// Test 7 (A2-1): Killed after A moved into `pre` but before the marker was cleared:
//                the next start finishes without restoring A over B.
// =========================================================================
await runCase('A2-1 kill after pre move finishes idempotently on next start', async () => {
  env.reset();
  await M.replaceAllVideos(snapB.videos);
  await M.putCopy('pre', snapA);
  await assert.rejects(() => M.undoLastRestore(), /__RELOAD__/);
  env.failReplaceVideosOnce = true;
  await M.bootRestore();
  env.ss.clear();
  env.crashOnClearPendingOnce = true;
  await assert.rejects(() => M.restorePre(), /simulated kill/);
  env.ss.clear();
  env.reloads = 0;
  const boot = await M.bootRestore();
  assert.equal(boot.ok, false); // reloaded (threw __RELOAD__ inside)
  assert.equal(env.reloads, 1, 'next start finishes and reloads');
  assert.equal(env.ls.has(M.PENDING_KEY), false);
  assert.equal(await M.getCopy('staged'), null);
  assert.deepEqual((await M.getCopy('pre')).videos.map(v => v.id), ['va'], 'A stays in pre');
  assert.deepEqual((await M.getAllVideosFromDB()).map(v => v.id), ['vb'], 'A must NOT be restored over B');
});

if (failures.length > 0) process.exit(1);
console.log('mobile/test-restore-intent: all passed');
