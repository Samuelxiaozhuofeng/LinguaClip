/**
 * Behavioral tests for Picture-Word A9 (review media guards + slot-based lookup marks)
 * and A10 (sync isolation, legacy peer compat, circuit breaker, manual backup & Android restore).
 *
 * Run with: node test-picture-sync.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

// --- Multi-device in-memory IDB + localStorage harness ---
function makeEnv() {
  return { dbs: new Map(), ls: new Map() };
}
let active = makeEnv();
const useEnv = env => { active = env; };
const ensureStore = (dbName, storeName) => {
  let dbMap = active.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); active.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
};

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!active.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const env = active;
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() { this._finished = true; queueMicrotask(() => this.onabort?.()); },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); }
          catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req });
            this._finished = true; this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const getMap = () => {
          let dbMap = env.dbs.get(this.name);
          if (!dbMap) { dbMap = new Map(); env.dbs.set(this.name, dbMap); }
          let st = dbMap.get(storeName);
          if (!st) { st = new Map(); dbMap.set(storeName, st); }
          return st;
        };
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: v => tx._schedule(() => { getMap().set(v.id, clone(v)); return v.id; }),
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
  getItem: k => (active.ls.has(k) ? active.ls.get(k) : null),
  setItem: (k, v) => { active.ls.set(k, String(v)); },
  removeItem: k => { active.ls.delete(k); },
  clear: () => { active.ls.clear(); },
  key: i => Array.from(active.ls.keys())[i] ?? null,
  get length() { return active.ls.size; },
};

// Track desktop calls to prove clips are never cut / files never probed for img-* cards
const desktopCalls = [];
globalThis.__desktopCalls = desktopCalls;

const desktopStub = {
  name: 'desktop-stub',
  setup(b) {
    b.onResolve({ filter: /\/desktop(\.ts)?$/ }, args => {
      if (args.importer.includes('mobile/')) return { path: 'mobile-desktop-stub', namespace: 'stub' };
      return { path: 'desktop-stub', namespace: 'stub' };
    });
    b.onLoad({ filter: /^desktop-stub$/, namespace: 'stub' }, () => ({
      contents: `
        export const pathExists = async (p) => { globalThis.__desktopCalls.push(['pathExists', p]); return true; };
        export const clipPath = async (f) => '/own/clips/' + f;
        export const cutClip = async (...a) => { globalThis.__desktopCalls.push(['cutClip', a]); throw new Error('must not cut clip for img-'); };
        export const sweepClips = async () => 0;
        export const backupKeptClips = async () => []; export const keepAudioIdent=(...a)=>keepAudioProbe(...a);export const keepVisualMake=async()=>{throw new Error('keep: unsupported');};export const keepAudioProbe=async()=>{throw new Error('keep: unsupported');}; export const keepAudioCut=async()=>{throw new Error('keep: unsupported');}; export const keepAudioCancel=async()=>{throw new Error('keep: unsupported');}; export const keepAudioVerify=async()=>{throw new Error('keep: unsupported');}; export const keepAudioCommit=async()=>{throw new Error('keep: unsupported');}; export const keepAudioCleanParts=async()=>{throw new Error('keep: unsupported');}; export const keepAudioList=async()=>{throw new Error('keep: unsupported');}; export const keepAudioRemove=async()=>{throw new Error('keep: unsupported');}; export const backupKeptAudio=async()=>{throw new Error('keep: unsupported');}; export const backupKeptCheck=async()=>{throw new Error('keep: unsupported');}; export const backupWriteKept=async()=>{throw new Error('keep: unsupported');}; export const backupKeptStage=async()=>{throw new Error('keep: unsupported');}; export const backupKeptPromote=async()=>{throw new Error('keep: unsupported');}; export const keepAudioVerifyStaged=async()=>{throw new Error('keep: unsupported');}; export const keptAudioPath=async()=>{throw new Error('keep: unsupported');}; export const keepAudioWhere=async()=>{throw new Error('keep: unsupported');}; export const keepAudioAuthorize=async()=>{throw new Error('keep: unsupported');}; export const keepAudioTrash=async()=>{throw new Error('keep: unsupported');}; export const keepAudioPresence=async()=>{throw new Error('keep: unsupported');}; export const syncKeepUpload=async()=>{throw new Error('keep: unsupported');}; export const syncKeepDownload=async()=>{throw new Error('keep: unsupported');};
        export const videoSrcFromPath = (p) => 'asset://' + p;
        export const resolveCardClipSrc = async (f) => 'asset:///own/clips/' + f;
        export const pictureFile = async () => null;
        export const picturePackImport = async (id) => ({ name: '0123456789abcdef0123456789abcdef.jpg', w: 800, h: 600 });
        export const backupWrite = async () => '/own/backups/x.zip';
        export const backupList = async () => [];
        export const backupRemove = async () => {};
        export const appVersion = async () => '0.12.0';
        export const ownDir = async () => '/own';
        export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
        export const installJaDict = async () => {};
        export const removeJaDict = async () => {};
        export const readBinaryFile = async () => new Uint8Array();
        export const onJaDictProgress = async () => () => {};
        export const dictCheck = async () => null;
        export const dictDownload = async () => [];
        export const dictImport = async () => [];
        export const dictList = async () => [];
        export const dictLookup = async () => [];
        export const dictMove = async () => [];
        export const dictRemove = async () => [];
        export const dictUpdate = async () => [];
        export const dictFreqBatch = async () => ({});
        export const onDictProgress = async () => () => {};
        export const pickDictZip = async () => null;
        export const readCacheText = async () => null;
        export const writeCacheText = async () => {};
      `,
      loader: 'js',
    }));
    b.onLoad({ filter: /^mobile-desktop-stub$/, namespace: 'stub' }, () => ({
      contents: `
        export const cleanupAndroidStagedZip = async () => {};
        export const exportAndroidBackupZip = async () => null;
        export const pickAndroidBackup = async () => null;
        export const prepareAndroidRestore = async () => {};
        export const unpackAndroidZip = async () => 0;
      `,
      loader: 'js',
    }));
  },
};

const out = join(tmpdir(), `picture-sync-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/picture/ids';
      export * from './utils/picture/store';
      export * from './utils/picture/cards';
      export { findSource, findVideo, clipVideoNow } from './utils/clips';
      export { findWordMarkCard, keepPictureLookupWord } from './hooks/useWordMarks';
      export { canPlayCrossAppear, resolveCrossAppearMedia } from './components/CrossAppearRow';
      export { buildLocalSnapshot, parsePeerSnapshot } from './utils/syncSnapshotBuild';
      export { mergeSnapshots, SYNC_FORMAT } from './utils/syncMerge';
      export { applyMergeToLocal } from './utils/syncApply';
      export { srtHash } from './utils/syncClock';
      export { getSyncDeviceId } from './utils/syncConfig';
      export { getAllCards, recordOutcome, newCard, schedule } from './utils/review';
      export { getAllVideosFromDB, saveVideoToDB } from './utils/fileSystemAccess';
      export { cardLangs } from './utils/deckLang';
      export {
        SECRET_KEYS, DEVICE_ONLY, backupKeys, inBackup, checkBackup, planLocalStorage, pictureFiles, clipFiles,
      } from './utils/backup';
      export { fromDesktopBackup, planLocal } from './mobile/backup';
      export { filterMobileVideos, filterMobileLocalPlan } from './mobile/restore';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [desktopStub],
});
const M = await import(out);

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
};

const PIC_IMG_1 = '0123456789abcdef0123456789abcdef.jpg';
const PIC_IMG_2 = 'fedcba9876543210fedcba9876543210.jpg';

const makeNormalVideo = (id, over = {}) => ({
  id,
  displayName: `${id}.mp4`,
  videoFileName: `${id}.mp4`,
  subtitleFileName: `${id}.srt`,
  videoPath: `/own/${id}.mp4`,
  subtitleText: `1\n00:00:01,000 --> 00:00:03,000\nHello from ${id}\n`,
  currentSubtitleIndex: 0,
  currentSectionIndex: 0,
  totalSubtitles: 1,
  completionRate: 0,
  dateAdded: 1_000,
  lastPracticed: 1_000,
  totalPracticeTime: 0,
  ...over,
});

const makeEmptySnap = (devId, platform, ownDir, over = {}) => ({
  v: M.SYNC_FORMAT,
  devId,
  platform,
  ownDir,
  exportedAt: 100_000,
  lastMergedAt: 100_000,
  videos: [],
  cards: [],
  cardMeta: {},
  tombstones: { videos: {}, cards: {} },
  daysDev: {},
  positions: { watch: {}, custom: {}, read: {}, lastWay: {} },
  posAt: {},
  ...over,
});

// =========================================================================
// 1. A9: clips / findSource / CrossAppear media guards for img-* cards
// =========================================================================
await test('A9: findVideo, findSource, clipVideoNow, CrossAppear block img-* cards', async () => {
  useEnv(makeEnv());
  desktopCalls.length = 0;

  const rec = await M.createPictureRecord({
    lang: 'en',
    displayName: 'Kitchen',
    image: PIC_IMG_1,
    items: [{ slot: 2, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300], sentence: 'Boil water in the kettle.' }],
  });
  const card = await M.addPictureCard({ id: rec.id, name: rec.displayName, lang: 'en' }, rec.picture.items[0]);
  assert.ok(card);
  assert.equal(card.start, 2);
  assert.equal(card.end, 2);

  // Even if someone passes a bogus clip or video override, img-* always resolves to null source
  const cardWithBogusClip = { ...card, videoPath: '/own/fake.mp4', clip: { kind: 'audio', file: 'x.m4a', from: 0 } };
  assert.equal(await M.findVideo(cardWithBogusClip), null);
  assert.equal(await M.findSource(cardWithBogusClip), null);
  assert.equal(await M.findSource(cardWithBogusClip, '/own/override.mp4'), null);
  assert.equal(await M.clipVideoNow(rec.id), 0);
  assert.equal(desktopCalls.length, 0, 'must never probe disk or invoke cutClip for img-*');

  // CrossAppearRow refuses to play img-* items (never treats slot as seconds)
  const crossItem = { videoId: rec.id, videoName: 'Kitchen', text: 'kettle', start: 2, end: 5, hasCard: true, videoPath: '/own/fake.mp4', clip: { kind: 'audio', file: 'x.m4a', from: 0 } };
  assert.equal(M.canPlayCrossAppear(crossItem, false, false), false);
  assert.equal(await M.resolveCrossAppearMedia(crossItem), null);
});

// =========================================================================
// 2. A9: useWordMarks lookup status & write dedup by (videoId, slot)
// =========================================================================
await test('A9: findWordMarkCard & keepPictureLookupWord dedup by (videoId, slot) even after rename', async () => {
  useEnv(makeEnv());
  const picId = M.newPictureId('en');

  // Initially slot 0 has no card
  assert.equal(await M.findWordMarkCard({ videoId: picId, start: 0 }, 'kettle'), null);

  // First keep creates card via addPictureCard and records kept_orphans
  const first = await M.keepPictureLookupWord({
    videoId: picId,
    videoName: 'Kitchen',
    slot: 0,
    word: 'kettle',
    definition: '水壶',
    example: '用壶烧水',
    sentence: 'Boil water in the kettle.',
    lang: 'en',
  });
  assert.equal(first, 'saved');
  const cardsAfter1 = await M.getAllCards();
  assert.equal(cardsAfter1.length, 1);
  assert.equal(cardsAfter1[0].word, 'kettle');
  assert.equal(cardsAfter1[0].start, 0);
  assert.ok(JSON.parse(localStorage.getItem('linguaclip_kept_orphans') || '[]').includes(cardsAfter1[0].id));

  // Grade card so it has an active FSRS schedule
  await M.recordOutcome(cardsAfter1[0], 3, 1_700_000_000_000);
  const graded = (await M.getAllCards())[0];
  assert.equal(graded.fsrs.reps, 1);

  // Item renamed from "kettle" to "teapot": lookup for "teapot" at slot 0 MUST still find existing card!
  const found = await M.findWordMarkCard({ videoId: picId, start: 0 }, 'teapot');
  assert.ok(found, 'renamed item at same slot must still show as already added');
  assert.equal(found.id, graded.id);
  assert.equal(found.word, 'kettle');

  // Attempting to keep "teapot" at slot 0 must NOT create a second card and must preserve kettle + schedule
  const second = await M.keepPictureLookupWord({
    videoId: picId,
    videoName: 'Kitchen',
    slot: 0,
    word: 'teapot',
    definition: '茶壶',
    sentence: 'Pour tea from the teapot.',
    lang: 'en',
  });
  assert.equal(second, 'already_exists');
  const cardsAfter2 = await M.getAllCards();
  assert.equal(cardsAfter2.length, 1, 'no duplicate card created on renamed slot');
  assert.equal(cardsAfter2[0].word, 'kettle');
  assert.equal(cardsAfter2[0].fsrs.reps, 1);
});

// =========================================================================
// 3. A10: Snapshot excludes image records & self-heals keptOrphans for img-* cards
// =========================================================================
await test('A10: buildLocalSnapshot excludes image records and self-heals img-* keptOrphans', async () => {
  useEnv(makeEnv());
  await M.saveVideoToDB(makeNormalVideo('v-norm-1'));
  const picZero = await M.createPictureRecord({
    lang: 'ja',
    displayName: '台所',
    image: PIC_IMG_1,
    items: [{ slot: 0, word: 'やかん', meaning: '水壶', box: [10, 10, 200, 200] }],
  });
  const picWithCard = await M.createPictureRecord({
    lang: 'en',
    displayName: 'Kitchen',
    image: PIC_IMG_2,
    items: [{ slot: 0, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300] }],
  });
  const card = await M.addPictureCard({ id: picWithCard.id, name: 'Kitchen', lang: 'en' }, picWithCard.picture.items[0]);
  assert.ok(card);

  // Wipe linguaclip_kept_orphans to simulate a failed localStorage write when the card was created
  localStorage.removeItem('linguaclip_kept_orphans');

  const bundle = await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/own', now: 50_000 });
  assert.deepEqual(bundle.snapshot.videos.map(v => v.id), ['v-norm-1'], 'only normal video enters snapshot');
  assert.ok(!bundle.snapshot.videos.some(v => v.id === picZero.id || v.id === picWithCard.id || v.mediaKind === 'image'));
  assert.equal(bundle.snapshot.cards.length, 1);
  assert.ok(bundle.snapshot.keptOrphans?.includes(card.id), 'snapshot self-heals img-* card into keptOrphans');
});

// =========================================================================
// 4. A10: Local image records (incl. hand-edited zero-card) survive high gcFloorAt / stale local / remote absence
// =========================================================================
await test('A10: local image records & items/nextSlot survive high gcFloorAt, stale device & remote absence', async () => {
  useEnv(makeEnv());
  const oldTime = 10_000;
  const zeroCardPic = await M.createPictureRecord({
    lang: 'en',
    displayName: 'Edited Desk',
    image: PIC_IMG_1,
    items: [
      { slot: 0, word: 'lamp', meaning: '台灯', box: [50, 50, 200, 200] },
      { slot: 4, word: 'notebook', meaning: '笔记本', box: [300, 300, 500, 500] },
    ],
  });
  // Hand-edit to bump rev & nextSlot, and backdate dateAdded below gcFloorAt
  await M.editPicture(zeroCardPic.id, cur => ({
    ...cur,
    items: [...cur.items, { slot: 6, word: 'pen', meaning: '钢笔', box: [600, 100, 700, 200] }],
    nextSlot: 7,
  }));
  const editedBefore = (await M.getAllVideosFromDB()).find(v => v.id === zeroCardPic.id);
  await M.saveVideoToDB({ ...editedBefore, dateAdded: oldTime });

  // Also add an old normal video that SHOULD be pruned under stale + high gcFloorAt
  await M.saveVideoToDB(makeNormalVideo('v-old-norm', { dateAdded: oldTime }));

  const localBundle = await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/own', now: 200_000, lastMergedAt: 20_000 });
  const peerB = makeEmptySnap('peer-b', 'android', '/android', {
    exportedAt: 200_000,
    lastMergedAt: 200_000,
    tombstones: { videos: {}, cards: {}, gcFloorAt: 150_000 }, // way newer than oldTime & lastSyncAt
  });

  const merged = M.mergeSnapshots(localBundle.snapshot, [peerB], {
    now: 200_000,
    initialized: true,
    lastSyncAt: 20_000, // local is stale (< remoteGcFloorAt)
    localPlatform: 'mac',
    localOwnDir: '/own',
  });
  await M.applyMergeToLocal({
    result: merged,
    downloadedSubs: {},
    platform: 'mac',
    localOwnDir: '/own',
  });

  const videosAfter = await M.getAllVideosFromDB();
  const picAfter = videosAfter.find(v => v.id === zeroCardPic.id);
  assert.ok(picAfter, 'zero-card image record must survive high gcFloorAt & remote absence');
  assert.equal(picAfter.picture.nextSlot, 7);
  assert.equal(picAfter.picture.rev, 1);
  assert.deepEqual(picAfter.picture.items.map(i => [i.slot, i.word]), [[0, 'lamp'], [4, 'notebook'], [6, 'pen']]);
  assert.equal(videosAfter.find(v => v.id === 'v-old-norm'), undefined, 'stale normal video was pruned normally');
});

// =========================================================================
// 5. A10: Incoming picture record headers & img-* video tombstones are ignored
// =========================================================================
await test('A10: incoming picture record headers and img-* video tombstones are ignored', async () => {
  useEnv(makeEnv());
  const localPic = await M.createPictureRecord({
    lang: 'en',
    displayName: 'My Kitchen v2',
    image: PIC_IMG_1,
    items: [{ slot: 0, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300] }],
  });
  await M.editPicture(localPic.id, cur => ({
    ...cur,
    items: [{ slot: 0, word: 'teapot', meaning: '茶壶', box: [120, 120, 320, 320] }],
    nextSlot: 2,
  }));
  const card = await M.addPictureCard({ id: localPic.id, name: 'My Kitchen v2', lang: 'en' }, {
    slot: 0, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300],
  });
  assert.ok(card);

  const localBundle = await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/own', now: 100_000 });
  const rogueNewPicId = M.newPictureId('fr');
  const oldAndroidPeer = makeEmptySnap('old-android', 'android', '/android', {
    exportedAt: 110_000,
    lastMergedAt: 110_000,
    // Old Android restored a desktop backup and synced back picture headers + deleted one!
    videos: [
      {
        id: localPic.id,
        displayName: 'Stale Old Name',
        videoFileName: '',
        subtitleFileName: '',
        srtHash: M.srtHash('fake'),
        currentSubtitleIndex: 0,
        currentSectionIndex: 0,
        totalSubtitles: 0,
        completionRate: 0,
        dateAdded: 1,
        bornAt: 1,
        lastPracticed: 999_999,
        totalPracticeTime: 0,
        mediaKind: 'image',
        picture: { image: PIC_IMG_2, items: [], nextSlot: 0, rev: 0, level: 'daily' },
      },
      {
        id: rogueNewPicId,
        displayName: 'Rogue Foreign Pic',
        videoFileName: '',
        subtitleFileName: '',
        srtHash: M.srtHash('fake2'),
        currentSubtitleIndex: 0,
        currentSectionIndex: 0,
        totalSubtitles: 0,
        completionRate: 0,
        dateAdded: 1,
        bornAt: 1,
        lastPracticed: 999_999,
        totalPracticeTime: 0,
        mediaKind: 'image',
      },
    ],
    tombstones: {
      videos: {
        [localPic.id]: { at: 999_999_999_999 }, // old Android deleted unopenable picture entry
      },
      cards: {},
    },
  });

  const merged = M.mergeSnapshots(localBundle.snapshot, [oldAndroidPeer], {
    now: 120_000,
    initialized: true,
    lastSyncAt: 90_000,
    localPlatform: 'mac',
    localOwnDir: '/own',
  });

  // Neither rogue pic nor overwritten pic enters merged snapshot, and img-* tombstone is dropped
  assert.equal(merged.snapshot.videos.some(v => v.id === localPic.id || v.id === rogueNewPicId), false);
  assert.equal(merged.snapshot.tombstones.videos[localPic.id], undefined);
  assert.equal(merged.snapshot.cards.some(c => c.id === card.id), true, 'img-* video tombstone must not kill picture card');

  await M.applyMergeToLocal({
    result: merged,
    downloadedSubs: { [M.srtHash('fake')]: '1\n00:00:00,000 --> 00:00:01,000\nx\n', [M.srtHash('fake2')]: '1\n00:00:00,000 --> 00:00:01,000\ny\n' },
    platform: 'mac',
    localOwnDir: '/own',
  });

  const videos = await M.getAllVideosFromDB();
  assert.equal(videos.some(v => v.id === rogueNewPicId), false, 'incoming picture header must not create local record');
  const kept = videos.find(v => v.id === localPic.id);
  assert.ok(kept);
  assert.equal(kept.displayName, 'My Kitchen v2', 'local picture record must not be overwritten');
  assert.equal(kept.picture.items[0].word, 'teapot');
  assert.equal(kept.picture.nextSlot, 2);
  const cards = await M.getAllCards();
  assert.equal(cards.some(c => c.id === card.id), true, 'picture card survives incoming img-* video tombstone');

  // Also test direct applyMergeToLocal defense-in-depth with picture header injected in result.snapshot.videos
  const injectedResult = {
    ...merged,
    snapshot: {
      ...merged.snapshot,
      videos: [oldAndroidPeer.videos[0], oldAndroidPeer.videos[1]],
      tombstones: { videos: { [localPic.id]: { at: 999_999_999_999 } }, cards: {} },
    },
  };
  await M.applyMergeToLocal({
    result: injectedResult,
    downloadedSubs: { [M.srtHash('fake')]: '1\n00:00:00,000 --> 00:00:01,000\nx\n', [M.srtHash('fake2')]: '1\n00:00:00,000 --> 00:00:01,000\ny\n' },
    platform: 'mac',
    localOwnDir: '/own',
  });
  const videos2 = await M.getAllVideosFromDB();
  assert.equal(videos2.some(v => v.id === rogueNewPicId), false);
  assert.equal(videos2.find(v => v.id === localPic.id).picture.items[0].word, 'teapot');
  assert.equal((await M.getAllCards()).some(c => c.id === card.id), true);
});

// =========================================================================
// 6. A10: Circuit breaker excludes picture records from numerator and denominator
// =========================================================================
await test('A10: massDeletion circuit breaker does not count picture records', async () => {
  const mkPicHeader = i => ({
    id: `img-en-pic-${i}`,
    displayName: `Pic ${i}`,
    videoFileName: '',
    subtitleFileName: '',
    srtHash: '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 0,
    completionRate: 0,
    dateAdded: 1000,
    bornAt: 1000,
    lastPracticed: 1000,
    totalPracticeTime: 0,
    mediaKind: 'image',
  });
  const mkVidHeader = i => ({
    id: `v-${i}`,
    displayName: `Vid ${i}`,
    videoFileName: `v-${i}.mp4`,
    subtitleFileName: `v-${i}.srt`,
    srtHash: M.srtHash(`line ${i}`),
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 1,
    completionRate: 0,
    dateAdded: 1000,
    bornAt: 1000,
    lastPracticed: 1000,
    totalPracticeTime: 0,
  });

  // Case A: 10 picture records + 4 normal videos; all 4 normal videos tombstoned -> removedVideos=4 (<5), no alert
  const localA = makeEmptySnap('dev-a', 'mac', '/own', {
    videos: [...Array.from({ length: 10 }, (_, i) => mkPicHeader(i)), ...Array.from({ length: 4 }, (_, i) => mkVidHeader(i))],
  });
  const peerA = makeEmptySnap('dev-b', 'android', '/android', {
    tombstones: { videos: Object.fromEntries([0, 1, 2, 3].map(i => [`v-${i}`, { at: 50_000 }])), cards: {} },
  });
  const resA = M.mergeSnapshots(localA, [peerA], { now: 60_000, initialized: true, lastSyncAt: 10_000, localPlatform: 'mac', localOwnDir: '/own' });
  assert.equal(resA.summary.removedVideos, 4);
  assert.equal(resA.safetyAlert, null, '10 picture records must not push 4 deleted videos over the >=5 threshold');

  // Case B: 20 picture records + 5 normal videos; all 5 normal videos tombstoned -> 5/5=100% > 30% -> MUST trigger alert
  const localB = makeEmptySnap('dev-a', 'mac', '/own', {
    videos: [...Array.from({ length: 20 }, (_, i) => mkPicHeader(i)), ...Array.from({ length: 5 }, (_, i) => mkVidHeader(i))],
  });
  const peerB = makeEmptySnap('dev-b', 'android', '/android', {
    tombstones: { videos: Object.fromEntries([0, 1, 2, 3, 4].map(i => [`v-${i}`, { at: 50_000 }])), cards: {} },
  });
  const resB = M.mergeSnapshots(localB, [peerB], { now: 60_000, initialized: true, lastSyncAt: 10_000, localPlatform: 'mac', localOwnDir: '/own' });
  assert.equal(resB.summary.removedVideos, 5);
  assert.ok(resB.safetyAlert?.massDeletion, 'picture records must not dilute denominator to bypass massDeletion');
  assert.equal(resB.safetyAlert.localVideos, 5);
});

// =========================================================================
// 7. A10: Two-device sync + legacy peer (doesn't know img- prefix, only keptOrphans)
// =========================================================================
await test('A10: two-device sync & legacy peer without img- prefix support keeps picture card across restart', async () => {
  const envA = makeEnv();
  const envB = makeEnv();

  // Device A creates picture scene & adds card
  useEnv(envA);
  const picA = await M.createPictureRecord({
    lang: 'en',
    displayName: 'Kitchen',
    image: PIC_IMG_1,
    items: [{ slot: 0, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300], sentence: 'Boil water in the kettle.' }],
  });
  const cardA = await M.addPictureCard({ id: picA.id, name: 'Kitchen', lang: 'en' }, picA.picture.items[0]);
  assert.ok(cardA);
  const snapA1 = (await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: 10_000 })).snapshot;

  // Device B (syncs from A, has no picture record)
  useEnv(envB);
  const snapB0 = (await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/b', now: 11_000 })).snapshot;
  const mergedB1 = M.mergeSnapshots(snapB0, [snapA1], { now: 11_000, initialized: true, lastSyncAt: 0, localPlatform: 'mac', localOwnDir: '/b' });
  await M.applyMergeToLocal({ result: mergedB1, downloadedSubs: {}, platform: 'mac', localOwnDir: '/b' });

  const bVideos = await M.getAllVideosFromDB();
  const bCards = await M.getAllCards();
  assert.equal(bVideos.length, 0, 'B does not receive picture record via snapshot');
  assert.equal(bCards.length, 1);
  assert.equal(bCards[0].id, cardA.id);
  // Language deck resolution works from img-en- prefix even with no record
  assert.equal(M.cardLangs(bCards, bVideos).get(cardA.id), 'en');

  // Simulate OLD app restart on B: legacy findOrphanCards that does NOT know `isPictureId`, ONLY honors `linguaclip_kept_orphans`!
  const legacyFindOrphanCards = async () => {
    const live = new Set((await M.getAllVideosFromDB()).map(r => r.id));
    const kept = new Set(JSON.parse(localStorage.getItem('linguaclip_kept_orphans') || '[]'));
    const cards = await M.getAllCards();
    const keptVideos = new Set(cards.filter(c => kept.has(c.id)).map(c => c.videoId));
    return cards.filter(c => c.videoId && !live.has(c.videoId) && !kept.has(c.id) && !keptVideos.has(c.videoId) && !c.clip);
  };
  assert.deepEqual(await legacyFindOrphanCards(), [], 'legacy peer recognizing only keptOrphans must not flag picture card as orphan');

  // B grades the card and syncs back to A
  await M.recordOutcome(bCards[0], 3, 20_000);
  const snapB2 = (await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/b', now: 21_000 })).snapshot;

  useEnv(envA);
  const snapA2 = (await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: 22_000 })).snapshot;
  const mergedA2 = M.mergeSnapshots(snapA2, [snapB2], { now: 22_000, initialized: true, lastSyncAt: 10_000, localPlatform: 'mac', localOwnDir: '/a' });
  await M.applyMergeToLocal({ result: mergedA2, downloadedSubs: {}, platform: 'mac', localOwnDir: '/a' });

  const aCardsAfter = await M.getAllCards();
  const aVideosAfter = await M.getAllVideosFromDB();
  assert.equal(aCardsAfter.length, 1);
  assert.equal(aCardsAfter[0].fsrs.reps, 1, 'B grade synced back to A');
  assert.equal(aVideosAfter.length, 1);
  assert.deepEqual(aVideosAfter[0].picture.items[0].box, [100, 100, 300, 300], 'A picture scene and boxes unchanged');
});

// =========================================================================
// 8. A10: Backup keys, pictureFiles, checkBackup, and Desktop -> Empty Android restore
// =========================================================================
await test('A10: picture_ai & tts_config never land on empty Android; mobile restore strips image records', async () => {
  // Key classification invariants
  assert.ok(M.SECRET_KEYS.includes('linguaclip_picture_ai'));
  assert.ok(M.SECRET_KEYS.includes('linguaclip_tts_config'));
  assert.ok(M.DEVICE_ONLY.includes('linguaclip_picture_ai'));
  assert.ok(M.DEVICE_ONLY.includes('linguaclip_tts_config'));
  assert.equal(M.inBackup('linguaclip_picture_sync'), false, 'linguaclip_picture_sync is LOCAL_ONLY');

  // pictureFiles collects deduplicated valid images (including zero-card scenes), ignores bad names
  const vids = [
    makeNormalVideo('v1'),
    { id: 'img-en-1', mediaKind: 'image', subtitleText: '', picture: { image: PIC_IMG_1, items: [], nextSlot: 0, rev: 0, level: 'daily' } },
    { id: 'img-en-2', mediaKind: 'image', subtitleText: '', picture: { image: PIC_IMG_1, items: [], nextSlot: 0, rev: 0, level: 'daily' } },
    { id: 'img-ja-3', mediaKind: 'image', subtitleText: '', picture: { image: PIC_IMG_2, items: [], nextSlot: 0, rev: 0, level: 'daily' } },
    { id: 'img-fr-4', mediaKind: 'image', subtitleText: '', picture: { image: '../evil.jpg', items: [], nextSlot: 0, rev: 0, level: 'daily' } },
  ];
  assert.deepEqual(M.pictureFiles(vids), [PIC_IMG_1, PIC_IMG_2]);

  // checkBackup accepts valid picture record and rejects path-traversal picture.image
  const picRec = {
    id: 'img-en-1111',
    displayName: 'Kitchen',
    videoFileName: '',
    subtitleFileName: '',
    videoPath: '',
    subtitleText: '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 0,
    completionRate: 0,
    dateAdded: 100,
    lastPracticed: 100,
    totalPracticeTime: 0,
    lang: 'en',
    mediaKind: 'image',
    picture: { image: PIC_IMG_1, items: [{ slot: 0, word: 'kettle', meaning: '水壶', box: [10, 10, 200, 200] }], nextSlot: 1, rev: 0, level: 'daily' },
  };
  const picCard = M.newCard({ id: 'img-en-1111|0.00|w|kettle', deck: 'word', videoId: 'img-en-1111', videoName: 'Kitchen', text: 'kettle', start: 0, end: 0, word: 'kettle', definition: '水壶', example: '' }, 'lookup', 100);
  const desktopLS = {
    linguaclip_lang: 'zh',
    linguaclip_picture_ai: JSON.stringify({ vision: { apiKey: 'sk-vision-secret' }, gen: { apiKey: 'sk-gen-secret' } }),
    linguaclip_tts_config: JSON.stringify({ provider: 'openai', apiKey: 'sk-tts-secret' }),
  };
  const manifest = {
    format: 1, app: '0.12.0', createdAt: 1000, platform: 'mac', ownDir: '/Users/x/Movies/LinguaClip',
    videos: 2, cards: 1, hadLicense: false, files: true, clips: [],
  };
  const data = { videos: [makeNormalVideo('v1'), picRec], cards: [picCard], reviewMeta: [], localStorage: desktopLS };
  assert.equal(M.checkBackup(manifest, data, '0.12.0'), null);

  const badPicData = { ...data, videos: [makeNormalVideo('v1'), { ...picRec, picture: { ...picRec.picture, image: '../escape.jpg' } }] };
  assert.ok(M.checkBackup(manifest, badPicData, '0.12.0'), 'checkBackup rejects path traversal in picture.image');

  // Desktop -> Empty Android cross-platform restore: BOTH secret keys must NOT be written!
  const crossPlan = M.planLocalStorage({}, desktopLS, { crossPlatform: true, target: 'android' });
  const crossKeys = crossPlan.set.map(([k]) => k);
  assert.ok(crossKeys.includes('linguaclip_lang'));
  assert.ok(!crossKeys.includes('linguaclip_picture_ai'), 'linguaclip_picture_ai must not be written to empty Android');
  assert.ok(!crossKeys.includes('linguaclip_tts_config'), 'linguaclip_tts_config must not be written to empty Android');

  // Even via mobile/restore.ts filterMobileLocalPlan (same-platform zip path with includeKeys), both keys are stripped
  const rawMobilePlan = M.planLocal({}, desktopLS, { includeKeys: true });
  const filteredMobilePlan = M.filterMobileLocalPlan(rawMobilePlan);
  assert.ok(!filteredMobilePlan.set.some(([k]) => k === 'linguaclip_picture_ai' || k === 'linguaclip_tts_config'));

  // Same-platform Desktop -> Desktop: empty desktop receives them; existing desktop keeps its own
  const emptyDesktopPlan = M.planLocalStorage({}, desktopLS);
  assert.ok(emptyDesktopPlan.set.some(([k]) => k === 'linguaclip_picture_ai'));
  assert.ok(emptyDesktopPlan.set.some(([k]) => k === 'linguaclip_tts_config'));
  const existingDesktopPlan = M.planLocalStorage(
    { linguaclip_picture_ai: '{"mine":1}', linguaclip_tts_config: '{"mine":2}' },
    desktopLS,
  );
  assert.ok(!existingDesktopPlan.set.some(([k]) => k === 'linguaclip_picture_ai' || k === 'linguaclip_tts_config'));

  // Desktop backup -> Android restore: image record stripped from videos, picture card kept with correct language
  const mobileBackup = M.fromDesktopBackup(manifest, data, '0.12.0', { crossPlatform: true });
  const mobileVideos = M.filterMobileVideos(mobileBackup.videos);
  assert.deepEqual(mobileVideos.map(v => v.id), ['v1'], 'image record skipped on mobile restore');
  assert.equal(mobileBackup.review.cards.length, 1);
  assert.equal(M.cardLangs(mobileBackup.review.cards, mobileVideos).get(picCard.id), 'en');
});

console.log(`test-picture-sync: ${passed} passed`);
