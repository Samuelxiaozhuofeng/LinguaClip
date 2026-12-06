/**
 * Edge-case tests for Stage A (30-day picture sync removal):
 * 1. Offline-pack-omitted images missing on WebDAV do not trigger repeated full syncs (`notFoundImages`),
 *    recover when desktop publishes a new manifest, and do not shadow shared images on another peer.
 * 2. Legacy `hidden: true` meta heals across ETag-match early exit, manifest-absent peer, and corrupt devices/ peer.
 * 3. No-ETag manifest retains notFoundImages; manual sync prefers non-404 peers; WebDAV rootDir switch clears stale 404s.
 *
 * Run with: node test-picture-sync-30d.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
const makePic = (seed, bytesLen = 96) => {
  const bytes = new Uint8Array(bytesLen);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  for (let i = 4; i < bytesLen; i++) bytes[i] = (seed * 37 + i * 13) & 0xff;
  return { bytes, name: `${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.jpg` };
};
const makeDev = (name, platform, ownDir) => ({
  name, platform, ownDir, dbs: new Map(), ls: new Map(), images: new Map(),
});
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
      abort() { this._done = true; queueMicrotask(() => this.onabort?.()); },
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

class MockDav {
  constructor(hideEtags = false) { this.files = new Map(); this.seq = 0; this.ops = []; this.hideEtags = hideEtags; }
  putText(rel, text, etag) { this.ops.push({ op: 'put_gz', path: rel }); this.files.set(rel, { bytes: new TextEncoder().encode(text), text, etag: etag ?? `"e-${++this.seq}"` }); }
  getText(rel) { this.ops.push({ op: 'get_gz', path: rel }); const f = this.files.get(rel); if (!f) throw new Error('sync:notfound'); return f.text; }
  putBytes(rel, bytes) { this.ops.push({ op: 'upload_pic', path: rel }); this.files.set(rel, { bytes: new Uint8Array(bytes), etag: `"e-${++this.seq}"` }); }
  getBytes(rel) { this.ops.push({ op: 'get_bytes', path: rel }); const f = this.files.get(rel); if (!f) throw new Error('sync:notfound'); return Buffer.from(f.bytes).toString('base64'); }
  del(rel) { this.ops.push({ op: 'del', path: rel }); this.files.delete(rel); }
  list(sub) {
    this.ops.push({ op: 'list', path: sub });
    const pfx = sub ? `${sub}/` : '', out = [], dirs = new Set();
    for (const [rel, f] of this.files) {
      if (!rel.startsWith(pfx)) continue;
      const rest = rel.slice(pfx.length), slash = rest.indexOf('/');
      if (slash >= 0) { const d = rest.slice(0, slash); if (!dirs.has(d)) { dirs.add(d); out.push({ name: d, size: 0, etag: null, isDir: true }); } }
      else if (rest) out.push({ name: rest, size: f.bytes.byteLength, etag: this.hideEtags ? null : f.etag, isDir: false });
    }
    return out;
  }
}

let dav = new MockDav();
let davByRoot = null;
let beforeGetGz = null;
const pickDav = c => (davByRoot?.get(c?.rootDir) ?? dav);
globalThis.__BRIDGE = {
  syncWebdavSupported: () => true,
  syncClipNetworkOk: async () => true,
  syncWebdavList: async (c, sub) => pickDav(c).list(sub),
  syncWebdavGetGz: async (c, rel) => { const t = pickDav(c).getText(rel); if (beforeGetGz) await beforeGetGz(rel); return t; },
  syncWebdavPutGz: async (c, rel, txt) => { pickDav(c).putText(rel, txt); },
  syncWebdavDelete: async (c, rel) => { pickDav(c).del(rel); },
  syncUploadPicture: async (c, rel, name) => { const b = activeDev.images.get(name); if (!b) throw new Error('sync:notfound'); pickDav(c).putBytes(rel, b); },
  syncWebdavGetBytes: async (c, rel) => pickDav(c).getBytes(rel),
  pictureFile: async name => (activeDev.images.has(name) ? `/own/images/${name}` : null),
  pictureB64: async name => Buffer.from(activeDev.images.get(name)).toString('base64'),
  syncWriteMergeJson: async (_d, j) => j,
};

const out = join(tmpdir(), `test-pic-30d-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/syncEngine.ts';
      export * from './utils/syncConfig.ts';
      export * from './utils/syncPack.ts';
      export * from './utils/syncPictures.ts';
      export * from './utils/picture/localCopies.ts';
      export * from './utils/fileSystemAccess.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /^\.\/desktop$|^\.\.\/desktop$|^\.\.\/platform\/desktop$/ }, () => ({ path: 'd', namespace: 's' }));
      b.onResolve({ filter: /@tauri-apps\/api/ }, () => ({ path: 't', namespace: 's' }));
      b.onLoad({ filter: /^d$/, namespace: 's' }, () => ({
        contents: `const B=globalThis.__BRIDGE;export const isDesktop=()=>false;export const syncWebdavTest=async()=>({ok:true,existingDevices:0});export const syncWebdavSupported=()=>B.syncWebdavSupported();export const syncClipNetworkOk=()=>B.syncClipNetworkOk();export const syncWebdavList=(...a)=>B.syncWebdavList(...a);export const syncWebdavGetGz=(...a)=>B.syncWebdavGetGz(...a);export const syncWebdavPutGz=(...a)=>B.syncWebdavPutGz(...a);export const syncWebdavDelete=(...a)=>B.syncWebdavDelete(...a);export const syncUploadPicture=(...a)=>B.syncUploadPicture(...a);export const syncWebdavGetBytes=(...a)=>B.syncWebdavGetBytes(...a);export const pictureFile=(...a)=>B.pictureFile(...a);export const pictureB64=(...a)=>B.pictureB64(...a);export const syncWriteMergeJson=(...a)=>B.syncWriteMergeJson(...a);export const syncRekeyFiles=async()=>{};export const syncUploadClipPack=async()=>[];export const syncDownloadClipPack=async()=>[];export const syncUploadAudio=async()=>null;export const syncDownloadAudio=async()=>null;export const readCacheText=async()=>null;export const writeCacheText=async()=>{};export const jaDictStatus=async()=>({installed:false});export const installJaDict=async()=>{};export const removeJaDict=async()=>{};export const readBinaryFile=async()=>null;export const onJaDictProgress=async()=>()=>{};export const syncWriteMergePack=async()=>'';export const syncReadMergePack=async()=>null;export const syncReadMergePackPicture=async()=>null;export const syncUnpackMergePack=async()=>[];export const syncListClips=async()=>[];export const syncPackClips=async()=>{};export const syncUnpackClips=async()=>[];`,
      }));
      b.onLoad({ filter: /^t$/, namespace: 's' }, () => ({ contents: 'export const invoke=async()=>null;' }));
    },
  }],
});
const M = await import(out);
const useDev = d => { activeDev = d; M.resetPictureDbForTest(); M.resetSyncEngineForTest?.(); };
const initSync = d => {
  useDev(d);
  M.saveSyncConfig({ enabled: true, preset: 'custom', url: 'https://dav.test/dav/', username: 'u', password: 'p', rootDir: 'LC', syncClips: false, wifiOnlyClips: false, wifiOnlyAudio: false, pictureToPhone: true });
  M.saveSyncState({ ...M.getSyncState(), initialized: true });
};
const sync = (d, opts) => {
  useDev(d);
  const { now, ...rest } = opts;
  return M.runWebDavSync({ platform: d.platform, ownDir: d.ownDir, savePreSnapshot: async () => {}, pathExists: async () => true, ...(now !== undefined ? { now: () => now } : {}), ...rest });
};
const applyPack = async (d, json, now) => (await M.previewOfflineSyncPack({ kind: 'json', text: json }, { platform: d.platform, ownDir: d.ownDir, savePreSnapshot: async () => {}, now: () => now })).apply();
const mkRec = (id, name, image, at) => ({
  id, displayName: name, videoFileName: `${name}.jpg`, videoPath: '', subtitleFileName: '', subtitleText: '',
  totalSubtitles: 0, dateAdded: at, lastPracticed: at, lang: 'en', mediaKind: 'image',
  picture: { image, items: [{ slot: 0, word: name.toLowerCase(), meaning: name, box: [10, 10, 200, 200] }], nextSlot: 1, rev: 1, level: 'daily' },
});

const DAY = 86_400_000, T0 = 1_700_000_000_000, T40 = T0 + 40 * DAY;

// 1. Offline-omitted image missing on WebDAV: no repeated merging/downloads; heals on newer manifest; shared peer still downloads.
{
  dav = new MockDav();
  const deskA = makeDev('deskA', 'mac', '/deskA');
  const deskC = makeDev('deskC', 'windows', '/deskC');
  const phone = makeDev('phone', 'android', '/phone');
  initSync(deskA); initSync(deskC); initSync(phone);
  const imgA = makePic(101, 200), imgB = makePic(102, 200);
  deskA.images.set(imgA.name, imgA.bytes);

  useDev(deskA);
  const deskAId = M.getSyncDeviceId();
  await M.saveVideoToDB(mkRec('img-en-a', 'SceneA', imgA.name, T0));
  await sync(deskA, { now: T0 });

  // 40d later deskA adds B offline and exports capped .json omitting imgB (imgB not on WebDAV yet).
  useDev(deskA);
  deskA.images.set(imgB.name, imgB.bytes);
  await M.saveVideoToDB(mkRec('img-en-b', 'SceneB', imgB.name, T40));
  const pack = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: '/deskA', format: 'json', dest: '/tmp/cap.json', now: T40, maxPictureJsonBytes: 1 });
  assert.equal(pack.omittedImages, 2);

  useDev(phone);
  const prev = await M.previewOfflineSyncPack({ kind: 'json', text: pack.json }, { platform: 'android', ownDir: '/phone', savePreSnapshot: async () => {}, now: () => T40 + 100 });
  await prev.apply();

  // Round 1: tries imgA & imgB; imgB gets sync:notfound -> recorded in notFoundImages; imgA downloads.
  dav.ops = [];
  await sync(phone, { now: T40 + 200, manual: false });
  useDev(phone);
  assert.equal((await M.listVisiblePictureScenes()).length, 1);
  assert.deepEqual((await M.getPicturePeerMeta(deskAId))?.notFoundImages, [imgB.name]);

  // Rounds 2 & 3: background sync early-exits cleanly without merging or fetching imgB again!
  for (let i = 0; i < 2; i++) {
    dav.ops = [];
    const phases = [];
    const unsub = M.subscribeSyncStatus(() => phases.push(M.getSyncRuntimeStatus().phase));
    const r = await sync(phone, { now: T40 + 1000 + i * 60_000, manual: false });
    unsub();
    assert.equal(r.status, 'ok');
    assert.equal(r.uploaded, false);
    assert.equal(phases.includes('merging'), false, `round ${i + 2} must not enter merging`);
    assert.equal(dav.ops.some(o => o.op === 'get_bytes' || o.op === 'get_gz'), false);
  }

  // Shared image on another WebDAV peer C still downloads despite deskA having imgB in notFoundImages.
  useDev(deskC);
  deskC.images.set(imgB.name, imgB.bytes);
  await M.saveVideoToDB(mkRec('img-en-c', 'SceneC', imgB.name, T40 + 3000));
  await sync(deskC, { now: T40 + 3000 });
  await sync(phone, { now: T40 + 4000, manual: false });
  useDev(phone);
  assert.equal((await M.listVisiblePictureScenes()).length, 3, 'all 3 scenes visible once deskC provides imgB');

  // Verify clearing on new manifest ETag directly with a fresh missing image imgD:
  const imgD = makePic(104, 200);
  useDev(deskA);
  deskA.images.set(imgD.name, imgD.bytes);
  await M.saveVideoToDB(mkRec('img-en-d', 'SceneD', imgD.name, T40 + 5000));
  const packD = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: '/deskA', format: 'json', dest: '/tmp/capD.json', now: T40 + 5000, maxPictureJsonBytes: 1 });
  useDev(phone);
  await (await M.previewOfflineSyncPack({ kind: 'json', text: packD.json }, { platform: 'android', ownDir: '/phone', savePreSnapshot: async () => {}, now: () => T40 + 5100 })).apply();
  await sync(phone, { now: T40 + 5200, manual: false });
  useDev(phone);
  assert.deepEqual((await M.getPicturePeerMeta(deskAId))?.notFoundImages, [imgD.name]);
  // Now deskA actually syncs to WebDAV -> publishes imgD + new manifest ETag -> phone heals & clears notFoundImages!
  await sync(deskA, { now: T40 + 6000 });
  await sync(phone, { now: T40 + 7000, manual: false });
  useDev(phone);
  const visAfter = await M.listVisiblePictureScenes();
  assert.equal(visAfter.some(s => s.id === 'img-en-d'), true);
  assert.equal((await M.getPicturePeerMeta(deskAId))?.notFoundImages, undefined);
}

// 2. Legacy `hidden: true` heals on (a) ETag-match early-exit, (b) no manifest on WebDAV, (c) corrupt devices/ snapshot.
{
  dav = new MockDav();
  const desk = makeDev('deskLeg', 'mac', '/deskLeg');
  const phone = makeDev('phoneLeg', 'android', '/phoneLeg');
  initSync(desk); initSync(phone);
  const img = makePic(201, 120);
  desk.images.set(img.name, img.bytes);
  useDev(desk);
  const deskId = M.getSyncDeviceId();
  await M.saveVideoToDB(mkRec('img-en-leg', 'Legacy', img.name, T0));
  await sync(desk, { now: T0 });
  await sync(phone, { now: T0 + 1000, manual: true });

  // (a) ETag matches -> bg sync clears hidden: true WITHOUT entering merging.
  useDev(phone);
  const metaA = await M.getPicturePeerMeta(deskId);
  await M.putPicturePeerMeta({ ...metaA, hidden: true });
  const phasesA = [];
  const uA = M.subscribeSyncStatus(() => phasesA.push(M.getSyncRuntimeStatus().phase));
  await sync(phone, { now: T40, manual: false });
  uA();
  useDev(phone);
  assert.equal(phasesA.includes('merging'), false, 'ETag-match legacy cleanup stays on early exit');
  assert.equal((await M.getPicturePeerMeta(deskId))?.hidden, false);
  assert.equal((await M.listVisiblePictureScenes()).length, 1);

  // (b) No pictures/<id>.json.gz on WebDAV -> bg sync clears hidden: true cleanly.
  dav.files.delete(`pictures/${deskId}.json.gz`);
  await M.putPicturePeerMeta({ ...(await M.getPicturePeerMeta(deskId)), hidden: true });
  await sync(phone, { now: T40 + 1000, manual: false });
  useDev(phone);
  assert.equal((await M.getPicturePeerMeta(deskId))?.hidden, false);
  assert.equal((await M.listVisiblePictureScenes()).length, 1);

  // (c) Corrupt devices/<id>.json.gz (skipped by pullPeers) -> bg sync STILL clears hidden: true and keeps scenes.
  dav.putText(`pictures/${deskId}.json.gz`, JSON.stringify({ v: 1, at: T0, scenes: [] }));
  dav.putText(`devices/${deskId}.json.gz`, '{corrupt-json');
  await M.putPicturePeerMeta({ ...(await M.getPicturePeerMeta(deskId)), hidden: true });
  await sync(phone, { now: T40 + 2000, manual: false });
  useDev(phone);
  assert.equal((await M.getPicturePeerMeta(deskId))?.hidden, false);
  assert.equal((await M.listVisiblePictureScenes()).length, 1);
}

// 3. No-ETag WebDAV manifest: `parsed.at <= appliedAt` preserves `notFoundImages` (no repeated image GETs).
{
  dav = new MockDav(true);
  const desk = makeDev('deskNoEtag', 'mac', '/deskNoEtag');
  const phone = makeDev('phoneNoEtag', 'android', '/phoneNoEtag');
  initSync(desk); initSync(phone);
  const imgA = makePic(301, 150), imgB = makePic(302, 150);
  desk.images.set(imgA.name, imgA.bytes);
  useDev(desk);
  const deskId = M.getSyncDeviceId();
  await M.saveVideoToDB(mkRec('img-en-ne1', 'NE1', imgA.name, T0));
  await sync(desk, { now: T0 });
  desk.images.set(imgB.name, imgB.bytes);
  await M.saveVideoToDB(mkRec('img-en-ne2', 'NE2', imgB.name, T40));
  const pack = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: '/deskNoEtag', format: 'json', dest: '/tmp/ne.json', now: T40, maxPictureJsonBytes: 1 });
  useDev(phone);
  await applyPack(phone, pack.json, T40 + 100);
  await sync(phone, { now: T40 + 200, manual: false });
  useDev(phone);
  assert.deepEqual((await M.getPicturePeerMeta(deskId))?.notFoundImages, [imgB.name]);
  for (let i = 0; i < 2; i++) {
    dav.ops = [];
    await sync(phone, { now: T40 + 1000 + i * 60_000, manual: false });
    assert.equal(dav.ops.some(o => o.op === 'get_bytes'), false, `no-ETag round ${i + 2} must not re-GET imgB`);
  }
  useDev(phone);
  assert.deepEqual((await M.getPicturePeerMeta(deskId))?.notFoundImages, [imgB.name]);
}

// 4. Manual sync picks healthy peer C over 404 peer A when A sorts before C for the same image hash.
{
  dav = new MockDav();
  const d1 = makeDev('d1', 'mac', '/d1'), d2 = makeDev('d2', 'windows', '/d2'), phone = makeDev('phoneMan', 'android', '/phoneMan');
  initSync(d1); initSync(d2); initSync(phone);
  useDev(d1); const id1 = M.getSyncDeviceId();
  useDev(d2); const id2 = M.getSyncDeviceId();
  const [deskA, deskAId, deskC, deskCId] = id1 < id2 ? [d1, id1, d2, id2] : [d2, id2, d1, id1];
  const imgShared = makePic(401, 160);
  deskA.images.set(imgShared.name, imgShared.bytes);
  useDev(deskA); await M.saveVideoToDB(mkRec('img-en-sa', 'SharedA', imgShared.name, T0)); await sync(deskA, { now: T0 });
  dav.del(`pictures/${deskAId}/${imgShared.name}`);
  await sync(phone, { now: T0 + 1000, manual: false });
  useDev(phone);
  assert.deepEqual((await M.getPicturePeerMeta(deskAId))?.notFoundImages, [imgShared.name]);
  assert.equal((await M.listVisiblePictureScenes()).length, 0);

  useDev(deskC); deskC.images.set(imgShared.name, imgShared.bytes);
  await M.saveVideoToDB(mkRec('img-en-sc', 'SharedC', imgShared.name, T0 + 2000));
  await sync(deskC, { now: T0 + 2000 });
  dav.ops = [];
  await sync(phone, { now: T0 + 3000, manual: true });
  useDev(phone);
  const gets = dav.ops.filter(o => o.op === 'get_bytes').map(o => o.path);
  assert.equal(gets.includes(`pictures/${deskCId}/${imgShared.name}`), true);
  assert.equal(gets.includes(`pictures/${deskAId}/${imgShared.name}`), false);
  assert.equal((await M.listVisiblePictureScenes()).length, 2);
}

// 5. Switching WebDAV rootDir clears stale `notFoundImages` even when manifest ETag matches.
{
  const dav1 = new MockDav(), dav2 = new MockDav();
  davByRoot = new Map([['LC', dav1], ['LC2', dav2]]);
  try {
    const desk = makeDev('deskRoot', 'mac', '/deskRoot'), phone = makeDev('phoneRoot', 'android', '/phoneRoot');
    initSync(desk); initSync(phone);
    const imgX = makePic(501, 160); desk.images.set(imgX.name, imgX.bytes);
    useDev(desk); const deskId = M.getSyncDeviceId();
    await M.saveVideoToDB(mkRec('img-en-rx', 'RootX', imgX.name, T0));
    await sync(desk, { now: T0 });
    dav1.del(`pictures/${deskId}/${imgX.name}`);
    await sync(phone, { now: T0 + 1000, manual: false });
    useDev(phone);
    assert.deepEqual((await M.getPicturePeerMeta(deskId))?.notFoundImages, [imgX.name]);

    for (const rel of [`devices/${deskId}.json.gz`, `pictures/${deskId}.json.gz`]) {
      const f = dav1.files.get(rel);
      dav2.files.set(rel, { bytes: new Uint8Array(f.bytes), text: f.text, etag: f.etag });
    }
    dav2.putBytes(`pictures/${deskId}/${imgX.name}`, imgX.bytes);
    M.saveSyncConfig({ ...M.getSyncConfig(), rootDir: 'LC2' });
    dav2.ops = [];
    await sync(phone, { now: T0 + 2000, manual: false });
    useDev(phone);
    assert.equal(dav2.ops.some(o => o.op === 'get_bytes' && o.path === `pictures/${deskId}/${imgX.name}`), true);
    assert.equal((await M.listVisiblePictureScenes()).length, 1);
    assert.equal((await M.getPicturePeerMeta(deskId))?.notFoundImages, undefined);
  } finally { davByRoot = null; }
}

// 6. Delayed WebDAV manifest (`T10`) arriving after an offline pack (`T40`) must NOT roll back `appliedAt` or delete `New`.
{
  dav = new MockDav();
  const desk = makeDev('deskRace', 'mac', '/deskRace'), phone = makeDev('phoneRace', 'android', '/phoneRace');
  initSync(desk); initSync(phone);
  const imgOld = makePic(601, 140), imgNew = makePic(602, 140);
  desk.images.set(imgOld.name, imgOld.bytes);
  useDev(desk); const deskId = M.getSyncDeviceId();
  const recOld = mkRec('img-en-rold', 'Old', imgOld.name, T0);
  await M.saveVideoToDB(recOld); await sync(desk, { now: T0 });
  await sync(phone, { now: T0 + 1000, manual: false });
  dav.putText(`pictures/${deskId}.json.gz`, JSON.stringify({
    v: 1, at: T0 + 10_000, scenes: [{ id: recOld.id, name: 'Old', lang: 'en', level: 'daily', image: imgOld.name, rev: 1, items: recOld.picture.items }],
  }));
  useDev(desk); desk.images.set(imgNew.name, imgNew.bytes);
  await M.saveVideoToDB(mkRec('img-en-rnew', 'New', imgNew.name, T40));
  const pack = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: '/deskRace', format: 'json', dest: '/tmp/race.json', now: T40 });
  useDev(phone);
  beforeGetGz = async rel => { if (rel === `pictures/${deskId}.json.gz`) { beforeGetGz = null; await applyPack(phone, pack.json, T40 + 50); } };
  try { await sync(phone, { now: T40 + 100, manual: false }); } finally { beforeGetGz = null; }
  useDev(phone);
  assert.equal((await M.getPicturePeerMeta(deskId))?.appliedAt, T40);
  await M.putPicturePeerMeta({ from: deskId, appliedAt: T0, etag: '"e-stale"', hidden: false, readFailed: true, notFoundImages: [imgNew.name] });
  assert.equal((await M.getPicturePeerMeta(deskId))?.appliedAt, T40, 'monotonic putPicturePeerMeta never rolls back');
  assert.equal((await M.getPicturePeerMeta(deskId))?.notFoundImages, undefined);
  dav.putText(`pictures/${deskId}.json.gz`, JSON.stringify({ v: 1, at: T0 + 20_000, scenes: [] }));
  await sync(phone, { now: T40 + 200, manual: false });
  useDev(phone);
  assert.equal((await M.listVisiblePictureScenes()).length, 2);
  assert.notEqual(await M.getPictureImageBlob(imgNew.name), null);
}

// 7. Switching `rootDir` clears old ETag so a new directory publishing the same ETag string still applies.
{
  const dav1 = new MockDav(), dav2 = new MockDav();
  davByRoot = new Map([['LC', dav1], ['LC2', dav2]]);
  try {
    const desk = makeDev('deskEtagRoot', 'mac', '/deskER'), phone = makeDev('phoneEtagRoot', 'android', '/phoneER');
    initSync(desk); initSync(phone);
    const img = makePic(701, 140); desk.images.set(img.name, img.bytes);
    useDev(desk); const deskId = M.getSyncDeviceId();
    await M.saveVideoToDB(mkRec('img-en-er', 'OldRoot', img.name, T0)); await sync(desk, { now: T0 });
    const oldEtag = dav1.files.get(`pictures/${deskId}.json.gz`).etag;
    await sync(phone, { now: T0 + 1000, manual: false });
    const devSnap = dav1.files.get(`devices/${deskId}.json.gz`);
    dav2.files.set(`devices/${deskId}.json.gz`, { bytes: new Uint8Array(devSnap.bytes), text: devSnap.text, etag: devSnap.etag });
    M.saveSyncConfig({ ...M.getSyncConfig(), rootDir: 'LC2' });
    await sync(phone, { now: T0 + 2000, manual: true });
    dav2.putText(`pictures/${deskId}.json.gz`, JSON.stringify({ v: 1, at: T0 + 5000, scenes: [] }), oldEtag);
    await sync(phone, { now: T0 + 6000, manual: false });
    useDev(phone);
    assert.equal((await M.listVisiblePictureScenes()).length, 0);
  } finally { davByRoot = null; }
}

// 8. No-ETag WebDAV publishing a newer manifest whose `at === appliedAt` clears stale 404s from an older WebDAV manifest.
{
  dav = new MockDav(true);
  const desk = makeDev('deskNoEtagUp', 'mac', '/deskNEU'), phone = makeDev('phoneNoEtagUp', 'android', '/phoneNEU');
  initSync(desk); initSync(phone);
  const imgA = makePic(801, 140), imgB = makePic(802, 140); desk.images.set(imgA.name, imgA.bytes);
  useDev(desk); const deskId = M.getSyncDeviceId();
  await M.saveVideoToDB(mkRec('img-en-neu1', 'A', imgA.name, T0)); await sync(desk, { now: T0 });
  desk.images.set(imgB.name, imgB.bytes); await M.saveVideoToDB(mkRec('img-en-neu2', 'B', imgB.name, T40));
  const pack = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: '/deskNEU', format: 'json', dest: '/tmp/neu.json', now: T40, maxPictureJsonBytes: 1 });
  useDev(phone); await applyPack(phone, pack.json, T40 + 50);
  await sync(phone, { now: T40 + 100, manual: false });
  useDev(phone);
  assert.deepEqual((await M.getPicturePeerMeta(deskId))?.notFoundImages, [imgB.name]);

  useDev(desk); await sync(desk, { now: T40 });
  const m = JSON.parse(dav.files.get(`pictures/${deskId}.json.gz`).text);
  m.at = T40; dav.putText(`pictures/${deskId}.json.gz`, JSON.stringify(m));
  await sync(phone, { now: T40 + 500, manual: false });
  useDev(phone);
  assert.equal((await M.listVisiblePictureScenes()).length, 2);
  assert.equal((await M.getPicturePeerMeta(deskId))?.notFoundImages, undefined);
}

// 9. Manual sync retries all peers sequentially when ALL peers previously recorded 404 for the same hash.
{
  dav = new MockDav();
  const d1 = makeDev('m1', 'mac', '/m1'), d2 = makeDev('m2', 'windows', '/m2'), phone = makeDev('pm', 'android', '/pm');
  initSync(d1); initSync(d2); initSync(phone);
  useDev(d1); const id1 = M.getSyncDeviceId();
  useDev(d2); const id2 = M.getSyncDeviceId();
  const [deskA, deskAId, deskC, deskCId] = id1 < id2 ? [d1, id1, d2, id2] : [d2, id2, d1, id1];
  const img = makePic(901, 140);
  deskA.images.set(img.name, img.bytes); deskC.images.set(img.name, img.bytes);
  useDev(deskA); await M.saveVideoToDB(mkRec('img-en-m1', 'M1', img.name, T0)); await sync(deskA, { now: T0 });
  useDev(deskC); await M.saveVideoToDB(mkRec('img-en-m2', 'M2', img.name, T0 + 100)); await sync(deskC, { now: T0 + 100 });
  dav.del(`pictures/${deskAId}/${img.name}`); dav.del(`pictures/${deskCId}/${img.name}`);
  await sync(phone, { now: T0 + 500, manual: false });
  await sync(phone, { now: T0 + 600, manual: false });
  useDev(phone);
  assert.deepEqual((await M.getPicturePeerMeta(deskAId))?.notFoundImages, [img.name]);
  assert.deepEqual((await M.getPicturePeerMeta(deskCId))?.notFoundImages, [img.name]);
  assert.equal((await M.listVisiblePictureScenes()).length, 0);
  dav.putBytes(`pictures/${deskCId}/${img.name}`, img.bytes);
  dav.ops = [];
  await sync(phone, { now: T0 + 1000, manual: true });
  useDev(phone);
  const gets9 = dav.ops.filter(o => o.op === 'get_bytes').map(o => o.path);
  assert.deepEqual(gets9, [`pictures/${deskAId}/${img.name}`, `pictures/${deskCId}/${img.name}`]);
  assert.equal((await M.listVisiblePictureScenes()).length, 2);
}

console.log('PASS: test-picture-sync-30d');
