/**
 * Tests line-level bidirectional sync for `<id>.trans.json` in `utils/syncTransfers.ts`:
 * - Disjoint partial translations on two devices converge to 100% complete on both sides & cloud
 * - Complete version is NEVER overwritten by a partial version (in either sync order)
 * - Same-line conflict preserves local translation with zero ping-pong
 * - Local growth triggers re-upload after initial partial sync
 * - Non-trans caches remain immutable upload-once / download-if-missing
 * - Live `pro/transPrep.ts` sync merger integrates with an in-flight `TransJob`
 *
 * Run with: node test-sync-trans.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `sync-trans-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { syncLightCaches } from './utils/syncTransfers.ts';
      export { inspectTransCache, mergeTransCacheRaw, srtOf, lineHashesOf } from './utils/transCache.ts';
      export { prepareTrans, getTransJob, subscribeTrans } from './pro/transPrep.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-sync-env',
    setup(b) {
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\/plugin-http$|\/videoStorage$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => {
        if (args.path.endsWith('/videoStorage')) {
          return { contents: `export const getVideoRecord = async () => null; export const updateVideoWith = async () => null;` };
        }
        return {
          contents: `
            export const readCacheText = async (id, kind) => globalThis.__dev.caches.get(id + '.' + kind) ?? null;
            export const writeCacheText = async (id, kind, text) => {
              globalThis.__dev.caches.set(id + '.' + kind, text);
            };
            export const syncWebdavList = async (_cfg, subpath) => globalThis.__cloud.list(subpath);
            export const syncWebdavGetGz = async (_cfg, relPath) => globalThis.__cloud.get(relPath);
            export const syncWebdavPutGz = async (_cfg, relPath, text) => globalThis.__cloud.put(relPath, text);
            export const syncClipNetworkOk = async () => true;
            export const syncUploadClipPack = async () => [];
            export const syncDownloadClipPack = async () => [];
            export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
            export const installJaDict = async () => {};
            export const removeJaDict = async () => {};
            export const readBinaryFile = async () => new Uint8Array();
            export const onJaDictProgress = async () => () => {};
            export const fetch = (...a) => globalThis.__fetch(...a);
          `,
        };
      });
    },
  }],
});

const lsStore = new Map();
globalThis.localStorage = {
  getItem: k => (lsStore.has(k) ? lsStore.get(k) : null),
  setItem: (k, v) => { lsStore.set(k, String(v)); },
  removeItem: k => { lsStore.delete(k); },
};

const M = await import(out);

const makeCloud = () => {
  const files = new Map();
  let seq = 1;
  const stats = { list: 0, get: 0, put: 0 };
  return {
    files,
    stats,
    resetStats() { stats.list = 0; stats.get = 0; stats.put = 0; },
    list(subpath) {
      stats.list++;
      const prefix = `${subpath}/`;
      const out = [];
      for (const [k, v] of files.entries()) {
        if (k.startsWith(prefix)) out.push({ name: k.slice(prefix.length), etag: v.etag, size: v.size });
      }
      return out;
    },
    get(relPath) {
      stats.get++;
      const entry = files.get(relPath);
      if (!entry) throw new Error('sync:notfound');
      return entry.content;
    },
    put(relPath, content) {
      stats.put++;
      const etag = `"etag-${seq++}"`;
      files.set(relPath, { content, etag, size: Buffer.byteLength(content) });
      return etag;
    },
  };
};

const makeDev = () => ({ caches: new Map(), uploadedCaches: new Set() });
const CFG = { enabled: true, preset: 'custom', url: 'http://127.0.0.1:9', username: 'u', password: 'p', rootDir: 'LC', syncClips: true, wifiOnlyClips: false };
const TEXTS = ['One', 'Two', 'Three', 'Four'];
const SRT = M.srtOf(TEXTS);
const HASHES = M.lineHashesOf(TEXTS);
const transJson = lines => JSON.stringify({ v: 1, srt: SRT, to: 'zh', lines, lineHashes: HASHES });
const readLines = dev => JSON.parse(dev.caches.get('v1.trans')).lines;
const cloudLines = cloud => JSON.parse(cloud.files.get('caches/v1.trans.json.gz').content).lines;

// =========================================================================
// 1. Disjoint partial translations on A and B converge to complete on both sides + cloud
// =========================================================================
{
  const cloud = makeCloud();
  globalThis.__cloud = cloud;
  const devA = makeDev();
  const devB = makeDev();
  devA.caches.set('v1.trans', transJson(['A0', 'A1', null, null]));
  devB.caches.set('v1.trans', transJson([null, null, 'B2', 'B3']));
  const live = new Set(['v1']);

  globalThis.__dev = devA;
  await M.syncLightCaches(CFG, live, devA.uploadedCaches);
  assert.deepEqual(cloudLines(cloud), ['A0', 'A1', null, null]);

  globalThis.__dev = devB;
  await M.syncLightCaches(CFG, live, devB.uploadedCaches);
  assert.deepEqual(readLines(devB), ['A0', 'A1', 'B2', 'B3'], 'Device B merged A0/A1 into its partial cache');
  assert.deepEqual(cloudLines(cloud), ['A0', 'A1', 'B2', 'B3'], 'Device B uploaded combined complete cache');

  globalThis.__dev = devA;
  cloud.resetStats();
  await M.syncLightCaches(CFG, live, devA.uploadedCaches);
  assert.deepEqual(readLines(devA), ['A0', 'A1', 'B2', 'B3'], 'Device A pulled B2/B3 and is now complete');
  assert.equal(cloud.stats.put, 0, 'Device A does not needlessly re-upload identical complete cache');

  // Steady-state next round: 0 GETs and 0 PUTs on both devices
  cloud.resetStats();
  globalThis.__dev = devA;
  await M.syncLightCaches(CFG, live, devA.uploadedCaches);
  globalThis.__dev = devB;
  await M.syncLightCaches(CFG, live, devB.uploadedCaches);
  assert.equal(cloud.stats.get, 0, 'steady-state incurs 0 GETs');
  assert.equal(cloud.stats.put, 0, 'steady-state incurs 0 PUTs');
}

// =========================================================================
// 2a. Complete uploaded first; partial device syncs second -> complete NOT overwritten
// =========================================================================
{
  const cloud = makeCloud();
  globalThis.__cloud = cloud;
  const devFull = makeDev();
  const devPartial = makeDev();
  devFull.caches.set('v1.trans', transJson(['全0', '全1', '全2', '全3']));
  devPartial.caches.set('v1.trans', transJson(['偏0', null, null, null]));
  const live = new Set(['v1']);

  globalThis.__dev = devFull;
  await M.syncLightCaches(CFG, live, devFull.uploadedCaches);
  assert.deepEqual(cloudLines(cloud), ['全0', '全1', '全2', '全3']);

  cloud.resetStats();
  globalThis.__dev = devPartial;
  await M.syncLightCaches(CFG, live, devPartial.uploadedCaches);
  assert.equal(cloud.stats.put, 0, 'partial device must NOT overwrite complete remote');
  assert.deepEqual(cloudLines(cloud), ['全0', '全1', '全2', '全3'], 'cloud stays complete');
  assert.deepEqual(readLines(devPartial), ['偏0', '全1', '全2', '全3'], 'partial device fills nulls while keeping local conflict line');
}

// =========================================================================
// 2b. Partial uploaded first; complete device syncs second -> complete heals cloud
// =========================================================================
{
  const cloud = makeCloud();
  globalThis.__cloud = cloud;
  const devFull = makeDev();
  const devPartial = makeDev();
  devPartial.caches.set('v1.trans', transJson(['偏0', null, null, null]));
  devFull.caches.set('v1.trans', transJson(['全0', '全1', '全2', '全3']));
  const live = new Set(['v1']);

  globalThis.__dev = devPartial;
  await M.syncLightCaches(CFG, live, devPartial.uploadedCaches);
  assert.deepEqual(cloudLines(cloud), ['偏0', null, null, null]);

  globalThis.__dev = devFull;
  await M.syncLightCaches(CFG, live, devFull.uploadedCaches);
  assert.deepEqual(readLines(devFull), ['全0', '全1', '全2', '全3'], 'complete device keeps all its lines');
  assert.deepEqual(cloudLines(cloud), ['全0', '全1', '全2', '全3'], 'complete device heals partial remote');

  globalThis.__dev = devPartial;
  await M.syncLightCaches(CFG, live, devPartial.uploadedCaches);
  assert.deepEqual(readLines(devPartial), ['偏0', '全1', '全2', '全3'], 'partial device completes on next sync');
}

// =========================================================================
// 3. Same-line conflict preserves local on each side with zero ping-pong
// =========================================================================
{
  const cloud = makeCloud();
  globalThis.__cloud = cloud;
  const devA = makeDev();
  const devB = makeDev();
  devA.caches.set('v1.trans', transJson(['甲0', null, null, null]));
  devB.caches.set('v1.trans', transJson(['乙0', null, null, null]));
  const live = new Set(['v1']);

  globalThis.__dev = devA;
  await M.syncLightCaches(CFG, live, devA.uploadedCaches);

  cloud.resetStats();
  globalThis.__dev = devB;
  await M.syncLightCaches(CFG, live, devB.uploadedCaches);
  assert.deepEqual(readLines(devB), ['乙0', null, null, null], 'Device B keeps its own line 0');
  assert.equal(cloud.stats.put, 0, 'Device B does not ping-pong overwrite remote when remote has no missing lines');

  // Subsequent syncs on both sides do 0 GETs and 0 PUTs
  cloud.resetStats();
  globalThis.__dev = devA;
  await M.syncLightCaches(CFG, live, devA.uploadedCaches);
  globalThis.__dev = devB;
  await M.syncLightCaches(CFG, live, devB.uploadedCaches);
  assert.equal(cloud.stats.get, 0, 'zero GETs after conflict stabilized');
  assert.equal(cloud.stats.put, 0, 'zero PUTs after conflict stabilized');

  // Now Device B locally translates line 2 -> re-uploads, Device A pulls line 2 while keeping 甲0
  devB.caches.set('v1.trans', transJson(['乙0', null, '乙2', null]));
  globalThis.__dev = devB;
  await M.syncLightCaches(CFG, live, devB.uploadedCaches);
  assert.deepEqual(cloudLines(cloud), ['乙0', null, '乙2', null]);

  cloud.resetStats();
  globalThis.__dev = devA;
  await M.syncLightCaches(CFG, live, devA.uploadedCaches);
  assert.deepEqual(readLines(devA), ['甲0', null, '乙2', null], 'Device A kept 甲0 and gained 乙2');
  assert.equal(cloud.stats.put, 0, 'Device A does not re-upload after gaining 乙2');
}

// =========================================================================
// 4. Non-trans caches stay immutable (upload once, never overwrite local)
// =========================================================================
{
  const cloud = makeCloud();
  globalThis.__cloud = cloud;
  const devA = makeDev();
  const devB = makeDev();
  devA.caches.set('v1.keywords', '{"k":"a"}');
  devB.caches.set('v1.keywords', '{"k":"b"}');
  const live = new Set(['v1']);

  globalThis.__dev = devA;
  await M.syncLightCaches(CFG, live, devA.uploadedCaches);
  assert.equal(cloud.files.get('caches/v1.keywords.json.gz')?.content, '{"k":"a"}');

  // Mutating local keywords after upload does NOT re-upload
  devA.caches.set('v1.keywords', '{"k":"a2"}');
  cloud.resetStats();
  await M.syncLightCaches(CFG, live, devA.uploadedCaches);
  assert.equal(cloud.stats.put, 0, 'non-trans cache is upload-once');

  // Device B already has local keywords -> does not download remote
  cloud.resetStats();
  globalThis.__dev = devB;
  await M.syncLightCaches(CFG, live, devB.uploadedCaches);
  assert.equal(cloud.stats.get, 0, 'non-trans cache skips download when local exists');
  assert.equal(devB.caches.get('v1.keywords'), '{"k":"b"}');
}

// =========================================================================
// 5. Live pro/transPrep.ts sync merger coordinates with an in-flight TransJob
// =========================================================================
{
  lsStore.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123', model: 'm' }));
  const cloud = makeCloud();
  globalThis.__cloud = cloud;
  const devA = makeDev();
  globalThis.__dev = devA;

  // Cloud already has lines 2 & 3
  cloud.put('caches/v1.trans.json.gz', transJson([null, null, '云2', '云3']));

  let releaseAi;
  globalThis.__fetch = () => new Promise(resolve => {
    releaseAi = () => resolve({
      ok: true,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['本0', '本1', null, null] }) } }] }),
    });
  });

  let notified = 0;
  const unsub = M.subscribeTrans(() => { notified++; });
  const jobPromise = M.prepareTrans('v1', TEXTS, 'zh');
  await new Promise(r => setTimeout(r, 15));

  // Sync runs while TransJob is awaiting AI
  await M.syncLightCaches(CFG, new Set(['v1']), devA.uploadedCaches);
  const liveJob = M.getTransJob('v1');
  assert.equal(liveJob?.lines[2], '云2', 'sync merger injected cloud line 2 into live TransJob');
  assert.equal(liveJob?.lines[3], '云3', 'sync merger injected cloud line 3 into live TransJob');
  assert.ok(notified > 0);

  // AI returns [本0, 本1, null, null] -> must NOT wipe 云2 / 云3!
  releaseAi();
  const finalLines = await jobPromise;
  unsub();
  assert.deepEqual(finalLines, ['本0', '本1', '云2', '云3'], 'in-flight TransJob preserved synced lines');
  assert.deepEqual(readLines(devA), ['本0', '本1', '云2', '云3'], 'disk holds merged 4/4 lines');
}

// =========================================================================
// 6. Cross-subtitle-version / cross-language / incompatible cache NEVER wipes remote;
//    only uploads when remote has zero translations (remote.filled === 0)
// =========================================================================
{
  const textsV1 = ['Old line zero', 'Shared one', 'Shared two'];
  const textsV2 = ['Edited line zero', 'Shared one', 'Shared two'];
  const makeCache = (texts, to, lines) => JSON.stringify({
    v: 1,
    srt: M.srtOf(texts),
    to,
    lines,
    lineHashes: M.lineHashesOf(texts),
  });

  // 6a. Cross subtitle version (srt differs, lineHashes present): remote [旧甲,null,null], local [null,乙,丙]
  //     Even though local has more filled lines (2 > 1), MUST NOT upload and wipe remote's 旧甲!
  {
    const remoteRaw = makeCache(textsV1, 'zh', ['旧甲', null, null]);
    const localRaw = makeCache(textsV2, 'zh', [null, '乙', '丙']);
    const merged = M.mergeTransCacheRaw(localRaw, remoteRaw);
    assert.equal(merged.localChanged, false);
    assert.equal(merged.remoteMissingLines, false, 'cross-version non-empty remote must NOT be overwritten');

    const cloud = makeCloud();
    globalThis.__cloud = cloud;
    cloud.put('caches/v-ver.trans.json.gz', remoteRaw);
    cloud.resetStats();
    const dev = makeDev();
    dev.caches.set('v-ver.trans', localRaw);
    globalThis.__dev = dev;
    await M.syncLightCaches(CFG, new Set(['v-ver']), dev.uploadedCaches);
    assert.equal(cloud.stats.put, 0, 'syncLightCaches must NOT PUT over non-empty cross-version remote');
    assert.deepEqual(JSON.parse(cloud.files.get('caches/v-ver.trans.json.gz').content).lines, ['旧甲', null, null]);

    // When a matching-hash line exists on remote, local still pulls it, but still must NOT overwrite remote's 旧甲
    const remoteWithMatch = makeCache(textsV1, 'zh', ['旧甲', '远乙', null]);
    const localPartial = makeCache(textsV2, 'zh', [null, null, '丙']);
    const m2 = M.mergeTransCacheRaw(localPartial, remoteWithMatch);
    assert.equal(m2.localChanged, true, 'local pulls matching-hash line 远乙');
    assert.deepEqual(m2.mergedData.lines, [null, '远乙', '丙']);
    assert.equal(m2.remoteMissingLines, false, 'must NOT overwrite remote when remote still has non-empty lines');
  }

  // 6b. Cross target language (to differs): remote zh [中0,null,null], local en [En0,En1,null] -> must NOT upload
  {
    const remoteRaw = makeCache(textsV1, 'zh', ['中0', null, null]);
    const localRaw = makeCache(textsV1, 'en', ['En0', 'En1', null]);
    const merged = M.mergeTransCacheRaw(localRaw, remoteRaw);
    assert.equal(merged.localChanged, false);
    assert.equal(merged.remoteMissingLines, false, 'cross-language non-empty remote must NOT be overwritten');

    const cloud = makeCloud();
    globalThis.__cloud = cloud;
    cloud.put('caches/v-lang.trans.json.gz', remoteRaw);
    cloud.resetStats();
    const dev = makeDev();
    dev.caches.set('v-lang.trans', localRaw);
    globalThis.__dev = dev;
    await M.syncLightCaches(CFG, new Set(['v-lang']), dev.uploadedCaches);
    assert.equal(cloud.stats.put, 0, 'syncLightCaches must NOT PUT over non-empty cross-language remote');
    const cloudObj = JSON.parse(cloud.files.get('caches/v-lang.trans.json.gz').content);
    assert.equal(cloudObj.to, 'zh');
    assert.deepEqual(cloudObj.lines, ['中0', null, null]);
  }

  // 6c. Cross line count (incompatible): remote 2 lines [旧0,null], local 3 lines [新0,新1,null] -> must NOT upload
  {
    const remoteRaw = makeCache(textsV1.slice(0, 2), 'zh', ['旧0', null]);
    const localRaw = makeCache(textsV1, 'zh', ['新0', '新1', null]);
    const merged = M.mergeTransCacheRaw(localRaw, remoteRaw);
    assert.equal(merged.localChanged, false);
    assert.equal(merged.remoteMissingLines, false, 'different line-count non-empty remote must NOT be overwritten');
  }

  // 6d. Empty remote (remote.filled === 0) CAN be uploaded for both cross-version and cross-language
  {
    const emptyRemoteV1 = makeCache(textsV1, 'zh', [null, null, null]);
    const localV2 = makeCache(textsV2, 'zh', [null, '乙', '丙']);
    assert.equal(M.mergeTransCacheRaw(localV2, emptyRemoteV1).remoteMissingLines, true, 'cross-version empty remote allows upload');

    const cloud1 = makeCloud();
    globalThis.__cloud = cloud1;
    cloud1.put('caches/v-empty-ver.trans.json.gz', emptyRemoteV1);
    cloud1.resetStats();
    const dev1 = makeDev();
    dev1.caches.set('v-empty-ver.trans', localV2);
    globalThis.__dev = dev1;
    await M.syncLightCaches(CFG, new Set(['v-empty-ver']), dev1.uploadedCaches);
    assert.equal(cloud1.stats.put, 1, 'uploads local over empty cross-version remote');
    assert.deepEqual(JSON.parse(cloud1.files.get('caches/v-empty-ver.trans.json.gz').content).lines, [null, '乙', '丙']);

    const localEn = makeCache(textsV1, 'en', ['En0', null, null]);
    assert.equal(M.mergeTransCacheRaw(localEn, emptyRemoteV1).remoteMissingLines, true, 'cross-language empty remote allows upload');

    const cloud2 = makeCloud();
    globalThis.__cloud = cloud2;
    cloud2.put('caches/v-empty-lang.trans.json.gz', emptyRemoteV1);
    cloud2.resetStats();
    const dev2 = makeDev();
    dev2.caches.set('v-empty-lang.trans', localEn);
    globalThis.__dev = dev2;
    await M.syncLightCaches(CFG, new Set(['v-empty-lang']), dev2.uploadedCaches);
    assert.equal(cloud2.stats.put, 1, 'uploads local over empty cross-language remote');
    const uploaded = JSON.parse(cloud2.files.get('caches/v-empty-lang.trans.json.gz').content);
    assert.equal(uploaded.to, 'en');
    assert.deepEqual(uploaded.lines, ['En0', null, null]);

    // Both sides empty -> no pointless upload
    const emptyLocalEn = makeCache(textsV1, 'en', [null, null, null]);
    assert.equal(M.mergeTransCacheRaw(emptyLocalEn, emptyRemoteV1).remoteMissingLines, false, 'both empty does not upload');
  }
}

console.log('test-sync-trans: all checks passed');
