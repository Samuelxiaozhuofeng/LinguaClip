/**
 * End-to-end runtime tests for D-track Picture Words phone sync, offline packs,
 * localCopies IDB store, Android legacy cleanup, and backup isolation (docs/picture.md §3 & §6).
 *
 * Run with: node test-sync-pictures.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// --- 1. Multi-device in-memory IDB (inline + out-of-line keys) + localStorage + WebDAV harness ---

function clone(v) {
  return v === undefined ? undefined : structuredClone(v);
}

function sha256HexBytes(u8) {
  return createHash('sha256').update(u8).digest('hex');
}

function makePictureBlob(seed, sizeBytes = 64) {
  const bytes = new Uint8Array(sizeBytes);
  // JPEG SOI marker + deterministic payload
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  for (let i = 4; i < sizeBytes; i++) {
    bytes[i] = (seed * 31 + i * 17) & 0xff;
  }
  const name = `${sha256HexBytes(bytes).slice(0, 32)}.jpg`;
  const b64 = Buffer.from(bytes).toString('base64');
  return { bytes, name, b64 };
}

function makeDeviceEnv(name, platform, ownDir) {
  return {
    name,
    platform,
    ownDir,
    dbs: new Map(), // dbName -> Map<storeName, { keyPath, map: Map<key, value> }>
    ls: new Map(),
    images: new Map(), // desktop disk <ownDir>/images/<name> -> Uint8Array
    clips: new Map(),
    caches: new Map(),
    metered: false,
    preSnapshots: 0,
    failIdbPut: null,
  };
}

let activeDev = null;

function ensureStoreMeta(dev, dbName, storeName, keyPath = null) {
  let dbMap = dev.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); dev.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) {
    st = { keyPath, map: new Map() };
    dbMap.set(storeName, st);
  }
  return st;
}

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.onclose = null;
    this.objectStoreNames = {
      contains: s => !!activeDev.dbs.get(this.name)?.has(s),
    };
  }
  createObjectStore(storeName, opts) {
    ensureStoreMeta(activeDev, this.name, storeName, opts?.keyPath ?? null);
    return {};
  }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const dev = activeDev;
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
        const getSt = () => ensureStoreMeta(dev, this.name, storeName);
        return {
          put: (val, outOfLineKey) => tx._schedule(() => {
            const st = getSt();
            const k = outOfLineKey !== undefined ? outOfLineKey : (st.keyPath ? val[st.keyPath] : val?.id);
            const injected = dev.failIdbPut?.(this.name, storeName, k);
            if (injected) throw injected;
            st.map.set(k, clone(val));
            return k;
          }),
          get: key => tx._schedule(() => clone(getSt().map.get(key))),
          getAll: () => tx._schedule(() => [...getSt().map.values()].map(clone)),
          getAllKeys: () => tx._schedule(() => [...getSt().map.keys()]),
          delete: key => tx._schedule(() => { getSt().map.delete(key); }),
          clear: () => tx._schedule(() => { getSt().map.clear(); }),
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
  open: name => {
    const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      const first = !activeDev.dbs.has(name);
      const db = new FakeIDBDatabase(name);
      req.result = db;
      if (first) req.onupgradeneeded?.({ target: req });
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
  key: i => [...activeDev.ls.keys()][i] ?? null,
  get length() { return activeDev.ls.size; },
};

globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    get connection() {
      return activeDev?.metered ? { type: 'cellular', saveData: false } : { type: 'wifi', saveData: false };
    },
  },
});

// --- 2. In-memory WebDAV & offline pack transport ---

class MockWebDav {
  constructor() {
    this.files = new Map(); // relPath -> { bytes: Uint8Array, text?: string, etag: string }
    this.seq = 0;
    this.ops = []; // { op, path }
    this.failOnce = new Map(); // `${op}:${path}` -> Error
    this.failPrefix = new Map(); // `${op}:${prefix}` -> Error
  }
  resetOps() { this.ops = []; }
  _checkFail(op, path) {
    const exactKey = `${op}:${path}`;
    if (this.failOnce.has(exactKey)) {
      const err = this.failOnce.get(exactKey);
      this.failOnce.delete(exactKey);
      throw err;
    }
    for (const [k, err] of this.failPrefix.entries()) {
      const [kop, prefix] = k.split(/:(.*)/);
      if (kop === op && path.startsWith(prefix)) throw err;
    }
  }
  putText(rel, text) {
    this.ops.push({ op: 'put_gz', path: rel });
    this._checkFail('put_gz', rel);
    const bytes = new TextEncoder().encode(text);
    const etag = `"e-${++this.seq}"`;
    this.files.set(rel, { bytes, text, etag });
  }
  getText(rel) {
    this.ops.push({ op: 'get_gz', path: rel });
    this._checkFail('get_gz', rel);
    const f = this.files.get(rel);
    if (!f) throw new Error('sync:notfound');
    return f.text ?? new TextDecoder().decode(f.bytes);
  }
  putBytes(rel, bytes) {
    this.ops.push({ op: 'upload_pic', path: rel });
    this._checkFail('upload_pic', rel);
    const etag = `"e-${++this.seq}"`;
    this.files.set(rel, { bytes: new Uint8Array(bytes), etag });
  }
  getBytesB64(rel) {
    this.ops.push({ op: 'get_bytes', path: rel });
    this._checkFail('get_bytes', rel);
    const f = this.files.get(rel);
    if (!f) throw new Error('sync:notfound');
    return Buffer.from(f.bytes).toString('base64');
  }
  del(rel) {
    this.ops.push({ op: 'del', path: rel });
    this._checkFail('del', rel);
    this.files.delete(rel);
  }
  list(subpath) {
    this.ops.push({ op: 'list', path: subpath });
    this._checkFail('list', subpath);
    const prefix = subpath ? `${subpath}/` : '';
    const out = [];
    const seenDirs = new Set();
    for (const [rel, f] of this.files.entries()) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        const dir = rest.slice(0, slash);
        if (!seenDirs.has(dir)) {
          seenDirs.add(dir);
          out.push({ name: dir, size: 0, etag: null, isDir: true });
        }
      } else if (rest) {
        out.push({ name: rest, size: f.bytes.byteLength, etag: f.etag, isDir: false });
      }
    }
    return out;
  }
}

let dav = new MockWebDav();
const zipPacks = new Map();
let zipSeq = 0;
let zipPictureReadCalls = [];
let zipUnpackCalls = [];

globalThis.__PICSYNC_BRIDGE = {
  syncWebdavTest: async () => ({ ok: true, existingDevices: 0 }),
  syncWebdavSupported: () => true,
  syncClipNetworkOk: async (wifiOnly) => !(wifiOnly && activeDev?.metered),
  syncWebdavList: async (_c, subpath) => dav.list(subpath),
  syncWebdavGetGz: async (_c, rel) => dav.getText(rel),
  syncWebdavPutGz: async (_c, rel, json) => { dav.putText(rel, json); },
  syncWebdavDelete: async (_c, rel) => { dav.del(rel); },
  syncUploadPicture: async (_c, rel, filename) => {
    const bytes = activeDev.images.get(filename);
    if (!bytes) throw new Error(`sync:io:missing_local:${filename}`);
    dav.putBytes(rel, bytes);
  },
  syncWebdavGetBytes: async (_c, rel) => dav.getBytesB64(rel),
  pictureFile: async (name) => (activeDev.images.has(name) ? `${activeDev.ownDir}/images/${name}` : null),
  pictureB64: async (name) => {
    const bytes = activeDev.images.get(name);
    if (!bytes) throw new Error(`missing_picture:${name}`);
    return Buffer.from(bytes).toString('base64');
  },
  syncWriteMergePack: async (dest, snapshotJson, subs, clipFiles, vocab, pictureManifest, pictureFiles) => {
    const path = dest || `/tmp/pack-${++zipSeq}.zip`;
    const pictureImages = [];
    for (const name of pictureFiles ?? []) {
      const bytes = activeDev.images.get(name);
      if (bytes) pictureImages.push([name, Buffer.from(bytes).toString('base64')]);
    }
    zipPacks.set(path, {
      snapshotJson,
      subs,
      clipNames: clipFiles ?? [],
      vocab: vocab ?? [],
      pictureManifests: pictureManifest ? [pictureManifest] : [],
      pictureImageNames: pictureImages.map(([n]) => n),
      pictureImages,
    });
    return path;
  },
  syncReadMergePack: async (path) => {
    const p = zipPacks.get(path);
    if (!p) throw new Error(`pack_not_found:${path}`);
    return {
      snapshotJson: p.snapshotJson,
      subs: clone(p.subs),
      clipNames: clone(p.clipNames),
      vocab: clone(p.vocab),
      pictureManifests: clone(p.pictureManifests),
      pictureImageNames: clone(p.pictureImageNames),
    };
  },
  syncReadMergePackPicture: async (path, imageName) => {
    zipPictureReadCalls.push({ path, imageName });
    const p = zipPacks.get(path);
    if (!p) throw new Error(`pack_not_found:${path}`);
    const hit = (p.pictureImages ?? []).find(([n]) => n === imageName);
    return hit ? hit[1] : null;
  },
  syncWriteMergeJson: async (dest, json) => {
    const path = dest || `/tmp/pack-${++zipSeq}.json`;
    zipPacks.set(path, json);
    return path;
  },
  syncUnpackMergePack: async (path, wantedFiles) => {
    zipUnpackCalls.push({ path, wantedFiles: [...wantedFiles] });
    return [...wantedFiles];
  },
  syncRekeyFiles: async () => {},
  syncListClips: async () => [...activeDev.clips.keys()],
  syncPackClips: async () => {},
  syncUnpackClips: async () => [],
  syncWriteCache: async () => {},
  syncReadCache: async () => null,
  syncListMedia: async () => [],
  syncUploadMedia: async () => {},
  syncDownloadMedia: async () => '/tmp/unused',
  syncImportVocabBase: async () => {},
  syncRemoveMedia: async () => {},
  pickSyncPackDest: async (n) => `/tmp/${n}`,
  shareSyncPackFile: async () => {},
};

// --- 3. Bundle real TS modules with esbuild ---

const bundleFile = join(tmpdir(), `test-sync-pictures-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/syncEngine.ts';
      export * from './utils/syncApply.ts';
      export * from './utils/syncConfig.ts';
      export * from './utils/syncPack.ts';
      export * from './utils/syncPictures.ts';
      export * from './utils/picture/localCopies.ts';
      export * from './utils/picture/syncCodec.ts';
      export * from './utils/picture/cards.ts';
      export * from './utils/fileSystemAccess.ts';
      export * from './utils/review.ts';
      export * from './utils/backup.ts';
      export * from './utils/syncMeta.ts';
      export * from './mobile/picture/cleanupLegacy.ts';
      export { makeBackup } from './mobile/backup.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundleFile,
  plugins: [
    {
      name: 'mock-desktop-and-mobile',
      setup(b) {
        b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'mock-desktop', namespace: 'mock' }));
        b.onResolve({ filter: /^\.\.\/desktop$/ }, () => ({ path: 'mock-desktop', namespace: 'mock' }));
        b.onResolve({ filter: /^\.\.\/platform\/desktop$/ }, () => ({ path: 'mock-desktop', namespace: 'mock' }));
        b.onResolve({ filter: /@tauri-apps\/api/ }, () => ({ path: 'mock-tauri', namespace: 'mock' }));
        b.onLoad({ filter: /^mock-desktop$/, namespace: 'mock' }, () => ({
          contents: `
            const B = globalThis.__PICSYNC_BRIDGE;
            export const isDesktop = () => false;
            export const syncWebdavTest = (...a) => B.syncWebdavTest(...a);
            export const syncWebdavSupported = () => B.syncWebdavSupported();
            export const syncClipNetworkOk = (...a) => B.syncClipNetworkOk(...a);
            export const syncWebdavList = (...a) => B.syncWebdavList(...a);
            export const syncWebdavGetGz = (...a) => B.syncWebdavGetGz(...a);
            export const syncWebdavPutGz = (...a) => B.syncWebdavPutGz(...a);
            export const syncWebdavDelete = (...a) => B.syncWebdavDelete(...a);
            export const syncUploadPicture = (...a) => B.syncUploadPicture(...a);
            export const syncWebdavGetBytes = (...a) => B.syncWebdavGetBytes(...a);
            export const pictureFile = (...a) => B.pictureFile(...a);
            export const pictureB64 = (...a) => B.pictureB64(...a);
            export const syncWriteMergePack = (...a) => B.syncWriteMergePack(...a);
            export const syncReadMergePack = (...a) => B.syncReadMergePack(...a);
            export const syncReadMergePackPicture = (...a) => B.syncReadMergePackPicture(...a);
            export const syncWriteMergeJson = (...a) => B.syncWriteMergeJson(...a);
            export const syncUnpackMergePack = (...a) => B.syncUnpackMergePack(...a);
            export const syncRekeyFiles = (...a) => B.syncRekeyFiles(...a);
            export const syncListClips = (...a) => B.syncListClips(...a);
            export const syncPackClips = (...a) => B.syncPackClips(...a);
            export const syncUnpackClips = (...a) => B.syncUnpackClips(...a);
            export const syncDownloadClipPack = async () => [];
            export const syncUploadClipPack = async () => {};
            export const syncDownloadAudio = async () => null;
            export const syncUploadAudio = async () => null;
            export const readCacheText = async () => null;
            export const writeCacheText = async () => {};
            export const syncWriteCache = (...a) => B.syncWriteCache(...a);
            export const syncReadCache = (...a) => B.syncReadCache(...a);
            export const syncListMedia = (...a) => B.syncListMedia(...a);
            export const syncUploadMedia = (...a) => B.syncUploadMedia(...a);
            export const syncDownloadMedia = (...a) => B.syncDownloadMedia(...a);
            export const syncImportVocabBase = (...a) => B.syncImportVocabBase(...a);
            export const syncRemoveMedia = (...a) => B.syncRemoveMedia(...a);
            export const pickSyncPackDest = (...a) => B.pickSyncPackDest(...a);
            export const shareSyncPackFile = (...a) => B.shareSyncPackFile(...a);
            export const jaDictStatus = async () => ({ installed: false });
            export const installJaDict = async () => {};
            export const removeJaDict = async () => {};
            export const readBinaryFile = async () => null;
            export const onJaDictProgress = async () => () => {};
          `,
        }));
        b.onLoad({ filter: /^mock-tauri$/, namespace: 'mock' }, () => ({
          contents: `export const invoke = async () => null; export const convertFileSrc = s => s;`,
        }));
      },
    },
  ],
});

const M = await import(bundleFile);

let passed = 0;
function check(label, cond, extra) {
  if (!cond) {
    throw new Error(`FAIL: ${label}${extra ? ` (${extra})` : ''}`);
  }
  passed++;
}

function useDev(dev) {
  activeDev = dev;
  M.resetPictureDbForTest();
  M.resetSyncEngineForTest?.();
}

function enableSyncOn(dev, cfgExtra = {}) {
  useDev(dev);
  M.saveSyncConfig({
    enabled: true,
    preset: 'custom',
    url: 'https://dav.example.com/dav/',
    username: 'u',
    password: 'p',
    rootDir: 'LinguaClip',
    syncClips: false,
    wifiOnlyClips: true,
    wifiOnlyAudio: false,
    pictureToPhone: true,
    ...cfgExtra,
  });
  M.saveSyncState({ ...M.getSyncState(), initialized: true });
}

function makeSceneRecord(id, name, imgName, opts = {}) {
  return {
    id,
    displayName: name,
    videoFileName: `${name}.jpg`,
    videoPath: '',
    subtitleFileName: '',
    subtitleText: '',
    totalSubtitles: 0,
    dateAdded: opts.dateAdded ?? 1_700_000_000_000,
    lastPracticed: opts.lastPracticed ?? 1_700_000_000_000,
    lang: opts.lang ?? 'en',
    mediaKind: 'image',
    picture: {
      image: imgName,
      level: 'daily',
      rev: opts.rev ?? 1,
      items: opts.items ?? [
        { slot: 0, word: `word_${id.slice(-4)}`, meaning: '含义', box: [100, 100, 300, 300], sentence: 'Test sentence.' },
      ],
    },
  };
}

function runSyncOn(dev, opts = {}) {
  useDev(dev);
  const { now: fixedNow, ...rest } = opts;
  return M.runWebDavSync({
    platform: dev.platform,
    ownDir: dev.ownDir,
    manual: rest.manual ?? true,
    now: fixedNow !== undefined ? () => fixedNow : undefined,
    savePreSnapshot: async () => { dev.preSnapshots++; },
    ...rest,
  });
}

// =========================================================================
// Test 1: Ready-only manifest + upload -> manifest -> delete ordering + 0-item filter
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('desk', 'mac', '/desk');
  const phone = makeDeviceEnv('phone', 'android', '/phone');
  enableSyncOn(desk);
  enableSyncOn(phone);

  const img1 = makePictureBlob(1);
  const img2 = makePictureBlob(2);
  const imgEmpty = makePictureBlob(3);
  desk.images.set(img1.name, img1.bytes);
  desk.images.set(img2.name, img2.bytes);
  desk.images.set(imgEmpty.name, imgEmpty.bytes);

  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-s1', 'Kitchen', img1.name));
  await M.saveVideoToDB(makeSceneRecord('img-en-s2', 'Cafe', img2.name));
  await M.saveVideoToDB(makeSceneRecord('img-en-empty', 'EmptyScene', imgEmpty.name, { items: [] }));

  dav.resetOps();
  const r1 = await runSyncOn(desk, { now: 100_000 });
  check('T1 desktop sync ok', r1.status === 'ok', JSON.stringify(r1));

  const deskId = M.getSyncDeviceId();
  const uploadIdxs = dav.ops.map((o, i) => (o.op === 'upload_pic' ? i : -1)).filter(i => i >= 0);
  const manifestIdx = dav.ops.findIndex(o => o.op === 'put_gz' && o.path === `pictures/${deskId}.json.gz`);
  check('T1 uploaded exactly 2 ready images (skipped 0-item scene)', uploadIdxs.length === 2);
  check('T1 uploads happen before manifest write', manifestIdx > Math.max(...uploadIdxs));

  const manifest = JSON.parse(dav.getText(`pictures/${deskId}.json.gz`));
  check('T1 manifest has 2 scenes', manifest.scenes.length === 2);
  check('T1 empty scene excluded', !manifest.scenes.some(s => s.id === 'img-en-empty'));

  // Now delete s2 on desktop -> manifest written BEFORE old image deleted
  useDev(desk);
  await M.deleteVideoFromDB('img-en-s2');
  dav.resetOps();
  const r2 = await runSyncOn(desk, { now: 105_000 });
  check('T1 delete sync ok', r2.status === 'ok');
  const mIdx2 = dav.ops.findIndex(o => o.op === 'put_gz' && o.path === `pictures/${deskId}.json.gz`);
  const delIdx2 = dav.ops.findIndex(o => o.op === 'del' && o.path === `pictures/${deskId}/${img2.name}`);
  check('T1 manifest updated before old image deleted', mIdx2 >= 0 && delIdx2 > mIdx2);
  check('T1 old image removed from WebDAV', !dav.files.has(`pictures/${deskId}/${img2.name}`));

  // Phone receives remaining 1 scene
  const pr1 = await runSyncOn(phone, { now: 110_000 });
  check('T1 phone sync ok', pr1.status === 'ok');
  useDev(phone);
  const pScenes = await M.listVisiblePictureScenes();
  check('T1 phone sees 1 scene', pScenes.length === 1 && pScenes[0].id === 'img-en-s1');
  check('T1 phone videos store stays clean (0 picture records)', (await M.getAllVideosFromDB()).length === 0);
}

// =========================================================================
// Test 2: 51 images split across 2 rounds + mid-flight delete + delete/download 50/round cap
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('desk51', 'mac', '/desk51');
  const phone = makeDeviceEnv('phone51', 'android', '/phone51');
  enableSyncOn(desk);
  enableSyncOn(phone);

  useDev(desk);
  const allImgs = [];
  for (let i = 1; i <= 51; i++) {
    const b = makePictureBlob(100 + i, 48);
    allImgs.push(b);
    desk.images.set(b.name, b.bytes);
    const id = `img-en-p${String(i).padStart(2, '0')}`;
    await M.saveVideoToDB(makeSceneRecord(id, `Scene ${i}`, b.name));
  }

  // Round 1: uploads 50, manifest only lists 50 ready scenes
  dav.resetOps();
  await runSyncOn(desk, { now: 200_000 });
  const deskId = M.getSyncDeviceId();
  const up1 = dav.ops.filter(o => o.op === 'upload_pic');
  check('T2 round 1 uploads capped at 50', up1.length === 50);
  const m1 = JSON.parse(dav.getText(`pictures/${deskId}.json.gz`));
  check('T2 round 1 manifest only includes 50 ready scenes', m1.scenes.length === 50);
  check('T2 desktop checkPendingPictureWork is true after partial upload', await M.checkPendingPictureWork('mac', M.getSyncConfig(), []));

  // Phone syncs after round 1 -> sees 50
  await runSyncOn(phone, { now: 201_000 });
  useDev(phone);
  check('T2 phone gets 50 scenes after round 1', (await M.listVisiblePictureScenes()).length === 50);

  // Mid-flight delete scene 01 on desktop before round 2
  useDev(desk);
  await M.deleteVideoFromDB('img-en-p01');
  dav.resetOps();
  await runSyncOn(desk, { now: 205_000, manual: false }); // background sync must still proceed!
  const up2 = dav.ops.filter(o => o.op === 'upload_pic');
  check('T2 round 2 uploads 51st image in background sync', up2.length === 1);
  const m2 = JSON.parse(dav.getText(`pictures/${deskId}.json.gz`));
  check('T2 round 2 manifest reflects deletion + 51st scene (total 50)', m2.scenes.length === 50);
  check('T2 deleted scene p01 absent from manifest', !m2.scenes.some(s => s.id === 'img-en-p01'));
  check('T2 51st scene p51 present in manifest', m2.scenes.some(s => s.id === 'img-en-p51'));

  // Phone syncs in background (manual: false) -> immediately sees deletion + 51st scene, old image GC'd
  await runSyncOn(phone, { now: 206_000, manual: false });
  useDev(phone);
  const pScenes2 = await M.listVisiblePictureScenes();
  check('T2 phone has 50 scenes after round 2', pScenes2.length === 50);
  check('T2 phone removed p01', !pScenes2.some(s => s.id === 'img-en-p01'));
  check('T2 phone added p51', pScenes2.some(s => s.id === 'img-en-p51'));
  check('T2 phone GC removed p01 image blob', (await M.getPictureImageBlob(allImgs[0].name)) === null);

  // Also test >50 downloads on a fresh phone2 (first round downloads 50, second round downloads remaining 1)
  // First add back p01 on desktop so 51 total scenes exist on WebDAV
  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-p01', 'Scene 1', allImgs[0].name));
  await runSyncOn(desk, { now: 210_000 });
  const phone2 = makeDeviceEnv('phone51b', 'android', '/phone51b');
  enableSyncOn(phone2);
  dav.resetOps();
  await runSyncOn(phone2, { now: 212_000 });
  const dl1 = dav.ops.filter(o => o.op === 'get_bytes');
  check('T2 fresh phone downloads capped at 50 per round', dl1.length === 50);
  useDev(phone2);
  check('T2 fresh phone sees 50 visible scenes after round 1', (await M.listVisiblePictureScenes()).length === 50);
  check('T2 fresh phone checkPendingPictureWork is true for 51st image', await M.checkPendingPictureWork('android', M.getSyncConfig(), []));
  dav.resetOps();
  await runSyncOn(phone2, { now: 214_000, manual: false });
  check('T2 fresh phone downloads 51st image on next background sync', dav.ops.filter(o => o.op === 'get_bytes').length === 1);
  useDev(phone2);
  check('T2 fresh phone now sees all 51 scenes', (await M.listVisiblePictureScenes()).length === 51);

  // Test >50 deletes on desktop capped at 50 per round
  useDev(desk);
  M.saveSyncConfig({ ...M.getSyncConfig(), pictureToPhone: false });
  dav.resetOps();
  await runSyncOn(desk, { now: 220_000 });
  const del1 = dav.ops.filter(o => o.op === 'del' && o.path.startsWith(`pictures/${deskId}/`));
  check('T2 desktop delete capped at 50 per round', del1.length === 50);
  dav.resetOps();
  await runSyncOn(desk, { now: 225_000, manual: false });
  const del2 = dav.ops.filter(o => o.op === 'del' && o.path.startsWith(`pictures/${deskId}/`));
  check('T2 desktop deletes remaining 1 image on next round', del2.length === 1);
}

// =========================================================================
// Test 3: Timing race (phone syncs right before desktop writes manifest -> next background sync picks it up)
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('deskRace', 'mac', '/deskRace');
  const phone = makeDeviceEnv('phoneRace', 'android', '/phoneRace');
  enableSyncOn(desk);
  enableSyncOn(phone);

  // Initial empty sync so both devices have matching device ETags
  await runSyncOn(desk, { now: 300_000 });
  await runSyncOn(phone, { now: 301_000 });

  // Desktop adds a picture scene and syncs (devices/ snapshot unchanged since pictures aren't in videos!)
  const img = makePictureBlob(301);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-race', 'RaceScene', img.name));
  await runSyncOn(desk, { now: 302_000 });

  // Phone runs background sync (manual: false) — devices/ ETag did not change, ONLY pictures/ changed!
  const pr = await runSyncOn(phone, { now: 305_000, manual: false });
  check('T3 background sync picked up new picture manifest despite unchanged devices/', pr.status === 'ok');
  useDev(phone);
  const got = await M.listVisiblePictureScenes();
  check('T3 phone received RaceScene on background sync', got.length === 1 && got[0].id === 'img-en-race');
}

// =========================================================================
// Test 4 & 5 & 6: Read failure retry, corrupt/higher-v manifest preservation, hash mismatch rejection
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('deskErr', 'mac', '/deskErr');
  const phone = makeDeviceEnv('phoneErr', 'android', '/phoneErr');
  enableSyncOn(desk);
  enableSyncOn(phone);

  const img = makePictureBlob(401);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-ok1', 'SafeScene', img.name));
  await runSyncOn(desk, { now: 400_000 });
  const deskId = M.getSyncDeviceId();

  await runSyncOn(phone, { now: 401_000 });
  useDev(phone);
  check('T4 baseline phone has SafeScene', (await M.listVisiblePictureScenes()).length === 1);

  // T4: Manifest read fails once -> keeps copies & retries next round
  const img2 = makePictureBlob(402);
  desk.images.set(img2.name, img2.bytes);
  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-ok2', 'SecondScene', img2.name));
  await runSyncOn(desk, { now: 405_000 });

  dav.failOnce.set(`get_gz:pictures/${deskId}.json.gz`, new Error('sync:network'));
  const prFail = await runSyncOn(phone, { now: 406_000, manual: false });
  check('T4 read failure does not fail main sync', prFail.status === 'ok');
  useDev(phone);
  check('T4 existing SafeScene preserved on read failure', (await M.listVisiblePictureScenes()).length === 1);
  check('T4 readFailed flag set for retry', (await M.getPicturePeerMeta(deskId))?.readFailed === true);

  // Next background sync retries even though ETag did not change again
  await runSyncOn(phone, { now: 407_000, manual: false });
  useDev(phone);
  check('T4 retry succeeded and loaded both scenes', (await M.listVisiblePictureScenes()).length === 2);
  check('T4 readFailed cleared after retry', (await M.getPicturePeerMeta(deskId))?.readFailed === false);

  // T5: Corrupt manifest & higher v:2 keep existing copies untouched
  const goodManifestRaw = dav.getText(`pictures/${deskId}.json.gz`);
  dav.putText(`pictures/${deskId}.json.gz`, '{corrupt json!!!');
  await runSyncOn(phone, { now: 410_000, manual: false });
  useDev(phone);
  check('T5 corrupt manifest preserves existing 2 copies', (await M.listVisiblePictureScenes()).length === 2);

  dav.putText(`pictures/${deskId}.json.gz`, JSON.stringify({ v: 2, at: 999_999, scenes: [] }));
  await runSyncOn(phone, { now: 412_000, manual: false });
  useDev(phone);
  check('T5 higher v:2 manifest preserves existing 2 copies', (await M.listVisiblePictureScenes()).length === 2);
  dav.putText(`pictures/${deskId}.json.gz`, goodManifestRaw);

  // T6: Hash mismatch on downloaded image bytes -> NOT saved
  const imgBad = makePictureBlob(403);
  const badManifest = {
    v: 1,
    at: 420_000,
    scenes: [
      {
        id: 'img-en-badhash',
        name: 'Tampered',
        lang: 'en',
        level: 'daily',
        image: imgBad.name,
        rev: 1,
        items: [{ slot: 0, word: 'cup', meaning: '杯子', box: [10, 10, 200, 200] }],
      },
    ],
  };
  dav.putBytes(`pictures/${deskId}/${imgBad.name}`, new Uint8Array([1, 2, 3, 4, 5])); // wrong bytes!
  dav.putText(`pictures/${deskId}.json.gz`, JSON.stringify(badManifest));
  await runSyncOn(phone, { now: 421_000 });
  useDev(phone);
  check('T6 tampered image bytes rejected (not saved)', (await M.getPictureImageBlob(imgBad.name)) === null);
  check('T6 scene with missing/rejected image hidden from shelf', (await M.listVisiblePictureScenes()).length === 0);
}

// =========================================================================
// Test 7 & 8: pictureToPhone off clears copies, keeps review cards, persists across getSyncConfig & testAndEnableSync
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('deskOff', 'mac', '/deskOff');
  const phone = makeDeviceEnv('phoneOff', 'android', '/phoneOff');
  enableSyncOn(desk);
  enableSyncOn(phone);

  const img = makePictureBlob(501);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-card', 'StudyDesk', img.name));
  await runSyncOn(desk, { now: 500_000 });

  await runSyncOn(phone, { now: 501_000 });
  useDev(phone);
  const scenesBefore = await M.listVisiblePictureScenes();
  check('T8 phone received StudyDesk', scenesBefore.length === 1);
  // Add a review card on phone from this picture scene
  const addedCard = await M.addPictureCard(
    { id: scenesBefore[0].id, name: scenesBefore[0].name, lang: scenesBefore[0].lang },
    scenesBefore[0].items[0],
  );
  check('T8 picture review card added on phone', !!addedCard);

  // Turn pictureToPhone off on desktop and verify persistence across getSyncConfig + testAndEnableSync
  useDev(desk);
  M.saveSyncConfig({ ...M.getSyncConfig(), pictureToPhone: false });
  check('T8 getSyncConfig preserves pictureToPhone: false', M.getSyncConfig().pictureToPhone === false);
  await M.testAndEnableSync({ ...M.getSyncConfig(), pictureToPhone: undefined });
  check('T8 testAndEnableSync preserves existing pictureToPhone: false', M.getSyncConfig().pictureToPhone === false);

  await runSyncOn(desk, { now: 510_000 });
  await runSyncOn(phone, { now: 511_000 });
  useDev(phone);
  check('T8 phone picture copies cleared when pictureToPhone turned off', (await M.listVisiblePictureScenes()).length === 0);
  check('T8 unused image GCd after turning off', (await M.getPictureImageBlob(img.name)) === null);
  const cardsAfter = await M.getAllCards();
  check('T8 review card kept intact after picture copies cleared', cardsAfter.some(c => c.id === addedCard.id));
}

// =========================================================================
// Test 9: Non-auth errors swallowed (no backoff / no card block) vs sync:auth propagates
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('deskIso', 'mac', '/deskIso');
  const phone = makeDeviceEnv('phoneIso', 'android', '/phoneIso');
  enableSyncOn(desk);
  enableSyncOn(phone);

  const img = makePictureBlob(601);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-iso', 'IsoScene', img.name));

  // Non-auth error on picture upload -> swallowed, runSync returns ok, no backoff
  dav.failPrefix.set('upload_pic:pictures/', new Error('sync:ratelimit'));
  const rRate = await runSyncOn(desk, { now: 600_000 });
  check('T9 ratelimit in picture phase swallowed (runSync ok)', rRate.status === 'ok');
  check('T9 no lastError or authFailed set on picture ratelimit', !M.getSyncRuntimeStatus().lastError && !M.getSyncRuntimeStatus().authFailed);

  // sync:auth error in picture phase -> propagates and sets authFailed!
  dav.failPrefix.clear();
  dav.failPrefix.set('upload_pic:pictures/', new Error('sync:auth'));
  const rAuth = await runSyncOn(desk, { now: 605_000 });
  check('T9 sync:auth in picture phase fails sync', rAuth.status === 'error' && String(rAuth.error).includes('sync:auth'));
  check('T9 authFailed set on sync:auth', M.getSyncRuntimeStatus().authFailed === true);
}

// =========================================================================
// Test 10 & 11 & 12: 30-day inactive window + return, disappeared desktop cleanup, two desktops same id
// =========================================================================
{
  dav = new MockWebDav();
  const deskA = makeDeviceEnv('deskA', 'mac', '/deskA');
  const deskB = makeDeviceEnv('deskB', 'windows', '/deskB');
  const phone = makeDeviceEnv('phoneMulti', 'android', '/phoneMulti');
  enableSyncOn(deskA);
  enableSyncOn(deskB);
  enableSyncOn(phone);

  const imgA = makePictureBlob(701);
  const imgB = makePictureBlob(702);
  deskA.images.set(imgA.name, imgA.bytes);
  deskB.images.set(imgB.name, imgB.bytes);

  const T0 = 1_700_000_000_000;
  const DAY = 86_400_000;

  // Desktop A publishes shared scene id at T0 ("From A") — clean devices/ snapshot (A9-A10 excludes image records from devices/)
  useDev(deskA);
  const deskAId = M.getSyncDeviceId();
  const snapA = (await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/deskA', clipPacks: [], lastMergedAt: 0, now: T0 })).snapshot;
  await M.saveVideoToDB(makeSceneRecord('img-en-shared', 'From A', imgA.name));
  dav.putText(`devices/${deskAId}.json.gz`, JSON.stringify({ ...snapA, videos: [] }));
  await M.syncPicturesPhase({
    platform: 'mac', cfg: M.getSyncConfig(), devId: deskAId, targetKey: M.webDavTargetKey(M.getSyncConfig()),
    now: T0, deviceEntries: dav.list('devices'), peerSnapshots: new Map(), isStale: () => false, isAuthErr: () => false,
  });

  // Desktop B publishes SAME scene id at T0 + 1000 ("From B")
  useDev(deskB);
  const deskBId = M.getSyncDeviceId();
  const snapB = (await M.buildLocalSnapshot({ platform: 'windows', ownDir: '/deskB', clipPacks: [], lastMergedAt: 0, now: T0 + 1000 })).snapshot;
  await M.saveVideoToDB(makeSceneRecord('img-en-shared', 'From B', imgB.name));
  dav.putText(`devices/${deskBId}.json.gz`, JSON.stringify({ ...snapB, videos: [] }));
  await M.syncPicturesPhase({
    platform: 'windows', cfg: M.getSyncConfig(), devId: deskBId, targetKey: M.webDavTargetKey(M.getSyncConfig()),
    now: T0 + 1000, deviceEntries: dav.list('devices'), peerSnapshots: new Map(), isStale: () => false, isAuthErr: () => false,
  });

  // T12: Phone sees 1 deduped scene picking latest `at` ("From B")
  await runSyncOn(phone, { now: T0 + 2000 });
  useDev(phone);
  const deduped = await M.listVisiblePictureScenes();
  check('T12 two desktops same id deduped to 1', deduped.length === 1);
  check('T12 picks scene with latest at (From B)', deduped[0].name === 'From B');

  // T11: Desktop B disappears from devices/ -> phone deletes B's copy and falls back to A ("From A")
  dav.files.delete(`devices/${deskBId}.json.gz`);
  await runSyncOn(phone, { now: T0 + 5000 });
  useDev(phone);
  const afterGone = await M.listVisiblePictureScenes();
  check('T11 disappeared peer B deleted, falls back to A', afterGone.length === 1 && afterGone[0].name === 'From A');
  check('T11 peer B meta removed', (await M.getPicturePeerMeta(deskBId)) === null);
  check('T11 peer B image GCd', (await M.getPictureImageBlob(imgB.name)) === null);

  // T10: >30d & >90d without Desktop A syncing keeps copy visible; explicit manifest removal still deletes it.
  const T31 = T0 + 31 * DAY, T90 = T0 + 90 * DAY, phases31 = [];
  const u31 = M.subscribeSyncStatus(() => phases31.push(M.getSyncRuntimeStatus().phase));
  const bg31 = await runSyncOn(phone, { now: T31, manual: false });
  u31(); useDev(phone);
  check('T10 >30d inactive peer sync ok', bg31.status === 'ok' && bg31.uploaded === false && !phases31.includes('merging'));
  check('T10 >30d inactive peer visible', (await M.listVisiblePictureScenes())[0]?.name === 'From A');
  check('T10 hidden flag not set', (await M.getPicturePeerMeta(deskAId))?.hidden !== true);
  await runSyncOn(phone, { now: T90, manual: true });
  useDev(phone);
  check('T10 >90d manual sync keeps peer visible', (await M.listVisiblePictureScenes()).length === 1);
  useDev(deskA);
  await M.deleteVideoFromDB('img-en-shared');
  await runSyncOn(deskA, { now: T90 + 2000 });
  await runSyncOn(phone, { now: T90 + 3000, manual: false });
  useDev(phone);
  check('T10 manifest removal deletes copy & GC image',
    (await M.listVisiblePictureScenes()).length === 0 && (await M.getPictureImageBlob(imgA.name)) === null);
}

// =========================================================================
// Test 13: Offline .zip & .json packs (25MB cap, continuous delete, preview vs apply, shared appliedAt, desktop ignores)
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('deskPack', 'mac', '/deskPack');
  const pwa = makeDeviceEnv('pwaPack', 'pwa', '');
  const desk2 = makeDeviceEnv('deskPack2', 'windows', '/deskPack2');
  enableSyncOn(desk);

  const imgA = makePictureBlob(801, 600);
  const imgB = makePictureBlob(802, 600);
  const imgC = makePictureBlob(803, 600);
  desk.images.set(imgA.name, imgA.bytes);
  desk.images.set(imgB.name, imgB.bytes);
  desk.images.set(imgC.name, imgC.bytes);

  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-a', 'Scene A', imgA.name, { lastPracticed: 1000 }));
  await M.saveVideoToDB(makeSceneRecord('img-en-b', 'Scene B', imgB.name, { lastPracticed: 2000 }));
  await M.saveVideoToDB(makeSceneRecord('img-en-c', 'Scene C', imgC.name, { lastPracticed: 3000 }));

  // 13a: .zip export -> preview must NOT write to linguaclip_pictures, apply MUST write
  const zipRes = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: '/deskPack', format: 'zip', dest: '/tmp/t13.zip', now: 800_000 });
  check('T13 zip export returned path', !!zipRes?.path);

  useDev(pwa);
  const prevZip = await M.previewOfflineSyncPack({ kind: 'zip', path: zipRes.path }, {
    platform: 'android', ownDir: '/p', savePreSnapshot: async () => {}, now: () => 800_500,
  });
  check('T13 zip preview reports 3 pictures', prevZip.pictureCount === 3);
  check('T13 preview does NOT write to linguaclip_pictures', (await M.listVisiblePictureScenes()).length === 0);
  await prevZip.apply();
  check('T13 zip apply writes all 3 scenes', (await M.listVisiblePictureScenes()).length === 3);

  // 13b: .json pack with byte cap (fits only 1 of 2 remaining images after B deleted)
  // Phone already has A, B, C images. Desktop deletes B, exports .json with cap=900 bytes (only C fits by lastPracticed).
  useDev(desk);
  await M.deleteVideoFromDB('img-en-b');
  const jsonRes = await M.exportOfflineSyncPack({
    platform: 'mac',
    ownDir: '/deskPack',
    format: 'json',
    dest: '/tmp/t13.json',
    now: 810_000,
    maxPictureJsonBytes: 900,
  });
  check('T13 json cap reports omittedImages === 1', jsonRes?.omittedImages === 1);
  const parsedJson = JSON.parse(jsonRes.json);
  check('T13 json manifest is STILL complete (2 scenes: A and C)', parsedJson.pictures.manifest.scenes.length === 2);
  check('T13 json images prioritizes most recently practiced (C included, A omitted)',
    !!parsedJson.pictures.images[imgC.name] && !parsedJson.pictures.images[imgA.name]);

  // Phone applies capped .json pack -> B is deleted, A (already on phone) + C BOTH stay visible!
  useDev(pwa);
  const prevJson = await M.previewOfflineSyncPack({ kind: 'json', text: jsonRes.json }, {
    platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => 810_500,
  });
  await prevJson.apply();
  const afterCap = await M.listVisiblePictureScenes();
  check('T13 continuous >25MB delete removes B while keeping A and C',
    afterCap.length === 2 && afterCap.some(s => s.id === 'img-en-a') && afterCap.some(s => s.id === 'img-en-c'));
  check('T13 deleted scene B image GCd', (await M.getPictureImageBlob(imgB.name)) === null);

  // 13c: Old offline pack (at <= appliedAt) rejected
  const oldRes = await M.previewOfflineSyncPack({ kind: 'zip', path: zipRes.path }, {
    platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => 811_000,
  });
  await oldRes.apply();
  check('T13 old offline pack ignored (does not resurrect B)', (await M.listVisiblePictureScenes()).length === 2);

  // 13d: Older WebDAV manifest arriving AFTER newer offline pack ignored via shared appliedAt
  useDev(desk);
  const deskId = M.getSyncDeviceId();
  const deskSnap = (await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/deskPack', clipPacks: [], lastMergedAt: 0, now: 812_000 })).snapshot;
  enableSyncOn(pwa);
  // Put older manifest (at: 805_000 < 810_000) on WebDAV containing B
  dav.putText(`devices/${deskId}.json.gz`, JSON.stringify({ ...deskSnap, videos: [] }));
  dav.putText(`pictures/${deskId}.json.gz`, JSON.stringify({
    v: 1, at: 805_000, scenes: [
      { id: 'img-en-b', name: 'Old B', lang: 'en', level: 'daily', image: imgB.name, rev: 1, items: [{ slot: 0, word: 'b', meaning: 'b', box: [0, 0, 100, 100] }] },
    ],
  }));
  await runSyncOn(pwa, { now: 815_000 });
  useDev(pwa);
  check('T13 older WebDAV manifest after newer offline pack ignored',
    (await M.listVisiblePictureScenes()).length === 2 && !(await M.listVisiblePictureScenes()).some(s => s.id === 'img-en-b'));

  // 13e: Desktop ignores `pictures` in imported offline pack
  useDev(desk2);
  const prevDesk = await M.previewOfflineSyncPack({ kind: 'json', text: jsonRes.json }, {
    platform: 'windows', ownDir: '/deskPack2', savePreSnapshot: async () => {}, now: () => 820_000,
  });
  await prevDesk.apply();
  check('T13 desktop ignores offline pack pictures', (await M.listVisiblePictureScenes()).length === 0);
}

// =========================================================================
// Test 14: D5b Android legacy cleanup (removes image records from videos, keeps normal videos/cards/tombstones)
// =========================================================================
{
  const android = makeDeviceEnv('androidLegacy', 'android', '/android');
  useDev(android);
  await M.saveVideoToDB({
    id: 'vid-normal-1', displayName: 'Normal Podcast', videoFileName: 'p.mp3', videoPath: '/a/p.mp3',
    subtitleFileName: 'p.srt', subtitleText: '1\n00:00:00,000 --> 00:00:02,000\nHello', totalSubtitles: 1, dateAdded: 1000,
  });
  await M.saveVideoToDB({
    id: 'legacy-pic-by-kind', displayName: 'Old Pic 1', videoFileName: 'a.jpg', videoPath: '',
    subtitleFileName: '', subtitleText: '', totalSubtitles: 0, dateAdded: 1000, mediaKind: 'image',
  });
  await M.saveVideoToDB({
    id: 'img-ja-legacy-by-id', displayName: 'Old Pic 2', videoFileName: 'b.jpg', videoPath: '',
    subtitleFileName: '', subtitleText: '', totalSubtitles: 0, dateAdded: 1000,
  });
  await M.addPictureCard(
    { id: 'img-ja-legacy-by-id', name: 'Old Pic 2', lang: 'ja' },
    { slot: 0, word: '猫', meaning: 'cat', box: [10, 10, 200, 200] },
  );

  const removed = await M.cleanupLegacyAndroidPictureVideos();
  check('T14 cleanupLegacyAndroidPictureVideos removes 2 legacy records', removed === 2);
  const remainingVids = await M.getAllVideosFromDB();
  check('T14 normal video preserved', remainingVids.length === 1 && remainingVids[0].id === 'vid-normal-1');
  check('T14 review card preserved', (await M.getAllCards()).length === 1);
  const tomb = android.dbs.get('linguaclip_review')?.get('meta')?.map.get('sync_tombstones');
  const tombVideos = tomb?.videos ? Object.keys(tomb.videos) : [];
  check('T14 no sync_tombstones written', tombVideos.length === 0);
}

// =========================================================================
// Test 15: Backup isolation (linguaclip_picture_sync in LOCAL_ONLY; linguaclip_pictures excluded from mobile backup)
// =========================================================================
{
  const phone = makeDeviceEnv('phoneBk', 'pwa', '');
  useDev(phone);
  localStorage.setItem('linguaclip_picture_sync', JSON.stringify({ test: 1 }));
  check('T15 linguaclip_picture_sync excluded from backupKeys()', !M.backupKeys(['linguaclip_picture_sync', 'linguaclip_lang']).includes('linguaclip_picture_sync'));

  const img = makePictureBlob(901);
  await M.replacePeerScenes('desk-bk', 900_000, [
    { id: 'img-en-bk', name: 'BackupTest', lang: 'en', level: 'daily', image: img.name, rev: 1, items: [{ slot: 0, word: 'mug', meaning: '杯', box: [10, 10, 100, 100] }] },
  ]);
  await M.savePictureImage(img.name, new Blob([img.bytes], { type: 'image/jpeg' }));

  const bk = M.makeBackup({
    videos: await M.getAllVideosFromDB(),
    cards: await M.getAllCards(),
    meta: [],
    local: Object.fromEntries([...phone.ls.entries()]),
    cache: [],
  }, Date.now());
  const bkText = JSON.stringify(bk);
  check('T15 mobile backup has 0 videos (picture copies never enter videos)', bk.videos.length === 0);
  check('T15 mobile backup excludes linguaclip_pictures scenes & keys',
    !bkText.includes('img-en-bk') && !bkText.includes('linguaclip_picture_sync'));
}

// =========================================================================
// Test 16: Wi-Fi gating (wifiOnlyClips on metered connection skips image downloads until Wi-Fi)
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('deskWifi', 'mac', '/deskWifi');
  const phone = makeDeviceEnv('phoneWifi', 'android', '/phoneWifi');
  enableSyncOn(desk);
  enableSyncOn(phone, { wifiOnlyClips: true });

  const img = makePictureBlob(950);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-wifi', 'WifiScene', img.name));
  await runSyncOn(desk, { now: 950_000 });

  // Metered + auto sync -> receives manifest metadata, skips image download
  phone.metered = true;
  await runSyncOn(phone, { now: 951_000, manual: false });
  useDev(phone);
  check('T16 metered auto sync skips image download', (await M.getPictureImageBlob(img.name)) === null);
  check('T16 scene stays hidden until image downloaded', (await M.listVisiblePictureScenes()).length === 0);

  // Back on Wi-Fi + auto sync -> downloads missing image and makes scene visible
  phone.metered = false;
  await runSyncOn(phone, { now: 952_000, manual: false });
  useDev(phone);
  check('T16 Wi-Fi auto sync downloads missing image', (await M.getPictureImageBlob(img.name)) !== null);
  check('T16 scene now visible on shelf', (await M.listVisiblePictureScenes()).length === 1);
}

// =========================================================================
// Test 17 (#2): Offline pack picture write failure surfaces error & retry recovers images
// =========================================================================
{
  const desk = makeDeviceEnv('deskRetry', 'mac', '/deskRetry');
  const phone = makeDeviceEnv('phoneRetry', 'pwa', '');
  enableSyncOn(desk);

  const img1 = makePictureBlob(1701, 200);
  const img2 = makePictureBlob(1702, 200);
  desk.images.set(img1.name, img1.bytes);
  desk.images.set(img2.name, img2.bytes);

  useDev(desk);
  const deskId = M.getSyncDeviceId();
  await M.saveVideoToDB(makeSceneRecord('img-en-r1', 'RetryOne', img1.name));
  await M.saveVideoToDB(makeSceneRecord('img-en-r2', 'RetryTwo', img2.name));
  const jsonPack = await M.exportOfflineSyncPack({
    platform: 'mac', ownDir: '/deskRetry', format: 'json', dest: '/tmp/t17.json', now: 1_700_000,
  });

  useDev(phone);
  phone.failIdbPut = (db, store, key) =>
    db === 'linguaclip_pictures' && store === 'images' && key === img2.name
      ? new Error('QuotaExceededError')
      : null;

  const prev1 = await M.previewOfflineSyncPack({ kind: 'json', text: jsonPack.json }, {
    platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => 1_700_500,
  });
  let applyErr = null;
  try { await prev1.apply(); } catch (e) { applyErr = e; }
  check('T17 picture write failure surfaces error instead of silent success', applyErr !== null);
  const metaAfterFail = await M.getPicturePeerMeta(deskId);
  check('T17 appliedAt NOT committed when image write fails', (metaAfterFail?.appliedAt ?? 0) < 1_700_000);

  // Clear injected failure and re-import the SAME pack -> recovers all scenes & images
  phone.failIdbPut = null;
  const prev2 = await M.previewOfflineSyncPack({ kind: 'json', text: jsonPack.json }, {
    platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => 1_701_000,
  });
  await prev2.apply();
  const visible = await M.listVisiblePictureScenes();
  check('T17 re-importing same pack recovers both scenes and images', visible.length === 2);
}

// =========================================================================
// Test 18 (#3): WebDAV sync preserves offline-imported scenes from another desktop
// =========================================================================
{
  dav = new MockWebDav();
  const deskCloud = makeDeviceEnv('deskCloud', 'mac', '/deskCloud');
  const deskOffline = makeDeviceEnv('deskOffline', 'windows', '/deskOffline');
  const phone = makeDeviceEnv('phoneMixed', 'android', '/phoneMixed');
  enableSyncOn(deskCloud);
  enableSyncOn(phone);
  useDev(deskOffline);
  M.saveSyncConfig({ ...M.getSyncConfig(), enabled: false, pictureToPhone: true });

  const imgCloud = makePictureBlob(1801, 120);
  const imgOff = makePictureBlob(1802, 120);
  deskCloud.images.set(imgCloud.name, imgCloud.bytes);
  deskOffline.images.set(imgOff.name, imgOff.bytes);

  useDev(deskCloud);
  const cloudId = M.getSyncDeviceId();
  await M.saveVideoToDB(makeSceneRecord('img-en-cloud', 'CloudScene', imgCloud.name));
  await runSyncOn(deskCloud, { now: 1_800_000 });

  useDev(deskOffline);
  const offId = M.getSyncDeviceId();
  await M.saveVideoToDB(makeSceneRecord('img-en-offline', 'OfflineScene', imgOff.name));
  const offPack = await M.exportOfflineSyncPack({
    platform: 'windows', ownDir: '/deskOffline', format: 'json', dest: '/tmp/t18.json', now: 1_801_000,
  });

  // Phone imports offline pack from deskOffline (which is NEVER on WebDAV)
  useDev(phone);
  const prevOff = await M.previewOfflineSyncPack({ kind: 'json', text: offPack.json }, {
    platform: 'android', ownDir: '/phoneMixed', savePreSnapshot: async () => {}, now: () => 1_801_500,
  });
  await prevOff.apply();
  check('T18 offline scene visible before WebDAV sync', (await M.listVisiblePictureScenes()).some(s => s.id === 'img-en-offline'));

  // Phone runs WebDAV sync (WebDAV only has deskCloud, NOT deskOffline)
  await runSyncOn(phone, { now: 1_802_000 });
  useDev(phone);
  const both = await M.listVisiblePictureScenes();
  check('T18 WebDAV sync preserves offline-imported scene from another desktop', both.some(s => s.id === 'img-en-offline'));
  check('T18 WebDAV sync also received cloud desktop scene', both.some(s => s.id === 'img-en-cloud'));

  // Subsequent background sync must NOT think offline peer is pending work
  const tk = M.webDavTargetKey(M.getSyncConfig());
  const pendingAfter = await M.checkPendingPictureWork('android', M.getSyncConfig(), tk, M.getSyncDeviceId(), dav.list('devices'), 1_803_000);
  check('T18 offline peer does not trigger pending work on WebDAV', pendingAfter.pending === false);

  // When deskCloud disappears from WebDAV, ONLY deskCloud is removed; deskOffline stays!
  dav.files.delete(`devices/${cloudId}.json.gz`);
  await runSyncOn(phone, { now: 1_804_000 });
  useDev(phone);
  const remaining = await M.listVisiblePictureScenes();
  check('T18 disappeared WebDAV desktop removed while offline desktop kept',
    remaining.length === 1 && remaining[0].id === 'img-en-offline');
  check('T18 offline desktop meta preserved', (await M.getPicturePeerMeta(offId)) !== null);
  check('T18 disappeared WebDAV desktop meta removed', (await M.getPicturePeerMeta(cloudId)) === null);
}

// =========================================================================
// Test 19 (#4 JS): ZIP preview skips picture bytes; desktop skips pictures; phone reads per image on apply
// =========================================================================
{
  const deskSrc = makeDeviceEnv('deskLazySrc', 'mac', '/deskLazySrc');
  const deskDst = makeDeviceEnv('deskLazyDst', 'windows', '/deskLazyDst');
  const phone = makeDeviceEnv('phoneLazy', 'android', '/phoneLazy');
  enableSyncOn(deskSrc);

  const img1 = makePictureBlob(1901, 200);
  const img2 = makePictureBlob(1902, 200);
  deskSrc.images.set(img1.name, img1.bytes);
  deskSrc.images.set(img2.name, img2.bytes);

  useDev(deskSrc);
  await M.saveVideoToDB(makeSceneRecord('img-en-lazy1', 'LazyOne', img1.name));
  await M.saveVideoToDB(makeSceneRecord('img-en-lazy2', 'LazyTwo', img2.name));
  const zip = await M.exportOfflineSyncPack({
    platform: 'mac', ownDir: '/deskLazySrc', format: 'zip', dest: '/tmp/t19.zip', now: 1_900_000,
  });

  // Desktop preview + apply skips pictures completely (0 lazy image reads)
  zipPictureReadCalls = [];
  useDev(deskDst);
  const prevDesk = await M.previewOfflineSyncPack({ kind: 'zip', path: zip.path }, {
    platform: 'windows', ownDir: '/deskLazyDst', savePreSnapshot: async () => {}, now: () => 1_900_500,
  });
  check('T19 desktop preview skips pictureCount', !prevDesk.pictureCount);
  await prevDesk.apply();
  check('T19 desktop apply never reads picture bytes', zipPictureReadCalls.length === 0);

  // Phone preview reads ONLY manifest (0 lazy image reads); apply reads 1-by-1
  zipPictureReadCalls = [];
  useDev(phone);
  const prevPhone = await M.previewOfflineSyncPack({ kind: 'zip', path: zip.path }, {
    platform: 'android', ownDir: '/phoneLazy', savePreSnapshot: async () => {}, now: () => 1_901_000,
  });
  check('T19 phone preview reports 2 pictures without reading picture bytes', prevPhone.pictureCount === 2 && zipPictureReadCalls.length === 0);
  await prevPhone.apply();
  check('T19 phone apply reads each needed image lazily one-by-one', zipPictureReadCalls.length === 2);
  check('T19 phone sees both scenes after lazy zip apply', (await M.listVisiblePictureScenes()).length === 2);
}

// =========================================================================
// Test 20 (#5): Fresh phone with >30d desktop peer receives & shows scenes without hiding or full-sync loop
// =========================================================================
{
  dav = new MockWebDav();
  const staleDesk = makeDeviceEnv('staleDesk', 'mac', '/staleDesk');
  const phone = makeDeviceEnv('phoneFreshStale', 'android', '/phoneFreshStale');
  enableSyncOn(staleDesk);
  enableSyncOn(phone);

  const T0 = 1_700_000_000_000, DAY = 86_400_000, T40 = T0 + 40 * DAY;
  const img = makePictureBlob(2001, 120);
  staleDesk.images.set(img.name, img.bytes);
  useDev(staleDesk);
  const staleId = M.getSyncDeviceId();
  await M.saveVideoToDB(makeSceneRecord('img-en-stale', 'StaleScene', img.name));
  await runSyncOn(staleDesk, { now: T0 });
  // Fresh phone connects 40 days later -> receives scene unhidden, next bg sync skips merging & gz ops.
  await runSyncOn(phone, { now: T40, manual: true });
  useDev(phone);
  const staleMeta = await M.getPicturePeerMeta(staleId);
  check('T20 fresh phone keeps >30d peer unhidden', !!staleMeta && staleMeta.hidden !== true && typeof staleMeta.peerSeenAt === 'number');
  check('T20 >30d peer scene visible', (await M.listVisiblePictureScenes()).length === 1);
  dav.resetOps();
  const phases = [];
  const unsub = M.subscribeSyncStatus(() => phases.push(M.getSyncRuntimeStatus().phase));
  const bg = await runSyncOn(phone, { now: T40 + 60_000, manual: false });
  unsub();
  check('T20 bg sync early-exits without merging or gz ops',
    bg.status === 'ok' && bg.uploaded === false && !phases.includes('merging') && !dav.ops.some(o => o.op === 'get_gz' || o.op === 'put_gz'));
  useDev(phone);
  await M.removePeerCopies(staleId);
  await M.putPicturePeerMeta({ from: staleId, appliedAt: 0, hidden: true, peerSeenAt: T0, source: 'webdav', webdavTarget: M.webDavTargetKey(M.getSyncConfig()) });
  await runSyncOn(phone, { now: T40 + 120_000, manual: false });
  useDev(phone);
  const healed = await M.getPicturePeerMeta(staleId);
  check('T20 legacy hidden peer without etag downloads manifest and unhides',
    (await M.listVisiblePictureScenes()).length === 1 && !!healed && healed.appliedAt > 0 && healed.readFailed === false && healed.hidden === false && !!healed.etag);
}

// =========================================================================
// Test 21 (#6): Desktop skips missing local picture file & backs off failed uploads
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('deskMiss', 'mac', '/deskMiss');
  enableSyncOn(desk);

  const imgMissing = makePictureBlob(2101, 120);
  const imgFlaky = makePictureBlob(2102, 120);
  // Deliberately omit imgMissing from desk.images to simulate deleted/missing local file
  desk.images.set(imgFlaky.name, imgFlaky.bytes);

  useDev(desk);
  const deskId = M.getSyncDeviceId();
  await M.saveVideoToDB(makeSceneRecord('img-en-missing', 'MissingFileScene', imgMissing.name));
  // Baseline sync with missing local file only
  dav.resetOps();
  await runSyncOn(desk, { now: 2_100_000, manual: true });
  check('T21 missing local image is NOT uploaded', !dav.ops.some(o => o.op === 'upload_pic'));

  // Background sync next round must early-exit unchanged (no pending work, no full sync)
  dav.resetOps();
  const bgMiss = await runSyncOn(desk, { now: 2_110_000, manual: false });
  check('T21 missing local image does not trigger full-sync loop',
    bgMiss.status === 'ok' && bgMiss.uploaded === false && !dav.ops.some(o => o.op === 'upload_pic' || o.op === 'put_gz'));

  // Now add a real local image whose upload fails with ratelimit -> backs off instead of retrying every round
  await M.saveVideoToDB(makeSceneRecord('img-en-flaky', 'FlakyScene', imgFlaky.name));
  dav.failPrefix.set('upload_pic:pictures/', new Error('sync:ratelimit'));
  dav.resetOps();
  await runSyncOn(desk, { now: 2_200_000, manual: false });
  check('T21 initial upload attempted once and failed', dav.ops.filter(o => o.op === 'upload_pic').length === 1);

  // 30s later (inside backoff window): background sync does NOT retry upload or full-sync
  dav.resetOps();
  const bgBackoff = await runSyncOn(desk, { now: 2_230_000, manual: false });
  check('T21 failed image in backoff window does not retry or full-sync',
    bgBackoff.status === 'ok' && bgBackoff.uploaded === false && dav.ops.filter(o => o.op === 'upload_pic').length === 0);

  // Even when another dirty change forces a non-early-exit background sync, backoff still skips retrying this image
  useDev(desk);
  M.notifySyncDirty();
  dav.resetOps();
  await runSyncOn(desk, { now: 2_240_000, manual: false });
  check('T21 failed image still skipped inside backoff during dirty background sync',
    dav.ops.filter(o => o.op === 'upload_pic').length === 0);

  // After backoff expires (e.g. +3 minutes) and transient error clears -> auto-retries and succeeds!
  dav.failPrefix.clear();
  dav.resetOps();
  await runSyncOn(desk, { now: 2_200_000 + 3 * 60_000, manual: false });
  check('T21 failed image retries and succeeds after backoff expires',
    dav.ops.filter(o => o.op === 'upload_pic').length === 1 && dav.files.has(`pictures/${deskId}/${imgFlaky.name}`));
}

// =========================================================================
// Test 22 (R4 #2): Shared image omitted in offline pack from A is still downloaded from WebDAV desktop B
// =========================================================================
{
  dav = new MockWebDav();
  const deskA = makeDeviceEnv('deskSharedA', 'windows', '/deskSharedA');
  const deskB = makeDeviceEnv('deskSharedB', 'mac', '/deskSharedB');
  const phone = makeDeviceEnv('phoneShared', 'android', '/phoneShared');
  enableSyncOn(deskB);
  enableSyncOn(phone);
  useDev(deskA);
  M.saveSyncConfig({ ...M.getSyncConfig(), enabled: false, pictureToPhone: true });

  // Both desktops share the exact same image hash (e.g., same built-in scene pack).
  const sharedImg = makePictureBlob(2201, 300);
  deskA.images.set(sharedImg.name, sharedImg.bytes);
  deskB.images.set(sharedImg.name, sharedImg.bytes);

  // Desktop A (never on WebDAV) exports a size-capped JSON pack that omits the image bytes.
  useDev(deskA);
  await M.saveVideoToDB(makeSceneRecord('img-en-sharedA', 'KitchenA', sharedImg.name));
  const cappedPack = await M.exportOfflineSyncPack({
    platform: 'windows', ownDir: '/deskSharedA', format: 'json', dest: '/tmp/t22.json', now: 2_200_000,
    maxPictureJsonBytes: 1,
  });
  check('T22 capped pack omitted shared image', cappedPack.omittedImages === 1);

  // Phone imports A's capped offline pack first -> scene from A stored in IDB without image blob.
  useDev(phone);
  const prevA = await M.previewOfflineSyncPack({ kind: 'json', text: cappedPack.json }, {
    platform: 'android', ownDir: '/phoneShared', savePreSnapshot: async () => {}, now: () => 2_200_500,
  });
  await prevA.apply();
  check('T22 phone has no image blob after capped offline import', (await M.getPictureImageBlob(sharedImg.name)) === null);

  // Desktop B syncs the same shared image to WebDAV.
  useDev(deskB);
  const devBId = M.getSyncDeviceId();
  await M.saveVideoToDB(makeSceneRecord('img-en-sharedB', 'KitchenB', sharedImg.name));
  await runSyncOn(deskB, { now: 2_201_000 });

  // First: metered phone sync receives B's manifest only -> checkPendingPictureWork MUST report pending=true on Wi-Fi.
  phone.metered = true;
  await runSyncOn(phone, { now: 2_202_000, manual: false });
  useDev(phone);
  check('T22 metered sync skipped download', (await M.getPictureImageBlob(sharedImg.name)) === null);

  phone.metered = false;
  const tk = M.webDavTargetKey(M.getSyncConfig());
  const pendingCheck = await M.checkPendingPictureWork('android', M.getSyncConfig(), tk, M.getSyncDeviceId(), dav.list('devices'), 2_203_000);
  check('T22 checkPendingPictureWork sees downloadable shared image from WebDAV peer B', pendingCheck.pending === true);

  // Back on Wi-Fi: background sync downloads shared image from WebDAV peer B (NOT shadowed by offline peer A).
  dav.resetOps();
  await runSyncOn(phone, { now: 2_204_000, manual: false });
  useDev(phone);
  check('T22 shared image downloaded from WebDAV peer B', (await M.getPictureImageBlob(sharedImg.name)) !== null);
  check('T22 download requested from peer B path',
    dav.ops.some(o => o.op === 'get_bytes' && o.path === `pictures/${devBId}/${sharedImg.name}`));
  check('T22 scenes using shared image are now visible', (await M.listVisiblePictureScenes()).length === 2);
}

// =========================================================================
// Test 23 (R4 #3): Offline pack image hash mismatch throws sync:picture_apply_failed & skips committing appliedAt; omitted cap image still succeeds
// =========================================================================
{
  const desk = makeDeviceEnv('deskCorruptPack', 'mac', '/deskCorruptPack');
  const phone = makeDeviceEnv('phoneCorruptPack', 'pwa', '');
  enableSyncOn(desk);

  const img = makePictureBlob(2301, 200);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  const deskId = M.getSyncDeviceId();
  await M.saveVideoToDB(makeSceneRecord('img-en-c1', 'CorruptScene', img.name));
  const goodPack = await M.exportOfflineSyncPack({
    platform: 'mac', ownDir: '/deskCorruptPack', format: 'json', dest: '/tmp/t23-good.json', now: 2_300_000,
  });

  // Tamper with the image bytes in the JSON pack so SHA-256 fails while bytes are present.
  const tampered = JSON.parse(goodPack.json);
  tampered.pictures.images[img.name] = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString('base64');

  useDev(phone);
  const prevBad = await M.previewOfflineSyncPack({ kind: 'json', text: JSON.stringify(tampered) }, {
    platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => 2_300_500,
  });
  let badErr = null;
  try { await prevBad.apply(); } catch (e) { badErr = e; }
  check('T23 corrupt offline pack image throws sync:picture_apply_failed',
    badErr instanceof Error && badErr.message.startsWith('sync:picture_apply_failed:'),
    badErr ? badErr.message : 'no error');
  check('T23 corrupt offline pack does NOT commit appliedAt', ((await M.getPicturePeerMeta(deskId))?.appliedAt ?? 0) === 0);
  check('T23 corrupt image bytes are NOT saved', (await M.getPictureImageBlob(img.name)) === null);

  // Re-importing a valid pack with the SAME timestamp recovers cleanly.
  const prevGood = await M.previewOfflineSyncPack({ kind: 'json', text: goodPack.json }, {
    platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => 2_300_600,
  });
  await prevGood.apply();
  check('T23 valid pack with same timestamp succeeds after corrupt failure',
    (await M.listVisiblePictureScenes()).length === 1 && (await M.getPicturePeerMeta(deskId))?.appliedAt === 2_300_000);

  // Omitted image due to export cap (key absent from pack) still succeeds without error.
  const phone2 = makeDeviceEnv('phoneOmitOk', 'pwa', '');
  useDev(desk);
  const omittedPack = await M.exportOfflineSyncPack({
    platform: 'mac', ownDir: '/deskCorruptPack', format: 'json', dest: '/tmp/t23-omit.json', now: 2_301_000,
    maxPictureJsonBytes: 1,
  });
  useDev(phone2);
  const prevOmit = await M.previewOfflineSyncPack({ kind: 'json', text: omittedPack.json }, {
    platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => 2_301_500,
  });
  await prevOmit.apply();
  check('T23 cap-omitted image commits appliedAt cleanly without error',
    (await M.getPicturePeerMeta(deskId))?.appliedAt === 2_301_000);
}

// =========================================================================
// Test 24 (R4 #4): Offline pack picture error still unpacks clips & fires onAppliedHook before throwing
// =========================================================================
{
  const desk = makeDeviceEnv('deskClipAndPic', 'mac', '/deskClipAndPic');
  const phone = makeDeviceEnv('phoneClipAndPic', 'android', '/phoneClipAndPic');
  enableSyncOn(desk);

  const img = makePictureBlob(2401, 200);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  await M.saveVideoToDB(makeSceneRecord('img-en-cp1', 'PicWithClip', img.name));
  await M.saveVideoToDB({
    id: 'vid-clip-24',
    displayName: 'Demo Video',
    videoFileName: 'demo.mp4',
    videoPath: '/deskClipAndPic/demo.mp4',
    subtitleFileName: 'demo.srt',
    subtitleText: '1\n00:00:01,000 --> 00:00:03,000\nHello world\n',
    totalSubtitles: 1,
    dateAdded: 2_400_000,
    lastPracticed: 2_400_000,
    lang: 'en',
  });
  await M.addLine({ videoId: 'vid-clip-24', videoName: 'Demo Video', text: 'Hello world', start: 1, end: 3 });
  const deskCards = await M.getAllCards();
  const lineCard = deskCards.find(c => c.videoId === 'vid-clip-24');
  await M.setClip([lineCard.id], { file: 'clip_24.mp3', from: 0.8, to: 3.2 });
  desk.clips.set('clip_24.mp3', new Uint8Array([1, 2, 3]));

  const zip = await M.exportOfflineSyncPack({
    platform: 'mac', ownDir: '/deskClipAndPic', format: 'zip', dest: '/tmp/t24.zip', now: 2_400_000,
  });
  useDev(phone);
  phone.failIdbPut = (db, store) => (db === 'linguaclip_pictures' && store === 'images' ? new Error('QuotaExceeded') : null);
  zipUnpackCalls = [];
  let hookCalls = 0;
  let mountedClips = 0;
  M.registerOfflineAppliedHook(() => { hookCalls++; });
  try {
    const prev = await M.previewOfflineSyncPack({ kind: 'zip', path: zip.path }, {
      platform: 'android',
      ownDir: '/phoneClipAndPic',
      savePreSnapshot: async () => {},
      clipsRuntime: {
        findVideo: async () => null,
        setClip: async () => { mountedClips++; },
      },
      now: () => 2_400_500,
    });
    let err = null;
    try { await prev.apply(); } catch (e) { err = e; }
    check('T24 apply still throws sync:picture_apply_failed',
      err instanceof Error && err.message.startsWith('sync:picture_apply_failed:'),
      err ? err.message : 'no error');
    check('T24 clips still unpacked despite picture error',
      zipUnpackCalls.length === 1 && zipUnpackCalls[0].wantedFiles.includes('clip_24.mp3') && mountedClips === 1,
      `unpacks=${JSON.stringify(zipUnpackCalls)} mounted=${mountedClips}`);
    check('T24 onAppliedHook still called despite picture error', hookCalls === 1, `hookCalls=${hookCalls}`);
  } finally {
    M.registerOfflineAppliedHook(() => {});
  }
}

// =========================================================================
// Test 25: PictureItem.article round-trips via manifest, hash, WebDAV sync & offline pack
// =========================================================================
{
  dav = new MockWebDav();
  const desk = makeDeviceEnv('deskArticle', 'mac', '/deskArticle');
  const phone = makeDeviceEnv('phoneArticle', 'android', '/phoneArticle');
  const phoneOffline = makeDeviceEnv('phoneOfflineArt', 'android', '/phoneOfflineArt');
  enableSyncOn(desk);
  enableSyncOn(phone);

  const img = makePictureBlob(2501, 180);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  const deId = 'img-de-art1';
  const baseRec = makeSceneRecord(deId, 'Zimmer', img.name, {
    lang: 'de',
    items: [
      { slot: 0, word: 'Tisch', article: 'der', meaning: '桌子', pos: 'n.m.', box: [100, 100, 300, 300], sentence: 'Der Tisch ist groß.' },
    ],
  });
  await M.saveVideoToDB(baseRec);

  const scenesA = M.buildPublishableScenes([baseRec]);
  const scenesNoArt = M.buildPublishableScenes([
    { ...baseRec, picture: { ...baseRec.picture, items: [{ ...baseRec.picture.items[0], article: undefined }] } },
  ]);
  check('T25 manifestScenesHash reflects article changes',
    M.manifestScenesHash(scenesA) !== M.manifestScenesHash(scenesNoArt));

  const parsedManifest = M.parsePictureManifest({
    v: M.PICTURE_MANIFEST_VERSION,
    at: 123,
    scenes: [
      ...scenesA,
      {
        id: 'img-ja-clean1',
        name: 'RoomJa',
        lang: 'ja',
        level: 'daily',
        image: img.name,
        rev: 1,
        items: [{ slot: 0, word: '机', article: 'la', meaning: '桌子', box: [100, 100, 300, 300] }],
      },
      {
        id: 'img-fr-clean1',
        name: 'RoomFr',
        lang: 'fr',
        level: 'daily',
        image: img.name,
        rev: 1,
        items: [
          { slot: 0, word: 'armoire', article: 'L’', meaning: '衣柜', box: [100, 100, 300, 300] },
          { slot: 1, word: 'chaise', article: 'notanarticle', meaning: '椅子', box: [400, 400, 600, 600] },
        ],
      },
    ],
  });
  check('T25 parsePictureManifest preserves valid article and sanitizes en/ja/invalid',
    parsedManifest?.scenes[0]?.items[0]?.article === 'der'
    && parsedManifest?.scenes[1]?.items[0]?.article === undefined
    && parsedManifest?.scenes[2]?.items[0]?.article === "l'"
    && parsedManifest?.scenes[2]?.items[1]?.article === undefined);

  // WebDAV sync desktop -> phone preserves article
  await runSyncOn(desk, { now: 2_490_000 });
  await runSyncOn(phone, { now: 2_491_000 });
  useDev(phone);
  const davCopied = await M.findVisiblePictureScene(deId);
  check('T25 WebDAV sync preserves article on phone',
    davCopied?.items[0]?.article === 'der' && davCopied?.items[0]?.pos === 'n.m.');

  // Offline JSON pack preserves article on a brand-new empty phone
  useDev(desk);
  const offlinePack = await M.exportOfflineSyncPack({
    platform: 'mac', ownDir: '/deskArticle', format: 'json', dest: '/tmp/t25.json', now: 2_500_000,
  });
  useDev(phoneOffline);
  check('T25 brand-new offline phone starts empty', (await M.findVisiblePictureScene(deId)) === null);
  const prev = await M.previewOfflineSyncPack({ kind: 'json', text: offlinePack.json }, {
    platform: 'android', ownDir: '/phoneOfflineArt', savePreSnapshot: async () => {}, now: () => 2_500_100,
  });
  await prev.apply();
  const copied = await M.findVisiblePictureScene(deId);
  check('T25 offline pack preserves article on brand-new offline phone',
    copied?.items[0]?.article === 'der' && copied?.items[0]?.pos === 'n.m.');
}

console.log(`PASS: test-sync-pictures (${passed} assertions)`);
