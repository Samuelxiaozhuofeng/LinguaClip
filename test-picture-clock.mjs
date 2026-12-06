/**
 * Verifies picture practice clock routes duration into growthLedger's `review` bucket (slot 5)
 * under the picture scene's language instead of `dictation` (slot 0) / `other`.
 * Run with: node test-picture-clock.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
const ls = new Map();
const dbs = new Map();
function ensureStore(dbName, storeName) {
  let dbMap = dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
}
class FakeIDBDatabase {
  constructor(name) { this.name = name; this.objectStoreNames = { contains: s => !!dbs.get(this.name)?.has(s) }; }
  createObjectStore(s) { ensureStore(this.name, s); return {}; }
  close() {}
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); } catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req }); this._finished = true; this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: s => {
        if (!names.includes(s)) throw new Error(`Store ${s} missing`);
        const map = ensureStore(this.name, s);
        return {
          get: k => tx._schedule(() => clone(map.get(k))),
          getAll: () => tx._schedule(() => Array.from(map.values(), clone)),
          put: v => tx._schedule(() => { map.set(v.id, clone(v)); return v.id; }),
          delete: k => tx._schedule(() => { map.delete(k); }),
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
    queueMicrotask(() => { req.result = new FakeIDBDatabase(name); req.onupgradeneeded?.({ target: req }); req.onsuccess?.({ target: req }); });
    return req;
  },
};
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
  key: i => Array.from(ls.keys())[i] ?? null,
  get length() { return ls.size; },
};

const out = join(tmpdir(), `picture-clock-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/growthLedger';
      export * from './utils/syncConfig';
      export * as Today from './utils/today';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stub-desktop',
    setup(b) {
      b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'mock-desktop', namespace: 'mock' }));
      b.onLoad({ filter: /^mock-desktop$/, namespace: 'mock' }, () => ({ contents: 'export const jaDictStatus = async () => ({ installed: false, dir: "", bytes: 0 });', loader: 'js' }));
    },
  }],
});

const M = await import(out);
M.resetLedgerCache();
const tPic = new Date(2026, 10, 24, 15, 0, 0).getTime();
const hPic = M.Today.pushPracticeHolder('review', 'no', false, tPic);
await M.Today.triggerPracticeTickForTest(tPic + 5000);
hPic.release();
await new Promise(r => setTimeout(r, 30));
const afterPic = await M.loadLedger();
const tupNo = afterPic.ledger[M.monthOf(tPic)]?.[M.getSyncDeviceId()]?.no ?? M.zeroSkillTuple();
assert.equal(tupNo[5], 5, 'picture clock writes 5s into review bucket (slot 5)');
assert.equal(tupNo[0], 0, 'picture clock must NOT write into dictation bucket (slot 0)');
assert.equal(afterPic.ledger[M.monthOf(tPic)]?.[M.getSyncDeviceId()]?.other, undefined, 'picture clock must NOT fall into other lang');
console.log('test-picture-clock: all passed');
