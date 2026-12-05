/**
 * Behavioral tests for Picture-Word AI image generation jobs (C2 + chat protocol via aiClient):
 * - Sync gen success -> vision detect failure -> retry only calls detect (gen submit count = 1)
 * - Async gen (DashScope / FLUX) persists taskId/pollUrl BEFORE first poll -> simulated restart ->
 *   recoverPictureGenJobs resumes polling and gets image (submit count = 1)
 * - Submitting interrupted before taskId persisted -> restart marks state='unknown' ("受理情况未知"),
 *   submit count stays 1, never auto-resubmits; explicit regeneratePicture issues a new request
 * - Async poll failure keeps taskId/pollUrl -> resumeGenJob ("重试") polls original task without resubmitting
 * - Sync timeout (no auto-retry) -> marks state='failed' ("没收到图"), submit count = 1
 * - Rejected (4xx) -> deletes newly created record cleanly without video tombstone
 * - Record deleted mid-generation -> result discarded, deleted record never resurrected
 * - Chat image protocol via aiClient.chatImage / submitPictureGen: all 3 reply formats
 *   (message.images[], data:image in content, markdown image URL downloaded immediately)
 * - Gen config persistence (preserves vision config, LAN http rejected, bad key rejected, poll protocol match)
 *
 * Run with: node test-picture-genjobs.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

// --- Minimal transactional in-memory IndexedDB + localStorage harness ---
const state = { dbs: new Map(), ls: new Map() };
const resetEnv = () => { state.dbs.clear(); state.ls.clear(); };
const ensureStore = (dbName, storeName) => {
  let dbMap = state.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); state.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
};

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!state.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snapshots = new Map();
    for (const sName of names) {
      const st = ensureStore(this.name, sName);
      snapshots.set(sName, new Map(Array.from(st.entries(), ([k, v]) => [k, clone(v)])));
    }
    const rollback = () => {
      const dbMap = state.dbs.get(this.name);
      if (!dbMap) return;
      for (const [sName, snap] of snapshots) dbMap.set(sName, snap);
    };
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() {
        if (this._finished) return;
        this._finished = true;
        rollback();
        queueMicrotask(() => this.onabort?.());
      },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); }
          catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req });
            this._finished = true; rollback(); this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const getMap = () => state.dbs.get(this.name).get(storeName);
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: (v, k) => tx._schedule(() => {
            const key = k !== undefined ? k : v.id;
            getMap().set(key, clone(v));
            return key;
          }),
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
  getItem: k => (state.ls.has(k) ? state.ls.get(k) : null),
  setItem: (k, v) => { state.ls.set(k, String(v)); },
  removeItem: k => { state.ls.delete(k); },
  clear: () => { state.ls.clear(); },
  key: i => Array.from(state.ls.keys())[i] ?? null,
  get length() { return state.ls.size; },
};

let fetchHandler = async () => { throw new Error('unexpected global fetch'); };
globalThis.__mockFetch = async (url, init = {}) => fetchHandler(String(url), init);
let mockImportCount = 0;
globalThis.__mockImportBytes = async () => {
  mockImportCount++;
  return { name: `${String(mockImportCount).padStart(32, 'a')}.jpg`, w: 1024, h: 768 };
};
globalThis.__mockPictureB64 = async () => 'FAKEB64';

const out = join(tmpdir(), `picture-genjobs-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/picture/genJobs.ts';
      export * from './utils/picture/jobs.ts';
      export * from './utils/picture/errors.ts';
      export * from './utils/picture/config.ts';
      export * from './utils/picture/store.ts';
      export * from './utils/picture/remove.ts';
      export * from './utils/picture/gen/index.ts';
      export { setLang } from './utils/i18n.ts';
      export { chatImage } from './utils/aiClient.ts';
      export { splitShelfLead } from './components/HomeShelfHelpers.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  plugins: [
    {
      name: 'stub-tauri',
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub-http' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-http' }, () => ({
          contents: 'export const fetch = (...a) => globalThis.__mockFetch(...a);',
        }));
        b.onResolve({ filter: /\/desktop(\.ts)?$/ }, a => ({ path: a.path, namespace: 'stub-desktop' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-desktop' }, () => ({
          contents: `
            export const pictureImportBytes = (...a) => globalThis.__mockImportBytes(...a);
            export const pictureB64 = (...a) => globalThis.__mockPictureB64(...a);
            export const isAudioRecord = () => false;
            export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
            export const installJaDict = async () => {};
            export const removeJaDict = async () => {};
            export const readBinaryFile = async () => new Uint8Array();
            export const onJaDictProgress = async () => () => {};
          `,
        }));
        b.onResolve({ filter: /^@pro$/ }, a => ({ path: a.path, namespace: 'stub-pro' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-pro' }, () => ({ contents: 'export const podcastRate = () => "";' }));
      },
    },
  ],
});

const M = await import(out);

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 9, 10]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');
const JPG_B64 = Buffer.from(JPG_BYTES).toString('base64');

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const binRes = (bytes, mime = 'image/png', status = 200) =>
  new Response(bytes, { status, headers: { 'content-type': mime } });

const VISION_JSON = JSON.stringify({
  items: [
    { word: 'kettle', meaning: '水壶', phonetic: '/ˈketl/', pos: 'n.', box: [100, 100, 300, 300], sentence: 'Boil water in the kettle.', sentenceMeaning: '用水壶烧水。' },
  ],
});

let passed = 0;
async function test(name, fn) {
  resetEnv();
  mockImportCount = 0;
  M.resetGenJobsForTest();
  fetchHandler = async () => { throw new Error('unexpected global fetch'); };
  await fn();
  passed++;
}

// --- 1. Sync gen succeeds -> detect fails -> retry only calls detect (gen count = 1) ---
await test('Sync gen succeeds then vision fails -> retry runs detect only (gen submit count stays 1)', async () => {
  let genCount = 0;
  let detectCount = 0;
  let visionShouldFail = true;

  M.patchPictureVisionConfig({
    mode: 'custom',
    protocol: 'openai',
    baseUrl: 'https://vision.example.com/v1',
    apiKey: 'sk-vision',
    customModel: 'gpt-4o',
  });
  M.patchPictureGenConfig({
    protocol: 'openai',
    baseUrl: 'https://gen.example.com/v1',
    apiKey: 'sk-gen',
    model: 'gpt-image-1',
  });

  fetchHandler = async (url) => {
    if (url.includes('/images/generations')) {
      genCount++;
      return jsonRes({ data: [{ b64_json: PNG_B64 }] });
    }
    if (url.includes('/chat/completions')) {
      detectCount++;
      if (visionShouldFail) return new Response('vision boom', { status: 500 });
      return jsonRes({ choices: [{ message: { content: VISION_JSON } }] });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const stages = [];
  const res = await M.startGenJob(
    { topic: 'Kitchen', lang: 'en', level: 'daily', uiLang: 'zh' },
    { onProgress: p => stages.push(p.stage) },
  );

  assert.equal(res.status, 'done');
  assert.deepEqual(stages, ['generating', 'detecting']);
  assert.equal(genCount, 1);
  assert.ok(detectCount >= 1);
  assert.equal(res.detect?.status, 'error');

  // Image is saved, gen state cleared, detect error recorded.
  const afterFail = await M.getPictureRecord(res.record.id);
  assert.ok(afterFail?.picture?.image, 'image must be persisted even when detect fails');
  assert.equal(afterFail?.picture?.gen, undefined, 'gen state must be cleared once image is saved');
  assert.ok(afterFail?.picture?.detect?.error, 'detect error recorded');

  // Retry detection -> ONLY detect runs, gen count stays 1!
  visionShouldFail = false;
  const detectBeforeRetry = detectCount;
  const retryRes = await M.runDetectJob(res.record.id, { uiLang: 'zh' });
  assert.equal(retryRes.status, 'applied');
  assert.equal(genCount, 1, 'retrying detection must NEVER call image generation again');
  assert.equal(detectCount, detectBeforeRetry + 1);

  const afterRetry = await M.getPictureRecord(res.record.id);
  assert.equal(afterRetry?.picture?.detect, undefined);
  assert.equal(afterRetry?.picture?.items.length, 1);
  assert.equal(afterRetry?.picture?.items[0].word, 'kettle');
});

// --- 2. Async gen (DashScope): taskId persisted before poll -> simulated restart -> resume polling gets image (submit = 1) ---
await test('Async gen persists taskId/pollUrl before polling; simulated restart resumes polling without re-submitting', async () => {
  let submitCount = 0;
  let pollCount = 0;
  let sawPersistedBeforeFirstPoll = false;
  let createdId = '';

  M.patchPictureGenConfig({
    protocol: 'dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    apiKey: 'sk-ds-test',
    model: 'wanx2.1-t2i-turbo',
  });

  // First session: submit succeeds, first poll stays PENDING, then we simulate app crash/restart
  // by cancelling polling loop ONLY in memory via resetGenJobsForTest after inspecting persisted state.
  let releaseSecondPoll;
  const secondPollGate = new Promise(r => { releaseSecondPoll = r; });

  const firstFetch = async (url) => {
    if (url.includes('/image-synthesis')) {
      submitCount++;
      return jsonRes({ output: { task_id: 'ds-task-42', task_status: 'PENDING' } });
    }
    if (url.includes('/tasks/ds-task-42')) {
      pollCount++;
      if (pollCount === 1) {
        const rec = await M.getPictureRecord(createdId);
        sawPersistedBeforeFirstPoll = rec?.picture?.gen?.state === 'polling'
          && rec?.picture?.gen?.taskId === 'ds-task-42'
          && !!rec?.picture?.gen?.pollUrl;
        return jsonRes({ output: { task_id: 'ds-task-42', task_status: 'RUNNING' } });
      }
      // Hang on second poll to simulate window closed mid-poll
      await secondPollGate;
      return jsonRes({ output: { task_id: 'ds-task-42', task_status: 'RUNNING' } });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const p1 = M.startGenJob(
    { topic: 'Airport', lang: 'en', level: 'daily' },
    {
      fetch: firstFetch,
      pollIntervalMs: 5,
      maxPolls: 5,
      onProgress: p => { if (p.stage === 'generating') createdId = p.record.id; },
    },
  );

  // Wait until poll 1 ran and poll 2 is suspended.
  const deadline = Date.now() + 2000;
  while (pollCount < 2 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(submitCount, 1);
  assert.equal(sawPersistedBeforeFirstPoll, true, 'taskId & pollUrl must be saved in IDB before first poll');

  // Simulate app restart: clear in-memory active jobs while keeping IDB intact.
  M.cancelGenPolling(createdId);
  releaseSecondPoll();
  await p1;
  M.resetGenJobsForTest();

  // Verify DB still has state='polling' + taskId + pollUrl before recovery.
  const beforeRecover = await M.getPictureRecord(createdId);
  assert.equal(beforeRecover?.picture?.gen?.state, 'polling');
  assert.equal(beforeRecover?.picture?.gen?.taskId, 'ds-task-42');
  assert.match(beforeRecover?.picture?.gen?.pollUrl ?? '', /ds-task-42/);

  // Second session (after restart): recoverPictureGenJobs polls original task and gets the image!
  let detectCalledFor = null;
  const secondFetch = async (url) => {
    if (url.includes('/image-synthesis')) {
      submitCount++;
      throw new Error('must never re-submit on restart');
    }
    if (url.includes('/tasks/ds-task-42')) {
      pollCount++;
      return jsonRes({
        output: {
          task_id: 'ds-task-42',
          task_status: 'SUCCEEDED',
          results: [{ url: 'https://oss.example.com/airport.jpg' }],
        },
      });
    }
    if (url === 'https://oss.example.com/airport.jpg') {
      return binRes(JPG_BYTES, 'image/jpeg');
    }
    throw new Error(`unexpected url ${url}`);
  };

  await M.recoverPictureGenJobs({
    fetch: secondFetch,
    pollIntervalMs: 5,
    maxPolls: 5,
    runDetect: async (id) => {
      detectCalledFor = id;
      return { status: 'applied', record: await M.getPictureRecord(id) };
    },
  });

  assert.equal(submitCount, 1, 'submit count MUST stay 1 across restart');
  assert.equal(detectCalledFor, createdId, 'auto-detect must chain once resumed image is saved');
  const afterRecover = await M.getPictureRecord(createdId);
  assert.ok(afterRecover?.picture?.image, 'image saved after resumed poll');
  assert.equal(afterRecover?.picture?.gen, undefined, 'gen cleared after image saved');
});

// --- 3. Submitting interrupted before taskId saved -> restart marks state='unknown', submit=1, no auto-resend ---
await test('Interrupted submitting on restart marks state=unknown without auto-resubmitting; regeneratePicture creates new call', async () => {
  let submitCount = 0;
  M.patchPictureGenConfig({
    protocol: 'flux',
    baseUrl: 'https://api.bfl.ai/v1',
    apiKey: 'bfl-key',
    model: 'flux-pro-1.1',
  });

  // Seed a record stuck in state='submitting' (as if submit was sent and app closed before response arrived).
  const rec = await M.createPictureRecord({
    lang: 'en',
    displayName: 'Camping',
    topic: 'Camping',
    level: 'daily',
    gen: {
      proto: 'flux',
      prompt: M.buildGenPrompt('Camping', 'daily'),
      at: Date.now() - 10_000,
      state: 'submitting',
    },
  });
  submitCount = 1; // represents the original sent request before crash

  await M.recoverPictureGenJobs({
    fetch: async () => {
      submitCount++;
      throw new Error('recover must NEVER auto-resubmit submitting records');
    },
  });

  assert.equal(submitCount, 1, 'recover must not auto-resubmit');
  const afterRecover = await M.getPictureRecord(rec.id);
  assert.equal(afterRecover?.picture?.gen?.state, 'unknown');
  assert.equal(/[\u4e00-\u9fff]/.test(afterRecover?.picture?.gen?.error ?? ''), false, 'gen.error must store error code, not Chinese');
  assert.equal(typeof M.formatPictureError, 'function');
  M.setLang('zh');
  assert.match(M.formatPictureError(afterRecover?.picture?.gen?.error ?? ''), /受理情况未知/);
  M.setLang('en');
  assert.equal(/[\u4e00-\u9fff]/.test(M.formatPictureError(afterRecover?.picture?.gen?.error ?? '')), false);

  // Explicit resumeGenJob on unknown record without taskId must NOT resubmit!
  const resumeRes = await M.resumeGenJob(rec.id, {
    fetch: async () => { submitCount++; throw new Error('resume must not resubmit'); },
  });
  assert.equal(resumeRes.status, 'unknown');
  assert.equal(submitCount, 1);

  // Explicit regeneratePicture ("重新生成") DOES issue a new billable request and succeeds!
  const regenRes = await M.regeneratePicture(rec.id, {
    pollIntervalMs: 5,
    maxPolls: 5,
    runDetect: async () => ({ status: 'applied', record: await M.getPictureRecord(rec.id) }),
    fetch: async (url) => {
      if (url.endsWith('/flux-pro-1.1')) {
        submitCount++;
        return jsonRes({ id: 'flux-99', polling_url: 'https://api.bfl.ai/v1/get_result?id=flux-99' });
      }
      if (url.includes('get_result?id=flux-99')) {
        return jsonRes({ status: 'Ready', result: { sample: 'https://cdn.bfl.ai/camp.png' } });
      }
      if (url === 'https://cdn.bfl.ai/camp.png') {
        return binRes(PNG_BYTES, 'image/png');
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.equal(regenRes.status, 'done');
  assert.equal(submitCount, 2);
  const finalRec = await M.getPictureRecord(rec.id);
  assert.ok(finalRec?.picture?.image);
  assert.equal(finalRec?.picture?.gen, undefined);
});

// --- 4. Async poll fails -> keeps taskId/pollUrl -> "重试" (resumeGenJob) polls original task, never resubmits ---
await test('Async poll failure preserves taskId/pollUrl and resumeGenJob retries polling without re-submitting', async () => {
  let submitCount = 0;
  let pollCount = 0;
  M.patchPictureGenConfig({
    protocol: 'dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    apiKey: 'sk-ds',
    model: 'wanx2.1-t2i-turbo',
  });

  const first = await M.startGenJob(
    { topic: 'Hospital', lang: 'en', level: 'daily' },
    {
      pollIntervalMs: 5,
      maxPolls: 5,
      fetch: async (url) => {
        if (url.includes('/image-synthesis')) {
          submitCount++;
          return jsonRes({ output: { task_id: 'ds-retry-1', task_status: 'PENDING' } });
        }
        if (url.includes('/tasks/ds-retry-1')) {
          pollCount++;
          throw new Error('temporary network drop');
        }
        throw new Error(`unexpected ${url}`);
      },
    },
  );
  assert.equal(first.status, 'failed');
  assert.equal(submitCount, 1);
  assert.equal(pollCount, 1);

  const failedRec = await M.getPictureRecord(first.record.id);
  assert.equal(failedRec?.picture?.gen?.state, 'failed');
  assert.equal(failedRec?.picture?.gen?.taskId, 'ds-retry-1');
  assert.ok(failedRec?.picture?.gen?.pollUrl);

  // User clicks "重试" -> resumeGenJob polls original task only.
  const retried = await M.resumeGenJob(first.record.id, {
    pollIntervalMs: 5,
    maxPolls: 5,
    runDetect: async () => ({ status: 'applied', record: await M.getPictureRecord(first.record.id) }),
    fetch: async (url) => {
      if (url.includes('/image-synthesis')) { submitCount++; throw new Error('must not resubmit'); }
      if (url.includes('/tasks/ds-retry-1')) {
        pollCount++;
        return jsonRes({ output: { task_id: 'ds-retry-1', task_status: 'SUCCEEDED', results: [{ b64_image: PNG_B64 }] } });
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.equal(retried.status, 'done');
  assert.equal(submitCount, 1, 'Retry must poll original task without re-submitting');
  assert.equal(pollCount, 2);
});

// --- 5. Sync timeout -> marks state='failed', zero auto-retry ---
await test('Sync protocol timeout marks failed without retrying (submit count = 1)', async () => {
  let calls = 0;
  M.patchPictureGenConfig({
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-timeout',
    model: 'gpt-image-1',
  });

  const res = await M.startGenJob(
    { topic: 'Gym', lang: 'en', level: 'daily' },
    {
      timeoutMs: 25,
      fetch: (_url, init) => {
        calls++;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      },
    },
  );

  assert.equal(res.status, 'failed');
  assert.equal(calls, 1, 'sync timeout must NEVER auto-retry');
  const rec = await M.getPictureRecord(res.record.id);
  assert.equal(rec?.picture?.image, undefined);
  assert.equal(rec?.picture?.gen?.state, 'failed');
  assert.equal(rec?.picture?.gen?.taskId, undefined);
  assert.equal(rec?.picture?.gen?.error, 'pic_err:gen_timeout');
  M.setLang('zh');
  assert.match(M.formatPictureError(rec?.picture?.gen?.error ?? ''), /超时/);
  M.setLang('en');
  assert.equal(/[\u4e00-\u9fff]/.test(M.formatPictureError(rec?.picture?.gen?.error ?? '')), false);
});

// --- 6. Rejected (4xx) -> deletes newly created record, zero video tombstones ---
await test('Rejected 4xx deletes the newly created record cleanly', async () => {
  let calls = 0;
  M.patchPictureGenConfig({
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-bad-auth',
    model: 'gpt-image-1',
  });

  const res = await M.startGenJob(
    { topic: 'Cafe', lang: 'en', level: 'daily' },
    {
      fetch: async () => {
        calls++;
        return jsonRes({ error: { message: 'Incorrect API key' } }, 401);
      },
    },
  );

  assert.equal(res.status, 'rejected');
  assert.equal(calls, 1);
  assert.match(res.error, /认证失败|401/);
  assert.equal((await M.listPictureRecords()).length, 0, 'rejected record must be deleted');
  assert.equal(state.ls.get('linguaclip_sync_tombstones'), undefined, 'no video tombstone written');
});

// --- 7. Record deleted mid-generation -> result discarded, record NOT resurrected ---
await test('Deleting record mid-generation discards image bytes and never resurrects record', async () => {
  M.patchPictureGenConfig({
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-del',
    model: 'gpt-image-1',
  });

  let createdId = '';
  let finishGen;
  const genGate = new Promise(r => { finishGen = r; });
  let detectRan = false;

  const jobP = M.startGenJob(
    { topic: 'Library', lang: 'en', level: 'daily' },
    {
      onProgress: p => { if (p.stage === 'generating') createdId = p.record.id; },
      runDetect: async () => { detectRan = true; return { status: 'missing' }; },
      fetch: async () => {
        await genGate;
        return jsonRes({ data: [{ b64_json: PNG_B64 }] });
      },
    },
  );

  // Wait until record is created in IDB.
  const deadline = Date.now() + 2000;
  while (!createdId && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
  assert.ok(createdId);
  assert.ok(await M.getPictureRecord(createdId));

  // User deletes the generating record from shelf!
  await M.removePictureRecord(createdId, false);
  assert.equal(await M.getPictureRecord(createdId), null);

  // Now the server finally responds with image bytes.
  finishGen();
  const res = await jobP;
  assert.equal(res.status, 'missing');
  assert.equal(detectRan, false, 'detect must not run for deleted record');
  assert.equal(await M.getPictureRecord(createdId), null, 'deleted record must NEVER be resurrected');
});

// --- 8. Chat image protocol via aiClient (all 3 reply formats + modalities + empty text content) ---
await test('Chat image protocol via aiClient.chatImage & submitPictureGen handles all 3 reply formats', async () => {
  // 8a: choices[0].message.images[] with empty text content (OpenRouter format)
  const seen = [];
  const res1 = await M.submitPictureGen(
    { protocol: 'chat', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-1', model: 'google/gemini-2.5-flash-image-preview' },
    'draw a bakery',
    {
      fetch: async (url, init) => {
        seen.push({ url: String(url), body: JSON.parse(init.body) });
        return jsonRes({
          choices: [{
            message: {
              content: '',
              images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } }],
            },
          }],
        });
      },
    },
  );
  assert.equal(seen[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.deepEqual(seen[0].body.modalities, ['image', 'text']);
  assert.equal(seen[0].body.model, 'google/gemini-2.5-flash-image-preview');
  assert.equal(res1.done, true);
  assert.deepEqual(res1.bytes, PNG_BYTES);
  assert.equal(res1.mime, 'image/png');

  // 8b: data:image/jpeg inside text content
  const res2 = await M.generatePicture(
    { protocol: 'chat', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-r', model: 'img-chat' },
    'draw a station',
    {
      fetch: async () => jsonRes({
        choices: [{ message: { content: `Here it is: data:image/jpeg;base64,${JPG_B64}` } }],
      }),
    },
  );
  assert.deepEqual(res2.bytes, JPG_BYTES);
  assert.equal(res2.mime, 'image/jpeg');

  // 8c: markdown image URL inside content -> immediately downloaded
  const urls3 = [];
  const res3 = await M.chatImage({
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-r',
    model: 'img-chat',
    prompt: 'draw a park',
    fetch: async (url) => {
      urls3.push(String(url));
      if (String(url).endsWith('/chat/completions')) {
        return jsonRes({
          choices: [{ message: { content: 'Done!\n![park](https://cdn.example.com/park.webp "park")' } }],
        });
      }
      return binRes(WEBP_BYTES, 'image/webp');
    },
  });
  assert.deepEqual(urls3, ['https://relay.example.com/v1/chat/completions', 'https://cdn.example.com/park.webp']);
  assert.deepEqual(res3.bytes, WEBP_BYTES);
  assert.equal(res3.mime, 'image/webp');
});

// --- 9. Gen config validation & shelf lead exclusion ---
await test('Gen config preserves vision settings, blocks LAN http & bad key, enforces poll protocol match, and excludes pending gen from lead', async () => {
  M.patchPictureVisionConfig({ mode: 'custom', protocol: 'gemini', apiKey: 'AIza-vis', customModel: 'gemini-2.5-flash' });
  M.patchPictureGenConfig({ protocol: 'openai', baseUrl: 'http://192.168.1.9:8000/v1', apiKey: 'sk-1', model: 'm1' });
  assert.equal(M.isGenReady(), false, 'LAN http must not be ready');
  assert.equal(M.getPictureAiConfig().vision.customModel, 'gemini-2.5-flash', 'vision config preserved');

  M.patchPictureGenConfig({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk bad key' });
  assert.equal(M.isGenReady(), false, 'key with whitespace must not be ready');

  M.patchPictureGenConfig({ protocol: 'dashscope', baseUrl: 'https://dashscope.aliyuncs.com/api/v1', apiKey: 'sk-ds-ok', model: 'wanx2.1-t2i-turbo' });
  assert.equal(M.isGenReady(), true);
  assert.ok(M.resolveGenPollConfig('dashscope'));
  assert.equal(M.resolveGenPollConfig('flux'), null, 'poll config must not send DashScope key to FLUX');

  const pendingRec = await M.createPictureRecord({
    lang: 'en',
    displayName: 'Pending',
    gen: { proto: 'openai', prompt: 'p', at: Date.now(), state: 'submitting' },
  });
  const readyRec = await M.createPictureRecord({
    lang: 'en',
    displayName: 'Ready',
    image: 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg',
  });
  const split = M.splitShelfLead([
    { kind: 'single', record: pendingRec },
    { kind: 'single', record: readyRec },
  ]);
  assert.equal(split.leadEntry?.kind === 'single' ? split.leadEntry.record.id : null, readyRec.id);
  assert.equal(split.restEntries.length, 1);
  assert.equal(split.restEntries[0].kind === 'single' ? split.restEntries[0].record.id : null, pendingRec.id);
});

// --- 10. GenJobs error codes + i18n (zh/en) + legacy Chinese string compatibility ---
await test('GenJobs stores error codes for timeout/save failure/missing poll and formats via i18n with legacy compat', async () => {
  assert.equal(typeof M.formatPictureError, 'function', 'formatPictureError must be exported');

  // 10a. Poll timeout stores error code
  M.patchPictureGenConfig({
    protocol: 'flux',
    baseUrl: 'https://api.bfl.ai/v1',
    apiKey: 'bfl-key',
    model: 'flux-pro-1.1',
  });
  const timeoutRes = await M.startGenJob(
    { topic: 'Bakery', lang: 'en', level: 'daily', uiLang: 'en' },
    {
      pollIntervalMs: 1,
      maxPolls: 1,
      fetch: async (url) => {
        if (url.endsWith('/flux-pro-1.1')) {
          return jsonRes({ id: 'flux-to', polling_url: 'https://api.bfl.ai/v1/get_result?id=flux-to' });
        }
        return jsonRes({ status: 'Pending' });
      },
    },
  );
  assert.equal(timeoutRes.status, 'failed');
  const timeoutErr = timeoutRes.record.picture?.gen?.error ?? '';
  assert.equal(/[\u4e00-\u9fff]/.test(timeoutErr), false, 'timeout gen.error must be error code');
  M.setLang('en');
  const enTimeout = M.formatPictureError(timeoutErr);
  assert.ok(enTimeout.length > 0 && !/[\u4e00-\u9fff]/.test(enTimeout));
  M.setLang('zh');
  assert.match(M.formatPictureError(timeoutErr), /超时/);

  // 10b. Image save failure stores error code + detail
  M.patchPictureGenConfig({
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-save-fail',
    model: 'gpt-image-1',
  });
  const saveFailRes = await M.startGenJob(
    { topic: 'Station', lang: 'en', level: 'daily', uiLang: 'en' },
    {
      importBytes: async () => { throw new Error('disk full'); },
      fetch: async () => jsonRes({ data: [{ b64_json: PNG_B64 }] }),
    },
  );
  assert.equal(saveFailRes.status, 'failed');
  const saveErr = saveFailRes.record.picture?.gen?.error ?? '';
  assert.equal(/[\u4e00-\u9fff]/.test(saveErr), false, 'save failure gen.error must be error code');
  M.setLang('en');
  const enSave = M.formatPictureError(saveErr);
  assert.match(enSave, /disk full/);
  assert.equal(/[\u4e00-\u9fff]/.test(enSave), false);
  M.setLang('zh');
  assert.match(M.formatPictureError(saveErr), /图片保存失败.*disk full/);

  // 10c. Legacy Chinese strings in old records still display cleanly
  M.setLang('en');
  assert.equal(M.formatPictureError('受理情况未知（可能已计费）'), '受理情况未知（可能已计费）');
  assert.equal(M.formatPictureError('图片保存失败：disk full'), '图片保存失败：disk full');
});

// --- 10. Gen adapter errors (e.g. Gemini safety block) encode error code so English UI never shows Chinese ---
await test('startGenJob encodes adapter GenError as error code and formats in both zh and en', async () => {
  M.patchPictureGenConfig({
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIza-safety',
    model: 'gemini-2.5-flash-image',
  });
  const res = await M.startGenJob(
    { topic: 'Kitchen', lang: 'en', level: 'daily', uiLang: 'en' },
    { fetch: async () => jsonRes({ candidates: [{ finishReason: 'SAFETY' }] }) },
  );
  assert.equal(res.status, 'rejected');
  assert.equal(/[\u4e00-\u9fff]/.test(res.error), false, `res.error must store error code, not Chinese: ${res.error}`);
  M.setLang('en');
  const enMsg = M.formatPictureError(res.error);
  assert.equal(/[\u4e00-\u9fff]/.test(enMsg), false, `English UI must not show Chinese: ${enMsg}`);
  M.setLang('zh');
  assert.match(M.formatPictureError(res.error), /安全策略/);
});

console.log(`test-picture-genjobs: ${passed} passed`);
