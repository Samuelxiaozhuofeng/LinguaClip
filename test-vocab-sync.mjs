/**
 * End-to-end tests for B1.2 Cross-Device Vocab Brain Sync:
 * - Dual-dimension independent CRDT merge (read & listen never clobber)
 * - 100-round 3-device random-order convergence
 * - Crash-recoverable >=500 delta compaction (PUT vocab first -> vocab_base -> L1a -> prune)
 * - Failure during PUT vocab / PUT L1a leaves local data lossless & recoverable
 * - Concurrent lookup DURING compaction survives untouched
 * - vocab_peer_cache guarantees 0 redundant GET vocab/* across repeated syncs
 * - Dual-device simultaneous compaction convergence
 * - 180-day active-peer GC guard (and incomplete-peer guard)
 * - Corrupt / tampered SHA-256 rejection on WebDAV, PWA JSON pack, and Native ZIP pack
 * - Offline JSON & ZIP merge pack lossless round-trip + 0.11.0 backwards compatibility
 *
 * Run with: node test-vocab-sync.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

function makeDeviceEnv(name, platform, ownDir) {
  return { name, platform, ownDir, dbs: new Map(), ls: new Map(), clips: new Map(), caches: new Map(), media: new Map(), preSnapshots: 0 };
}

let activeDev = null;
function ensureStore(dbName, storeName) {
  let dbMap = activeDev.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); activeDev.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
}

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!activeDev.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const dev = activeDev;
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
        const getMap = () => {
          let dbMap = dev.dbs.get(this.name);
          if (!dbMap) { dbMap = new Map(); dev.dbs.set(this.name, dbMap); }
          let st = dbMap.get(storeName);
          if (!st) { st = new Map(); dbMap.set(storeName, st); }
          return st;
        };
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: v => tx._schedule(() => { getMap().set(v.id, clone(v)); return v.id; }),
          delete: k => tx._schedule(() => { getMap().delete(k); }),
          clear: () => { throw new Error('FORBIDDEN: sync must never call IDB clear()'); },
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
  getItem: k => (activeDev.ls.has(k) ? activeDev.ls.get(k) : null),
  setItem: (k, v) => { activeDev.ls.set(k, String(v)); },
  removeItem: k => { activeDev.ls.delete(k); },
  clear: () => { activeDev.ls.clear(); },
  key: i => Array.from(activeDev.ls.keys())[i] ?? null,
  get length() { return activeDev.ls.size; },
};

const cloud = {
  files: new Map(),
  packs: new Map(),
  jsonPacks: new Map(),
  etagSeq: 1,
  vocabGetCount: 0,
  putLog: [],
  onPutGz: null,
  reset() {
    this.files.clear(); this.packs.clear(); this.jsonPacks.clear();
    this.etagSeq = 1; this.vocabGetCount = 0; this.putLog = []; this.onPutGz = null;
  },
  put(relPath, content) {
    const etag = `"etag-${this.etagSeq++}"`;
    this.files.set(relPath, { content, etag, size: Buffer.byteLength(content) });
    return etag;
  },
};

globalThis.__SYNC_BRIDGE__ = {
  syncWebdavSupported: () => true,
  syncWebdavTest: async () => ({ ok: true, remoteRoot: 'https://dav.example/LinguaClipSync/', existingDevices: 0 }),
  syncWebdavList: async (_cfg, subpath) => {
    const prefix = `${subpath}/`, out = [];
    for (const [k, v] of cloud.files) {
      if (!k.startsWith(prefix)) continue;
      const name = k.slice(prefix.length);
      if (!name.includes('/')) out.push({ name, etag: v.etag, size: v.size });
    }
    return out;
  },
  syncWebdavGetGz: async (_cfg, relPath) => {
    if (relPath.startsWith('vocab/')) cloud.vocabGetCount++;
    const e = cloud.files.get(relPath);
    if (!e) throw new Error('sync:notfound');
    return e.content;
  },
  syncWebdavPutGz: async (_cfg, relPath, content) => {
    cloud.putLog.push(relPath);
    if (cloud.onPutGz) await cloud.onPutGz(relPath, content);
    return cloud.put(relPath, content);
  },
  syncWebdavDelete: async (_cfg, relPath) => { cloud.files.delete(relPath); },
  syncUploadAudio: async () => { throw new Error('unused'); },
  syncDownloadAudio: async () => { throw new Error('unused'); },
  syncUploadClipPack: async () => [],
  syncDownloadClipPack: async () => [],
  syncWriteMergePack: async (dest, snapshotJson, subs, clipFiles, vocab) => {
    const path = dest || `${activeDev.ownDir}/tmp/pack-${Date.now()}.zip`;
    cloud.packs.set(path, { snapshotJson, subs, clipNames: clipFiles, vocab });
    return path;
  },
  syncWriteMergeJson: async (dest, content) => {
    const path = dest || `${activeDev.ownDir}/tmp/pack-${Date.now()}.json`;
    cloud.jsonPacks.set(path, content);
    return path;
  },
  syncReadMergePack: async path => {
    const p = cloud.packs.get(path);
    if (!p) throw new Error('sync:io:not found');
    return { snapshotJson: p.snapshotJson, subs: p.subs, clipNames: p.clipNames, ...(p.vocab ? { vocab: p.vocab } : {}) };
  },
  syncUnpackMergePack: async () => [],
  syncRekeyFiles: async () => ({ moved: 0, mediaPaths: [] }),
  syncClipNetworkOk: async () => true,
  readCacheText: async () => null,
  writeCacheText: async () => {},
  pickSyncPackDest: async name => `${activeDev.ownDir}/${name}`,
  shareSyncPackFile: async () => {},
};

const out = join(tmpdir(), `vocab-sync-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/vocabSync';
      export * from './utils/vocabBrain';
      export * from './utils/syncMerge';
      export * from './utils/syncApply';
      export * from './utils/syncEngine';
      export { ensureRemoteVocabBases } from './utils/vocabRemote';
      export * from './utils/syncConfig';
      export * from './utils/syncClock';
      export { readAll } from './utils/review';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'mock-desktop-vocab-sync',
    setup(b) {
      b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'virtual-desktop', namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
        contents: `
          const B = () => globalThis.__SYNC_BRIDGE__;
          export const syncWebdavSupported = () => B().syncWebdavSupported();
          export const syncWebdavTest = (...a) => B().syncWebdavTest(...a);
          export const syncWebdavList = (...a) => B().syncWebdavList(...a);
          export const syncWebdavGetGz = (...a) => B().syncWebdavGetGz(...a);
          export const syncWebdavPutGz = (...a) => B().syncWebdavPutGz(...a);
          export const syncWebdavDelete = (...a) => B().syncWebdavDelete(...a);
          export const syncUploadAudio = (...a) => B().syncUploadAudio(...a);
          export const syncDownloadAudio = (...a) => B().syncDownloadAudio(...a);
          export const syncUploadClipPack = (...a) => B().syncUploadClipPack(...a);
          export const syncDownloadClipPack = (...a) => B().syncDownloadClipPack(...a);
          export const syncWriteMergePack = (...a) => B().syncWriteMergePack(...a);
          export const syncWriteMergeJson = (...a) => B().syncWriteMergeJson(...a);
          export const syncReadMergePack = (...a) => B().syncReadMergePack(...a);
          export const syncUnpackMergePack = (...a) => B().syncUnpackMergePack(...a);
          export const syncRekeyFiles = (...a) => B().syncRekeyFiles(...a);
          export const syncClipNetworkOk = (...a) => B().syncClipNetworkOk(...a);
          export const readCacheText = (...a) => B().readCacheText(...a);
          export const writeCacheText = (...a) => B().writeCacheText(...a);
          export const pickSyncPackDest = (...a) => B().pickSyncPackDest(...a);
          export const shareSyncPackFile = (...a) => B().shareSyncPackFile(...a);
          export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
          export const installJaDict = async () => {}; export const removeJaDict = async () => {};
          export const readBinaryFile = async () => new Uint8Array(); export const onJaDictProgress = async () => () => {};
        `,
        loader: 'js',
      }));
    },
  }],
});
const S = await import(out);

const CFG = {
  enabled: true, preset: 'custom', url: 'https://dav.example/dav/', username: 'u', password: 'p',
  rootDir: 'LinguaClip', syncClips: false, wifiOnlyClips: false,
};

function useDev(dev) {
  activeDev = dev;
  S.resetVocabCache();
}

function setupDev(dev, uuid) {
  useDev(dev);
  dev.ls.set(S.SYNC_DEVICE_KEY, uuid);
  S.saveSyncConfig(CFG);
  S.saveSyncState({ ...S.createFreshSyncState(S.webDavTargetKey(CFG)), initialized: true, dirty: true });
}

const syncDev = async (dev, now) => {
  useDev(dev);
  return S.runWebDavSync({
    platform: dev.platform, ownDir: dev.ownDir, manual: true, confirmSafety: true,
    savePreSnapshot: async () => { dev.preSnapshots++; }, now: () => now,
  });
};

const makeSnap = (devId, over = {}) => ({
  v: S.SYNC_FORMAT, devId, platform: 'mac', ownDir: '/a', exportedAt: 10_000, lastMergedAt: 10_000,
  videos: [], cards: [], cardMeta: {}, tombstones: { videos: {}, cards: {} },
  daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
  ...over,
});

// =========================================================================
// 1. Dual-Dimension CRDT Independence & 100-Round 3-Device Random Convergence
// =========================================================================
{
  const a = [3, 200, 'devA', 0, 0, ''];
  const b = [1, 100, 'devB', 1, 150, 'devB'];
  assert.deepEqual(S.mergeVocabEntry(a, b), [3, 200, 'devA', 1, 150, 'devB']);
  assert.deepEqual(S.mergeVocabEntry(b, a), [3, 200, 'devA', 1, 150, 'devB']);

  // 100-round 3-device random-order merge convergence
  let seed = 42;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const devs = ['dev-a', 'dev-b', 'dev-c'];
  const words = Array.from({ length: 40 }, (_, i) => `w${i}`);
  const basesByHash = {};
  const snaps = devs.map(id => makeSnap(id, { vocabDelta: { en: {}, ja: {} } }));

  for (let round = 1; round <= 100; round++) {
    const actor = Math.floor(rand() * 3);
    const lang = rand() < 0.7 ? 'en' : 'ja';
    const w = words[Math.floor(rand() * words.length)];
    const ts = round * 100 + actor;
    snaps[actor].vocabDelta ??= {};
    snaps[actor].vocabDelta[lang] ??= {};
    const baseEntry = snaps[actor].vocabBase?.[lang] ? basesByHash[snaps[actor].vocabBase[lang]]?.[w] : undefined;
    const prev = S.mergeVocabEntry(baseEntry, snaps[actor].vocabDelta[lang][w]) ?? [0, 0, '', 0, 0, ''];
    if (rand() < 0.5) {
      snaps[actor].vocabDelta[lang][w] = [Math.floor(rand() * 4) + 1, ts, devs[actor], prev[3], prev[4], prev[5]];
    } else {
      snaps[actor].vocabDelta[lang][w] = [prev[0], prev[1], prev[2], rand() < 0.5 ? 1 : 2, ts, devs[actor]];
    }
    // Periodically simulate compaction on one device into a base hash
    if (round % 25 === 0) {
      const curBase = snaps[actor].vocabBase?.[lang] ? basesByHash[snaps[actor].vocabBase[lang]] : undefined;
      const eff = S.mergeVocabMaps(curBase, snaps[actor].vocabDelta[lang]);
      const { hash } = S.vocabBaseHash(eff);
      basesByHash[hash] = eff;
      snaps[actor].vocabBase = { ...(snaps[actor].vocabBase ?? {}), [lang]: hash };
      snaps[actor].vocabDelta[lang] = {};
    }
    // Sync a random pair
    const i = Math.floor(rand() * 3), j = (i + 1 + Math.floor(rand() * 2)) % 3;
    const res = S.mergeSnapshots(snaps[i], [snaps[j]], {
      localPlatform: 'mac', localOwnDir: '/a', now: round * 1000, initialized: true, lastSyncAt: 0,
      vocabEntriesByHash: basesByHash,
    });
    snaps[i] = res.snapshot;
  }
  // Final full sync across all 3 devices -> all effective maps MUST match bit-for-bit
  const finalEff = snaps.map((s, idx) => {
    const others = snaps.filter((_, k) => k !== idx);
    const r = S.mergeSnapshots(s, others, {
      localPlatform: 'mac', localOwnDir: '/a', now: 999_999, initialized: true, lastSyncAt: 0,
      vocabEntriesByHash: basesByHash,
    }).snapshot;
    const eff = {};
    for (const lang of ['en', 'ja']) {
      eff[lang] = S.mergeVocabMaps(r.vocabBase?.[lang] ? basesByHash[r.vocabBase[lang]] : undefined, r.vocabDelta?.[lang]);
    }
    return eff;
  });
  assert.deepEqual(finalEff[0], finalEff[1], '3-device convergence A === B');
  assert.deepEqual(finalEff[1], finalEff[2], '3-device convergence B === C');
}

// =========================================================================
// 2. Crash-Recoverable >= 500 Compaction + Concurrent Lookup + Crash Tests
// =========================================================================
{
  cloud.reset();
  const devA = makeDeviceEnv('MacA', 'mac', '/MacA');
  const devB = makeDeviceEnv('PhoneB', 'android', '/PhoneB');
  setupDev(devA, '11111111-1111-4111-8111-111111111111');
  setupDev(devB, '22222222-2222-4222-8222-222222222222');

  // Seed 510 delta words on devA
  useDev(devA);
  const bigDelta = {};
  for (let i = 0; i < 510; i++) bigDelta[`word${i}`] = [3, 1000 + i, '11111111-1111-4111-8111-111111111111', 0, 0, ''];
  ensureStore('linguaclip_review', 'meta').set('vocab_delta:en', { id: 'vocab_delta:en', entries: bigDelta });
  ensureStore('linguaclip_review', 'meta').set('vocab_migrated', { id: 'vocab_migrated', v: 1 });
  S.resetVocabCache();

  // Crash test 1: PUT vocab/<hash>.json.gz fails -> local vocab_base & vocab_delta untouched!
  cloud.onPutGz = async rel => { if (rel.startsWith('vocab/')) throw new Error('sync:network:dropped'); };
  let r = await syncDev(devA, 50_000);
  assert.equal(r.status, 'error');
  assert.equal(ensureStore('linguaclip_review', 'meta').get('vocab_base:en'), undefined, 'vocab_base untouched after vocab PUT failure');
  assert.equal(Object.keys(ensureStore('linguaclip_review', 'meta').get('vocab_delta:en').entries).length, 510, 'all 510 delta entries preserved');

  // Crash test 2: PUT vocab succeeds, PUT devices/<own> fails -> vocab_delta STILL NOT PRUNED!
  cloud.onPutGz = async rel => { if (rel.startsWith('devices/')) throw new Error('sync:network:dropped'); };
  r = await syncDev(devA, 60_000);
  assert.equal(r.status, 'error');
  const crashedHash = ensureStore('linguaclip_review', 'meta').get('vocab_base:en')?.hash;
  assert.ok(crashedHash, 'vocab_base written after vocab PUT succeeded');
  assert.equal(Object.keys(ensureStore('linguaclip_review', 'meta').get('vocab_delta:en').entries).length, 510, 'delta NOT pruned before L1a publish');

  // REAL post-crash recovery WITHOUT manually deleting vocab_base:en!
  cloud.onPutGz = null;
  r = await syncDev(devA, 65_000);
  assert.equal(r.status, 'ok', 'real post-crash retry succeeds cleanly');
  const recoveredSnap = JSON.parse(cloud.files.get('devices/11111111-1111-4111-8111-111111111111.json.gz').content);
  assert.equal(recoveredSnap.vocabBase?.en, crashedHash, 'recovered L1a carries crashedHash');
  assert.equal(Object.keys(recoveredSnap.vocabDelta?.en ?? {}).length, 0, 'recovered L1a has zero redundant delta bloat');
  useDev(devA);
  assert.equal(ensureStore('linguaclip_review', 'meta').get('vocab_delta:en'), undefined, 'redundant delta pruned after recovery');
  assert.equal((await S.getVocabEntry('en', 'word509'))?.[0], 3, 'all 510 words intact after real crash recovery');

  // Fresh compaction round WITH a concurrent lookup during PUT vocab!
  const nextBatch = {};
  for (let i = 0; i < 505; i++) nextBatch[`batchtwo${i}`] = [3, 66_000 + i, '11111111-1111-4111-8111-111111111111', 0, 0, ''];
  ensureStore('linguaclip_review', 'meta').set('vocab_delta:en', { id: 'vocab_delta:en', entries: nextBatch });
  S.resetVocabCache();
  cloud.putLog = [];
  let concurrentInjected = false;
  cloud.onPutGz = async rel => {
    if (rel.startsWith('vocab/') && !concurrentInjected) {
      concurrentInjected = true;
      await S.recordVocabLookup('en', 'concurrentword', 90_000);
    }
  };
  r = await syncDev(devA, 70_000);
  assert.equal(r.status, 'ok');
  cloud.onPutGz = null;

  // Verify PUT ordering: vocab/<hash>.json.gz BEFORE devices/<devA>.json.gz!
  const vocabPutIdx = cloud.putLog.findIndex(p => p.startsWith('vocab/'));
  const devPutIdx = cloud.putLog.findIndex(p => p.startsWith('devices/'));
  assert.ok(vocabPutIdx >= 0 && devPutIdx > vocabPutIdx, `PUT vocab (${vocabPutIdx}) must precede PUT device (${devPutIdx})`);

  // Verify published L1a snapshot is compact and carries vocabBase.en = newHash
  const publishedA = JSON.parse(cloud.files.get('devices/11111111-1111-4111-8111-111111111111.json.gz').content);
  const hashA = publishedA.vocabBase?.en;
  assert.match(hashA, /^[0-9a-f]{64}$/);
  assert.equal(S.sha256Hex(cloud.files.get(`vocab/${hashA}.json.gz`).content), hashA, 'uploaded vocab base matches SHA-256');
  assert.ok(Object.keys(publishedA.vocabDelta?.en ?? {}).length <= 2, 'L1a vocabDelta is compact after compaction');

  // Verify concurrent lookup survived compaction untouched!
  useDev(devA);
  assert.equal((await S.getVocabEntry('en', 'concurrentword'))?.[0], 1, 'concurrent lookup during compaction survives untouched');
  assert.equal((await S.getVocabEntry('en', 'word509'))?.[0], 3, 'compacted base words remain readable');
  assert.equal(Object.keys(ensureStore('linguaclip_review', 'meta').get('vocab_delta:en')?.entries ?? {}).length, 1, 'only concurrentword remains in delta');

  // 3. Peer Cache Zero Redundant GETs + M2 Adopting Peer Base Prunes Redundant Local Delta
  useDev(devB);
  // Seed older overlapping delta on devB: adopting hashA MUST prune redundant word0 from devB's vocab_delta!
  ensureStore('linguaclip_review', 'meta').set('vocab_delta:en', {
    id: 'vocab_delta:en',
    entries: { word0: [1, 500, '22222222-2222-4222-8222-222222222222', 0, 0, ''] },
  });
  S.resetVocabCache();
  cloud.vocabGetCount = 0;
  r = await syncDev(devB, 80_000);
  assert.equal(r.status, 'ok');
  assert.equal(cloud.vocabGetCount, 1, 'devB downloads vocab/<hashA> exactly ONCE on first sync');
  useDev(devB);
  assert.equal((await S.getVocabEntry('en', 'word0'))?.[0], 3);
  assert.equal((await S.getVocabEntry('en', 'word509'))?.[0], 3);
  assert.equal((await S.getVocabEntry('en', 'concurrentword'))?.[0], 1);
  const devBDeltaAfterAdopt = ensureStore('linguaclip_review', 'meta').get('vocab_delta:en')?.entries ?? {};
  assert.equal('word0' in devBDeltaAfterAdopt, false, 'adopting peer base prunes dominated local delta entries');
  assert.equal(Object.keys(devBDeltaAfterAdopt).length, 1, 'only non-base concurrentword stays in devB delta');

  // devA adds 2 new delta words (still referencing hashA), devB syncs twice -> ZERO extra vocab GETs!
  useDev(devA);
  await S.recordVocabLookup('en', 'fresh1', 85_000);
  await S.recordVocabLookup('en', 'fresh2', 86_000);
  await syncDev(devA, 87_000);
  cloud.vocabGetCount = 0;
  await syncDev(devB, 88_000);
  await syncDev(devB, 89_000);
  assert.equal(cloud.vocabGetCount, 0, 'vocab_peer_cache prevents ANY redundant GET vocab/*');
  useDev(devB);
  assert.equal((await S.getVocabEntry('en', 'fresh2'))?.[0], 1);

  // 4. Dual-Device Simultaneous Compaction + 180d Active-Peer GC Guard
  useDev(devB);
  const deltaB = {};
  for (let i = 0; i < 504; i++) deltaB[`onlyb${i}`] = [3, 92_000 + i, '22222222-2222-4222-8222-222222222222', 0, 0, ''];
  ensureStore('linguaclip_review', 'meta').set('vocab_delta:en', { id: 'vocab_delta:en', entries: deltaB });
  S.resetVocabCache();
  await S.recordVocabKnown('en', 'onlyb504', 93_000);
  await syncDev(devB, 94_000);
  const hashB = JSON.parse(cloud.files.get('devices/22222222-2222-4222-8222-222222222222.json.gz').content).vocabBase.en;
  assert.notEqual(hashB, hashA);

  useDev(devA);
  const moreDelta = {};
  for (let i = 0; i < 504; i++) moreDelta[`extraa${i}`] = [3, 95_000 + i, '11111111-1111-4111-8111-111111111111', 0, 0, ''];
  ensureStore('linguaclip_review', 'meta').set('vocab_delta:en', { id: 'vocab_delta:en', entries: moreDelta });
  S.resetVocabCache();
  await S.recordVocabKnown('en', 'extraa504', 96_000);
  await syncDev(devA, 100_000);
  const hashA2 = JSON.parse(cloud.files.get('devices/11111111-1111-4111-8111-111111111111.json.gz').content).vocabBase.en;
  assert.notEqual(hashA2, hashB);
  assert.ok(cloud.files.has(`vocab/${hashB}.json.gz`), 'GC MUST NOT delete hashB while active peer devB references it');
  useDev(devA);
  assert.equal((await S.getVocabEntry('en', 'onlyb504'))?.[0], 3, 'devA converged devB simultaneous compaction');
  assert.equal((await S.getVocabEntry('en', 'extraa504'))?.[0], 3);
  await syncDev(devB, 101_000);
  useDev(devB);
  assert.equal((await S.getVocabEntry('en', 'extraa504'))?.[0], 3, 'devB converged devA simultaneous compaction');
  assert.equal(cloud.files.has(`vocab/${hashB}.json.gz`), false, 'devB GCd its own superseded hashB after converging onto hashA2');
  assert.equal(cloud.files.has(`vocab/${hashA2}.json.gz`), true, 'shared converged hashA2 stays on WebDAV');

  // 200 days later (> 180d active peer window): devA compacts hashA2 -> hashA3 -> devA safely GCs its own superseded hashA2!
  const DAY = 86_400_000;
  useDev(devA);
  const moreDelta2 = {};
  for (let i = 0; i < 505; i++) moreDelta2[`extrab${i}`] = [3, 100_000 + 200 * DAY + i, '11111111-1111-4111-8111-111111111111', 0, 0, ''];
  ensureStore('linguaclip_review', 'meta').set('vocab_delta:en', { id: 'vocab_delta:en', entries: moreDelta2 });
  S.resetVocabCache();
  await syncDev(devA, 100_000 + 200 * DAY);
  assert.equal(cloud.files.has(`vocab/${hashA2}.json.gz`), false, 'GC deletes devA own superseded hashA2 once peer devB is > 180d stale');
}

// =========================================================================
// 5. Tampered SHA-256 Rejection + Offline JSON & ZIP Packs + 0.11.0 Compat
// =========================================================================
{
  cloud.reset();
  const devA = makeDeviceEnv('MacA', 'mac', '/MacA');
  const devB = makeDeviceEnv('PwaB', 'pwa', '/PwaB');
  const devC = makeDeviceEnv('AndroidC', 'android', '/AndroidC');
  setupDev(devA, '33333333-3333-4333-8333-333333333333');
  setupDev(devB, '44444444-4444-4444-8444-444444444444');
  setupDev(devC, '55555555-5555-4555-8555-555555555555');

  // Give devA a compacted vocab_base + delta
  useDev(devA);
  const baseEntries = { apple: [3, 100, '33333333-3333-4333-8333-333333333333', 2, 100, '33333333-3333-4333-8333-333333333333'] };
  const { json: baseJson, hash: baseHash } = S.vocabBaseHash(baseEntries);
  ensureStore('linguaclip_review', 'meta').set('vocab_base:en', { id: 'vocab_base:en', hash: baseHash, entries: baseEntries });
  ensureStore('linguaclip_review', 'meta').set('vocab_migrated', { id: 'vocab_migrated', v: 1 });
  await S.recordVocabListenMissed('en', ['apple'], 200);

  // Export PWA JSON pack & import on devB
  const jsonExport = await S.exportOfflineSyncPack({ platform: 'mac', ownDir: '/MacA', format: 'json', dest: '/MacA/sync.json' });
  assert.ok(jsonExport?.json);
  const parsedJsonPack = JSON.parse(jsonExport.json);
  assert.equal(parsedJsonPack.vocab?.[baseHash], baseJson, 'JSON pack carries vocab[hash]');

  // Tamper 1 char in JSON pack vocab -> MUST reject with sync:corrupt:vocab_sha256!
  const tamperedJson = JSON.stringify({ ...parsedJsonPack, vocab: { [baseHash]: baseJson.replace('apple', 'appla') } });
  useDev(devB);
  await assert.rejects(
    () => S.previewOfflineSyncPack({ kind: 'json', text: tamperedJson }, { platform: 'pwa', ownDir: '/PwaB', savePreSnapshot: async () => {} }),
    /sync:corrupt:vocab_sha256/,
  );

  // Valid JSON pack applies losslessly on devB
  const previewB = await S.previewOfflineSyncPack({ kind: 'json', text: jsonExport.json }, { platform: 'pwa', ownDir: '/PwaB', savePreSnapshot: async () => {} });
  await previewB.apply();
  const appleB = await S.getVocabEntry('en', 'apple');
  assert.equal(appleB?.[0], 3);
  assert.equal(appleB?.[3], 1, 'delta listen-miss preserved over base');

  // Export Native ZIP pack from devA & verify tampered ZIP rejected + valid ZIP applies on devC
  useDev(devA);
  const zipExport = await S.exportOfflineSyncPack({ platform: 'mac', ownDir: '/MacA', format: 'zip', dest: '/MacA/sync.zip' });
  assert.equal(zipExport?.path, '/MacA/sync.zip');
  const origPack = cloud.packs.get('/MacA/sync.zip');
  cloud.packs.set('/MacA/tampered.zip', { ...origPack, vocab: [[baseHash, baseJson.replace('apple', 'appla')]] });
  useDev(devC);
  await assert.rejects(
    () => S.previewOfflineSyncPack({ kind: 'zip', path: '/MacA/tampered.zip' }, { platform: 'android', ownDir: '/AndroidC', savePreSnapshot: async () => {} }),
    /sync:corrupt:vocab_sha256/,
  );
  const previewC = await S.previewOfflineSyncPack({ kind: 'zip', path: '/MacA/sync.zip' }, { platform: 'android', ownDir: '/AndroidC', savePreSnapshot: async () => {} });
  await previewC.apply();
  assert.equal((await S.getVocabEntry('en', 'apple'))?.[3], 1);

  // Tampered WebDAV vocab/<hash>.json.gz is rejected silently (never poisons local vocab)
  cloud.files.set(`vocab/${baseHash}.json.gz`, { content: baseJson.replace('apple', 'appla'), etag: '"t"', size: 10 });
  const dlBad = await S.downloadNeededVocabBases(
    CFG, { getGz: globalThis.__SYNC_BRIDGE__.syncWebdavGetGz }, [baseHash], {}, () => false,
  );
  assert.deepEqual(dlBad, {}, 'tampered WebDAV vocab base rejected by SHA-256');

  // 0.11.0 legacy peer snapshot (no vocabBase / no vocabDelta): merges cleanly without dropping local vocab!
  const legacyPeer = makeSnap('99999999-9999-4999-8999-999999999999');
  assert.equal('vocabBase' in legacyPeer, false);
  const mergedWithLegacy = S.mergeSnapshots(
    makeSnap('33333333-3333-4333-8333-333333333333', { vocabBase: { en: baseHash }, vocabDelta: { en: { zebra: [2, 300, '333', 0, 0, ''] } } }),
    [legacyPeer],
    { localPlatform: 'mac', localOwnDir: '/MacA', now: 1000, initialized: true, lastSyncAt: 0, vocabEntriesByHash: { [baseHash]: baseEntries } },
  );
  assert.equal(mergedWithLegacy.snapshot.v, 1, 'SYNC_FORMAT stays 1');
  assert.equal(mergedWithLegacy.snapshot.vocabBase?.en, baseHash);
  assert.equal(mergedWithLegacy.snapshot.vocabDelta?.en?.zebra?.[0], 2);

  // =========================================================================
  // 6. C1 [P0]: Concurrent Dual-Device Compaction Replay + Self-Heal Re-upload
  // =========================================================================
  {
    cloud.reset();
    const transport = {
      getGz: globalThis.__SYNC_BRIDGE__.syncWebdavGetGz,
      putGz: globalThis.__SYNC_BRIDGE__.syncWebdavPutGz,
      list: globalThis.__SYNC_BRIDGE__.syncWebdavList,
      del: globalThis.__SYNC_BRIDGE__.syncWebdavDelete,
    };
    // 6a. Real gcUnusedRemoteVocab concurrent replay: A & B both upload fresh bases before publishing L1a
    const baseA = S.vocabBaseHash({ alpha: [3, 100, 'devA', 0, 0, ''] });
    const baseB = S.vocabBaseHash({ beta: [3, 100, 'devB', 0, 0, ''] });
    await transport.putGz(CFG, `vocab/${baseA.hash}.json.gz`, baseA.json);
    await transport.putGz(CFG, `vocab/${baseB.hash}.json.gz`, baseB.json);
    // A had no previous base (first compaction): candidateHashes = []
    await S.gcUnusedRemoteVocab(CFG, transport, new Set([baseA.hash]), [], () => false);
    assert.equal(cloud.files.has(`vocab/${baseA.hash}.json.gz`), true, 'C1a: A base exists after A GC');
    assert.equal(cloud.files.has(`vocab/${baseB.hash}.json.gz`), true, 'C1a: B base MUST survive A GC');

    // 6b. Full syncEngine concurrent compaction replay (first sync backfill >=500 on both A & B)
    cloud.reset();
    const concA = makeDeviceEnv('ConcA', 'mac', '/ConcA');
    const concB = makeDeviceEnv('ConcB', 'android', '/ConcB');
    setupDev(concA, '66666666-6666-4666-8666-666666666666');
    setupDev(concB, '77777777-7777-4777-8777-777777777777');
    useDev(concA);
    const dA = {};
    for (let i = 0; i < 505; i++) dA[`conca${i}`] = [3, 1000 + i, '66666666-6666-4666-8666-666666666666', 0, 0, ''];
    ensureStore('linguaclip_review', 'meta').set('vocab_delta:en', { id: 'vocab_delta:en', entries: dA });
    ensureStore('linguaclip_review', 'meta').set('vocab_migrated', { id: 'vocab_migrated', v: 1 });
    S.resetVocabCache();

    // Simulate B uploading vocab/<hashB> right while A is compacting (before B publishes devices/B)
    const dB = {};
    for (let i = 0; i < 505; i++) dB[`concb${i}`] = [3, 2000 + i, '77777777-7777-4777-8777-777777777777', 0, 0, ''];
    const compB = S.vocabBaseHash(dB);
    let injectedB = false;
    cloud.onPutGz = async rel => {
      if (rel.startsWith('vocab/') && !injectedB) {
        injectedB = true;
        cloud.put(`vocab/${compB.hash}.json.gz`, compB.json);
      }
    };
    const rConcA = await syncDev(concA, 50_000);
    cloud.onPutGz = null;
    assert.equal(rConcA.status, 'ok');
    const concHashA = JSON.parse(cloud.files.get('devices/66666666-6666-4666-8666-666666666666.json.gz').content).vocabBase.en;
    assert.equal(cloud.files.has(`vocab/${concHashA}.json.gz`), true, 'C1a e2e: A base exists');
    assert.equal(cloud.files.has(`vocab/${compB.hash}.json.gz`), true, 'C1a e2e: B concurrent base survived A GC');

    // 6c. C1b Self-heal: externally delete A's remote vocab base -> A's next non-manual (unchanged) sync re-uploads it!
    cloud.files.delete(`vocab/${concHashA}.json.gz`);
    assert.equal(cloud.files.has(`vocab/${concHashA}.json.gz`), false);
    useDev(concA);
    assert.equal(S.getSyncState().dirty, false, 'A is clean (would take unchanged fast-path)');
    const rHealBg = await S.runWebDavSync({
      platform: concA.platform, ownDir: concA.ownDir, manual: false,
      savePreSnapshot: async () => {}, now: () => 55_000,
    });
    assert.equal(rHealBg.status, 'ok');
    assert.equal(cloud.files.has(`vocab/${concHashA}.json.gz`), true, 'C1b: unchanged sync self-heals missing remote vocab base');

    // Delete again and test manual sync path (even with needPush=false)
    cloud.files.delete(`vocab/${concHashA}.json.gz`);
    const rHealMan = await syncDev(concA, 56_000);
    assert.equal(rHealMan.status, 'ok');
    assert.equal(cloud.files.has(`vocab/${concHashA}.json.gz`), true, 'C1b: full sync self-heals missing remote vocab base');
  }

  // =========================================================================
  // 7. C2 [P1]: Missing / Corrupt Vocab Base Must NOT Confirm Peer ETag
  // =========================================================================
  {
    cloud.reset();
    const devLocal = makeDeviceEnv('EtagA', 'mac', '/EtagA');
    const peerDevId = '88888888-8888-4888-8888-888888888888';
    const peerFile = `${peerDevId}.json.gz`;
    setupDev(devLocal, '99999999-9999-4999-8999-999999999999');

    const peerBaseEntries = { serendipity: [3, 5000, peerDevId, 2, 5000, peerDevId] };
    const peerBase = S.vocabBaseHash(peerBaseEntries);
    const peerSnap = makeSnap(peerDevId, { exportedAt: 100_000, lastMergedAt: 100_000, vocabBase: { en: peerBase.hash } });
    // Publish peer snapshot WITHOUT uploading vocab/<hash>.json.gz (404)
    cloud.put(`devices/${peerFile}`, JSON.stringify(peerSnap));

    const r1 = await syncDev(devLocal, 100_000);
    assert.equal(r1.status, 'ok');
    useDev(devLocal);
    assert.equal(S.getSyncState().peerEtags[peerFile], undefined, 'C2: ETag MUST NOT be confirmed when peer vocab base 404s');
    assert.equal(await S.getVocabEntry('en', 'serendipity'), null);

    // Also test SHA-256 mismatch (corrupt vocab base) -> still MUST NOT confirm ETag
    cloud.put(`vocab/${peerBase.hash}.json.gz`, peerBase.json.replace('serendipity', 'serendipitz'));
    const rBad = await S.runWebDavSync({
      platform: devLocal.platform, ownDir: devLocal.ownDir, manual: false,
      savePreSnapshot: async () => {}, now: () => 101_000,
    });
    assert.equal(rBad.status, 'ok');
    assert.equal(S.getSyncState().peerEtags[peerFile], undefined, 'C2: ETag MUST NOT be confirmed on corrupt vocab base');

    // Now upload valid vocab/<hash>.json.gz WITHOUT changing peer snapshot or its ETag!
    cloud.put(`vocab/${peerBase.hash}.json.gz`, peerBase.json);
    const rRetry = await S.runWebDavSync({
      platform: devLocal.platform, ownDir: devLocal.ownDir, manual: false,
      savePreSnapshot: async () => {}, now: () => 102_000,
    });
    assert.equal(rRetry.status, 'ok');
    assert.equal((await S.getVocabEntry('en', 'serendipity'))?.[0], 3, 'C2: non-manual retry recovers peer vocab base');
    assert.ok(S.getSyncState().peerEtags[peerFile], 'C2: ETag confirmed once vocab base succeeds');
  }

  // =========================================================================
  // 8. C3 [P2]: Offline Pack Missing Referenced Vocab Base Must Reject (Legacy Still Imports)
  // =========================================================================
  {
    const refEntries = { resilience: [3, 100, 'dev1', 0, 0, ''] };
    const refBase = S.vocabBaseHash(refEntries);
    const snapWithRef = makeSnap('dev-pack-1', { vocabBase: { en: refBase.hash } });

    useDev(devB);
    // JSON pack missing vocab field altogether -> MUST reject!
    await assert.rejects(
      () => S.previewOfflineSyncPack(
        { kind: 'json', text: JSON.stringify({ format: 'linguaclip-sync-pack', v: 1, snapshot: snapWithRef, subs: {} }) },
        { platform: 'pwa', ownDir: '/PwaB', savePreSnapshot: async () => {} },
      ),
      /sync:corrupt:vocab_sha256/,
      'C3: JSON pack missing referenced vocabBase must reject',
    );
    // JSON pack with vocab object missing that hash -> MUST reject!
    await assert.rejects(
      () => S.previewOfflineSyncPack(
        { kind: 'json', text: JSON.stringify({ format: 'linguaclip-sync-pack', v: 1, snapshot: snapWithRef, subs: {}, vocab: {} }) },
        { platform: 'pwa', ownDir: '/PwaB', savePreSnapshot: async () => {} },
      ),
      /sync:corrupt:vocab_sha256/,
      'C3: JSON pack with empty vocab map must reject',
    );
    // ZIP pack missing referenced vocab entry -> MUST reject!
    cloud.packs.set('/MacA/missing-vocab.zip', { snapshotJson: JSON.stringify(snapWithRef), subs: [], clipNames: [], vocab: [] });
    await assert.rejects(
      () => S.previewOfflineSyncPack(
        { kind: 'zip', path: '/MacA/missing-vocab.zip' },
        { platform: 'android', ownDir: '/AndroidC', savePreSnapshot: async () => {} },
      ),
      /sync:corrupt:vocab_sha256/,
      'C3: ZIP pack missing referenced vocabBase must reject',
    );
    // Legacy pack without vocabBase -> MUST still preview & import cleanly!
    const legacySnap = makeSnap('dev-legacy-pack');
    const prevLeg = await S.previewOfflineSyncPack(
      { kind: 'json', text: JSON.stringify({ format: 'linguaclip-sync-pack', v: 1, snapshot: legacySnap, subs: {} }) },
      { platform: 'pwa', ownDir: '/PwaB', savePreSnapshot: async () => {} },
    );
    assert.equal(prevLeg.peerVideos, 0, 'C3: legacy pack without vocabBase still previews cleanly');
  }

  // =========================================================================
  // 9. C4 [P2]: >180d Stale Offline Peer Must NOT Trigger GETs or Block Compaction
  // =========================================================================
  {
    cloud.reset();
    const DAY = 86_400_000;
    const nowLate = 200 * DAY;
    const stalePeerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const staleHash = 'd'.repeat(64);
    // Stale peer last seen 200 days ago, referencing a missing/deleted vocab base
    const staleSnap = makeSnap(stalePeerId, { exportedAt: 1000, lastMergedAt: 1000, vocabBase: { en: staleHash } });
    cloud.put(`devices/${stalePeerId}.json.gz`, JSON.stringify(staleSnap));

    const devLive = makeDeviceEnv('LiveA', 'mac', '/LiveA');
    setupDev(devLive, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    useDev(devLive);
    const bigD = {};
    for (let i = 0; i < 505; i++) bigD[`freshword${i}`] = [3, nowLate - 1000 + i, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 0, 0, ''];
    ensureStore('linguaclip_review', 'meta').set('vocab_delta:en', { id: 'vocab_delta:en', entries: bigD });
    ensureStore('linguaclip_review', 'meta').set('vocab_migrated', { id: 'vocab_migrated', v: 1 });
    S.resetVocabCache();

    cloud.vocabGetCount = 0;
    const rC4 = await syncDev(devLive, nowLate);
    assert.equal(rC4.status, 'ok');
    assert.equal(cloud.vocabGetCount, 0, 'C4: stale >180d peer must NOT trigger vocab GETs');
    const pubLive = JSON.parse(cloud.files.get('devices/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.json.gz').content);
    assert.match(pubLive.vocabBase?.en ?? '', /^[0-9a-f]{64}$/, 'C4: compaction MUST succeed despite >180d stale peer missing base');
    assert.equal(Object.keys(pubLive.vocabDelta?.en ?? {}).length, 0, 'C4: delta compacted cleanly');
  }
}

// C1 self-heal: the whole `vocab/` folder deleted on the server (PROPFIND 404) → every own base is re-uploaded.
{
  const puts = [];
  const transport = {
    list: async () => { throw new Error('sync:notfound'); },
    putGz: async (_cfg, rel) => { puts.push(rel); return null; },
  };
  const h = 'a'.repeat(64);
  const res = await S.ensureRemoteVocabBases(CFG, transport, { [h]: '{}' }, () => false);
  assert.deepEqual(res.reuploaded, [h], 'missing vocab/ folder: own base re-uploaded');
  assert.deepEqual(puts, [`vocab/${h}.json.gz`]);
  // Other non-fatal list errors (network blip) still skip quietly, as before.
  const quiet = await S.ensureRemoteVocabBases(CFG, { ...transport, list: async () => { throw new Error('sync:network:x'); } }, { [h]: '{}' }, () => false);
  assert.deepEqual(quiet, { reuploaded: [], remoteNames: null });
}

console.log('test-vocab-sync: all passed');
