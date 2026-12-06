// 看图顺序识图队列、跨入口单并发互斥、防重扣费、stale/missing/异常清理自检（node test-picture-queue.mjs）。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

// --- Minimal transactional in-memory IndexedDB + localStorage harness ---
const state = { dbs: new Map(), ls: new Map() };
let failNextIdbGet = false;
const resetEnv = () => { state.dbs.clear(); state.ls.clear(); failNextIdbGet = false; };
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
        this._finished = true; rollback();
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
          get: k => tx._schedule(() => {
            if (failNextIdbGet) { failNextIdbGet = false; throw new Error('transient idb get failure'); }
            return clone(getMap().get(k));
          }),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: (v, k) => tx._schedule(() => { const key = k !== undefined ? k : v.id; getMap().set(key, clone(v)); return key; }),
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

let fetchHandler = async () => { throw new Error('unexpected fetch'); };
const mockFetch = async (url, init = {}) => fetchHandler(String(url), init);
globalThis.__mockFetch = mockFetch;
globalThis.fetch = mockFetch;

const jsonResp = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 200 ? 'OK' : 'Error',
  headers: { get: () => null },
  async text() { return typeof data === 'string' ? data : JSON.stringify(data); },
  async json() { return typeof data === 'string' ? JSON.parse(data) : data; },
});

const out = join(tmpdir(), `picture-queue-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/detectQueue.ts';",
      "export * from './utils/picture/jobs.ts';",
      "export * from './utils/picture/store.ts';",
      "export * from './utils/picture/remove.ts';",
      "export { TEST_TINY_JPEG_B64 } from './utils/picture/vision.ts';",
      "export { recordUsage, getTodayTokens } from './utils/aiUsage.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, a => {
        if (a.path === '@tauri-apps/plugin-http') {
          return { contents: 'export const fetch = (...args) => globalThis.__mockFetch(...args);' };
        }
        return {
          contents: [
            'const no = () => Promise.resolve(null);',
            'export const invoke = no, convertFileSrc = p => p, fetch = (...a) => globalThis.__mockFetch(...a);',
            'export const open = no, save = no, readTextFile = no, exists = no, readFile = no, listen = no;',
            'export const homeDir = () => Promise.resolve("/home/test"), join = (...p) => p.join("/");',
            'export const openUrl = no, revealItemInDir = no, check = no, relaunch = no, getVersion = () => Promise.resolve("0.12.0");',
            'export const getCurrentWebview = () => ({ onDragDropEvent: () => Promise.resolve(() => {}) });',
            'export const getCurrentWindow = () => ({ isFullscreen: () => Promise.resolve(false), setFullscreen: no });',
          ].join('\n'),
        };
      });
    },
  }],
});

const M = await import(out);
let passed = 0;
async function test(name, fn) {
  resetEnv();
  M.resetDetectQueueForTest();
  await fn();
  passed++;
}

const VALID_IMG = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg';
const ENDPOINT = { protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-key-1234', model: 'gpt-4o', boxFormat: 'yxyx-1000' };
const JOB_OPTS = { uiLang: 'zh', endpoint: ENDPOINT, boxFormat: 'yxyx-1000', readImageB64: async () => M.TEST_TINY_JPEG_B64 };
const okVisionResp = (word = 'kettle') => jsonResp({
  model: 'gpt-4o',
  choices: [{ message: { content: JSON.stringify({ items: [{ word, meaning: '物', box: [100, 100, 300, 300], sentence: `A ${word}.`, sentenceMeaning: '一句。' }] }) } }],
});

// 1. Sequential detectQueue: order, dedupe, stale/missing/aborted accounting, snapshot ref stability
await test('detectQueue enforces FIFO, handles stale/missing/aborted without counting false success', async () => {
  const order = [];
  let inFlight = 0, maxInFlight = 0;
  const gates = new Map(), running = new Set(), runningPromises = new Map();
  let notifications = 0;

  const q = M.createDetectQueue({
    notify: () => { notifications++; },
    isRunning: id => running.has(id),
    getRunningPromise: id => runningPromises.get(id) ?? null,
    run: id => {
      const p = (async () => {
        running.add(id); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`start:${id}`);
        await new Promise(r => gates.set(id, r));
        inFlight--; running.delete(id); runningPromises.delete(id);
        order.push(`end:${id}`);
        if (id === 'b') return { status: 'error', error: 'pic_err:vision_bad_json' };
        if (id === 'stale-item') return { status: 'stale' };
        if (id === 'gone') return { status: 'missing' };
        return { status: 'applied', record: { id } };
      })();
      runningPromises.set(id, p);
      return p;
    },
  });

  const s0 = q.getSnapshot();
  assert.equal(q.getSnapshot(), s0);
  const batchP = q.enqueue([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'a', name: 'A' }, { id: 'c', name: 'C' }]);
  assert.equal(inFlight, 1);
  assert.equal(q.getSnapshot().total, 3);
  const dupP = q.enqueue([{ id: 'a' }, { id: 'b' }]);
  assert.equal(q.getSnapshot().total, 3);
  assert.equal(q.remove('c'), true);
  assert.equal(q.getSnapshot().total, 2);

  const dP = q.enqueue([{ id: 'd', name: 'D' }]);
  gates.get('a')();
  await new Promise(r => setTimeout(r, 10));
  gates.get('b')();
  await new Promise(r => setTimeout(r, 10));
  gates.get('d')();
  const [batchRes, dupRes, dRes] = await Promise.all([batchP, dupP, dP]);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(order, ['start:a', 'end:a', 'start:b', 'end:b', 'start:d', 'end:d']);
  assert.equal(batchRes[0].status, 'applied');
  assert.equal(batchRes[1].status, 'error');
  assert.equal(batchRes[2].status, 'applied');
  assert.equal(batchRes[3].status, 'aborted');
  assert.equal(dupRes[0].status, 'applied');
  assert.equal(dRes[0].status, 'applied');
  assert.equal(q.getSnapshot().done, 2);
  assert.equal(q.getSnapshot().failed, 1);
  q.dismiss();

  // `missing` and `stale` must never increment `done`
  const staleP = q.enqueue([{ id: 'stale-item', name: 'Stale' }, { id: 'gone', name: 'Gone' }]);
  await new Promise(r => setTimeout(r, 10));
  gates.get('stale-item')();
  await new Promise(r => setTimeout(r, 10));
  gates.get('gone')();
  const [staleRes, goneRes] = await staleP;
  assert.equal(staleRes.status, 'stale');
  assert.equal(goneRes.status, 'missing');
  const snap = q.getSnapshot();
  assert.equal(snap.total, 0);
  assert.equal(snap.done, 0);
  assert.equal(snap.failed, 0);
  assert.equal(snap.stale, 1);
  assert.ok(notifications > 0);
});

// 2. jobs.ts queue integration: promise reuse, cancel/remove, source.line forwarding, stop-rest
await test('jobs.ts prevents same-id double-charge, forwards source.line, and supports stop-rest', async () => {
  const recA = await M.createPictureRecord({
    lang: 'en', displayName: 'Kitchen Snap', image: VALID_IMG,
    source: { videoId: 'vid-1', sec: 12.5, line: 'Put the kettle on the stove.' },
  });
  const recB = await M.createPictureRecord({ lang: 'en', displayName: 'Bad Pic', image: VALID_IMG });
  const recC = await M.createPictureRecord({ lang: 'en', displayName: 'Skipped Pic', image: VALID_IMG });

  const apiCalls = [];
  let releaseFirst;
  const firstGate = new Promise(r => { releaseFirst = r; });
  fetchHandler = async (_url, init) => {
    apiCalls.push(JSON.parse(init.body).messages[0].content.find(c => c.type === 'text').text);
    if (apiCalls.length === 1) { await firstGate; return okVisionResp('kettle'); }
    return jsonResp({ model: 'gpt-4o', choices: [{ message: { content: 'not json' } }] });
  };

  const batchP = M.enqueueDetectJobs([{ id: recA.id }, { id: recB.id }, { id: recC.id }], JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  const directB = M.runDetectJob(recB.id, JOB_OPTS);
  assert.equal(apiCalls.length, 1);
  await M.removePictureRecord(recC.id, false);
  assert.equal(M.isQueuedDetect(recC.id), false);

  releaseFirst();
  const [batchRes, directBRes] = await Promise.all([batchP, directB]);
  assert.equal(apiCalls.length, 2);
  assert.match(apiCalls[0], /Put the kettle on the stove\./);
  assert.doesNotMatch(apiCalls[1], /Context from the video subtitle/);
  assert.equal(batchRes[0].status, 'applied');
  assert.equal(batchRes[1].status, 'error');
  assert.equal(directBRes.status, 'error');

  let releaseSecond;
  const secondGate = new Promise(r => { releaseSecond = r; });
  fetchHandler = async () => { await secondGate; return okVisionResp('cup'); };
  const r1 = await M.createPictureRecord({ lang: 'en', displayName: 'R1', image: VALID_IMG });
  const r2 = await M.createPictureRecord({ lang: 'en', displayName: 'R2', image: VALID_IMG });
  const pStop = M.enqueueDetectJobs([{ id: r1.id }, { id: r2.id }], JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(M.cancelPendingDetectQueue(), 1);
  releaseSecond();
  const stopRes = await pStop;
  assert.equal(stopRes[0].status, 'applied');
  assert.equal(stopRes[1].status, 'aborted');
});

// 3. Cross-entrypoint single concurrency + background flag + missing/IDB error/stale cleanup
await test('jobs.ts shares single concurrency across queue & direct runDetectJob and always cleans runningDetect', async () => {
  const recA = await M.createPictureRecord({ lang: 'en', displayName: 'Queued A', image: VALID_IMG });
  const recB = await M.createPictureRecord({ lang: 'en', displayName: 'Direct B', image: VALID_IMG });
  const recC = await M.createPictureRecord({ lang: 'en', displayName: 'Aborted C', image: VALID_IMG });

  let inFlight = 0, maxInFlight = 0, callCount = 0;
  let releaseA;
  const gateA = new Promise(r => { releaseA = r; });

  fetchHandler = async () => {
    callCount++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (callCount === 1) await gateA;
      return okVisionResp(callCount === 1 ? 'kettle' : 'mug');
    } finally {
      inFlight--;
    }
  };

  // Start batch with recA (queued), then trigger direct runDetectJob on OTHER picture recB & recC
  const batchP = M.enqueueDetectJobs([{ id: recA.id }], JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(callCount, 1);

  // Set dailyTokenCap exceeded AFTER recA already passed pre-flight so recB (background:true) must hit cap only after waiting for slot
  localStorage.setItem('linguaclip_ai_config', JSON.stringify({ dailyTokenCap: 100 }));
  M.recordUsage('picture', { input: 300, output: 200 });
  assert.ok(M.getTodayTokens() >= 500, 'daily tokens seeded via aiUsage ledger before releasing A');

  const directB = M.runDetectJob(recB.id, { ...JOB_OPTS, background: true });
  const directC = M.runDetectJob(recC.id, JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(callCount, 1, 'recB and recC must wait for recA slot (max concurrent vision = 1)');

  // Abort recC while it is waiting for the serial slot
  M.cancelDetectJob(recC.id);
  const resC = await directC;
  assert.equal(resC.status, 'aborted');
  assert.equal(M.isDetectingPicture(recC.id), false, 'aborted waiting job cleans runningDetect');

  releaseA();
  const [resA, resB] = await Promise.all([batchP, directB]);
  assert.equal(maxInFlight, 1, 'concurrent vision requests never exceed 1 across queue and direct entrypoints');
  assert.equal(callCount, 1, 'recB preserved background:true and aborted at dailyTokenCap without firing HTTP');
  assert.equal(resA[0].status, 'applied');
  assert.equal(resB.status, 'error');
  assert.equal(resB.error, 'ai_err:daily_cap');
  assert.equal(M.isDetectingPicture(recA.id), false);
  assert.equal(M.isDetectingPicture(recB.id), false);

  // Reset cap and verify non-background queue + direct concurrent run also serialize strictly at 1
  localStorage.removeItem('linguaclip_ai_config');
  callCount = 0; maxInFlight = 0;
  let release1;
  const gate1 = new Promise(r => { release1 = r; });
  fetchHandler = async () => {
    callCount++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    try { if (callCount === 1) await gate1; return okVisionResp('lamp'); }
    finally { inFlight--; }
  };
  const p1 = M.enqueueDetectJobs([{ id: recA.id }], JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  const p2 = M.runDetectJob(recB.id, JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(callCount, 1);
  release1();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(callCount, 2);
  assert.equal(maxInFlight, 1);
  assert.equal(r1[0].status, 'applied');
  assert.equal(r2.status, 'applied');

  // Stop-rest while direct job A holds the serial slot must abort slot-waiting B and pending C without touching A
  localStorage.removeItem('linguaclip_ai_usage');
  callCount = 0;
  let releaseDirectA;
  const gateDirectA = new Promise(r => { releaseDirectA = r; });
  fetchHandler = async () => {
    callCount++;
    if (callCount === 1) await gateDirectA;
    return okVisionResp('lamp');
  };
  const directSlotA = M.runDetectJob(recA.id, JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(callCount, 1);
  const queuedBC = M.enqueueDetectJobs([{ id: recB.id }, { id: recC.id }], JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(M.isQueuedDetect(recB.id), true, 'slot-waiting B counts as queued (改框 must dequeue it, else its result overwrites hand-drawn boxes)');
  assert.equal(M.isQueuedDetect(recA.id), false, 'A holding the slot is running, not queued');
  assert.equal(M.cancelPendingDetectQueue(), 2, 'cancels both slot-waiting B and pending C');
  releaseDirectA();
  const [resSlotA, resBC] = await Promise.all([directSlotA, queuedBC]);
  assert.equal(callCount, 1, 'neither B nor C fired vision HTTP after cancelPendingDetectQueue');
  assert.equal(resSlotA.status, 'applied');
  assert.equal(resBC[0].status, 'aborted');
  assert.equal(resBC[1].status, 'aborted');

  // Missing record cleanup
  const missRes = await M.runDetectJob('img-en-does-not-exist', JOB_OPTS);
  assert.equal(missRes.status, 'missing');
  assert.equal(M.isDetectingPicture('img-en-does-not-exist'), false);

  // Transient IDB read error must resolve { status: 'error' } (failed=1 in queue summary), clean runningDetect, and allow retry
  failNextIdbGet = true;
  const [idbFailRes] = await M.enqueueDetectJobs([{ id: recB.id, name: recB.displayName }], JOB_OPTS);
  assert.equal(idbFailRes.status, 'error');
  assert.equal(M.getDetectQueueSnapshot().failed, 1);
  assert.equal(M.getDetectQueueSnapshot().finished, true);
  assert.equal(M.isDetectingPicture(recB.id), false, 'runningDetect cleared even when initial IDB read throws');
  M.dismissDetectQueue();
  fetchHandler = async () => okVisionResp('chair');
  const retryRes = await M.runDetectJob(recB.id, JOB_OPTS);
  assert.equal(retryRes.status, 'applied');

  // Stale result in queue updates snapshot.stale instead of done, and next idle enqueue resets stale to 0
  let releaseStale;
  const staleGate = new Promise(r => { releaseStale = r; });
  fetchHandler = async () => { await staleGate; return okVisionResp('table'); };
  const staleBatch = M.enqueueDetectJobs([{ id: recB.id }], JOB_OPTS);
  await new Promise(r => setTimeout(r, 15));
  await M.editPicture(recB.id, cur => ({ ...cur, level: 'advanced' }));
  releaseStale();
  const staleOut = await staleBatch;
  assert.equal(staleOut[0].status, 'stale');
  assert.equal(M.getDetectQueueSnapshot().stale, 1);
  assert.equal(M.getDetectQueueSnapshot().done, 0);
  assert.equal(M.getDetectQueueSnapshot().failed, 0);

  fetchHandler = async () => okVisionResp('spoon');
  const [nextBatchRes] = await M.enqueueDetectJobs([{ id: recA.id }], JOB_OPTS);
  assert.equal(nextBatchRes.status, 'applied');
  assert.equal(M.getDetectQueueSnapshot().stale, 0, 'new batch from idle resets previous stale count');
  assert.equal(M.getDetectQueueSnapshot().done, 1);
});

console.log(`test-picture-queue: ${passed} passed`);
