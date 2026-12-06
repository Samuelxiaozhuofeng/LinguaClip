/**
 * Sync tombstone GC (docs/sync.md §3「水位 GC」): the floor `gcFloorAt` only moves in a WebDAV round
 * where every peer was read and none is a newer format; offline pack preview / import never move it;
 * GC only moves the floor and keeps the tombstones (a later rebirth still beats them).
 * Pure merges plus a real IDB round: mergeSnapshots → applyMergeToLocal → previewOfflineSyncPack().apply().
 * Run with: node test-sync-gc.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
let env = { dbs: new Map(), ls: new Map() };
const storeMap = (db, name) => {
  if (!env.dbs.has(db)) env.dbs.set(db, new Map());
  const d = env.dbs.get(db);
  if (!d.has(name)) d.set(name, new Map());
  return d.get(name);
};
const cloneEnv = e => ({
  dbs: new Map([...e.dbs].map(([db, stores]) => [db, new Map([...stores].map(([s, m]) => [s, new Map([...m].map(([k, v]) => [k, clone(v)]))]))])),
  ls: new Map(e.ls),
});

// In-memory IndexedDB: requests run in order on microtasks; the transaction completes after the last one.
class FakeDB {
  constructor(name) { this.name = name; this.objectStoreNames = { contains: s => !!env.dbs.get(name)?.has(s) }; }
  createObjectStore(s) { storeMap(this.name, s); return {}; }
  transaction(stores) {
    const names = Array.isArray(stores) ? stores : [stores];
    const dbName = this.name;
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _n: 0, _done: false,
      abort() { this._done = true; queueMicrotask(() => this.onabort?.()); },
      _do(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._n++;
        queueMicrotask(() => {
          if (this._done) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); } catch (e) {
            req.error = e; this.error = e; this._done = true; req.onerror?.({ target: req }); this.onerror?.(); return;
          }
          if (--this._n === 0 && !this._done) { this._done = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: s => {
        if (!names.includes(s)) throw new Error(`store ${s} not in tx`);
        const m = () => storeMap(dbName, s);
        return {
          get: k => tx._do(() => clone(m().get(k))),
          getAll: () => tx._do(() => [...m().values()].map(clone)),
          put: v => tx._do(() => { m().set(v.id, clone(v)); return v.id; }),
          delete: k => tx._do(() => { m().delete(k); }),
          clear: () => tx._do(() => { m().clear(); }),
        };
      },
    };
    queueMicrotask(() => { if (tx._n === 0 && !tx._done) { tx._done = true; tx.oncomplete?.(); } });
    return tx;
  }
}
globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
globalThis.indexedDB = {
  open(name) {
    const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => { req.result = new FakeDB(name); req.onupgradeneeded?.({ target: req }); req.onsuccess?.({ target: req }); });
    return req;
  },
};
globalThis.localStorage = {
  getItem: k => (env.ls.has(k) ? env.ls.get(k) : null),
  setItem: (k, v) => { env.ls.set(k, String(v)); },
  removeItem: k => { env.ls.delete(k); },
  key: i => [...env.ls.keys()][i] ?? null,
  get length() { return env.ls.size; },
};

const out = join(tmpdir(), `sync-gc-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export { mergeSnapshots, SYNC_FORMAT } from './utils/syncMerge';",
      "export { applyMergeToLocal, buildLocalSnapshot } from './utils/syncApply';",
      "export * as Pack from './utils/syncPack';",
      "export { srtHash } from './utils/syncClock';",
      "export { newCard, lineCardId } from './utils/review';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  alias: { '@pro': './utils/proStub.ts' },
  plugins: [{
    // Records every mergeSnapshots call made by syncPack (preview, apply, re-merge) and the floor it returned.
    name: 'spy-pack-merge',
    setup(b) {
      b.onResolve({ filter: /^\.\/syncMerge$/ }, a => (a.importer.endsWith('syncPack.ts') ? { path: join(a.resolveDir, 'syncMerge.ts'), namespace: 'spy' } : undefined));
      b.onLoad({ filter: /.*/, namespace: 'spy' }, a => ({
        resolveDir: '.', loader: 'ts',
        contents: `
          import * as real from ${JSON.stringify(a.path)};
          export * from ${JSON.stringify(a.path)};
          export function mergeSnapshots(...args) {
            const r = real.mergeSnapshots(...args);
            (globalThis.__packMerges ??= []).push({ peersIncomplete: args[2]?.peersIncomplete, floor: r.snapshot.tombstones.gcFloorAt });
            return r;
          }
        `,
      }));
    },
  }, {
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const invoke = async () => null; export const convertFileSrc = p => p; export const Channel = class {};
          export const listen = async () => () => {}; export const open = async () => null; export const save = async () => null;
          export const exists = async () => false; export const readFile = async () => new Uint8Array(); export const readTextFile = async () => '';
          export const remove = async () => {}; export const fetch = globalThis.fetch; export const getCurrentWebview = () => ({});
          export const getCurrentWindow = () => ({}); export const homeDir = async () => '/h'; export const join = async (...p) => p.join('/');
          export const openUrl = async () => {}; export const revealItemInDir = async () => {}; export const check = async () => null;
          export const relaunch = async () => {}; export const getVersion = async () => '0.0.0';
        `,
      }));
    },
  }],
});
const M = await import(out);

const T0 = 1_700_000_000_000, DAY = 86_400_000;
const day = n => T0 + n * DAY;
const SUB = '1\n00:00:01,000 --> 00:00:03,000\nHello again.\n';
const video = (id, born) => ({
  id, displayName: `${id}.mp4`, videoFileName: `${id}.mp4`, subtitleFileName: `${id}.srt`, srtHash: M.srtHash(SUB),
  currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
  dateAdded: born, bornAt: born, lastPracticed: born, totalPracticeTime: 0,
});
const cardOf = (vid, born) => {
  const card = M.newCard({ id: M.lineCardId(vid, 1), deck: 'line', videoId: vid, videoName: `${vid}.mp4`, text: 'Hello again.', start: 1, end: 3 }, 'saved', born);
  return { card, meta: { bornAt: born, base: { ...card.fsrs }, logs: [], savedAt: born } };
};
const snap = (devId, over = {}) => ({
  v: M.SYNC_FORMAT, devId, platform: 'mac', ownDir: '/Users/x/LinguaClip', exportedAt: day(200), lastMergedAt: day(200),
  videos: [], cards: [], cardMeta: {}, tombstones: { videos: {}, cards: {} }, daysDev: {},
  positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {}, ...over,
});
const opts = (now, over = {}) => ({ localPlatform: 'mac', localOwnDir: '/Users/a/LinguaClip', now, initialized: true, lastSyncAt: now - DAY, ...over });

const X = 'vid-x';
const { card: cX, meta: cXMeta } = cardOf(X, day(1));
const agedTombs = { videos: { [X]: { at: day(10) } }, cards: { [cX.id]: day(10) } };
const localA = snap('dev-a', { exportedAt: day(200), lastMergedAt: day(199) });
const peerC = snap('dev-c', { exportedAt: day(199), lastMergedAt: day(199), tombstones: agedTombs });

// --- 1 + 2. When the floor moves ---
{
  const full = M.mergeSnapshots(localA, [peerC], opts(day(200)));
  assert.equal(full.snapshot.tombstones.gcFloorAt, day(10), 'control: a complete round moves the floor');

  const partial = M.mergeSnapshots(localA, [peerC], opts(day(200), { peersIncomplete: true }));
  assert.equal(partial.snapshot.tombstones.gcFloorAt, undefined, 'an unreadable peer this round: the floor does not move');

  const newer = snap('dev-new', { v: M.SYNC_FORMAT + 1 });
  const withNewer = M.mergeSnapshots(localA, [peerC, newer], opts(day(200)));
  assert.equal(withNewer.newerFormat, true);
  assert.equal(withNewer.snapshot.tombstones.gcFloorAt, undefined, 'a newer-format peer this round: the floor does not move');

  // No new advance still inherits the highest existing floor.
  const inherited = M.mergeSnapshots(localA, [{ ...peerC, tombstones: { ...agedTombs, gcFloorAt: day(5) } }], opts(day(200), { peersIncomplete: true }));
  assert.equal(inherited.snapshot.tombstones.gcFloorAt, day(5), 'no new advance, but the existing floor carries over');
}

// --- 3. GC keeps tombstones; an active peer that never saw them cannot bring the item back ---
{
  const r1 = M.mergeSnapshots(localA, [peerC], opts(day(200)));
  assert.deepEqual(r1.snapshot.tombstones.videos[X], { at: day(10) }, 'aged video tombstone is kept after the floor moves');
  assert.equal(r1.snapshot.tombstones.cards[cX.id], day(10), 'aged card tombstone is kept after the floor moves');

  const peerB = snap('dev-b', { exportedAt: day(201), lastMergedAt: day(201), videos: [video(X, day(1))], cards: [cX], cardMeta: { [cX.id]: cXMeta } });
  const r2 = M.mergeSnapshots(r1.snapshot, [peerB], opts(day(201)));
  assert.equal(r2.snapshot.videos.some(v => v.id === X), false, 'deleted video stays deleted');
  assert.equal(r2.snapshot.cards.some(c => c.id === cX.id), false, 'deleted card stays deleted');

  // Rebirth (born after the tombstone) still wins and drops the tombstone: that is the rebirth rule, not GC.
  const reborn = snap('dev-b', { exportedAt: day(201), lastMergedAt: day(201), videos: [video(X, day(150))] });
  const r3 = M.mergeSnapshots(r1.snapshot, [reborn], opts(day(201)));
  assert.equal(r3.snapshot.videos.some(v => v.id === X), true, 'a re-import after the delete survives');
  assert.equal(r3.snapshot.tombstones.videos[X], undefined, 'and its older tombstone is dropped');
}

// --- 5. Offline preview and import share one option builder that never advances GC ---
{
  const build = M.Pack.offlineMergeOpts;
  assert.equal(typeof build, 'function', 'syncPack exports offlineMergeOpts');
  if (typeof build === 'function') {
    const o = build({ platform: 'pwa', ownDir: '', now: day(1), lastSyncAt: 0, local: { subsByHash: {}, localClipFiles: [], vocabEntriesByHash: {} }, packSubs: {}, packVocab: {} });
    assert.equal(o.peersIncomplete, true, 'offline merge options always say peersIncomplete');
  }
}

// --- Real IDB: WebDAV-style merge + apply keeps a peer-only aged tombstone on disk; later old packs can't revive ---
const tombRow = () => storeMap('linguaclip_review', 'meta').get('sync_tombstones') ?? {};
const packJson = s => JSON.stringify({ format: 'linguaclip-sync-pack', v: 1, snapshot: s, subs: { [M.srtHash(SUB)]: SUB } });
const importPack = async (json, now) => {
  const preview = await M.Pack.previewOfflineSyncPack({ kind: 'json', text: json }, { platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => now });
  return preview;
};
{
  env = { dbs: new Map(), ls: new Map() };
  const local = await M.buildLocalSnapshot({ platform: 'pwa', ownDir: '', now: day(200), lastMergedAt: 0 });
  const res = M.mergeSnapshots(local.snapshot, [peerC], { localPlatform: 'pwa', localOwnDir: '', now: day(200), initialized: true, lastSyncAt: 0 });
  await M.applyMergeToLocal({ result: res, downloadedSubs: {}, platform: 'pwa', localOwnDir: '' });
  assert.equal(tombRow().gcFloorAt, day(10), 'the complete round moved the floor on disk');
  assert.ok(tombRow().videos?.[X], 'peer-only aged video tombstone lands in IDB');
  assert.ok(tombRow().cards?.[cX.id], 'peer-only aged card tombstone lands in IDB');
  const afterRound = cloneEnv(env);

  const variants = [
    ['abandoned pack, M=0', { exportedAt: day(3), lastMergedAt: 0 }],
    ['pack merged before the floor', { exportedAt: day(201), lastMergedAt: day(5) }],
    ['active pack that never saw the tombstone', { exportedAt: day(201), lastMergedAt: day(201) }],
  ];
  for (const [name, times] of variants) {
    env = cloneEnv(afterRound);
    const old = snap('dev-old', { platform: 'android', ownDir: '/data/user/0/app', ...times, videos: [video(X, day(1))], cards: [cX], cardMeta: { [cX.id]: cXMeta } });
    await (await importPack(packJson(old), day(202))).apply();
    assert.equal([...storeMap('linguaclip_db', 'videos').keys()].includes(X), false, `${name}: video not revived`);
    assert.equal([...storeMap('linguaclip_review', 'cards').keys()].includes(cX.id), false, `${name}: card not revived`);
    assert.equal(tombRow().gcFloorAt, day(10), `${name}: offline import leaves the floor alone`);
  }
}

// --- 4. Offline pack preview / import never advance the floor (but keep the pack's tombstones) ---
{
  env = { dbs: new Map(), ls: new Map() };
  const Y = 'vid-y';
  const pack = snap('dev-p', { platform: 'android', ownDir: '/data/user/0/app', tombstones: { videos: { [Y]: { at: day(10) } }, cards: {} } });
  globalThis.__packMerges = [];
  const preview = await importPack(packJson(pack), day(200));
  assert.equal(tombRow().gcFloorAt, undefined, 'preview writes nothing');
  assert.equal(globalThis.__packMerges.length, 1, 'preview ran exactly one merge');
  assert.equal(globalThis.__packMerges[0].floor, undefined, 'the preview merge itself does not advance the floor');
  await preview.apply();
  assert.ok(globalThis.__packMerges.length >= 2, 'apply re-merged');
  assert.deepEqual(globalThis.__packMerges.map(m => m.floor), globalThis.__packMerges.map(() => undefined), 'no offline merge (preview or apply) advances the floor');
  assert.equal(tombRow().gcFloorAt, undefined, 'offline import does not advance the floor');
  assert.ok(tombRow().videos?.[Y], 'the pack\'s aged tombstone is kept');
}

console.log('test-sync-gc: all passed');
