/**
 * Stage B unit/integration tests: phone-only picture capture (`local:self`),
 * ID isolation, toggle gating, WebDAV/offline sync isolation, shared-image delete safety,
 * review card preservation, and 5 MB / 25 MB SHA-256 backup limits.
 * Run with: node mobile/test-picture-capture.mjs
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
  for (let i = 4; i < bytesLen; i++) bytes[i] = (seed * 41 + i * 17) & 0xff;
  return { bytes, name: `${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}.jpg` };
};
const makeDev = (name, platform, ownDir) => ({ name, platform, ownDir, dbs: new Map(), ls: new Map(), images: new Map() });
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

class MockDav {
  constructor() { this.files = new Map(); this.seq = 0; this.ops = []; }
  putText(rel, txt) { this.ops.push({ op: 'put_gz', path: rel }); this.files.set(rel, { bytes: new TextEncoder().encode(txt), text: txt, etag: `"e-${++this.seq}"` }); }
  getText(rel) { this.ops.push({ op: 'get_gz', path: rel }); const f = this.files.get(rel); if (!f) throw new Error('sync:notfound'); return f.text; }
  putBytes(rel, b) { this.ops.push({ op: 'upload_pic', path: rel }); this.files.set(rel, { bytes: new Uint8Array(b), etag: `"e-${++this.seq}"` }); }
  getBytes(rel) { this.ops.push({ op: 'get_bytes', path: rel }); const f = this.files.get(rel); if (!f) throw new Error('sync:notfound'); return Buffer.from(f.bytes).toString('base64'); }
  del(rel) { this.ops.push({ op: 'del', path: rel }); this.files.delete(rel); }
  list(sub) {
    const pfx = sub ? `${sub}/` : '', out = [], dirs = new Set();
    for (const [rel, f] of this.files) {
      if (!rel.startsWith(pfx)) continue;
      const rest = rel.slice(pfx.length), slash = rest.indexOf('/');
      if (slash >= 0) { const d = rest.slice(0, slash); if (!dirs.has(d)) { dirs.add(d); out.push({ name: d, size: 0, etag: null, isDir: true }); } }
      else if (rest) out.push({ name: rest, size: f.bytes.byteLength, etag: f.etag, isDir: false });
    }
    return out;
  }
}
const dav = new MockDav();
globalThis.__BRIDGE = {
  syncWebdavSupported: () => true,
  syncClipNetworkOk: async () => true,
  syncWebdavList: async (_c, sub) => dav.list(sub),
  syncWebdavGetGz: async (_c, rel) => dav.getText(rel),
  syncWebdavPutGz: async (_c, rel, txt) => { dav.putText(rel, txt); },
  syncWebdavDelete: async (_c, rel) => { dav.del(rel); },
  syncUploadPicture: async (_c, rel, name) => { const b = activeDev.images.get(name); if (!b) throw new Error('sync:notfound'); dav.putBytes(rel, b); },
  syncWebdavGetBytes: async (_c, rel) => dav.getBytes(rel),
  pictureFile: async name => (activeDev.images.has(name) ? `/own/images/${name}` : null),
  pictureB64: async name => Buffer.from(activeDev.images.get(name)).toString('base64'),
  syncWriteMergeJson: async (_d, j) => j,
};

const out = join(tmpdir(), `test-pic-cap-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/picture/ids.ts';
      export * from './utils/picture/localCopies.ts';
      export * from './utils/picture/mobileBackup.ts';
      export * from './utils/picture/cards.ts';
      export * from './utils/picture/vision.ts';
      export * from './utils/backup.ts';
      export * from './utils/syncEngine.ts';
      export * from './utils/syncConfig.ts';
      export * from './utils/syncPack.ts';
      export * from './utils/syncPictures.ts';
      export * from './utils/review.ts';
      export * from './utils/fileSystemAccess.ts';
      export * from './utils/storage.ts';
      export * from './mobile/backup.ts';
      export { snapshot, describe as describeRestoreError } from './mobile/restore.ts';
      export * from './mobile/restorePlan.ts';
      export * from './mobile/picture/mobileCapturePref.ts';
      export * from './mobile/picture/mobileCapture.ts';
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
        contents: `const B=globalThis.__BRIDGE;export const isDesktop=()=>false;export const syncWebdavTest=async()=>({ok:true,existingDevices:0});export const syncWebdavSupported=()=>B.syncWebdavSupported();export const syncClipNetworkOk=()=>B.syncClipNetworkOk();export const syncWebdavList=(...a)=>B.syncWebdavList(...a);export const syncWebdavGetGz=(...a)=>B.syncWebdavGetGz(...a);export const syncWebdavPutGz=(...a)=>B.syncWebdavPutGz(...a);export const syncWebdavDelete=(...a)=>B.syncWebdavDelete(...a);export const syncUploadPicture=(...a)=>B.syncUploadPicture(...a);export const syncWebdavGetBytes=(...a)=>B.syncWebdavGetBytes(...a);export const pictureFile=(...a)=>B.pictureFile(...a);export const pictureB64=(...a)=>B.pictureB64(...a);export const syncWriteMergeJson=(...a)=>B.syncWriteMergeJson(...a);export const syncRekeyFiles=async()=>{};export const syncUploadClipPack=async()=>[];export const syncDownloadClipPack=async()=>[];export const syncUploadAudio=async()=>null;export const syncDownloadAudio=async()=>null;export const readCacheText=async()=>null;export const writeCacheText=async()=>{};export const jaDictStatus=async()=>({installed:false});export const installJaDict=async()=>{};export const removeJaDict=async()=>{};export const readBinaryFile=async()=>null;export const onJaDictProgress=async()=>()=>{};export const syncWriteMergePack=async()=>'';export const syncReadMergePack=async()=>null;export const syncReadMergePackPicture=async()=>null;export const syncUnpackMergePack=async()=>[];export const syncListClips=async()=>[];export const syncPackClips=async()=>{};export const syncUnpackClips=async()=>[];export const prepareAndroidRestore=async()=>{};export const exportAndroidBackupZip=async()=>null;export const pickAndroidBackup=async()=>null;export const unpackAndroidZip=async()=>0;export const cleanupAndroidStagedZip=async()=>{};export const keepAudioIdent=(...a)=>keepAudioProbe(...a);export const keepVisualMake=async()=>{throw new Error('keep: unsupported');};export const keepAudioProbe=async()=>{throw new Error('keep: unsupported');};export const keepAudioCut=async()=>{throw new Error('keep: unsupported');};export const keepAudioCancel=async()=>{throw new Error('keep: unsupported');};export const keepAudioVerify=async()=>{throw new Error('keep: unsupported');};export const keepAudioCommit=async()=>{throw new Error('keep: unsupported');};export const keepAudioCleanParts=async()=>{throw new Error('keep: unsupported');};export const keepAudioList=async()=>{throw new Error('keep: unsupported');};export const keepAudioRemove=async()=>{throw new Error('keep: unsupported');};export const backupKeptAudio=async()=>{throw new Error('keep: unsupported');};export const backupKeptCheck=async()=>{throw new Error('keep: unsupported');};export const backupWriteKept=async()=>{throw new Error('keep: unsupported');};export const backupKeptStage=async()=>{throw new Error('keep: unsupported');};export const backupKeptPromote=async()=>{throw new Error('keep: unsupported');};export const keepAudioVerifyStaged=async()=>{throw new Error('keep: unsupported');};export const keptAudioPath=async()=>{throw new Error('keep: unsupported');};export const keepAudioWhere=async()=>{throw new Error('keep: unsupported');};export const keepAudioAuthorize=async()=>{throw new Error('keep: unsupported');};export const keepAudioTrash=async()=>{throw new Error('keep: unsupported');};export const keepAudioPresence=async()=>{throw new Error('keep: unsupported');};export const syncKeepUpload=async()=>{throw new Error('keep: unsupported');};export const syncKeepDownload=async()=>{throw new Error('keep: unsupported');};`,
      }));
      b.onLoad({ filter: /^t$/, namespace: 's' }, () => ({ contents: 'export const invoke=async()=>null;export const fetch=(...a)=>globalThis.fetch(...a);' }));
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
const sync = (d, opts = {}) => {
  useDev(d);
  const { now, ...rest } = opts;
  return M.runWebDavSync({ platform: d.platform, ownDir: d.ownDir, savePreSnapshot: async () => {}, pathExists: async () => true, ...(now !== undefined ? { now: () => now } : {}), ...rest });
};
const T0 = 1_700_000_000_000;

// 1. Mobile ID namespace isolation.
{
  const seen = new Set();
  for (let i = 0; i < 60; i++) {
    const mid = M.newMobilePictureId('ja');
    assert.equal(M.isMobilePictureId(mid), true);
    assert.equal(M.isPictureId(mid), true);
    assert.equal(M.langFromPictureId(mid), 'ja');
    seen.add(mid);
    const did = M.newPictureId('ja');
    assert.equal(M.isMobilePictureId(did), false);
    assert.equal(seen.has(did), false);
  }
}

// 2. Capture pref defaults OFF, emits notifications, and respects pictureWords master flag.
{
  const d = makeDev('pref', 'android', '/pref');
  useDev(d);
  assert.equal(M.getMobileCaptureOn(), false);
  assert.equal(M.isMobileCaptureEnabled(), false);
  let fires = 0;
  let cfgFires = 0;
  const unsub = M.subscribeMobileCapturePref(() => { fires++; });
  const unsubCfg = M.subscribePracticeConfig(() => { cfgFires++; });
  M.setMobileCaptureOn(true);
  assert.equal(fires, 1);
  assert.equal(M.getMobileCaptureOn(), true);
  assert.equal(M.isMobileCaptureEnabled(), true);
  M.setPracticeFlag('pictureWords', false);
  assert.equal(cfgFires, 1);
  assert.equal(M.isMobileCaptureEnabled(), false);
  M.setPracticeFlag('pictureWords', true);
  assert.equal(cfgFires, 2);
  assert.equal(M.isMobileCaptureEnabled(), true);
  M.setMobileCaptureOn(false);
  unsubCfg();
  unsub();
}

// 3. createMobilePictureScene (config check, abort, fallback date name, IDB persistence).
{
  const d = makeDev('cap', 'android', '/cap');
  useDev(d);
  const img = makePic(11, 200);
  await assert.rejects(
    M.createMobilePictureScene({ blob: new Blob([img.bytes]), name: 'Kitchen', lang: 'en', level: 'daily' }),
    e => e instanceof M.PictureVisionError && e.code === 'no_config',
  );
  d.ls.set('linguaclip_ai_config', JSON.stringify({ provider: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-valid-1234', model: 'gpt-4o-mini' }));
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    M.createMobilePictureScene({ blob: new Blob([img.bytes]), name: 'Aborted', lang: 'en', level: 'daily', signal: ctrl.signal }),
    e => e?.code === 'aborted',
  );

  const created = await M.createMobilePictureScene({
    blob: new Blob([img.bytes]),
    lang: 'en',
    level: 'advanced',
    now: Date.UTC(2026, 11, 5, 10, 0, 0),
    normalize: async () => ({ imageName: img.name, jpegBlob: new Blob([img.bytes], { type: 'image/jpeg' }), visionB64: '', imgW: 400, imgH: 300 }),
    detect: async () => ({
      items: [{ word: 'kettle', meaning: '水壶', box: [10, 20, 200, 300], sentence: 'Boil the kettle.' }],
      droppedBoxes: 0,
      model: 'mock',
    }),
  });
  assert.equal(created.from, M.LOCAL_PICTURE_FROM);
  assert.equal(M.isLocalPictureScene(created), true);
  assert.equal(M.isMobilePictureId(created.id), true);
  assert.equal(created.name, '2026-12-05');
  assert.equal(created.level, 'advanced');
  assert.equal((await M.listVisiblePictureScenes()).some(s => s.id === created.id), true);
  assert.equal((await M.listLocalPictureScenes()).length, 1);
}

// 4. WebDAV & offline sync strict isolation: local:self never uploaded, snapped, or deleted when desktop empties/vanishes.
{
  const desk = makeDev('deskIso', 'mac', '/deskIso'), phone = makeDev('phoneIso', 'android', '/phoneIso');
  initSync(desk); initSync(phone);
  const imgDesk = makePic(21, 180), imgLocal = makePic(22, 180);
  desk.images.set(imgDesk.name, imgDesk.bytes);
  useDev(desk); const deskId = M.getSyncDeviceId();
  await M.saveVideoToDB({
    id: M.newPictureId('en'), displayName: 'DeskScene', videoFileName: 'd.jpg', videoPath: '', subtitleFileName: '', subtitleText: '',
    totalSubtitles: 0, dateAdded: T0, lastPracticed: T0, lang: 'en', mediaKind: 'image',
    picture: { image: imgDesk.name, items: [{ slot: 0, word: 'desk', meaning: '桌子', box: [1, 1, 50, 50] }], nextSlot: 1, rev: 1, level: 'daily' },
  });
  await sync(desk, { now: T0 });
  await sync(phone, { now: T0 + 1000, manual: true });

  useDev(phone);
  const localId = M.newMobilePictureId('en');
  await M.saveLocalPictureScene({
    id: localId, name: 'PhoneOnly', lang: 'en', level: 'daily', image: imgLocal.name, rev: 1,
    items: [{ slot: 0, word: 'mug', meaning: '马克杯', box: [5, 5, 80, 80] }],
  }, new Blob([imgLocal.bytes], { type: 'image/jpeg' }), T0 + 2000);
  await M.addPictureCard({ id: localId, name: 'PhoneOnly', lang: 'en' }, { slot: 0, word: 'mug', meaning: '马克杯', box: [5, 5, 80, 80] });

  // Guards on localCopies API (including missing image row belonging to local:self)
  const imgGhost = makePic(23, 180);
  const ghostId = M.newMobilePictureId('en');
  storeMeta(phone, M.PICTURE_COPIES_DB, 'scenes', 'key').map.set(`${M.LOCAL_PICTURE_FROM}|${ghostId}`, {
    key: `${M.LOCAL_PICTURE_FROM}|${ghostId}`, from: M.LOCAL_PICTURE_FROM, at: T0 + 2100,
    id: ghostId, name: 'Ghost', lang: 'en', level: 'daily', image: imgGhost.name, rev: 1,
    items: [{ slot: 0, word: 'ghost', meaning: '幽灵', box: [1, 1, 20, 20] }],
  });
  await assert.rejects(M.replacePeerScenes(M.LOCAL_PICTURE_FROM, T0, []), /reserved_local_from/);
  assert.equal(await M.removePeerCopies(M.LOCAL_PICTURE_FROM), 0);
  assert.equal((await M.getMissingPictureImages()).some(x => x.from === M.LOCAL_PICTURE_FROM || x.image === imgGhost.name), false);
  await M.deleteLocalPictureScene(ghostId);

  // Desktop turns off pictureToPhone & disappears -> phone sync deletes desktop copy ONLY; phone never uploads imgLocal or localId!
  dav.ops = [];
  useDev(desk); M.saveSyncConfig({ ...M.getSyncConfig(), pictureToPhone: false });
  await sync(desk, { now: T0 + 3000 });
  await sync(phone, { now: T0 + 4000, manual: false });
  dav.del(`devices/${deskId}.json.gz`);
  await sync(phone, { now: T0 + 5000, manual: false });
  for (const [rel, f] of dav.files) {
    assert.equal(rel.includes(imgLocal.name), false);
    if (f.text) assert.equal(f.text.includes(imgLocal.name), false, 'image filename never serialized to WebDAV');
    if (rel.startsWith('devices/')) {
      const snap = JSON.parse(f.text);
      assert.equal((snap.videos ?? []).some(v => v.id === localId), false, 'mobile snapshot videos must not contain image record');
    }
  }
  useDev(phone);
  const vis = await M.listVisiblePictureScenes();
  assert.deepEqual(vis.map(v => v.id), [localId]);
  assert.notEqual(await M.getPictureImageBlob(imgLocal.name), null);
  assert.equal(await M.getPictureImageBlob(imgDesk.name), null);

  // Offline pack import never deletes local:self.
  useDev(desk); M.saveSyncConfig({ ...M.getSyncConfig(), pictureToPhone: true });
  const pack = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: '/deskIso', format: 'json', dest: '/tmp/iso.json', now: T0 + 6000 });
  useDev(phone);
  await (await M.previewOfflineSyncPack({ kind: 'json', text: pack.json }, { platform: 'android', ownDir: '/phoneIso', savePreSnapshot: async () => {}, now: () => T0 + 7000 })).apply();
  assert.equal((await M.listLocalPictureScenes()).length, 1);
  assert.equal((await M.readAll()).cards.some(c => c.videoId === localId), true);
}

// 5. Shared-hash deletion safety & review card preservation.
{
  const d = makeDev('delSafe', 'android', '/delSafe');
  useDev(d);
  const shared = makePic(31, 150), uniq = makePic(32, 150);
  const deskScene = { id: M.newPictureId('fr'), name: 'Desk', lang: 'fr', level: 'daily', image: shared.name, rev: 1, items: [{ slot: 0, word: 'chat', meaning: '猫', box: [1, 1, 50, 50] }] };
  await M.replacePeerScenes('desk-peer', T0, [deskScene]);
  await M.savePictureImage(shared.name, new Blob([shared.bytes], { type: 'image/jpeg' }));

  const locSharedId = M.newMobilePictureId('fr'), locUniqId = M.newMobilePictureId('fr');
  await M.saveLocalPictureScene({ ...deskScene, id: locSharedId, name: 'LocalShared' }, new Blob([shared.bytes], { type: 'image/jpeg' }), T0 + 100);
  await M.saveLocalPictureScene({
    id: locUniqId, name: 'LocalUniq', lang: 'fr', level: 'daily', image: uniq.name, rev: 1,
    items: [{ slot: 0, word: 'pain', meaning: '面包', box: [2, 2, 60, 60] }],
  }, new Blob([uniq.bytes], { type: 'image/jpeg' }), T0 + 200);
  await M.addPictureCard({ id: locUniqId, name: 'LocalUniq', lang: 'fr' }, { slot: 0, word: 'pain', meaning: '面包', box: [2, 2, 60, 60] });

  const inFlight = makePic(33, 150);
  await M.savePictureImage(inFlight.name, new Blob([inFlight.bytes], { type: 'image/jpeg' }));

  assert.equal(await M.deleteLocalPictureScene(locSharedId), true);
  assert.notEqual(await M.getPictureImageBlob(shared.name), null, 'shared desktop image kept when local scene deleted');
  assert.notEqual(await M.getPictureImageBlob(inFlight.name), null, 'in-flight image kept on deleteLocalPictureScene');
  assert.equal(await M.deleteLocalPictureScene(locUniqId), true);
  assert.equal(await M.getPictureImageBlob(uniq.name), null, 'unreferenced local image deleted');
  assert.notEqual(await M.getPictureImageBlob(inFlight.name), null, 'in-flight image kept when local image deleted');
  assert.equal((await M.readAll()).cards.some(c => c.videoId === locUniqId && c.word === 'pain'), true, 'review card survives local scene delete');
  assert.equal(await M.deleteLocalPictureScene('img-fr-m-00000000-0000-4000-8000-000000000000'), false);
}

// 6. Backup export/import: excludes desktop copies, deduplicates shared hashes, caps 5 MB / 25 MB & rejects tampering.
{
  const d = makeDev('bkCap', 'android', '/bkCap');
  useDev(d);
  const deskImg = makePic(41, 150);
  await M.replacePeerScenes('desk-cache', T0, [{ id: M.newPictureId('en'), name: 'Cache', lang: 'en', level: 'daily', image: deskImg.name, rev: 1, items: [{ slot: 0, word: 'a', meaning: 'b', box: [1, 1, 20, 20] }] }]);
  await M.savePictureImage(deskImg.name, new Blob([deskImg.bytes], { type: 'image/jpeg' }));

  // 6 distinct ~4.5 MB images = 27 MB > 25 MB cap -> oldest 1 scene omitted, newest 5 (22.5 MB) fit without decoding omitted blob.
  const bigIds = [];
  for (let i = 0; i < 6; i++) {
    const big = makePic(50 + i, 4_500_000);
    const id = M.newMobilePictureId('en');
    bigIds.push(id);
    await M.saveLocalPictureScene({
      id, name: `Big-${i}`, lang: 'en', level: 'daily', image: big.name, rev: 1,
      items: [{ slot: 0, word: `w${i}`, meaning: `m${i}`, box: [10, 10, 80, 80] }],
    }, new Blob([big.bytes], { type: 'image/jpeg' }), T0 + i * 1000);
  }
  const origArrayBuffer = Blob.prototype.arrayBuffer;
  let abCalls = 0;
  Blob.prototype.arrayBuffer = function (...a) { abCalls++; return origArrayBuffer.apply(this, a); };
  let exported;
  try { exported = await M.exportMobilePictureBackup(); }
  finally { Blob.prototype.arrayBuffer = origArrayBuffer; }
  assert.equal(exported.omittedScenes, 1);
  assert.deepEqual(exported.backup.scenes.map(s => s.name), ['Big-5', 'Big-4', 'Big-3', 'Big-2', 'Big-1']);
  assert.equal(abCalls, 5, 'blobs over 25 MB cap must not be read/hashed/encoded');
  assert.equal(exported.backup.scenes.some(s => s.image === deskImg.name), false, 'desktop cache never enters backup');
  assert.equal(M.checkMobilePictureBackup(exported.backup), null);

  // Tamper hash & desktop ID checks.
  const tampered = clone(exported.backup);
  tampered.images[tampered.scenes[0].image] = Buffer.from([1, 2, 3]).toString('base64');
  assert.notEqual(M.checkMobilePictureBackup(tampered), null);
  const deskIdBad = clone(exported.backup);
  deskIdBad.scenes[0].id = M.newPictureId('en');
  assert.notEqual(M.checkMobilePictureBackup(deskIdBad), null);

  // Restore snapshot/undo guarantees: abort when >25 MB so pre stays intact; full undo when <=25 MB.
  const sentinelPre = M.makeBackup({ videos: [], cards: [], meta: [], local: { sentinel: '1' }, cache: {} }, T0);
  const copies = new Map([['pre', sentinelPre]]);
  const stageDeps = {
    hasPending: () => false, prepare: async () => {}, snapshot: M.snapshot,
    commitCopies: async (staged, newPre) => { const prev = copies.get('pre') ?? null; copies.set('staged', staged); copies.set('pre', newPre); return prev; },
    rollbackCopies: async prev => { if (prev) copies.set('pre', prev); copies.delete('staged'); },
    setPending: () => {},
  };
  const emptyBk = M.makeBackup({ videos: [], cards: [], meta: [], local: {}, cache: {} }, T0 + 8000);
  await assert.rejects(M.snapshot(), e => e instanceof M.BackupProblem && e.code === 'pre');
  await assert.rejects(M.stageRestorePlan(emptyBk, undefined, stageDeps), e => e instanceof M.BackupProblem && e.code === 'pre');
  assert.equal(copies.get('pre'), sentinelPre, 'failed pre snapshot never overwrites previous pre');
  assert.equal((await M.listLocalPictureScenes()).length, 6, 'aborted restore keeps all 6 local scenes');

  await M.deleteLocalPictureScene(bigIds[0]);
  assert.equal(await M.stageRestorePlan(emptyBk, undefined, stageDeps), 'ready');
  assert.deepEqual(copies.get('pre').pictures.scenes.map(s => s.name), ['Big-5', 'Big-4', 'Big-3', 'Big-2', 'Big-1']);
  await M.replaceLocalPictureScenes([], new Map());
  assert.equal(await M.prepareUndoPlan({ ...stageDeps, getPre: async () => copies.get('pre') ?? null }), 'ready');
  const undoDecoded = M.decodeMobilePictureBackup(copies.get('staged').pictures);
  await M.replaceLocalPictureScenes(undoDecoded.scenes, undoDecoded.images);
  assert.deepEqual((await M.listLocalPictureScenes()).map(s => s.name), ['Big-5', 'Big-4', 'Big-3', 'Big-2', 'Big-1']);

  // Restore local scenes preserves desktop cache & in-flight image untouched.
  const small = makePic(99, 150);
  const inFlightBk = makePic(98, 150);
  await M.savePictureImage(inFlightBk.name, new Blob([inFlightBk.bytes], { type: 'image/jpeg' }));
  const smallBk = {
    scenes: [{ id: M.newMobilePictureId('de'), name: 'Restored', lang: 'de', level: 'daily', image: small.name, rev: 1, at: T0 + 9999, items: [{ slot: 0, word: 'Buch', meaning: '书', box: [1, 1, 40, 40] }] }],
    images: { [small.name]: Buffer.from(small.bytes).toString('base64') },
  };
  const decoded = M.decodeMobilePictureBackup(smallBk);
  await M.replaceLocalPictureScenes(decoded.scenes, decoded.images);
  assert.deepEqual((await M.listLocalPictureScenes()).map(s => s.name), ['Restored']);
  assert.equal((await M.listVisiblePictureScenes()).some(s => s.from === 'desk-cache'), true);
  assert.notEqual(await M.getPictureImageBlob(inFlightBk.name), null, 'replaceLocalPictureScenes keeps unrelated STORE_IMAGES entries');
}

console.log('PASS: mobile/test-picture-capture');
