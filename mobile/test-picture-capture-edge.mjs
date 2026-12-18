/**
 * Stage B Round 2 edge/concurrency regression tests:
 * 1. Concurrent capture vs restore lock (navigator.locks + blob-read retry).
 * 2. SyncHost skipPictures snapshot (>25 MB local photos don't block sync/undo) + keepLocalPictures tampering rejection.
 * 3. Missing-blob local:self scene caught by backup/pre snapshot.
 * 4. Shared-hash concurrent offline import + deleteLocalPictureScene pin/lock protection.
 * 5. prepareUndoPlan abort when live local scenes >25 MB (0 commits).
 * Run with: node mobile/test-picture-capture-edge.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
const makePic = (seed, bytesLen = 128) => {
  const bytes = new Uint8Array(bytesLen);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  for (let i = 4; i < bytesLen; i++) bytes[i] = (seed * 37 + i * 19) & 0xff;
  return { bytes, name: `${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.jpg` };
};
const makeDev = (name, platform, ownDir) => ({ name, platform, ownDir, dbs: new Map(), ls: new Map() });
let activeDev = null;
const storeMeta = (dev, db, st, keyPath = null) => {
  let d = dev.dbs.get(db); if (!d) { d = new Map(); dev.dbs.set(db, d); }
  let s = d.get(st); if (!s) { s = { keyPath, map: new Map() }; d.set(st, s); }
  return s;
};
class FakeIDB {
  constructor(name) { this.name = name; this.objectStoreNames = { contains: s => !!activeDev.dbs.get(name)?.has(s) }; }
  createObjectStore(st, opts) { storeMeta(activeDev, this.name, st, opts?.keyPath ?? null); return {}; }
  transaction(stores) {
    const names = Array.isArray(stores) ? stores : [stores], dev = activeDev;
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _n: 0, _done: false,
      _run(fn) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._n++;
        queueMicrotask(() => {
          if (this._done) return;
          try { req.result = fn(); req.onsuccess?.({ target: req }); }
          catch (e) { req.error = e; this.error = e; req.onerror?.({ target: req }); this._done = true; this.onerror?.(); return; }
          if (--this._n === 0 && !this._done) { this._done = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: st => {
        if (!names.includes(st)) throw new Error(`Missing store ${st}`);
        const getSt = () => storeMeta(dev, this.name, st);
        return {
          put: (v, k) => tx._run(() => { const s = getSt(); const key = k ?? (s.keyPath ? v[s.keyPath] : v?.id); s.map.set(key, clone(v)); return key; }),
          get: k => tx._run(() => clone(getSt().map.get(k))),
          getAll: () => tx._run(() => [...getSt().map.values()].map(clone)),
          getAllKeys: () => tx._run(() => [...getSt().map.keys()]),
          delete: k => tx._run(() => { getSt().map.delete(k); }),
          clear: () => tx._run(() => { getSt().map.clear(); }),
        };
      },
    };
    queueMicrotask(() => { if (tx._n === 0 && !tx._done) { tx._done = true; tx.oncomplete?.(); } });
    return tx;
  }
}
globalThis.indexedDB = {
  open: name => {
    const req = { result: null, onsuccess: null, onupgradeneeded: null };
    queueMicrotask(() => {
      const first = !activeDev.dbs.has(name);
      req.result = new FakeIDB(name);
      if (first) req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
    return req;
  },
};
const lsMethods = {
  getItem: k => (activeDev.ls.has(k) ? activeDev.ls.get(k) : null),
  setItem: (k, v) => { activeDev.ls.set(k, String(v)); },
  removeItem: k => { activeDev.ls.delete(k); },
  clear: () => { activeDev.ls.clear(); },
  key: i => [...activeDev.ls.keys()][i] ?? null,
};
globalThis.localStorage = new Proxy({}, {
  ownKeys: () => [...activeDev.ls.keys()],
  getOwnPropertyDescriptor: (_t, prop) => (typeof prop === 'string' && activeDev.ls.has(prop)
    ? { enumerable: true, configurable: true, value: activeDev.ls.get(prop) }
    : undefined),
  has: (_t, prop) => (typeof prop === 'string' && activeDev.ls.has(prop)) || (prop in lsMethods) || prop === 'length',
  get: (_t, prop) => (prop === 'length' ? activeDev.ls.size : prop in lsMethods ? lsMethods[prop] : typeof prop === 'string' && activeDev.ls.has(prop) ? activeDev.ls.get(prop) : undefined),
});
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};

function createLocksMock() {
  const states = new Map();
  const pump = name => {
    const st = states.get(name); if (!st) return;
    while (st.q.length > 0) {
      const head = st.q[0];
      const busy = head.mode === 'exclusive' ? (st.ex || st.sh > 0) : st.ex;
      if (busy) break;
      st.q.shift();
      if (head.mode === 'exclusive') st.ex = true; else st.sh++;
      Promise.resolve().then(() => head.fn({})).then(head.res, head.rej).finally(() => {
        if (head.mode === 'exclusive') st.ex = false; else st.sh--;
        pump(name);
      });
    }
  };
  return {
    request(name, optsOrFn, maybeFn) {
      const opts = typeof optsOrFn === 'function' ? {} : (optsOrFn ?? {});
      const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
      const mode = opts.mode === 'shared' ? 'shared' : 'exclusive';
      let st = states.get(name);
      if (!st) { st = { ex: false, sh: 0, q: [] }; states.set(name, st); }
      return new Promise((res, rej) => { st.q.push({ mode, fn, res, rej }); pump(name); });
    },
  };
}
const navTarget = globalThis.navigator ?? {};
let activeLocks;
try { Object.defineProperty(navTarget, 'locks', { configurable: true, get: () => activeLocks }); }
catch { globalThis.navigator = { locks: undefined }; }

const out = join(tmpdir(), `test-pic-edge-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/picture/ids.ts';
      export * from './utils/picture/localCopies.ts';
      export * from './utils/picture/localLocks.ts';
      export * from './utils/picture/mobileBackup.ts';
      export * from './utils/picture/syncCodec.ts';
      export * from './utils/syncPack.ts';
      export * from './utils/syncConfig.ts';
      export * from './utils/backup.ts';
      export * from './mobile/backup.ts';
      export { snapshot } from './mobile/restore.ts';
      export { getCopy, putCopy } from './mobile/store.ts';
      export * from './mobile/restorePlan.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /^\.\/desktop$|^\.\.\/desktop$|^\.\.\/platform\/desktop$|^\.\.\/\.\.\/utils\/desktop$|^\.\/platform\/desktop$/ }, () => ({ path: 'd', namespace: 's' }));
      b.onResolve({ filter: /@tauri-apps\/api|@tauri-apps\/plugin-/ }, () => ({ path: 't', namespace: 's' }));
      b.onLoad({ filter: /^d$/, namespace: 's' }, () => ({
        contents: 'export const isDesktop=()=>false;export const syncRekeyFiles=async()=>{};export const syncWriteMergeJson=async(_d,j)=>j;export const syncWriteMergePack=async()=>"";export const syncReadMergePack=async()=>null;export const syncReadMergePackPicture=async()=>null;export const syncUnpackMergePack=async()=>[];export const jaDictStatus=async()=>({installed:false});export const installJaDict=async()=>{};export const removeJaDict=async()=>{};export const readBinaryFile=async()=>null;export const onJaDictProgress=async()=>()=>{};export const prepareAndroidRestore=async()=>{};export const exportAndroidBackupZip=async()=>null;export const pickAndroidBackup=async()=>null;export const unpackAndroidZip=async()=>0;export const cleanupAndroidStagedZip=async()=>{};export const keepAudioIdent=(...a)=>keepAudioProbe(...a);export const keepVisualMake=async()=>{throw new Error("keep: unsupported");};export const keepAudioProbe=async()=>{throw new Error("keep: unsupported");};export const keepAudioCut=async()=>{throw new Error("keep: unsupported");};export const keepAudioCancel=async()=>{throw new Error("keep: unsupported");};export const keepAudioVerify=async()=>{throw new Error("keep: unsupported");};export const keepAudioCommit=async()=>{throw new Error("keep: unsupported");};export const keepAudioCleanParts=async()=>{throw new Error("keep: unsupported");};export const keepAudioList=async()=>{throw new Error("keep: unsupported");};export const keepAudioRemove=async()=>{throw new Error("keep: unsupported");};export const backupKeptAudio=async()=>{throw new Error("keep: unsupported");};export const backupKeptCheck=async()=>{throw new Error("keep: unsupported");};export const backupWriteKept=async()=>{throw new Error("keep: unsupported");};export const backupKeptStage=async()=>{throw new Error("keep: unsupported");};export const backupKeptPromote=async()=>{throw new Error("keep: unsupported");};export const keepAudioVerifyStaged=async()=>{throw new Error("keep: unsupported");};export const keptAudioPath=async()=>{throw new Error("keep: unsupported");};export const keepAudioWhere=async()=>{throw new Error("keep: unsupported");};export const keepAudioAuthorize=async()=>{throw new Error("keep: unsupported");};export const keepAudioTrash=async()=>{throw new Error("keep: unsupported");};export const keepAudioPresence=async()=>{throw new Error("keep: unsupported");};export const syncKeepUpload=async()=>{throw new Error("keep: unsupported");};export const syncKeepDownload=async()=>{throw new Error("keep: unsupported");};',
      }));
      b.onLoad({ filter: /^t$/, namespace: 's' }, () => ({ contents: 'export const invoke=async()=>null;' }));
    },
  }],
});
const M = await import(out);
const jpg = bytes => new Blob([bytes], { type: 'image/jpeg' });
const b64 = bytes => Buffer.from(bytes).toString('base64');
const useDev = d => { activeDev = d; M.resetPictureDbForTest(); };
const T0 = 1_700_100_000_000;
const scene = (id, name, imgName, lang = 'en') => ({
  id, name, lang, level: 'daily', image: imgName, rev: 1,
  items: [{ slot: 0, word: `w_${name}`, meaning: `m_${name}`, box: [10, 10, 80, 80] }],
});

// 1. P1 Layer 1: RESTORE_LOCK + PENDING_KEY blocks concurrent capture save & delete while restore is staging.
{
  const d = makeDev('lockCap', 'android', '/lockCap'); useDev(d);
  activeLocks = createLocksMock();
  const p1 = makePic(1, 160), p2 = makePic(2, 160);
  const id1 = M.newMobilePictureId('en'), id2 = M.newMobilePictureId('en');
  await M.saveLocalPictureScene(scene(id1, 'photo1', p1.name), new Blob([p1.bytes], { type: 'image/jpeg' }), T0);

  let holdDone; const hold = new Promise(r => { holdDone = r; });
  let releaseAb; const abPaused = new Promise(r => { releaseAb = r; });
  const origAb = Blob.prototype.arrayBuffer;
  let paused = false;
  Blob.prototype.arrayBuffer = async function (...a) {
    if (!paused) { paused = true; holdDone(); await abPaused; }
    return origAb.apply(this, a);
  };
  let saveSettled = false;
  const copies = new Map();
  const stageDeps = {
    hasPending: () => d.ls.has(M.PENDING_KEY),
    prepare: async () => {}, snapshot: M.snapshot,
    commitCopies: async (staged, newPre) => { copies.set('staged', staged); copies.set('pre', newPre); return null; },
    rollbackCopies: async () => {},
    setPending: p => { d.ls.set(M.PENDING_KEY, JSON.stringify(p)); },
  };
  const emptyBk = M.makeBackup({ videos: [], cards: [], meta: [], local: {}, cache: {} }, T0 + 100);
  const restorePromise = globalThis.navigator.locks.request('linguaclip-restore', () =>
    M.stageRestorePlan(emptyBk, undefined, stageDeps));
  await hold;
  const savePromise = M.saveLocalPictureScene(scene(id2, 'photo2', p2.name), new Blob([p2.bytes], { type: 'image/jpeg' }), T0 + 200)
    .finally(() => { saveSettled = true; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(saveSettled, false, 'concurrent photo save must wait while RESTORE_LOCK is held');

  releaseAb();
  try { await restorePromise; } finally { Blob.prototype.arrayBuffer = origAb; }
  await assert.rejects(savePromise, /picture:restore_pending/);
  assert.equal(await M.deleteLocalPictureScene(id1), false, 'delete skipped while PENDING_KEY is set');
  assert.deepEqual((await M.listLocalPictureScenes()).map(s => s.name), ['photo1']);
  assert.deepEqual(copies.get('pre').pictures.scenes.map(s => s.name), ['photo1']);
  d.ls.delete(M.PENDING_KEY);
  activeLocks = undefined;
}

// 2. P1 Layer 2: Without navigator.locks, concurrent capture during blob read triggers snapshot retry & captures photo2.
{
  const d = makeDev('noLock', 'android', '/noLock'); useDev(d);
  activeLocks = undefined;
  const p1 = makePic(3, 160), p2 = makePic(4, 160);
  const id1 = M.newMobilePictureId('en'), id2 = M.newMobilePictureId('en');
  await M.saveLocalPictureScene(scene(id1, 'photo1', p1.name), new Blob([p1.bytes], { type: 'image/jpeg' }), T0);

  let holdDone; const hold = new Promise(r => { holdDone = r; });
  let releaseAb; const abPaused = new Promise(r => { releaseAb = r; });
  const origAb = Blob.prototype.arrayBuffer;
  let paused = false;
  Blob.prototype.arrayBuffer = async function (...a) {
    if (!paused) { paused = true; holdDone(); await abPaused; }
    return origAb.apply(this, a);
  };
  const copies = new Map();
  const stageDeps = {
    hasPending: () => false, prepare: async () => {}, snapshot: M.snapshot,
    commitCopies: async (staged, newPre) => { copies.set('staged', staged); copies.set('pre', newPre); return null; },
    rollbackCopies: async () => {}, setPending: () => {},
  };
  const emptyBk = M.makeBackup({ videos: [], cards: [], meta: [], local: {}, cache: {} }, T0 + 100);
  const pRestore = M.stageRestorePlan(emptyBk, undefined, stageDeps);
  await hold;
  await M.saveLocalPictureScene(scene(id2, 'photo2', p2.name), new Blob([p2.bytes], { type: 'image/jpeg' }), T0 + 200);
  releaseAb();
  try { await pRestore; } finally { Blob.prototype.arrayBuffer = origAb; }
  assert.deepEqual(copies.get('pre').pictures.scenes.map(s => s.name), ['photo2', 'photo1']);
}

// 3. P2 #1: SyncHost skipPictures snapshot succeeds with >25 MB local photos + offline pack + undo; tampering rejected.
{
  const desk = makeDev('deskSync', 'mac', '/deskSync'), phone = makeDev('phoneBig', 'android', '/phoneBig');
  useDev(desk); M.saveSyncConfig({ ...M.getSyncConfig(), pictureToPhone: false });
  const pack = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: '/deskSync', format: 'json', dest: '/tmp/no-pic.json', now: T0 });

  useDev(phone);
  for (let i = 0; i < 6; i++) {
    const big = makePic(10 + i, 4_500_000);
    await M.saveLocalPictureScene(scene(M.newMobilePictureId('en'), `Big-${i}`, big.name), new Blob([big.bytes], { type: 'image/jpeg' }), T0 + i * 100);
  }
  const copies = new Map();
  const preview = await M.previewOfflineSyncPack({ kind: 'json', text: pack.json }, {
    platform: 'android', ownDir: '/phoneBig', now: () => T0 + 2000,
    savePreSnapshot: async () => { copies.set('pre', await M.snapshot({ skipPictures: true })); },
  });
  await preview.apply();
  const syncPre = copies.get('pre');
  assert.equal(syncPre.keepLocalPictures, true);
  assert.equal(syncPre.pictures, undefined);
  assert.throws(() => M.parseBackup(JSON.stringify(syncPre)), M.BackupProblem);

  const undoDeps = {
    hasPending: () => false, prepare: async () => {}, snapshot: M.snapshot,
    commitCopies: async (staged, newPre) => { copies.set('staged', staged); copies.set('pre', newPre); return syncPre; },
    rollbackCopies: async () => {}, setPending: () => {}, getPre: async () => copies.get('pre') ?? null,
  };
  assert.equal(await M.prepareUndoPlan(undoDeps), 'ready');
  assert.equal(copies.get('pre').keepLocalPictures, true);
  assert.equal((await M.listLocalPictureScenes()).length, 6);

  // Over-cap abort on normal prepareUndoPlan (test gap from Astra Round 2).
  let commits = 0;
  const normalOldPre = M.makeBackup({ videos: [], cards: [], meta: [], local: {}, cache: {} }, T0);
  await assert.rejects(
    M.prepareUndoPlan({
      hasPending: () => false, prepare: async () => {}, snapshot: M.snapshot,
      commitCopies: async () => { commits++; return null; }, rollbackCopies: async () => {},
      setPending: () => {}, getPre: async () => normalOldPre,
    }),
    e => e instanceof M.BackupProblem && e.code === 'pre',
  );
  assert.equal(commits, 0, 'prepareUndoPlan must not commit when >25 MB snapshot fails');
}

// 4. P2 #2: Missing-blob local:self scene is NOT silently skipped during snapshot/backup.
{
  const d = makeDev('missBlob', 'android', '/missBlob'); useDev(d);
  const ghost = makePic(31, 160), id = M.newMobilePictureId('en');
  await M.saveLocalPictureScene(scene(id, 'LostPhoto', ghost.name), new Blob([ghost.bytes], { type: 'image/jpeg' }), T0);
  storeMeta(d, M.PICTURE_COPIES_DB, 'images').map.delete(ghost.name);
  const ex = await M.exportMobilePictureBackup();
  assert.equal(ex.omittedScenes, 1);
  assert.equal(ex.backup.scenes.length, 0);
  await assert.rejects(M.snapshot(), e => e instanceof M.BackupProblem && e.code === 'pre');
}

// 5. P2 #3: Concurrent shared-hash offline import + local delete keeps image & finishes peer scenes cleanly.
{
  const d = makeDev('sharedConcurrent', 'android', '/sharedConcurrent'); useDev(d);
  const picA = makePic(41, 160), picB = makePic(42, 160);
  const localId = M.newMobilePictureId('en');
  await M.saveLocalPictureScene(scene(localId, 'LocalA', picA.name), new Blob([picA.bytes], { type: 'image/jpeg' }), T0);

  let holdB; const readingB = new Promise(r => { holdB = r; });
  let allowB; const gateB = new Promise(r => { allowB = r; });
  const peerManifest = {
    v: 1, at: T0 + 5000,
    scenes: [
      scene(M.newPictureId('en'), 'PeerA', picA.name),
      scene(M.newPictureId('en'), 'PeerB', picB.name),
    ],
  };
  const applyPromise = M.applyOfflinePictures('android', [{
    from: 'desk-shared',
    manifest: peerManifest,
    readImageB64: async name => {
      if (name === picB.name) { holdB(); await gateB; return Buffer.from(picB.bytes).toString('base64'); }
      return Buffer.from(picA.bytes).toString('base64');
    },
  }]);
  await readingB;
  assert.equal(await M.deleteLocalPictureScene(localId), true);
  assert.notEqual(await M.getPictureImageBlob(picA.name), null, 'pinned shared image must survive concurrent delete');
  allowB();
  assert.equal(await applyPromise, true);
  const vis = await M.listVisiblePictureScenes();
  assert.equal(vis.length, 2, 'both PeerA and PeerB visible after concurrent local delete');
  assert.equal((await M.getMissingPictureImages()).length, 0);
  assert.notEqual(await M.getPictureImageBlob(picA.name), null);
}

// 6. P1 #1 fallback lock (no Web Locks): capture between snapshot() finish and PENDING_KEY write waits & rejects.
{
  const d = makeDev('noWebLockRestoreGap', 'android', '/noWebLockRestoreGap'); useDev(d);
  activeLocks = undefined;
  const pA = makePic(51, 160), pB = makePic(52, 160);
  const idA = M.newMobilePictureId('en'), idB = M.newMobilePictureId('en');
  await M.saveLocalPictureScene(scene(idA, 'A', pA.name), new Blob([pA.bytes], { type: 'image/jpeg' }), T0);

  let commitEntered; const onCommit = new Promise(r => { commitEntered = r; });
  let releaseCommit; const gateCommit = new Promise(r => { releaseCommit = r; });
  const copies = new Map();
  const emptyBk = M.makeBackup({ videos: [], cards: [], meta: [], local: {}, cache: {} }, T0 + 100);
  const deps = {
    hasPending: () => d.ls.has(M.PENDING_KEY),
    prepare: async () => {}, snapshot: M.snapshot,
    commitCopies: async (staged, newPre) => {
      commitEntered();
      await gateCommit;
      copies.set('staged', staged); copies.set('pre', newPre);
      return null;
    },
    rollbackCopies: async () => {},
    setPending: p => { d.ls.set(M.PENDING_KEY, JSON.stringify(p)); },
  };
  const restoreP = M.withExclusiveRestoreLock(() => M.stageRestorePlan(emptyBk, undefined, deps));
  await onCommit; // snapshot() has finished, PENDING_KEY is NOT set yet!
  let bSettled = false;
  const saveBP = M.saveLocalPictureScene(scene(idB, 'B', pB.name), new Blob([pB.bytes], { type: 'image/jpeg' }), T0 + 200)
    .finally(() => { bSettled = true; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(bSettled, false, 'photo B must wait behind in-process exclusive restore lock');
  releaseCommit();
  await restoreP;
  await assert.rejects(saveBP, /picture:restore_pending/);
  assert.deepEqual((await M.listLocalPictureScenes()).map(s => s.name), ['A']);
  assert.deepEqual(copies.get('pre').pictures.scenes.map(s => s.name), ['A']);
  d.ls.delete(M.PENDING_KEY);
}

// 7. P1 #2: SyncHost savePreSnapshot serializes under RESTORE_LOCK and never overwrites full-restore pre.
{
  const d = makeDev('syncVsRestore', 'android', '/syncVsRestore'); useDev(d);
  activeLocks = createLocksMock();
  const pOnly = makePic(61, 160);
  await M.saveLocalPictureScene(scene(M.newMobilePictureId('en'), 'OnlyPhoto', pOnly.name), new Blob([pOnly.bytes], { type: 'image/jpeg' }), T0);
  const emptyBk = M.makeBackup({ videos: [], cards: [], meta: [], local: {}, cache: {} }, T0 + 100);
  const runSyncPre = () => M.withExclusiveRestoreLock(async () => {
    if (M.isRestorePending()) throw new Error('restore_pending');
    await M.putCopy('pre', await M.snapshot({ skipPictures: true }));
  });
  const runFullStage = deps => M.withExclusiveRestoreLock(() => M.stageRestorePlan(emptyBk, undefined, deps));

  // Ordering A: Sync snapshot starts & pauses before putCopy; restore waits, then takes pre=['OnlyPhoto'] + PENDING_KEY.
  let holdSnap; const snapEntered = new Promise(r => { holdSnap = r; });
  let allowSnap; const snapGate = new Promise(r => { allowSnap = r; });
  const syncFirst = M.withExclusiveRestoreLock(async () => {
    holdSnap(); await snapGate;
    await M.putCopy('pre', await M.snapshot({ skipPictures: true }));
  });
  await snapEntered;
  const restoreSecond = runFullStage({
    hasPending: () => d.ls.has(M.PENDING_KEY), prepare: async () => {}, snapshot: M.snapshot,
    commitCopies: async (s, p) => { await M.putCopy('staged', s); await M.putCopy('pre', p); return null; },
    rollbackCopies: async () => {}, setPending: p => { d.ls.set(M.PENDING_KEY, JSON.stringify(p)); },
  });
  allowSnap();
  await Promise.all([syncFirst, restoreSecond]);
  assert.deepEqual((await M.getCopy('pre')).pictures.scenes.map(s => s.name), ['OnlyPhoto']);
  d.ls.delete(M.PENDING_KEY);

  // Ordering B: Full restore starts & pauses; sync snapshot waits and aborts once PENDING_KEY is set.
  let holdCommit; const commitHit = new Promise(r => { holdCommit = r; });
  let releaseCommit; const commitGate = new Promise(r => { releaseCommit = r; });
  const restoreFirst = runFullStage({
    hasPending: () => d.ls.has(M.PENDING_KEY), prepare: async () => {}, snapshot: M.snapshot,
    commitCopies: async (s, p) => { holdCommit(); await commitGate; await M.putCopy('staged', s); await M.putCopy('pre', p); return null; },
    rollbackCopies: async () => {}, setPending: p => { d.ls.set(M.PENDING_KEY, JSON.stringify(p)); },
  });
  await commitHit;
  const syncSecond = runSyncPre();
  releaseCommit();
  await restoreFirst;
  await assert.rejects(syncSecond, /restore_pending/);
  assert.deepEqual((await M.getCopy('pre')).pictures.scenes.map(s => s.name), ['OnlyPhoto']);
  d.ls.delete(M.PENDING_KEY);
  activeLocks = undefined;
}

// 8. P2 #1: Cross-window GC during offline import never causes applied pack with missing blob.
{
  const d = makeDev('crossGc', 'android', '/crossGc'); useDev(d);
  activeLocks = createLocksMock();
  const pic1 = makePic(71, 160), pic2 = makePic(72, 160);
  // Case X: Another tab deletes pic1 after ensurePackImages(haveKeys) while pic2 is slow; lock re-checks & restores pic1.
  let hitPic2; const onPic2 = new Promise(r => { hitPic2 = r; });
  let goPic2; const gatePic2 = new Promise(r => { goPic2 = r; });
  const packResPromise = M.applyOfflinePictures('android', [{
    from: 'desk-gc',
    manifest: { v: 1, at: T0 + 1000, scenes: [scene(M.newPictureId('en'), 'S1', pic1.name), scene(M.newPictureId('en'), 'S2', pic2.name)] },
    readImageB64: async name => {
      if (name === pic2.name) { hitPic2(); await goPic2; return Buffer.from(pic2.bytes).toString('base64'); }
      return Buffer.from(pic1.bytes).toString('base64');
    },
  }]);
  await onPic2;
  storeMeta(d, M.PICTURE_COPIES_DB, 'images').map.delete(pic1.name); // cross-window GC deletion outside pins
  goPic2();
  assert.equal(await packResPromise, true);
  assert.equal((await M.listVisiblePictureScenes()).length, 2);
  assert.notEqual(await M.getPictureImageBlob(pic1.name), null);

  // Case Y: gcUnusedPictureImages() waits behind withPictureWriteLock while peer scenes commit.
  const pic3 = makePic(73, 160);
  let lockHit; const onLock = new Promise(r => { lockHit = r; });
  let releaseLock; const lockGate = new Promise(r => { releaseLock = r; });
  const critical = M.withPictureWriteLock(async () => {
    await M.savePictureImage(pic3.name, new Blob([pic3.bytes], { type: 'image/jpeg' }));
    lockHit();
    await lockGate;
    await M.replacePeerScenes('desk-gc2', T0 + 2000, [scene(M.newPictureId('en'), 'S3', pic3.name)]);
  });
  await onLock;
  const gcP = M.gcUnusedPictureImages();
  await new Promise(r => setTimeout(r, 20));
  releaseLock();
  await critical;
  assert.equal(await gcP, 0);
  assert.notEqual(await M.getPictureImageBlob(pic3.name), null);

  activeLocks = undefined;
  const pic4 = makePic(74, 160);
  await M.savePictureImage(pic4.name, jpg(pic4.bytes));
  let imgChecks = 0;
  const origTx = FakeIDB.prototype.transaction;
  FakeIDB.prototype.transaction = function (stores, ...rest) {
    const tx = origTx.call(this, stores, ...rest);
    if (Array.isArray(stores) && stores.length === 1 && stores[0] === 'images') {
      const origOs = tx.objectStore.bind(tx);
      tx.objectStore = st => {
        const os = origOs(st), origKeys = os.getAllKeys.bind(os);
        os.getAllKeys = () => {
          const req = origKeys();
          if (++imgChecks === 2) queueMicrotask(() => storeMeta(d, M.PICTURE_COPIES_DB, 'images').map.delete(pic4.name));
          return req;
        };
        return os;
      };
    }
    return tx;
  };
  try {
    assert.equal(await M.applyOfflinePictures('android', [{
      from: 'desk-gc-nolock',
      manifest: { v: 1, at: T0 + 3000, scenes: [scene(M.newPictureId('en'), 'S4', pic4.name)] },
      images: { [pic4.name]: b64(pic4.bytes) },
    }]), true);
  } finally { FakeIDB.prototype.transaction = origTx; }
  assert.equal((await M.listVisiblePictureScenes()).some(s => s.name === 'S4'), true);
  assert.notEqual(await M.getPictureImageBlob(pic4.name), null);
  activeLocks = undefined;
}

console.log('PASS: mobile/test-picture-capture-edge');
