/**
 * B2.2 Permanent Sparse Monthly Growth Ledger CRDT, Sync, Pack, Size, DB Cache, Auto-Vocab & Clock Stack tests.
 * Run with: node test-ledger-crdt.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

// The fixtures are dated November 2026; run the clock as if today were 2026-11-20 (still ticking) so results don't depend on the real date.
{ const realNow = Date.now, shift = realNow() - new Date(2026, 10, 20, 12).getTime(); Date.now = () => realNow() - shift; }

const clone = v => (v === undefined ? undefined : structuredClone(v));
const makeDeviceEnv = (name, platform, ownDir) => ({ name, platform, ownDir, dbs: new Map(), ls: new Map(), preSnapshots: 0 });
let activeDev = makeDeviceEnv('init', 'mac', '/Users/test/LinguaClip');
let openCalls = 0, closeCalls = 0;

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
  close() { closeCalls++; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames], dev = activeDev;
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
    openCalls++;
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
  getItem: k => (activeDev.ls.has(k) ? activeDev.ls.get(k) : null),
  setItem: (k, v) => { activeDev.ls.set(k, String(v)); },
  removeItem: k => { activeDev.ls.delete(k); },
  clear: () => { activeDev.ls.clear(); },
  key: i => Array.from(activeDev.ls.keys())[i] ?? null,
  get length() { return activeDev.ls.size; },
};

globalThis.__LEDGER_ZIP__ = new Map();
globalThis.__LEDGER_JSON__ = new Map();
const desktopMockPlugin = {
  name: 'mock-desktop-for-ledger',
  setup(b) {
    b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'mock-desktop', namespace: 'mock' }));
    b.onLoad({ filter: /^mock-desktop$/, namespace: 'mock' }, () => ({
      contents: `
        export const pickSyncPackDest = async (n) => '/tmp/' + n;
        export const shareSyncPackFile = async () => {};
        export const syncRekeyFiles = async () => ({ mediaPaths: [] });
        export const syncWriteMergeJson = async (d, j) => { globalThis.__LEDGER_JSON__.set(d || 'a.json', j); return d || 'a.json'; };
        export const syncWriteMergePack = async (d, s, subs, c, v) => { const p = d || 'a.zip'; globalThis.__LEDGER_ZIP__.set(p, { snapshotJson: s, subs, clipNames: c, vocab: v || [] }); return p; };
        export const syncReadMergePack = async (p) => { const x = globalThis.__LEDGER_ZIP__.get(p); if (!x) throw new Error('missing'); return x; };
        export const syncUnpackMergePack = async () => [];
        export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
        export const installJaDict = async () => {}; export const removeJaDict = async () => {};
        export const readBinaryFile = async () => new Uint8Array(); export const onJaDictProgress = async () => () => {};
      `,
      loader: 'js',
    }));
  },
};

const out = join(tmpdir(), `ledger-crdt-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/growthLedger';
      export * from './utils/syncMerge';
      export * from './utils/syncApply';
      export * from './utils/syncPack';
      export * from './utils/syncConfig';
      export * as Today from './utils/today';
      export * as Backup from './utils/backup';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, plugins: [desktopMockPlugin], logLevel: 'error',
});
const M = await import(out);

const makeSnap = (devId, platform, ownDir, over = {}) => ({
  v: M.SYNC_FORMAT, devId, platform, ownDir, exportedAt: 100_000, lastMergedAt: 100_000,
  videos: [], cards: [], cardMeta: {}, tombstones: { videos: {}, cards: {} }, daysDev: {},
  positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {}, ...over,
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 1. 100-round random out-of-order / duplicate 3-device CRDT merge
{
  const rand = mulberry32(20261129);
  const devs = ['dev-mac', 'dev-android', 'dev-pwa'], langs = ['en', 'ja', 'es'], months = ['2026-01', '2026-02', '2026-03', '2026-04'];
  const devLedgers = { 'dev-mac': {}, 'dev-android': {}, 'dev-pwa': {} };
  const devVocab = { 'dev-mac': {}, 'dev-android': {}, 'dev-pwa': {} };

  const bumpLocal = devId => {
    const m = months[Math.floor(rand() * months.length)], l = langs[Math.floor(rand() * langs.length)];
    const cur = ((devLedgers[devId][m] ??= {})[devId] ??= {})[l] ?? M.zeroSkillTuple();
    const next = [...cur];
    next[Math.floor(rand() * 9)] += 5 * (1 + Math.floor(rand() * 20));
    devLedgers[devId][m][devId][l] = next;
    const vm = (devVocab[devId][m] ??= {}), prevV = vm[l] ?? [0, 0];
    vm[l] = [prevV[0] + Math.floor(rand() * 15), prevV[1] + Math.floor(rand() * 10)];
  };

  for (let round = 0; round < 100; round++) {
    for (const d of devs) if (rand() < 0.65) bumpLocal(d);
    const target = devs[Math.floor(rand() * devs.length)], peerIds = [];
    for (const d of devs) {
      if (d === target) continue;
      if (rand() < 0.75) peerIds.push(d);
      if (rand() < 0.35) peerIds.push(d);
    }
    for (let i = peerIds.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [peerIds[i], peerIds[j]] = [peerIds[j], peerIds[i]];
    }
    const localSnap = makeSnap(target, 'mac', '/u', { ledger: clone(devLedgers[target]), vocabMonthly: clone(devVocab[target]) });
    const peerSnaps = peerIds.map(pid => makeSnap(pid, 'android', '/a', { ledger: clone(devLedgers[pid]), vocabMonthly: clone(devVocab[pid]) }));
    const opts = { localPlatform: 'mac', localOwnDir: '/u', now: 200_000 + round * 1000, initialized: true, lastSyncAt: 100_000 };
    const res = M.mergeSnapshots(localSnap, peerSnaps, opts);
    assert.ok(res.snapshot.ledger && Object.keys(res.snapshot.ledger).length > 0);
    const idem = M.mergeSnapshots(res.snapshot, [clone(res.snapshot)], opts);
    assert.deepEqual(idem.snapshot.ledger, res.snapshot.ledger);
    assert.deepEqual(idem.snapshot.vocabMonthly, res.snapshot.vocabMonthly);
    devLedgers[target] = clone(res.snapshot.ledger ?? {});
    devVocab[target] = clone(res.snapshot.vocabMonthly ?? {});
  }

  const snaps = devs.map(d => makeSnap(d, 'mac', '/u', { ledger: clone(devLedgers[d]), vocabMonthly: clone(devVocab[d]) }));
  const finalResults = devs.map((_, idx) => M.mergeSnapshots(snaps[idx], snaps.filter((_, i) => i !== idx).reverse(), {
    localPlatform: 'mac', localOwnDir: '/u', now: 500_000, initialized: true, lastSyncAt: 200_000,
  }));
  assert.deepEqual(finalResults[0].snapshot.ledger, finalResults[1].snapshot.ledger);
  assert.deepEqual(finalResults[1].snapshot.ledger, finalResults[2].snapshot.ledger);
  assert.deepEqual(finalResults[0].snapshot.vocabMonthly, finalResults[1].snapshot.vocabMonthly);
  assert.deepEqual(finalResults[1].snapshot.vocabMonthly, finalResults[2].snapshot.vocabMonthly);

  const [L0, L1, L2] = [devLedgers['dev-mac'], devLedgers['dev-android'], devLedgers['dev-pwa']];
  assert.deepEqual(M.mergeLedgerDev(L0, L1), M.mergeLedgerDev(L1, L0));
  assert.deepEqual(M.mergeLedgerDev(M.mergeLedgerDev(L0, L1), L2), M.mergeLedgerDev(L0, M.mergeLedgerDev(L1, L2)));
}

// 2. 0.11.0 legacy compatibility + sanitization
{
  const newSnap = makeSnap('dev-new', 'mac', '/u', {
    ledger: { '2026-11': { 'dev-new': { ja: [600, 300, 1200, 180, 60, 240, 45, 900, 12] } } },
    vocabMonthly: { '2026-11': { ja: [520, 210] } },
  });
  const legacy011 = makeSnap('dev-011', 'android', '/a');
  const opts = { localPlatform: 'mac', localOwnDir: '/u', now: 300_000, initialized: true, lastSyncAt: 100_000 };
  const newMeetsOld = M.mergeSnapshots(newSnap, [legacy011], opts);
  assert.deepEqual(newMeetsOld.snapshot.ledger, newSnap.ledger);
  assert.deepEqual(newMeetsOld.snapshot.vocabMonthly, newSnap.vocabMonthly);
  const oldMeetsNew = M.mergeSnapshots(legacy011, [newSnap], { ...opts, localPlatform: 'android', localOwnDir: '/a' });
  assert.deepEqual(oldMeetsNew.snapshot.ledger, newSnap.ledger);
  assert.deepEqual(oldMeetsNew.snapshot.vocabMonthly, newSnap.vocabMonthly);

  const parsed = M.parsePeerSnapshot(JSON.stringify({
    ...newSnap,
    ledger: { 'bad': { 'dev-new': { ja: [10] } }, '2026-11': { 'dev-new': { 'JA-jp': [600, -5, 'x', 0, 0, 0, 0, 0, 0], en: [0] } } },
    vocabMonthly: { '2026-11': { ja: [520, -1], bad: 'nope' } },
  }));
  assert.deepEqual(parsed?.ledger, { '2026-11': { 'dev-new': { ja: [600, 0, 0, 0, 0, 0, 0, 0, 0] } } });
  assert.deepEqual(parsed?.vocabMonthly, { '2026-11': { ja: [520, 0] } });
}

// 3. 10-year size assertion: 120 months x 3 devices x 3 languages gzip < 6 KB
{
  const bigLedger = {}, bigVocab = {}, devs = ['d1a2b3c4', 'd5e6f7a8', 'd9b0c1d2'], langs = ['en', 'ja', 'es'];
  for (let i = 0; i < 120; i++) {
    const key = `${2016 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
    bigLedger[key] = {};
    for (let d = 0; d < devs.length; d++) {
      bigLedger[key][devs[d]] = {};
      for (let l = 0; l < langs.length; l++) {
        const b = (i % 12) * 300 + (d + 1) * 600 + (l + 1) * 180;
        bigLedger[key][devs[d]][langs[l]] = [b, b >> 1, Math.floor(b * 0.8), Math.floor(b * 0.4), Math.floor(b * 0.15), Math.floor(b * 0.3), 30 + (i % 20) * 5, 1200 + (i % 10) * 300, 10 + (i % 12) * 2];
      }
    }
    bigVocab[key] = { en: [400 + i * 25, 150 + i * 18], ja: [200 + i * 20, 80 + i * 14], es: [100 + i * 15, 40 + i * 10] };
  }
  const ledgerGz = gzipSync(Buffer.from(JSON.stringify(bigLedger)));
  const combinedGz = gzipSync(Buffer.from(JSON.stringify({ ledger: bigLedger, vocabMonthly: bigVocab })));
  // Roadmap budget (< 6 KB) is for the ledger itself; gzip output differs a little between zlib builds,
  // so the ledger + vocabMonthly total only gets a loose sanity ceiling.
  assert.ok(ledgerGz.length < 6144, `ledger size ${ledgerGz.length}`);
  assert.ok(combinedGz.length < 8192, `ledger+vocabMonthly size ${combinedGz.length}`);
  console.log(`ledger-crdt size check: 120mo×3dev×3lang ledger=${ledgerGz.length}B (< 6144B), +vocabMonthly=${combinedGz.length}B (< 8192B)`);
}

// 4. backup.ts isEmpty recognizes sync_ledger & checkBackup accepts it
{
  const ledgerRow = { id: 'sync_ledger', ledger: { '2026-11': { 'dev-a': { en: [3600, 0, 0, 0, 0, 0, 50, 0, 0] } } }, vocabMonthly: { '2026-11': { en: [500, 200] } } };
  assert.equal(M.Backup.isEmpty({ videos: [], cards: [], reviewMeta: [ledgerRow] }), false);
  assert.equal(M.Backup.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'migrated' }] }), true);
  assert.equal(M.Backup.checkBackup(
    { format: 1, app: '0.12.0', createdAt: Date.now(), platform: 'mac', ownDir: '/u', videos: 0, cards: 0, hadLicense: false, files: false, clips: [] },
    { videos: [], cards: [], reviewMeta: [ledgerRow], localStorage: {} },
    '0.12.0',
  ), null);
}

// 5. DB handle caching + daily auto-vocabMonthly + buildLocalSnapshot auto-vocab + in-flight tick + JSON/ZIP packs
{
  const devA = makeDeviceEnv('A', 'mac', '/Users/a/LinguaClip');
  const devB = makeDeviceEnv('B', 'android', '/data/user/0/linguaclip');
  const useDev = d => { activeDev = d; M.resetLedgerCache(); };
  const novTs = new Date(2026, 10, 15, 12).getTime();

  // Seed vocab_delta on devA BEFORE any sync_ledger exists -> daily auto-population on tick + buildLocalSnapshot
  useDev(devA);
  ensureStore('linguaclip_review', 'meta').set('vocab_delta:ja', {
    id: 'vocab_delta:ja',
    entries: { taberu: [3, novTs, 'a', 2, novTs, 'a'], nomu: [3, novTs, 'a', 0, 0, ''] },
  });
  const preSnap = await M.buildLocalSnapshot({ platform: 'mac', ownDir: devA.ownDir, now: novTs });
  assert.deepEqual(preSnap.snapshot.vocabMonthly?.['2026-11']?.ja, [2, 1], 'buildLocalSnapshot auto-populates current-month vocabMonthly');

  // Multiple ticks reuse ONE cached IDBDatabase handle & auto-populate vocabMonthly offline without opening modal
  const opensBefore = openCalls;
  const devAId = M.getSyncDeviceId();
  await M.recordLedgerTick('listen', 60, 'ja', novTs);
  await M.recordLedgerTick('listen', 60, 'ja', novTs + 5000);
  await M.recordLedgerMetric('wordsRead', 450, 'ja', novTs + 10000);
  assert.equal(openCalls - opensBefore, 1, 'growthLedger reuses cached IDBDatabase handle across ticks');
  const offlineLoaded = await M.loadLedger();
  assert.deepEqual(offlineLoaded.vocabMonthly['2026-11']?.ja, [2, 1], 'offline tick auto-populated vocabMonthly once per day');
  await M.snapshotVocabMonthly({ ja: [300, 140] }, novTs);

  const closesBefore = closeCalls;
  useDev(devB);
  await new Promise(r => setTimeout(r, 0));
  assert.ok(closeCalls > closesBefore, 'resetLedgerCache closes previously cached DB handle');

  const devBId = M.getSyncDeviceId();
  await M.recordLedgerTick('dictation', 300, 'en', novTs);
  await M.recordLedgerMetric('spokenLines', 8, 'en', novTs);
  await M.snapshotVocabMonthly({ ja: [320, 130], en: [600, 410] }, novTs);
  const snapB = await M.buildLocalSnapshot({ platform: 'android', ownDir: devB.ownDir, now: novTs });
  assert.ok(snapB.snapshot.ledger?.['2026-11']?.[devBId]?.en);

  // In-flight local tick during sync survives applyMergeToLocal
  useDev(devA);
  const snapA = await M.buildLocalSnapshot({ platform: 'mac', ownDir: devA.ownDir, now: novTs });
  const mergeRes = M.mergeSnapshots(snapA.snapshot, [snapB.snapshot], {
    localPlatform: 'mac', localOwnDir: devA.ownDir, now: novTs + 1000, initialized: true, lastSyncAt: novTs - 5000,
  });
  await M.recordLedgerTick('listen', 60, 'ja', novTs + 500);
  await M.applyMergeToLocal({ result: mergeRes, downloadedSubs: {}, platform: 'mac', localOwnDir: devA.ownDir });
  const afterA = await M.loadLedger();
  assert.equal(afterA.ledger['2026-11'][devAId].ja[2], 180);
  assert.equal(afterA.ledger['2026-11'][devBId].en[0], 300);
  assert.deepEqual(afterA.vocabMonthly['2026-11'].ja, [320, 140]);
  assert.deepEqual(afterA.vocabMonthly['2026-11'].en, [600, 410]);

  // Offline JSON & ZIP round-trip
  const expJson = await M.exportOfflineSyncPack({ platform: 'mac', ownDir: devA.ownDir, format: 'json', dest: '/tmp/ledger-test.json' });
  const devC = makeDeviceEnv('C', 'pwa', '');
  useDev(devC);
  await (await M.previewOfflineSyncPack({ kind: 'json', text: expJson.json }, { platform: 'pwa', ownDir: '', savePreSnapshot: async () => {}, now: () => novTs + 2000 })).apply();
  assert.deepEqual(await M.loadLedger(), afterA, 'offline JSON pack lossless');

  useDev(devA);
  await M.exportOfflineSyncPack({ platform: 'mac', ownDir: devA.ownDir, format: 'zip', dest: '/tmp/ledger-test.zip' });
  const devD = makeDeviceEnv('D', 'mac', '/Users/d/LinguaClip');
  useDev(devD);
  await (await M.previewOfflineSyncPack({ kind: 'zip', path: '/tmp/ledger-test.zip' }, { platform: 'mac', ownDir: devD.ownDir, savePreSnapshot: async () => {}, now: () => novTs + 3000 })).apply();
  assert.deepEqual(await M.loadLedger(), afterA, 'offline ZIP pack lossless');
}

// 6. Stack top-holder usePracticeClock attribution (utils/today.ts)
{
  activeDev = makeDeviceEnv('clock', 'mac', '/u');
  M.resetLedgerCache();
  const studio = M.Today.pushPracticeHolder('dictation', 'ja');
  assert.deepEqual(M.Today.getActiveClockHolder(), { skill: 'dictation', lang: 'ja' });
  const reviewOverlay = M.Today.pushPracticeHolder('review', 'en');
  studio.update('speak', 'ja');
  assert.deepEqual(M.Today.getActiveClockHolder(), { skill: 'review', lang: 'en' });

  const tickAt = new Date(2026, 10, 20, 10).getTime();
  await M.Today.triggerPracticeTickForTest(tickAt);
  M.Today.countLine();
  reviewOverlay.release();
  assert.deepEqual(M.Today.getActiveClockHolder(), { skill: 'speak', lang: 'ja' });
  await M.Today.triggerPracticeTickForTest(tickAt + 5000);
  studio.release();
  assert.equal(M.Today.getActiveClockHolder(), null);

  await M.recordLedgerMetric('wordsRead', 1, 'es', tickAt);
  const clockData = await M.loadLedger(), cDevId = M.getSyncDeviceId();
  assert.equal(clockData.ledger['2026-11'][cDevId].en[5], 5);
  assert.equal(clockData.ledger['2026-11'][cDevId].en[6], 1);
  assert.equal(clockData.ledger['2026-11'][cDevId].ja[4], 5);
  assert.equal(M.Today.getToday(tickAt).sec, 10);
}

// 7. Summary, dual vocab trend carry-forward, and factual-only milestones
{
  const ledger = { '2026-09': { d1: { ja: [36000, 0, 3600, 1800, 600, 900, 520, 6000, 60] } }, '2026-10': { d1: { en: [7200, 3600, 0, 0, 0, 0, 80, 0, 0] } } };
  const vm = { '2026-09': { ja: [510, 120], en: [1000, 500] }, '2026-10': { ja: [560, 180] } };
  const jaSum = M.summarizeLedger(ledger, 'ja'), allSum = M.summarizeLedger(ledger, 'all');
  assert.equal(jaSum.listeningTotalSec, 39600);
  assert.equal(allSum.listeningTotalSec, 50400);
  assert.deepEqual(M.computeVocabTrend(vm, 'all'), [{ month: '2026-09', known: 1510, listenKnown: 620 }, { month: '2026-10', known: 1560, listenKnown: 680 }]);
  const milestones = M.computeFactualMilestones(jaSum, { known: 560, listenKnown: 180 });
  const reachedIds = milestones.filter(m => m.reached).map(m => m.id);
  for (const id of ['listenHours:10', 'vocabKnown:500', 'vocabListen:100', 'linesDone:500', 'readWords:5000', 'spokenLines:50']) {
    assert.ok(reachedIds.includes(id), `expected factual milestone ${id}`);
  }
  for (const ms of milestones) assert.equal(/streak|flame|xp|point|leaderboard|rank/i.test(`${ms.id}|${ms.kind}`), false);
}

// 8. Desktop useShadowing & useWatchShadowing record speak seconds + spokenLines to Growth Ledger (no double-count)
{
  activeDev = makeDeviceEnv('desktop-shadow', 'mac', '/u');
  M.resetLedgerCache();
  activeDev.ls.set('linguaclip_practice_config', JSON.stringify({ shadowing: true }));

  const shadowOut = join(tmpdir(), `ledger-shadow-hook-${process.pid}.mjs`);
  const reactShimPlugin = {
    name: 'react-and-tauri-shim',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'shim' }));
      b.onLoad({ filter: /^react-shim$/, namespace: 'shim' }, () => ({
        loader: 'js',
        contents: `
          const states = [], refs = []; let si = 0, ri = 0;
          export const __resetHooks = () => { states.length = 0; refs.length = 0; si = 0; ri = 0; };
          export const useState = init => {
            const i = si++;
            if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
            return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
          };
          export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
          export const useCallback = fn => fn;
          export const useEffect = () => {};
          export const useSyncExternalStore = (_sub, snap) => snap();
        `,
      }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        loader: 'js',
        contents: `const noop = async () => null; export const invoke = noop, convertFileSrc = p => p, fetch = globalThis.fetch, homeDir = async () => '', join = async (...p) => p.join('/'), getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} }), getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: noop }), listen = async () => () => {}, open = noop, save = noop, openUrl = noop, revealItemInDir = noop, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => '', check = noop, relaunch = noop, getVersion = async () => '0.12.0';`,
      }));
    },
  };
  await build({
    stdin: {
      contents: `
        export { useShadowing, useWatchShadowing } from './hooks/useShadowing';
        export * as Today from './utils/today';
        export { __resetHooks } from 'react';
      `,
      resolveDir: '.',
      loader: 'ts',
    },
    bundle: true, format: 'esm', outfile: shadowOut, plugins: [reactShimPlugin], logLevel: 'error',
    define: { 'import.meta.env': JSON.stringify({ BASE_URL: '/' }) },
  });
  const SH = await import(shadowOut);

  let workletNode = null;
  const prevNav = globalThis.navigator, prevAC = globalThis.AudioContext, prevAWN = globalThis.AudioWorkletNode, prevLoc = globalThis.location;
  globalThis.location = { href: 'https://linguaclipapp.com/' };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
  });
  function FakeWorkletNode() {
    workletNode = {
      port: { onmessage: null, postMessage: msg => { if (msg?.type === 'stop') queueMicrotask(() => workletNode.port.onmessage?.({ data: { done: true } })); } },
      connect() {}, disconnect() {},
    };
    return workletNode;
  }
  function FakeAudioContext() {
    return {
      sampleRate: 16000, state: 'running', destination: {},
      audioWorklet: { addModule: async () => {} },
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
      close: async () => {},
    };
  }
  Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, writable: true, value: FakeWorkletNode });
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: FakeAudioContext });

  try {
    // Studio path: useShadowing with lang='ja' and 2.4s recording -> speak=2, spokenLines=1
    SH.__resetHooks();
    const studioHook = SH.useShadowing({
      line: { id: 10, startTime: 0, endTime: 3, text: 'こんにちは世界' },
      lang: 'ja', playing: false, onPauseMain: () => {}, onPlayOriginal: () => {},
    });
    await studioHook.startRec();
    workletNode.port.onmessage({ data: { samples: new Float32Array(16000 * 2.4).fill(0.2) } });
    await studioHook.stopRec();

    // WatchPage path: useWatchShadowing with lang='es' and 0.4s recording -> speak=1 (min 1s), spokenLines=1
    SH.__resetHooks();
    const watchHook = SH.useWatchShadowing({
      videoRef: { current: null },
      target: { id: 20, startTime: 0, endTime: 2, text: 'Hola mundo' },
      lang: 'es', playing: false, blocked: false,
      clearLoopGap: () => {}, navRef: { current: { replay: () => {}, next: () => {} } },
    });
    await watchHook.startRec();
    workletNode.port.onmessage({ data: { samples: new Float32Array(16000 * 0.4).fill(0.2) } });
    await watchHook.stopRec();

    await new Promise(r => setTimeout(r, 30));
    const after = await M.loadLedger();
    const month = M.monthOf();
    const devId = M.getSyncDeviceId();
    const jaTup = after.ledger[month]?.[devId]?.ja ?? M.zeroSkillTuple();
    const esTup = after.ledger[month]?.[devId]?.es ?? M.zeroSkillTuple();
    assert.equal(jaTup[4], 2, 'Studio useShadowing must record rounded speak seconds (2.4s -> 2s)');
    assert.equal(jaTup[8], 1, 'Studio useShadowing must record spokenLines (+1)');
    assert.equal(esTup[4], 1, 'WatchPage useWatchShadowing must record speak seconds (min 1s for 0.4s)');
    assert.equal(esTup[8], 1, 'WatchPage useWatchShadowing must record spokenLines (+1)');

    // No duplicate spokenLines / speak-clock hooks in StudioOverlays.tsx, Studio.tsx, WatchPage.tsx
    const overlaysSrc = readFileSync('components/StudioOverlays.tsx', 'utf8');
    const studioSrc = readFileSync('components/Studio.tsx', 'utf8');
    const watchSrc = readFileSync('components/WatchPage.tsx', 'utf8');
    assert.ok(!overlaysSrc.includes('spokenLines'), 'StudioOverlays.tsx must not double-count spokenLines');
    assert.ok(!watchSrc.includes('spokenLines'), 'WatchPage.tsx must not double-count spokenLines');
    assert.ok(!studioSrc.includes("'speak'"), 'Studio.tsx clock must not double-count speak seconds');
    assert.ok(!watchSrc.includes("'speak'"), 'WatchPage.tsx clock must not double-count speak seconds');

    // 9. D5: Recording across a 5s practice clock tick must pause page skill ledger so time is NOT double-counted
    activeDev = makeDeviceEnv('d5-no-double-count', 'mac', '/u');
    M.resetLedgerCache();
    activeDev.ls.set('linguaclip_practice_config', JSON.stringify({ shadowing: true }));
    const d5Now = new Date(2026, 10, 22, 14).getTime();

    const holder = SH.Today.pushPracticeHolder('dictation', 'ja');
    SH.__resetHooks();
    const d5Hook = SH.useShadowing({
      line: { id: 30, startTime: 0, endTime: 4, text: 'おはようございます' },
      lang: 'ja', playing: false, onPauseMain: () => {}, onPlayOriginal: () => {},
    });
    await d5Hook.startRec();
    // Tick fires WHILE recording is active -> must NOT add 5s to dictation bucket
    await SH.Today.triggerPracticeTickForTest(d5Now);
    workletNode.port.onmessage({ data: { samples: new Float32Array(16000 * 2.4).fill(0.2) } });
    await d5Hook.stopRec();
    // Tick fires AFTER recording stopped -> resumes counting into dictation bucket
    await SH.Today.triggerPracticeTickForTest(d5Now + 5000);
    holder.release();

    // Also test explicit paused flag on pushPracticeHolder (used by usePracticeClock(..., shadow.phase === 'recording'))
    const watchHolder = SH.Today.pushPracticeHolder('watch', 'es', true);
    await SH.Today.triggerPracticeTickForTest(d5Now + 10_000);
    watchHolder.update('watch', 'es', false);
    await SH.Today.triggerPracticeTickForTest(d5Now + 15_000);
    watchHolder.release();

    await new Promise(r => setTimeout(r, 30));
    const d5After = await M.loadLedger();
    const d5Month = M.monthOf(d5Now);
    const d5DevId = M.getSyncDeviceId();
    const d5Ja = d5After.ledger[d5Month]?.[d5DevId]?.ja ?? M.zeroSkillTuple();
    const d5Es = d5After.ledger[d5Month]?.[d5DevId]?.es ?? M.zeroSkillTuple();
    assert.equal(d5Ja[0], 5, 'D5: dictation bucket only counts post-recording tick (5s), NOT tick during recording');
    assert.equal(d5Ja[4], 2, 'D5: speak bucket records exact rounded recording duration (2s)');
    assert.equal(d5Es[1], 5, 'D5: paused holder skips watch tick during pause and resumes after unpause');

    // 9b. Item 6a: Rapid double-click stopRec() while worklet tail flush is pending MUST count speak & spokenLines only ONCE
    {
      activeDev = makeDeviceEnv('item6a-double-stop', 'mac', '/u');
      M.resetLedgerCache();
      activeDev.ls.set('linguaclip_practice_config', JSON.stringify({ shadowing: true }));

      // Rebuild bundle with delayed worklet stop flush + both desktop & mobile shadowing hooks
      const dblOut = join(tmpdir(), `ledger-double-stop-${process.pid}.mjs`);
      await build({
        stdin: {
          contents: `
            export { useShadowing } from './hooks/useShadowing';
            export { useMobileShadowing } from './mobile/useShadowing';
            export { __resetHooks } from 'react';
          `,
          resolveDir: '.',
          loader: 'ts',
        },
        bundle: true,
        format: 'esm',
        outfile: dblOut,
        logLevel: 'error',
        plugins: [{
          name: 'react-shim-dbl',
          setup(b) {
            b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'shim' }));
            b.onLoad({ filter: /^react-shim$/, namespace: 'shim' }, () => ({
              loader: 'js',
              contents: `
                const states = [], refs = []; let si = 0, ri = 0;
                export const __resetHooks = () => { states.length = 0; refs.length = 0; si = 0; ri = 0; };
                export const useState = init => { const i = si++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
                export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
                export const useCallback = fn => fn;
                export const useEffect = () => {};
                export const useSyncExternalStore = (_s, g) => g();
              `,
            }));
            b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
            b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
              loader: 'js',
              contents: `const noop = async () => null; export const invoke = noop, convertFileSrc = p => p, fetch = globalThis.fetch, homeDir = async () => '', join = async (...p) => p.join('/'), getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} }), getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: noop }), listen = async () => () => {}, open = noop, save = noop, openUrl = noop, revealItemInDir = noop, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => '', check = noop, relaunch = noop, getVersion = async () => '0.12.0';`,
            }));
          },
        }],
      });
      const DH = await import(dblOut);

      let curNode = null;
      const DelayedAWN = function () {
        const node = {
          port: {
            onmessage: null,
            postMessage(msg) {
              if (msg?.type === 'stop') setTimeout(() => node.port.onmessage?.({ data: { done: true } }), 20);
            },
          },
          connect() {},
          disconnect() {},
        };
        curNode = node;
        return node;
      };
      Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, writable: true, value: DelayedAWN });

      // Desktop double-click stopRec()
      DH.__resetHooks();
      const deskHook = DH.useShadowing({
        line: { id: 41, startTime: 0, endTime: 3, text: 'Double stop desktop' },
        lang: 'ja', playing: false, onPauseMain: () => {}, onPlayOriginal: () => {},
      });
      await deskHook.startRec();
      curNode.port.onmessage({ data: { samples: new Float32Array(16000 * 2.4).fill(0.2) } });
      await Promise.all([deskHook.stopRec(), deskHook.stopRec()]);

      // Mobile double-click stopRec()
      DH.__resetHooks();
      const mobHook = DH.useMobileShadowing({
        line: { id: 42, startTime: 0, endTime: 3, text: 'Double stop mobile' },
        lang: 'fr', playing: false, holdEndCount: 0, onPauseMain: () => {}, onPlayOriginal: () => {},
      });
      await mobHook.startRec();
      curNode.port.onmessage({ data: { samples: new Float32Array(16000 * 2.4).fill(0.2) } });
      await Promise.all([mobHook.stopRec(), mobHook.stopRec()]);

      await new Promise(r => setTimeout(r, 40));
      const dblAfter = await M.loadLedger();
      const dblMonth = M.monthOf();
      const dblDev = M.getSyncDeviceId();
      const jaDbl = dblAfter.ledger[dblMonth]?.[dblDev]?.ja ?? M.zeroSkillTuple();
      const frDbl = dblAfter.ledger[dblMonth]?.[dblDev]?.fr ?? M.zeroSkillTuple();
      assert.equal(jaDbl[4], 2, 'Item6a desktop: double-click stopRec counts speak ONCE (2s, not 4s)');
      assert.equal(jaDbl[8], 1, 'Item6a desktop: double-click stopRec counts spokenLines ONCE (1, not 2)');
      assert.equal(frDbl[4], 2, 'Item6a mobile: double-click stopRec counts speak ONCE (2s, not 4s)');
      assert.equal(frDbl[8], 1, 'Item6a mobile: double-click stopRec counts spokenLines ONCE (1, not 2)');
    }

    // 9c. Item 6b: Recording inside a 5s tick, multiple recordings in one tick, and cross-tick recording deduct overlap accurately
    {
      activeDev = makeDeviceEnv('item6b-overlap-deduct', 'mac', '/u');
      M.resetLedgerCache();
      const t0 = new Date(2026, 10, 23, 10, 0, 0).getTime();
      const holder6b = SH.Today.pushPracticeHolder('dictation', 'de');

      // Case 1: 2.4s recording strictly inside [t0, t0 + 5000] -> page bucket deducts 2.4s -> 3s (NOT 5s)
      const rel1 = SH.Today.holdSkillClockPause(t0 + 1000);
      rel1(t0 + 3400);
      await SH.Today.triggerPracticeTickForTest(t0 + 5000);

      // Case 2: two recordings inside [t0 + 5000, t0 + 10000]: 1.2s + 1.6s = 2.8s overlap -> 2.2s -> 2s
      const rel2a = SH.Today.holdSkillClockPause(t0 + 5400);
      rel2a(t0 + 6600);
      const rel2b = SH.Today.holdSkillClockPause(t0 + 7200);
      rel2b(t0 + 8800);
      await SH.Today.triggerPracticeTickForTest(t0 + 10_000);

      // Case 3: single recording spanning [t0 + 13000, t0 + 17400] across two ticks:
      // [10000, 15000] overlap 2.0s -> 3s; [15000, 20000] overlap 2.4s -> 3s; [20000, 25000] overlap 0s -> 5s
      const rel3 = SH.Today.holdSkillClockPause(t0 + 13_000);
      await SH.Today.triggerPracticeTickForTest(t0 + 15_000);
      rel3(t0 + 17_400);
      await SH.Today.triggerPracticeTickForTest(t0 + 20_000);
      await SH.Today.triggerPracticeTickForTest(t0 + 25_000);
      holder6b.release();

      await new Promise(r => setTimeout(r, 30));
      const after6b = await M.loadLedger();
      const m6b = M.monthOf(t0);
      const d6b = M.getSyncDeviceId();
      const deTup = after6b.ledger[m6b]?.[d6b]?.de ?? M.zeroSkillTuple();
      // Expected total: 3 + 2 + 3 + 3 + 5 = 16s (instead of naive 5 + 5 + 0 + 5 + 5 = 20s)
      assert.equal(deTup[0], 16, `Item6b: overlap-deducted dictation total must be 16s across single/multi/cross-tick pauses (got ${deTup[0]})`);
    }
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: prevAC });
    Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, writable: true, value: prevAWN });
    globalThis.location = prevLoc;
  }
}

// 9. C13 [P2]: Persistent Reading Word-Count Deduplication (across reopens, sections, chapters)
{
  activeDev = makeDeviceEnv('read-dedupe', 'mac', '/u');
  M.resetLedgerCache();

  // Whole-material dedupe persists in localStorage (`linguaclip_read_words_counted`, auto-backed-up via prefix)
  assert.equal(M.Backup.inBackup(M.READ_WORDS_COUNTED_KEY), true, 'C13: read_words_counted enters backups via linguaclip_ prefix');
  assert.equal(M.claimReadWordsCount('art-1'), true, 'C13: first open claims count');
  assert.equal(M.claimReadWordsCount('art-1'), false, 'C13: second open does NOT recount');
  assert.equal(M.claimReadWordsCount('art-1', { section: 0 }), false, 'C13: whole-material count blocks later section recount');

  // Section-level dedupe + chapter-level dedupe
  assert.equal(M.claimReadWordsCount('vid-2', { section: 0 }), true, 'C13: section 0 counted once');
  assert.equal(M.claimReadWordsCount('vid-2', { section: 0 }), false, 'C13: section 0 not recounted');
  assert.equal(M.claimReadWordsCount('vid-2', { section: 1 }), true, 'C13: section 1 counted independently');
  assert.equal(M.claimReadWordsCount('book-a', { chapter: 0 }), true, 'C13: chapter 0 counted once');
  assert.equal(M.claimReadWordsCount('book-a', { chapter: 0 }), false, 'C13: chapter 0 not recounted');
  assert.equal(M.claimReadWordsCount('book-a', { chapter: 1 }), true, 'C13: chapter 1 counted independently');

  // End-to-end useReaderLedger hook: opening same article twice (remount) only records wordsRead ONCE!
  const readerOut = join(tmpdir(), `ledger-reader-hook-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export { useReaderLedger } from './pro/useReaderTools'; export { __resetHooks, __flushEffects } from 'react';`,
      resolveDir: '.', loader: 'ts',
    },
    bundle: true, format: 'esm', outfile: readerOut, logLevel: 'error',
    plugins: [{
      name: 'react-shim-reader',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'shim' }));
        b.onLoad({ filter: /^react-shim$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
            const refs = []; let ri = 0; const effects = [];
            export const __resetHooks = () => { refs.length = 0; ri = 0; effects.length = 0; };
            export const __flushEffects = () => { for (const fn of effects.splice(0)) fn(); };
            export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
            export const useCallback = fn => fn;
            export const useEffect = fn => { effects.push(fn); };
            export const useState = init => [typeof init === 'function' ? init() : init, () => {}];
            export const useMemo = fn => fn();
            export const useSyncExternalStore = (_s, g) => g();
          `,
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
          loader: 'js',
          contents: `const noop = async () => null; export const invoke = noop, convertFileSrc = p => p, fetch = globalThis.fetch, homeDir = async () => '', join = async (...p) => p.join('/'), getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} }), getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: noop }), listen = async () => () => {}, open = noop, save = noop, openUrl = noop, revealItemInDir = noop, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => '', check = noop, relaunch = noop, getVersion = async () => '0.12.0';`,
        }));
      },
    }],
  });
  const RH = await import(readerOut);
  const prevWin = globalThis.window;
  globalThis.window = { setTimeout: fn => { fn(); return 1; }, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}, addEventListener: () => {}, removeEventListener: () => {} };
  try {
    const lines = [{ id: 1, startTime: 0, endTime: 3, text: 'One two three four five.' }];
    const sections = [{ id: 0, label: '1', startTime: 0, endTime: 3, subtitleIndices: [0], subtitles: lines }];
    // First open
    RH.__resetHooks();
    const h1 = RH.useReaderLedger({ recordId: 'art-reopen', by: 'all', lines, sections, dictLang: 'en' });
    RH.__flushEffects();
    h1.countReadWords(-1);
    await new Promise(r => setTimeout(r, 25));
    // Re-open (fresh component mount, fresh refs)
    RH.__resetHooks();
    const h2 = RH.useReaderLedger({ recordId: 'art-reopen', by: 'all', lines, sections, dictLang: 'en' });
    RH.__flushEffects();
    h2.countReadWords(-1);
    await new Promise(r => setTimeout(r, 25));

    const after = await M.loadLedger();
    const tup = after.ledger[M.monthOf()]?.[M.getSyncDeviceId()]?.en ?? M.zeroSkillTuple();
    assert.equal(tup[7], 5, 'C13: reopening same article twice records wordsRead only ONCE (5, not 10)');
  } finally {
    globalThis.window = prevWin;
  }

  // Mobile Read.tsx uses claimReadWordsCount
  const mobileReadSrc = readFileSync('mobile/ways/Read.tsx', 'utf8');
  assert.ok(mobileReadSrc.includes('claimReadWordsCount'), 'C13: mobile/ways/Read.tsx uses persistent claimReadWordsCount');
}

console.log('test-ledger-crdt: all passed');
