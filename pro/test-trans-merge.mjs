/**
 * Tests partial translation (`translateSelectedLines`), monotonic per-line merge (`mergeTransLines`),
 * concurrent `TransJob` + partial-write safety, out-of-order SRT hash stability, dailyTokenCap gating,
 * WatchPage <80% bilingual coverage hints, and no-AI ReaderLine button visibility.
 *
 * Run with: node pro/test-trans-merge.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};

const out = join(tmpdir(), `trans-merge-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './pro/transPrep.ts';
      export * from './utils/transCache.ts';
      export { clearUsage, getMonthUsage, recordUsage } from './utils/aiUsage.ts';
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
    name: 'stub-env',
    setup(b) {
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\/plugin-http$|\/videoStorage$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => {
        if (args.path.endsWith('/videoStorage')) {
          return {
            contents: `export const getVideoRecord = async id => globalThis.__records.get(id) ?? null;`,
          };
        }
        return {
          contents: `
            export const readCacheText = async (id, kind) => globalThis.__cache.get(id + '.' + kind) ?? null;
            export const writeCacheText = async (id, kind, text) => {
              if (globalThis.__beforeWrite) await globalThis.__beforeWrite(id, kind, text);
              globalThis.__writes.push({ key: id + '.' + kind, text });
              globalThis.__cache.set(id + '.' + kind, text);
            };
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

globalThis.__cache = new Map();
globalThis.__records = new Map();
globalThis.__writes = [];
globalThis.__beforeWrite = null;

const M = await import(out);

const okResp = (lines, usage = { prompt_tokens: 40, completion_tokens: 20 }) => ({
  ok: true,
  text: async () => JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ lines }) } }],
    usage,
  }),
});

const setAiConfig = (over = {}) => {
  store.set('linguaclip_ai_config', JSON.stringify({
    baseUrl: 'https://ai.test/v1',
    apiKey: 'sk-test-merge',
    model: 'main-model',
    tiers: { fast: 'fast-model', batch: 'batch-model' },
    ...over,
  }));
};

const makeSrt = items =>
  items.map((it, i) => `${i + 1}\n${it.from} --> ${it.to}\n${it.text}`).join('\n\n');

// =========================================================================
// 1. translateSelectedLines: fast-tier AI, 1-2 lines read-only context, null elsewhere, aiUsage
// =========================================================================
{
  setAiConfig();
  M.clearUsage();
  const srt = makeSrt([
    { from: '00:00:00,000', to: '00:00:02,000', text: 'Line zero' },
    { from: '00:00:02,000', to: '00:00:04,000', text: 'Line one' },
    { from: '00:00:04,000', to: '00:00:06,000', text: 'Line two' },
    { from: '00:00:06,000', to: '00:00:08,000', text: 'Line three' },
    { from: '00:00:08,000', to: '00:00:10,000', text: 'Line four' },
    { from: '00:00:10,000', to: '00:00:12,000', text: 'Line five' },
  ]);
  globalThis.__records.set('ep1', { id: 'ep1', subtitleText: srt });

  let calls = 0;
  let lastModel = '';
  let lastPrompt = '';
  globalThis.__fetch = async (_u, init) => {
    calls++;
    const body = JSON.parse(init.body);
    lastModel = body.model;
    lastPrompt = body.messages[0].content;
    return okResp(['第0句', '第3句', '第5句']);
  };

  const got = await M.translateSelectedLines('ep1', [5, 0, 3, 3, -1, 99]);
  assert.equal(calls, 1, 'only 1 AI call for 3 selected lines');
  assert.equal(lastModel, 'fast-model', 'uses fast-tier AI model (feature: speak)');
  assert.ok(lastPrompt.includes('[前文] Line one'), 'includes 2-lines-before read-only context for line 3');
  assert.ok(lastPrompt.includes('[前文] Line two'), 'includes 1-line-before read-only context for line 3');
  assert.ok(lastPrompt.includes('[前文] Line three') && lastPrompt.includes('[前文] Line four'), 'includes context for line 5');
  assert.equal((lastPrompt.match(/^\d+\t/gm) ?? []).length, 3, 'asks AI to translate only the 3 selected indices');
  assert.deepEqual(got, { 0: '第0句', 3: '第3句', 5: '第5句' });

  const saved = JSON.parse(globalThis.__cache.get('ep1.trans'));
  assert.equal(saved.v, 1);
  assert.equal(saved.to, 'zh');
  assert.deepEqual(saved.lines, ['第0句', null, null, '第3句', null, '第5句'], 'untouched lines stay null');
  assert.equal(saved.lineHashes.length, 6);

  const usage = M.getMonthUsage();
  assert.equal(usage.byFeature.speak?.calls, 1, 'recorded in aiUsage under speak');

  // Re-asking already cached indices makes 0 AI calls
  calls = 0;
  const cachedAgain = await M.translateSelectedLines('ep1', [0, 5]);
  assert.equal(calls, 0, 'cached lines require 0 AI calls');
  assert.deepEqual(cachedAgain, { 0: '第0句', 5: '第5句' });
}

// =========================================================================
// 2. dailyTokenCap: default background=true enforces cap; background=false bypasses
// =========================================================================
{
  setAiConfig({ dailyTokenCap: 100 });
  M.clearUsage();
  M.recordUsage('lookup', { input: 80, output: 40, est: false });
  const srt = makeSrt([
    { from: '00:00:00,000', to: '00:00:02,000', text: 'First cap line' },
    { from: '00:00:02,000', to: '00:00:04,000', text: 'Second cap line' },
  ]);
  globalThis.__records.set('ep-cap', { id: 'ep-cap', subtitleText: srt });

  let calls = 0;
  globalThis.__fetch = async () => {
    calls++;
    return okResp(['第二句']);
  };

  const blocked = await M.translateSelectedLines('ep-cap', [1]);
  assert.equal(calls, 0, 'default background=true respects dailyTokenCap');
  assert.deepEqual(blocked, {});

  const forced = await M.translateSelectedLines('ep-cap', [1], { background: false });
  assert.equal(calls, 1, 'background=false bypasses dailyTokenCap');
  assert.deepEqual(forced, { 1: '第二句' });
}

// =========================================================================
// 3. Out-of-order SRT produces stable hash & reconciles with chronological texts
// =========================================================================
{
  setAiConfig();
  const orderedSrt = makeSrt([
    { from: '00:00:01,000', to: '00:00:03,000', text: 'Alpha' },
    { from: '00:00:04,000', to: '00:00:06,000', text: 'Beta' },
    { from: '00:00:07,000', to: '00:00:09,000', text: 'Gamma' },
    { from: '00:00:10,000', to: '00:00:12,000', text: 'Delta' },
  ]);
  const shuffledSrt = makeSrt([
    { from: '00:00:10,000', to: '00:00:12,000', text: 'Delta' },
    { from: '00:00:04,000', to: '00:00:06,000', text: 'Beta' },
    { from: '00:00:01,000', to: '00:00:03,000', text: 'Alpha' },
    { from: '00:00:07,000', to: '00:00:09,000', text: 'Gamma' },
  ]);

  const orderedTexts = M.sortedSubtitleTexts(orderedSrt);
  const shuffledTexts = M.sortedSubtitleTexts(shuffledSrt);
  assert.deepEqual(shuffledTexts, orderedTexts, 'out-of-order SRT sorts identically');
  assert.equal(M.srtOf(shuffledTexts), M.srtOf(orderedTexts), 'out-of-order SRT hash matches ordered hash');

  globalThis.__records.set('ep-order', { id: 'ep-order', subtitleText: shuffledSrt });
  globalThis.__fetch = async () => okResp(['贝塔']);
  const got = await M.translateSelectedLines('ep-order', [1]);
  assert.deepEqual(got, { 1: '贝塔' });

  const raw = globalThis.__cache.get('ep-order.trans');
  const rec = M.reconcileTransCache(raw, orderedTexts, 'zh');
  assert.ok(rec && !rec.changed, 'cache written from shuffled SRT reconciles cleanly against ordered texts');
  assert.deepEqual(rec.lines, [null, '贝塔', null, null]);
}

// =========================================================================
// 4. Concurrent partial write + full-episode TransJob NEVER loses lines (even if a batch fails)
// =========================================================================
{
  setAiConfig();
  const lines100 = Array.from({ length: 100 }, (_, i) => `Sentence number ${i} with several words for batching`);
  const srt100 = makeSrt(lines100.map((text, i) => ({
    from: `00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},000`,
    to: `00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},500`,
    text,
  })));
  globalThis.__records.set('ep-race', { id: 'ep-race', subtitleText: srt100 });

  let releaseFirstDiskWrite;
  let firstWriteBlocked = false;
  let releaseBatch50;
  let batch50Started = false;
  let notifyCount = 0;
  const unsub = M.subscribeTrans(() => { notifyCount++; });

  globalThis.__beforeWrite = async (id, kind) => {
    if (id === 'ep-race' && kind === 'trans' && !firstWriteBlocked) {
      firstWriteBlocked = true;
      await new Promise(r => { releaseFirstDiskWrite = r; });
    }
  };

  globalThis.__fetch = async (_u, init) => {
    const body = JSON.parse(init.body);
    const content = body.messages[0].content;
    // Fast-tier call from translateSelectedLines: return one translation per requested target line
    if (body.model === 'fast-model') {
      const rows = content.match(/^\d+\t.+$/gm) ?? [];
      const out = rows.map(r => {
        const m = r.match(/Sentence number (\d+)/);
        return `快档译${m ? m[1] : '?'}`;
      });
      return okResp(out);
    }
    // Full-episode batch call from prepareTrans
    const rows = content.match(/^\d+\t.+$/gm) ?? [];
    if (rows.some(r => r.includes('Sentence number 50 '))) {
      if (!batch50Started) {
        batch50Started = true;
        await new Promise(r => { releaseBatch50 = r; });
      }
      // Simulate failure on the batch containing line 50!
      return { ok: false, status: 500, text: async () => 'server error' };
    }
    const out = rows.map(r => {
      const m = r.match(/Sentence number (\d+)/);
      return `整集译${m ? m[1] : '?'}`;
    });
    return okResp(out);
  };

  try {
    const fullPromise = M.prepareTrans('ep-race', lines100, 'zh');
    for (let k = 0; k < 100 && (!firstWriteBlocked || !batch50Started); k++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(firstWriteBlocked, true, 'first batch write of TransJob is paused on disk');
    assert.equal(batch50Started, true, 'batch covering line 50 is in flight');

    // Start partial translateSelectedLines concurrently while TransJob disk write & batch 50 are in flight
    const partialPromise = M.translateSelectedLines('ep-race', [50, 51, 75]);
    // Release first disk write so partial merge can acquire disk lock
    releaseFirstDiskWrite();
    const partialRes = await partialPromise;
    assert.equal(partialRes[50], '快档译50', 'missing line 50 translated via fast-tier');
    assert.equal(partialRes[51], '快档译51', 'missing line 51 translated via fast-tier');
    assert.equal(partialRes[75], '整集译75', 'already-in-memory line 75 reused from live TransJob');

    // Live TransJob must ALREADY see the partial lines in memory
    const liveJob = M.getTransJob('ep-race');
    assert.equal(liveJob?.lines[50], '快档译50', 'in-flight job.lines synced with line 50');
    assert.equal(liveJob?.lines[51], '快档译51', 'in-flight job.lines synced with line 51');
    assert.ok(notifyCount > 0, 'notify() fired');

    // Now fail batch 50 and let full TransJob complete
    releaseBatch50();
    const finalLines = await fullPromise;

    assert.equal(finalLines[50], '快档译50', 'failed TransJob batch did NOT wipe partial line 50');
    assert.equal(finalLines[51], '快档译51', 'failed TransJob batch did NOT wipe partial line 51');
    assert.equal(finalLines[75], '整集译75', 'completed TransJob preserved line 75');
    assert.equal(finalLines[0], '整集译0', 'other TransJob batches landed');
    assert.equal(finalLines[99], '整集译99', 'tail TransJob batch landed');

    const disk = JSON.parse(globalThis.__cache.get('ep-race.trans'));
    assert.equal(disk.lines[50], '快档译50', 'disk preserved line 50');
    assert.equal(disk.lines[51], '快档译51', 'disk preserved line 51');
    assert.equal(disk.lines[75], '整集译75', 'disk preserved line 75');
    assert.equal(disk.lines[0], '整集译0', 'disk preserved line 0');

    // writeTransCache with a sparser array NEVER shrinks existing translations
    const sparse = lines100.map((_, i) => (i === 0 ? '稀疏0' : null));
    await M.writeTransCache('ep-race', lines100, 'zh', sparse);
    const afterSparse = JSON.parse(globalThis.__cache.get('ep-race.trans'));
    assert.equal(afterSparse.lines[0], '整集译0', 'existing non-null line 0 preserved');
    assert.equal(afterSparse.lines[50], '快档译50', 'existing non-null line 50 preserved');
    assert.equal(afterSparse.lines[99], '整集译99', 'existing non-null line 99 preserved');
  } finally {
    globalThis.__beforeWrite = null;
    unsub();
  }
}

// =========================================================================
// 5. WatchPage bilingual coverage hint (<80% partial, 0% none, >=80% silent)
// =========================================================================
{
  assert.equal(M.watchTransHint(null, 10), 'watch.bilingualNoCache');
  assert.equal(M.watchTransHint([null, null, null, null, null], 5), 'watch.bilingualNoCache');
  assert.equal(M.watchTransHint(['一', null, null, null, null], 5), 'watch.bilingualPartial', '20% -> partial');
  assert.equal(M.watchTransHint(['一', '二', '三', null, null], 5), 'watch.bilingualPartial', '60% -> partial');
  assert.equal(M.watchTransHint(['一', '二', '三', '四', null], 5), null, '80% -> no hint');
  assert.equal(M.watchTransHint(['一', '二', '三', '四', '五'], 5), null, '100% -> no hint');
  assert.equal(M.watchTransHint([], 0), null, '0 lines -> no hint');

  const readI18n = (entry, dir) => [entry, ...readdirSync(dir).filter(f => f.endsWith('.ts')).map(f => `${dir}/${f}`)]
    .map(f => readFileSync(f, 'utf8')).join('\n');
  const zhSrc = readI18n('utils/i18n.zh.ts', 'utils/i18n/zh');
  const enSrc = readI18n('utils/i18n.en.ts', 'utils/i18n/en');
  assert.ok(zhSrc.includes("'watch.bilingualPartial'"), 'i18n.zh defines watch.bilingualPartial');
  assert.ok(enSrc.includes("'watch.bilingualPartial'"), 'i18n.en defines watch.bilingualPartial');
}

// =========================================================================
// 6. No-AI ReaderLine button visibility & pro/index.ts export
// =========================================================================
{
  assert.equal(M.shouldShowLineTrans({ hasTrans: true, transText: '你好', transPending: false, hasAi: false }), true);
  assert.equal(M.shouldShowLineTrans({ hasTrans: true, transText: null, transPending: false, hasAi: false }), false, 'no AI + null line hides 中 button');
  assert.equal(M.shouldShowLineTrans({ hasTrans: true, transText: null, transPending: true, hasAi: false }), true);
  assert.equal(M.shouldShowLineTrans({ hasTrans: true, transText: null, transPending: false, hasAi: true }), true, 'with AI + null line still shows 中 button');
  assert.equal(M.shouldShowLineTrans({ hasTrans: false, transText: '你好', transPending: false, hasAi: true }), false);

  const proIndexSrc = readFileSync('pro/index.ts', 'utf8');
  assert.ok(proIndexSrc.includes('translateSelectedLines'), 'pro/index.ts exports translateSelectedLines');
}

// =========================================================================
// 7. Target language conflict protection: non-empty existing cache in another `to`
//    MUST NOT be overwritten on disk; empty existing cache MAY switch `to`
// =========================================================================
{
  setAiConfig();
  const srt = makeSrt([
    { from: '00:00:00,000', to: '00:00:02,000', text: 'First sentence' },
    { from: '00:00:02,000', to: '00:00:04,000', text: 'Second sentence' },
    { from: '00:00:04,000', to: '00:00:06,000', text: 'Third sentence' },
  ]);
  const texts = M.sortedSubtitleTexts(srt);
  const zhFull = JSON.stringify({
    v: 1,
    srt: M.srtOf(texts),
    to: 'zh',
    lines: ['第一句', '第二句', '第三句'],
    lineHashes: M.lineHashesOf(texts),
  });
  globalThis.__records.set('ep-lang-conflict', { id: 'ep-lang-conflict', subtitleText: srt });
  globalThis.__cache.set('ep-lang-conflict.trans', zhFull);

  globalThis.__fetch = async () => okResp(['Second in English']);
  const writesBefore = globalThis.__writes.length;
  const enResult = await M.translateSelectedLines('ep-lang-conflict', [1], { to: 'en' });
  assert.deepEqual(enResult, { 1: 'Second in English' }, 'caller still receives English translation for current round');
  assert.equal(globalThis.__writes.length, writesBefore, 'translateSelectedLines must NOT write disk when existing cache has non-empty lines in another language');
  const diskAfterSel = JSON.parse(globalThis.__cache.get('ep-lang-conflict.trans'));
  assert.equal(diskAfterSel.to, 'zh', 'disk cache keeps original target language');
  assert.deepEqual(diskAfterSel.lines, ['第一句', '第二句', '第三句'], 'disk cache preserves all Chinese lines');

  // Direct mergeTransLines with conflicting language also refuses to overwrite non-empty disk cache
  const mergedOut = await M.mergeTransLines('ep-lang-conflict', texts, 'en', { 0: 'First in English' });
  assert.deepEqual(mergedOut, ['First in English', 'Second in English', null], 'mergeTransLines returns caller lines merged with this run\'s memo');
  assert.equal(globalThis.__writes.length, writesBefore, 'mergeTransLines must NOT write disk on language conflict with non-empty file');
  assert.deepEqual(JSON.parse(globalThis.__cache.get('ep-lang-conflict.trans')).lines, ['第一句', '第二句', '第三句']);

  // Memo-only lines are reused in the same run: no second AI call for the same sentence
  let calls = 0;
  globalThis.__fetch = async () => { calls++; return okResp(['should not be used']); };
  const again = await M.translateSelectedLines('ep-lang-conflict', [1], { to: 'en' });
  assert.deepEqual(again, { 1: 'Second in English' }, 'conflict-branch translation remembered in memory');
  assert.equal(calls, 0, 'no repeat AI call for a line already translated this run');
  assert.equal(globalThis.__writes.length, writesBefore, 'memo reuse still does not write disk');
  globalThis.__fetch = async () => okResp(['Second in English']);

  // Existing file with ALL null lines in another language IS allowed to switch and write
  const zhEmpty = JSON.stringify({
    v: 1,
    srt: M.srtOf(texts),
    to: 'zh',
    lines: [null, null, null],
    lineHashes: M.lineHashesOf(texts),
  });
  globalThis.__records.set('ep-lang-empty', { id: 'ep-lang-empty', subtitleText: srt });
  globalThis.__cache.set('ep-lang-empty.trans', zhEmpty);

  const enOnEmpty = await M.translateSelectedLines('ep-lang-empty', [1], { to: 'en' });
  assert.deepEqual(enOnEmpty, { 1: 'Second in English' });
  const diskAfterEmpty = JSON.parse(globalThis.__cache.get('ep-lang-empty.trans'));
  assert.equal(diskAfterEmpty.to, 'en', 'all-empty cache may switch target language');
  assert.deepEqual(diskAfterEmpty.lines, [null, 'Second in English', null]);
}

// 8. Subtitle edited while a selected-line fill is in flight: return this round's text, don't write stale srt
{
  setAiConfig();
  const oldSrt = makeSrt([
    { from: '00:00:00,000', to: '00:00:02,000', text: 'Alpha' },
    { from: '00:00:02,000', to: '00:00:04,000', text: 'Beta' },
  ]);
  const newSrt = makeSrt([
    { from: '00:00:00,000', to: '00:00:02,000', text: 'Alpha fixed' },
    { from: '00:00:02,000', to: '00:00:04,000', text: 'Beta' },
  ]);
  globalThis.__records.set('ep-edit-race', { id: 'ep-edit-race', subtitleText: oldSrt });
  globalThis.__fetch = async () => {
    globalThis.__records.set('ep-edit-race', { id: 'ep-edit-race', subtitleText: newSrt });
    return okResp(['乙']);
  };
  const writesBefore = globalThis.__writes.length;
  const got = await M.translateSelectedLines('ep-edit-race', [1], { to: 'zh' });
  assert.deepEqual(got, { 1: '乙' }, 'caller still gets this round\'s translation');
  assert.equal(globalThis.__writes.length, writesBefore, 'no disk write keyed to the stale subtitle version');
  assert.equal(globalThis.__cache.get('ep-edit-race.trans'), undefined);
}

console.log('test-trans-merge: all checks passed');
