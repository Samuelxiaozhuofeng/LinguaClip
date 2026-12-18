// Regression checks for A1-1 (unuploadable clip dirty spin), A2-2 (desktop restore lock & sync skip), A2-5 (desktop restore markSyncDirty).
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KEPT_BRIDGE_NONE } from './dev/keptBridgeNone.mjs';

const clone = v => (v === undefined ? undefined : structuredClone(v));

const env = {
  dbs: new Map(), ls: new Map(), ss: new Map(), clips: new Map(), backups: new Map(),
  reloads: 0, lockHeld: 0, lockSeq: 0, events: [], onBackupWrite: null,
  reset() {
    this.dbs.clear(); this.ls.clear(); this.ss.clear(); this.clips.clear(); this.backups.clear();
    this.reloads = 0; this.lockHeld = 0; this.lockSeq = 0; this.events = []; this.onBackupWrite = null;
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
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() { this._finished = true; queueMicrotask(() => this.onabort?.()); },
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
        const m = () => ensureStore(this.name, storeName);
        return {
          get: k => tx._schedule(() => clone(m().get(k))),
          getAll: () => tx._schedule(() => Array.from(m().values(), clone)),
          getAllKeys: () => tx._schedule(() => Array.from(m().keys())),
          put: (v, k) => tx._schedule(() => { const key = k !== undefined ? k : v.id; m().set(key, clone(v)); return key; }),
          delete: k => tx._schedule(() => { m().delete(k); }),
          clear: () => tx._schedule(() => { m().clear(); }),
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
    queueMicrotask(() => { req.result = new FakeIDBDatabase(name); req.onupgradeneeded?.({ target: req }); req.onsuccess?.({ target: req }); });
    return req;
  },
};

const makeStorageProxy = getMap => new Proxy({}, {
  get(_t, prop) {
    if (prop === 'getItem') return k => (getMap().has(String(k)) ? getMap().get(String(k)) : null);
    if (prop === 'setItem') return (k, v) => { getMap().set(String(k), String(v)); };
    if (prop === 'removeItem') return k => { getMap().delete(String(k)); };
    if (prop === 'clear') return () => { getMap().clear(); };
    if (prop === 'key') return i => Array.from(getMap().keys())[i] ?? null;
    if (prop === 'length') return getMap().size;
    return getMap().get(String(prop));
  },
  ownKeys: () => Array.from(getMap().keys()),
  getOwnPropertyDescriptor: (_t, prop) => (getMap().has(String(prop)) ? { enumerable: true, configurable: true, value: getMap().get(String(prop)) } : undefined),
});

globalThis.localStorage = makeStorageProxy(() => env.ls);
globalThis.sessionStorage = makeStorageProxy(() => env.ss);
globalThis.location = { reload() { env.reloads++; env.events.push('reload'); } };

const lockChains = new Map();
Object.defineProperty(globalThis, 'navigator', {
  value: {
    locks: {
      request(name, optsOrCb, maybeCb) {
        const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
        const id = ++env.lockSeq;
        const prev = lockChains.get(name) ?? Promise.resolve();
        let release;
        const gate = new Promise(r => { release = r; });
        lockChains.set(name, prev.then(() => gate));
        return prev.then(async () => {
          env.lockHeld++; env.events.push(`lock:acquire:${id}:${name}`);
          try { return await cb({ name }); }
          finally { env.lockHeld--; env.events.push(`lock:release:${id}:${name}`); release(); }
        });
      },
    },
  },
  configurable: true,
});

const cloud = {
  files: new Map(), etagSeq: 1, putSnapshotCount: 0, uploadClipPackCalls: [], clipPackError: null, maxClipBytes: 1_572_864, onList: null,
  reset() { this.files.clear(); this.etagSeq = 1; this.putSnapshotCount = 0; this.uploadClipPackCalls = []; this.clipPackError = null; this.onList = null; },
  put(relPath, content) {
    const etag = `"etag-${this.etagSeq++}"`;
    this.files.set(relPath, { content, etag, size: Buffer.byteLength(content) });
    return etag;
  },
};

const noop = async () => {};
const unused = async () => { throw new Error('unused'); };
globalThis.__BRIDGE__ = {
  appVersion: async () => '0.12.0', ownDir: async () => '/Users/test/Movies/LinguaClip',
  backupWrite: async (_dest, kind, manifest, data) => {
    if (env.onBackupWrite) await env.onBackupWrite(kind);
    const path = `/Users/test/Movies/LinguaClip/backups/LinguaClip-${kind}-1.zip`;
    env.backups.set(path, { manifest, data });
    return path;
  },
  backupStage: async path => {
    const b = env.backups.get(path), staged = '/Users/test/Movies/LinguaClip/backups/restore-staged.zip';
    if (b) env.backups.set(staged, { ...b });
    return staged;
  },
  backupList: async () => Array.from(env.backups.entries()).map(([path, v]) => ({ path, manifest: v.manifest })),
  backupRead: async path => { const b = env.backups.get(path); if (!b) throw new Error(`missing backup: ${path}`); return b; },
  backupUnpack: async () => 0, ...KEPT_BRIDGE_NONE,
  backupRemove: async names => {
    for (const n of names) for (const k of [...env.backups.keys()]) if (k.endsWith(`/${n}`)) env.backups.delete(k);
  },
  syncWebdavSupported: () => true,
  syncWebdavTest: async () => ({ ok: true, remoteRoot: 'https://dav.jianguoyun.com/dav/LinguaClip/LinguaClipSync/', existingDevices: 0 }),
  syncWebdavList: async (_cfg, subpath) => {
    if (cloud.onList) await cloud.onList(subpath);
    const prefix = `${subpath}/`, out = [];
    for (const [k, v] of cloud.files.entries()) {
      if (!k.startsWith(prefix)) continue;
      const name = k.slice(prefix.length);
      if (!name.includes('/')) out.push({ name, etag: v.etag, size: v.size });
    }
    return out;
  },
  syncWebdavGetGz: async (_cfg, relPath) => { const e = cloud.files.get(relPath); if (!e) throw new Error('sync:notfound'); return e.content; },
  syncWebdavPutGz: async (_cfg, relPath, content) => { if (relPath.startsWith('devices/')) cloud.putSnapshotCount++; return cloud.put(relPath, content); },
  syncWebdavDelete: async (_cfg, relPath) => { cloud.files.delete(relPath); },
  syncUploadClipPack: async (_cfg, relPath, files) => {
    cloud.uploadClipPackCalls.push([...files]);
    if (cloud.clipPackError) throw new Error(cloud.clipPackError);
    const packObj = {}, packed = [];
    for (const f of files) {
      const item = env.clips.get(f);
      if (!item) continue;
      const bytes = typeof item === 'string' ? Buffer.byteLength(item) : item.bytes;
      if (bytes > cloud.maxClipBytes) continue;
      packObj[f] = item; packed.push(f);
    }
    if (packed.length > 0) cloud.put(relPath, JSON.stringify(packObj));
    return packed;
  },
  syncDownloadClipPack: async () => [], syncUploadAudio: unused, syncDownloadAudio: unused,
  syncUploadPicture: async () => null, syncWebdavGetBytes: async () => '', syncRekeyFiles: async () => ({ moved: 0, mediaPaths: [] }),
  syncClipNetworkOk: async () => true, readCacheText: async () => null, writeCacheText: noop,
  syncWriteMergePack: async () => '', syncWriteMergeJson: async () => '', syncReadMergePack: unused,
  syncReadMergePackPicture: async () => null, syncUnpackMergePack: async () => [], pickSyncPackDest: async () => null,
  shareSyncPackFile: noop, pictureB64: async () => '', jaDictStatus: async () => ({ installed: false, dir: '', bytes: 0 }),
  installJaDict: noop, removeJaDict: noop, readBinaryFile: async () => new Uint8Array(), onJaDictProgress: async () => () => {},
};

const mockPlugin = {
  name: 'mock-desktop-and-dialog',
  setup(b) {
    b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'virtual-desktop', namespace: 'mock' }));
    b.onResolve({ filter: /^\.\.\/components\/Dialog$/ }, () => ({ path: 'virtual-dialog', namespace: 'mock' }));
    b.onLoad({ filter: /^virtual-dialog$/, namespace: 'mock' }, () => ({
      contents: 'export const dialog = { alert: async () => {}, confirm: async () => true };', loader: 'js',
    }));
    b.onLoad({ filter: /^virtual-desktop$/, namespace: 'mock' }, () => ({
      contents: ['const B = () => globalThis.__BRIDGE__;', ...Object.keys(globalThis.__BRIDGE__).map(k => `export const ${k} = (...a) => B().${k}(...a);`)].join('\n'),
      loader: 'js',
    }));
  },
};

const out = join(tmpdir(), `sync-restore-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/syncEngine';",
      "export * from './utils/syncApply';",
      "export * from './utils/syncConfig';",
      "export * from './utils/syncTransfers';",
      "export * from './utils/restore';",
      "export { PENDING_KEY, FORMAT } from './utils/backup';",
      "export { saveVideoToDB, getAllVideosFromDB } from './utils/fileSystemAccess';",
      "export { addLine, setClip, readAll, lineCardId } from './utils/review';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, plugins: [mockPlugin], logLevel: 'error',
});
const M = await import(out);

const DAV_CFG = {
  enabled: true, preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/',
  username: 'alice@example.com', password: 'app-password', rootDir: 'LinguaClip',
  syncClips: true, wifiOnlyClips: false, pictureToPhone: false,
};
const SAMPLE_SRT = '1\n00:00:00,000 --> 00:00:02,000\nHello world\n';
const makeVideo = (id, name = id) => ({
  id, displayName: name, videoFileName: `${id}.mp4`, subtitleFileName: `${id}.srt`,
  videoPath: `/Users/test/Movies/LinguaClip/${id}.mp4`, subtitleText: SAMPLE_SRT,
  currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
  dateAdded: 1700000000000, lastPracticed: 1700000000000, totalPracticeTime: 0, lang: 'en',
});
const syncOpts = (extra = {}) => ({
  platform: 'mac', ownDir: '/Users/test/Movies/LinguaClip', savePreSnapshot: async () => {}, now: () => 1700000100000,
  pathExists: async p => p.startsWith('/Users/test/Movies/LinguaClip/clips/') && env.clips.has(p.split('/').pop()), ...extra,
});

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
// Test 1 (A1-1): Unuploadable (>1.5 MiB or missing) clips stop 30s dirty spin
// =========================================================================
await runCase('A1-1 unuploadable clips stop dirty spin', async () => {
  env.reset();
  cloud.reset();
  await M.testAndEnableSync(DAV_CFG);
  await M.saveVideoToDB(makeVideo('v1'));
  await M.addLine({ videoId: 'v1', videoName: 'v1', text: 'line 1', start: 1, end: 3 });
  await M.addLine({ videoId: 'v1', videoName: 'v1', text: 'line 2', start: 5, end: 9 });
  const c1 = M.lineCardId('v1', 1);
  const c2 = M.lineCardId('v1', 5);
  await M.setClip([c1], { kind: 'audio', file: 'v1_1.00.m4a', from: 0 });
  await M.setClip([c2], { kind: 'video', file: 'v1_5.00.mp4', from: 4 });
  env.clips.set('v1_1.00.m4a', { bytes: 50_000 });      // uploadable
  env.clips.set('v1_5.00.mp4', { bytes: 2_500_000 });   // > 1.5 MiB: rust returns []

  const r1 = await M.runWebDavSync(syncOpts());
  assert.equal(r1.status, 'ok');
  assert.equal(r1.clipsUploaded, 1);
  assert.equal(cloud.putSnapshotCount, 1);
  const st1 = M.getSyncState();
  assert.equal(st1.dirty, false, 'A1-1: oversized unuploadable clip must NOT leave sync_state.dirty=true');
  assert.equal('unuploadableClips' in JSON.parse(env.ls.get(M.SYNC_STATE_KEY)), false, 'A1-1: must NOT persist new field in sync_state');

  // Subsequent background sync hits unchanged fast-path: 0 PUTs, 0 clip-pack calls!
  const prevCalls = cloud.uploadClipPackCalls.length;
  const r2 = await M.runWebDavSync(syncOpts({ now: () => 1700000130000 }));
  assert.equal(r2.status, 'ok');
  assert.equal(r2.uploaded, false, 'A1-1: follow-up background sync must not re-upload snapshot');
  assert.equal(cloud.putSnapshotCount, 1, 'A1-1: snapshot PUT count must remain 1');
  assert.equal(cloud.uploadClipPackCalls.length, prevCalls, 'A1-1: must not retry unuploadable clip on background sync');

  // Adding a new uploadable clip later still uploads it and clears dirty without re-sending big clip
  await M.addLine({ videoId: 'v1', videoName: 'v1', text: 'line 3', start: 10, end: 12 });
  const c3 = M.lineCardId('v1', 10);
  await M.setClip([c3], { kind: 'audio', file: 'v1_10.00.m4a', from: 9 });
  env.clips.set('v1_10.00.m4a', { bytes: 30_000 });
  const callsBeforeNew = cloud.uploadClipPackCalls.length;
  const r3 = await M.runWebDavSync(syncOpts({ now: () => 1700000160000 }));
  assert.equal(r3.status, 'ok');
  assert.equal(r3.clipsUploaded, 1);
  assert.equal(M.getSyncState().dirty, false);
  const newCalls = cloud.uploadClipPackCalls.slice(callsBeforeNew);
  assert.deepEqual(newCalls, [['v1_10.00.m4a']], 'A1-1: only new uploadable clip is passed to syncUploadClipPack');

  // If the oversized clip becomes small (e.g. re-encoded/replaced), manual sync retries & uploads it
  env.clips.set('v1_5.00.mp4', { bytes: 500_000 });
  const r4 = await M.runWebDavSync(syncOpts({ manual: true, now: () => 1700000190000 }));
  assert.equal(r4.status, 'ok');
  assert.equal(r4.clipsUploaded, 1, 'A1-1: manual sync retries previously unuploadable clip');
  assert.equal(M.getSyncState().dirty, false);
  assert.ok(M.getSyncState().uploadedClips['v1_5.00.mp4'], 'A1-1: retried clip recorded in uploadedClips');

  // Transient error during syncUploadClipPack must NOT mark clips as unuploadable
  await M.addLine({ videoId: 'v1', videoName: 'v1', text: 'line 4', start: 20, end: 22 });
  await M.setClip([M.lineCardId('v1', 20)], { kind: 'audio', file: 'v1_20.00.m4a', from: 19 });
  env.clips.set('v1_20.00.m4a', { bytes: 20_000 });
  cloud.clipPackError = 'sync:network:timeout';
  const rErr = await M.runWebDavSync(syncOpts({ manual: true, now: () => 1700000200000 }));
  assert.equal(rErr.status, 'error');
  cloud.clipPackError = null;
  const rRecover = await M.runWebDavSync(syncOpts({ now: () => 1700000500000 }));
  assert.equal(rRecover.status, 'ok');
  assert.equal(rRecover.clipsUploaded, 1, 'A1-1: clip after transient network error must still upload');
});

// =========================================================================
// Test 1b (A1-1): a clip skipped because it was missing on disk is retried once a re-cut puts a file
//                 with the same name back (no manual sync / restart needed); an oversized one is not.
// =========================================================================
await runCase('A1-1 missing clip re-cut under same name uploads on next background sync', async () => {
  env.reset();
  cloud.reset();
  M.clearUnuploadableClips();
  await M.testAndEnableSync(DAV_CFG);
  await M.saveVideoToDB(makeVideo('v1'));
  await M.addLine({ videoId: 'v1', videoName: 'v1', text: 'line 1', start: 1, end: 3 });
  const c1 = M.lineCardId('v1', 1);
  await M.setClip([c1], { kind: 'audio', file: 'v1_1.00.m4a', from: 0 }); // file not on disk
  const r1 = await M.runWebDavSync(syncOpts());
  assert.equal(r1.status, 'ok');
  assert.equal(r1.clipsUploaded, 0);
  assert.equal(M.getSyncState().dirty, false, 'missing clip must not keep sync dirty');
  // Review re-cuts the missing file under the same name (fillClips verify path) -> card rewritten
  env.clips.set('v1_1.00.m4a', { bytes: 40_000 });
  await M.setClip([c1], { kind: 'audio', file: 'v1_1.00.m4a', from: 0 }, true);
  const r2 = await M.runWebDavSync(syncOpts({ now: () => 1700000130000 }));
  assert.equal(r2.status, 'ok');
  assert.equal(r2.clipsUploaded, 1, 'A1-1: re-cut clip with the same name must upload on the next background sync');
  assert.ok(M.getSyncState().uploadedClips['v1_1.00.m4a']);
});

// =========================================================================
// Test 2 (A2-2): startRestore holds RESTORE_LOCK (releases before reload) &
//                withRestoreLock skips sync apply when PENDING_KEY is set
// =========================================================================
await runCase('A2-2 desktop startRestore lock & sync pending skip', async () => {
  env.reset();
  cloud.reset();
  await M.testAndEnableSync(DAV_CFG);
  await M.saveVideoToDB(makeVideo('local1', 'Local Video'));

  // Seed a remote peer snapshot with a new video so sync WILL reach withRestoreLock -> applyMergeToLocal
  const peerSnap = {
    v: 1, devId: 'peer-dev-1', platform: 'android', ownDir: '/data/files',
    exportedAt: 1700000050000, lastMergedAt: 1700000050000,
    videos: [{ ...makeVideo('remote1', 'Remote Video'), subtitleText: undefined, srtHash: 'peer-sub-hash', bornAt: 1700000050000 }],
    cards: [], cardMeta: {}, tombstones: { videos: {}, cards: {} },
    daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
  };
  delete peerSnap.videos[0].subtitleText;
  cloud.put('devices/peer-dev-1.json.gz', JSON.stringify(peerSnap));
  cloud.put('subs/peer-sub-hash.srt.gz', SAMPLE_SRT);

  // Mark sync as initialized so it doesn't pause for first-sync confirmation
  M.saveSyncState({ ...M.getSyncState(), initialized: true, dirty: false });

  // Pause startRestore right inside saveBackup('pre') to test mutual exclusion with concurrent sync
  let releasePreBackup;
  let preBackupEntered;
  let lockHeldDuringPre = -1;
  const preBackupEnteredP = new Promise(r => { preBackupEntered = r; });
  env.onBackupWrite = async kind => {
    if (kind === 'pre') {
      lockHeldDuringPre = env.lockHeld;
      preBackupEntered();
      await new Promise(r => { releasePreBackup = r; });
    }
  };

  const stagedPath = '/Users/test/Movies/LinguaClip/backups/restore-staged.zip';
  const candidate = {
    staged: stagedPath,
    manifest: { format: 1, app: '0.12.0', createdAt: 1, platform: 'mac', ownDir: '/Users/test/Movies/LinguaClip', videos: 0, cards: 0, hadLicense: false, files: false, clips: [] },
    now: { videos: 1, cards: 0 },
    pictureCount: 0,
    willSyncPictures: false,
  };

  const restorePromise = M.startRestore(candidate);
  await preBackupEnteredP;

  // Launch sync while startRestore is holding RESTORE_LOCK (PENDING_KEY is NOT written yet!)
  const syncPromise = M.runWebDavSync(syncOpts({ manual: true }));
  // Give sync a tick to pull peer & queue behind RESTORE_LOCK
  await new Promise(r => setTimeout(r, 25));
  assert.equal(env.ls.has(M.PENDING_KEY), false, 'PENDING_KEY not set yet while paused in pre backup');

  // Release startRestore: it writes PENDING_KEY, releases RESTORE_LOCK, then calls location.reload()
  releasePreBackup();
  await restorePromise;
  assert.equal(lockHeldDuringPre, 1, 'A2-2: startRestore must hold RESTORE_LOCK during saveBackup("pre")');
  assert.equal(env.reloads, 1, 'A2-2: startRestore must reload after releasing lock');
  const relIdx = env.events.indexOf('lock:release:1:linguaclip-restore');
  const reloadIdx = env.events.indexOf('reload');
  assert.ok(relIdx >= 0 && reloadIdx > relIdx, `A2-2: startRestore must release RESTORE_LOCK before calling reload (events=${JSON.stringify(env.events)})`);
  assert.ok(env.ls.has(M.PENDING_KEY), 'A2-2: PENDING_KEY must be written');

  // Concurrent sync wakes up, sees PENDING_KEY under RESTORE_LOCK, and skips without failing or writing IDB
  const syncRes = await syncPromise;
  assert.deepEqual(syncRes, { status: 'skipped', reason: 'busy' }, 'A2-2: sync must treat pending restore as skipped (not error)');
  const videosAfter = await M.getAllVideosFromDB();
  assert.deepEqual(videosAfter.map(v => v.id), ['local1'], 'A2-2: sync must NOT write remote1 to IDB when restore is pending');
  const stAfter = M.getSyncState();
  assert.equal(stAfter.failCount, 0, 'A2-2: skipped sync must NOT increment failCount');
  assert.equal(stAfter.backoffUntil, 0, 'A2-2: skipped sync must NOT set backoffUntil');
  assert.equal(stAfter.lastError, null, 'A2-2: skipped sync must NOT set lastError');
  assert.equal(stAfter.authFailed, false, 'A2-2: skipped sync must NOT set authFailed');

  // Early skip when PENDING_KEY is already set before runWebDavSync starts (no network calls, no error)
  let listCalled = false;
  cloud.onList = () => { listCalled = true; };
  const earlySkip = await M.runWebDavSync(syncOpts({ manual: true }));
  assert.deepEqual(earlySkip, { status: 'skipped', reason: 'busy' }, 'A2-2: sync skips early when PENDING_KEY already set');
  assert.equal(listCalled, false, 'A2-2: early skip should not hit WebDAV');
  cloud.onList = null;

  // Direct withRestoreLock call while PENDING_KEY is present must abort without invoking fn
  let ran = false;
  await assert.rejects(
    () => M.withRestoreLock(async () => { ran = true; }),
    e => e instanceof Error && e.message === 'sync:restore_pending',
    'A2-2: withRestoreLock must reject with sync:restore_pending when PENDING_KEY is set',
  );
  assert.equal(ran, false, 'A2-2: withRestoreLock must not run callback when PENDING_KEY is set');

  // Reverse ordering: sync holds RESTORE_LOCK first -> startRestore waits until sync releases before taking pre
  env.ls.delete(M.PENDING_KEY);
  env.onBackupWrite = null;
  let releaseSyncLock;
  let syncInLock;
  const syncInLockP = new Promise(r => { syncInLock = r; });
  let preStarted = false;
  env.onBackupWrite = async () => { preStarted = true; };
  const holdP = M.withRestoreLock(async () => {
    syncInLock();
    await new Promise(r => { releaseSyncLock = r; });
  });
  await syncInLockP;
  const restoreWaitP = M.startRestore(candidate);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(preStarted, false, 'A2-2: startRestore must wait while sync holds RESTORE_LOCK');
  releaseSyncLock();
  await Promise.all([holdP, restoreWaitP]);
  assert.equal(preStarted, true, 'A2-2: startRestore proceeds once sync releases RESTORE_LOCK');
});

// =========================================================================
// Test 3 (A2-5 desktop): Desktop bootRestore & restorePre markSyncDirty before reload
// =========================================================================
await runCase('A2-5 desktop restore & rollback markSyncDirty', async () => {
  env.reset();
  cloud.reset();
  await M.testAndEnableSync(DAV_CFG);
  await M.saveVideoToDB(makeVideo('v_orig', 'Original'));

  // Complete an initial sync so state.initialized=true & state.dirty=false
  const rInit = await M.runWebDavSync(syncOpts());
  assert.equal(rInit.status, 'ok');
  assert.equal(M.getSyncState().initialized, true);
  assert.equal(M.getSyncState().dirty, false);

  // Prepare a backup with different data ('v_restored')
  const makeDesktopZip = (videos) => ({
    manifest: JSON.stringify({
      format: M.FORMAT, app: '0.12.0', createdAt: 1700000010000, platform: 'mac',
      ownDir: '/Users/test/Movies/LinguaClip', videos: videos.length, cards: 0,
      hadLicense: false, files: false, clips: [],
    }),
    data: JSON.stringify({ videos, cards: [], reviewMeta: [], localStorage: {} }),
  });

  const stagedPath = '/Users/test/Movies/LinguaClip/backups/restore-staged.zip';
  const prePath = '/Users/test/Movies/LinguaClip/backups/LinguaClip-pre-1.zip';
  env.backups.set(stagedPath, makeDesktopZip([makeVideo('v_restored', 'Restored')]));
  env.backups.set(prePath, makeDesktopZip([makeVideo('v_orig', 'Original')]));
  env.ls.set(M.PENDING_KEY, JSON.stringify({ staged: stagedPath, pre: prePath, use: 'staged', tries: 0 }));

  // Intercept reload so bootRestore doesn't hang forever on `new Promise(() => {})`
  const prevReload = globalThis.location.reload;
  let dirtyAtReload = null;
  let pendingAtReload = 'unset';
  globalThis.location.reload = () => {
    dirtyAtReload = M.getSyncState().dirty;
    pendingAtReload = env.ls.get(M.PENDING_KEY) ?? null;
    env.reloads++;
    throw new Error('__RELOAD__');
  };

  // bootRestore (staged restore)
  const bootRes = await M.bootRestore();
  assert.equal(bootRes.ok, false); // threw __RELOAD__ inside run()
  assert.equal(dirtyAtReload, true, 'A2-5 desktop: bootRestore must call markSyncDirty() before reload');
  assert.equal(pendingAtReload, null, 'PENDING_KEY must be cleared before reload');
  assert.equal(M.getSyncState().dirty, true);

  // Next background sync must NOT early-exit on unchanged; it must push the restored snapshot!
  const putsBefore = cloud.putSnapshotCount;
  const rAfterRestore = await M.runWebDavSync(syncOpts({ now: () => 1700000200000 }));
  assert.equal(rAfterRestore.status, 'ok');
  assert.equal(rAfterRestore.uploaded, true, 'A2-5 desktop: background sync after restore must upload restored state');
  assert.equal(cloud.putSnapshotCount, putsBefore + 1);
  assert.equal(M.getSyncState().dirty, false);

  // Rollback via restorePre must ALSO call markSyncDirty() before reload
  env.ls.set(M.PENDING_KEY, JSON.stringify({ staged: stagedPath, pre: prePath, use: 'staged', tries: 1 }));
  dirtyAtReload = null;
  await assert.rejects(() => M.restorePre({ staged: stagedPath, pre: prePath, use: 'staged', tries: 1 }), /__RELOAD__/);
  assert.equal(dirtyAtReload, true, 'A2-5 desktop: restorePre must call markSyncDirty() before reload');
  assert.equal(M.getSyncState().dirty, true);
  globalThis.location.reload = prevReload;
});

// =========================================================================
// 「我的表达」: a restore brings back cards (clip/saved/mastered/fsrs/ankiAt), the four
// speaking rows and the three expression rows exactly; rollback brings back what was there;
// the expression rows never reach the WebDAV snapshot.
// =========================================================================
await runCase('C restore keeps old cards + speaking rows + expression rows; sync never carries them', async () => {
  env.reset();
  cloud.reset();
  await M.testAndEnableSync(DAV_CFG);
  await M.saveVideoToDB(makeVideo('v1', 'One'));
  await M.addLine({ videoId: 'v1', videoName: 'One', text: 'Hello world', start: 0, end: 2 }, 'saved');
  await M.setClip([M.lineCardId('v1', 0)], { kind: 'video', file: 'v1_0.00.mp4', from: 0 });
  const [made] = (await M.readAll()).cards;
  const oldCard = JSON.parse(JSON.stringify({ ...made, mastered: 1700000001000, ankiAt: 1700000002000 })); // as a backup holds it
  assert.ok(oldCard.clip && oldCard.fsrs && oldCard.saved, 'fixture card has clip / fsrs / saved');
  const src = { videoId: 'v1', srt: 'h1', line: 0, at: 0, len: 5, start: 0, end: 2, text: 'Hello world', addedAt: 5 };
  const expr = { id: 'e1', key: 'en|hello|hi', lang: 'en', base: 'hello', text: 'Hello', meaning: 'hi', sources: [src], addedAt: 5, sched: { stage: 1, dueAt: 9 } };
  const rows = [
    { id: 'speaking_sched', entries: { 'v1|0.00': { box: 1, dueAt: 100, lastAt: 50 } } },
    { id: 'speaking_excluded', keys: { 'v1|2.00': 50 } },
    { id: 'speaking_ai', items: [{ id: 'a1', lang: 'en', text: 'Could I get the check?', zh: '买单', aiGroup: '点餐', createdAt: 50 }] },
    { id: 'speaking_notes', notes: { 'v1|0.00': 'mine' } },
    { id: 'speaking_expr', v: 1, items: { e1: expr } },
    { id: 'speaking_expr_log', v: 1, items: { e1: { entries: [], alone: 0 } } },
    { id: 'speaking_expr_seen', v: 1, items: { v1: { srt: 'h1', media: 'm1', at: 6, sound: [[0, 2, 6]] } } },
  ];
  const zip = (reviewMeta, cards) => ({
    manifest: JSON.stringify({ format: M.FORMAT, app: '0.12.0', createdAt: 1700000010000, platform: 'mac',
      ownDir: '/Users/test/Movies/LinguaClip', videos: 1, cards: cards.length, hadLicense: false, files: false, clips: [] }),
    data: JSON.stringify({ videos: [makeVideo('v1', 'One')], cards, reviewMeta, localStorage: {} }),
  });
  // Before: this computer has a different expression; the pre-restore copy holds it.
  const mine = { ...expr, id: 'e9', key: 'en|bye|bye', base: 'bye', text: 'Bye', meaning: 'bye' };
  const meta = () => env.dbs.get('linguaclip_review').get('meta');
  meta().set('speaking_expr', { id: 'speaking_expr', v: 1, items: { e9: mine } });
  const stagedPath = '/Users/test/Movies/LinguaClip/backups/restore-staged.zip';
  const prePath = '/Users/test/Movies/LinguaClip/backups/LinguaClip-pre-1.zip';
  env.backups.set(stagedPath, zip(rows, [oldCard]));
  env.backups.set(prePath, zip([{ id: 'speaking_expr', v: 1, items: { e9: mine } }], [made]));
  const prevReload = globalThis.location.reload;
  globalThis.location.reload = () => { env.reloads++; throw new Error('__RELOAD__'); };
  try {
    env.ls.set(M.PENDING_KEY, JSON.stringify({ staged: stagedPath, pre: prePath, use: 'staged', tries: 0 }));
    await M.bootRestore();
    for (const r of rows) assert.deepEqual(meta().get(r.id), r, `${r.id} comes back exactly`);
    const after = (await M.readAll()).cards.find(c => c.id === oldCard.id);
    for (const k of ['clip', 'saved', 'mastered', 'fsrs', 'ankiAt']) assert.deepEqual(after[k], oldCard[k], `card ${k} kept`);
    // Sync after the restore: the snapshot carries the card, never an expression row.
    const r = await M.runWebDavSync(syncOpts({ now: () => 1700000200000 }));
    assert.equal(r.status, 'ok');
    const cloudText = [...cloud.files.values()].map(f => String(f.content)).join('\n');
    assert.ok(cloudText.includes('Hello world'), 'the snapshot really was written');
    assert.equal(/speaking_expr|en\|hello\|hi/.test(cloudText), false, 'no expression row in the WebDAV upload');
    // Rollback: the pre-restore copy puts back this computer's own expression, and drops the restored log / seen.
    await assert.rejects(() => M.restorePre({ staged: stagedPath, pre: prePath, use: 'staged', tries: 1 }), /__RELOAD__/);
    assert.deepEqual(Object.keys(meta().get('speaking_expr').items), ['e9'], 'rollback brings back the expression that was there');
    assert.equal(meta().has('speaking_expr_log'), false, 'rollback leaves no restored log behind');
  } finally {
    globalThis.location.reload = prevReload;
  }
});

if (failures.length > 0) process.exit(1);
console.log('test-sync-restore-fix: all passed');
