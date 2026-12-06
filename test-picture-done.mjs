/**
 * Behavioral tests for Picture-Word mastery progress persistence (`doneSlots`):
 * - `markPictureSlotDone` records sorted unique active slots without bumping `rev`
 * - Rejects invalid / missing / gone slots and short-circuits duplicates
 * - `withEdit` & `mergeDetected` prune deleted/gone slots so `doneSlots` stays bounded
 * - `checkBackup` accepts picture records containing `doneSlots`
 *
 * Run with: node test-picture-done.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
const state = { dbs: new Map(), ls: new Map() };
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
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          req.result = work(); req.onsuccess?.({ target: req });
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        const getMap = () => state.dbs.get(this.name).get(storeName);
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: v => tx._schedule(() => { getMap().set(v.id, clone(v)); return v.id; }),
          delete: k => tx._schedule(() => { getMap().delete(k); }),
          clear: () => tx._schedule(() => { getMap().clear(); }),
        };
      },
    };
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
  getItem: k => (state.ls.has(k) ? state.ls.get(k) : null),
  setItem: (k, v) => { state.ls.set(k, String(v)); },
  removeItem: k => { state.ls.delete(k); },
  clear: () => { state.ls.clear(); },
  key: i => Array.from(state.ls.keys())[i] ?? null,
  get length() { return state.ls.size; },
};

const out = join(tmpdir(), `picture-done-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/store.ts';",
      "export { checkBackup } from './utils/backup.ts';",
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
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        contents: 'export const invoke = async () => null; export const convertFileSrc = p => p;',
      }));
    },
  }],
});

const M = await import(out);
let passed = 0;

{
  const rec = await M.createPictureRecord({
    lang: 'en',
    displayName: 'Bath',
    image: '0123456789abcdef0123456789abcdef.jpg',
    items: [
      { slot: 0, word: 'soap', meaning: '肥皂', box: [100, 100, 200, 200] },
      { slot: 1, word: 'towel', meaning: '毛巾', box: [300, 300, 500, 500] },
      { slot: 2, word: 'mirror', meaning: '镜子', box: [50, 500, 250, 700] },
      { slot: 3, word: 'old', meaning: '旧', box: [10, 10, 40, 40], gone: true },
    ],
  });

  // Invalid, nonexistent, and gone slots are ignored without touching record
  assert.equal(await M.markPictureSlotDone(rec.id, -1), null);
  assert.equal(await M.markPictureSlotDone(rec.id, 1.5), null);
  assert.equal(await M.markPictureSlotDone(rec.id, 99), null);
  assert.equal(await M.markPictureSlotDone(rec.id, 3), null);

  // Record slots 2 and 0 -> sorted [0, 2], rev stays 0
  const r1 = await M.markPictureSlotDone(rec.id, 2);
  assert.deepEqual(r1?.picture?.doneSlots, [2]);
  assert.equal(r1?.picture?.rev, 0);

  const r2 = await M.markPictureSlotDone(rec.id, 0);
  assert.deepEqual(r2?.picture?.doneSlots, [0, 2]);
  assert.equal(r2?.picture?.rev, 0);

  // Duplicate is idempotent
  assert.equal(await M.markPictureSlotDone(rec.id, 2), null);

  // editPicture deletes slot 0 -> doneSlots immediately prunes slot 0 (bounded by live items)
  const afterDel = await M.editPicture(rec.id, cur => ({
    ...cur,
    items: cur.items.filter(it => it.slot !== 0),
  }));
  assert.equal(afterDel?.picture?.rev, 1);
  assert.deepEqual(afterDel?.picture?.doneSlots, [2]);

  // mergeDetected at rev=1 keeps slot 2 when mirror remains, drops slot 1/absent ones
  const redetect = await M.applyDetectedPicture(
    rec.id,
    [
      { word: 'towel', meaning: '浴巾', box: [300, 300, 500, 500] },
      { word: 'mirror', meaning: '镜子', box: [50, 500, 250, 700] },
    ],
    1,
    new Set(),
  );
  assert.equal(redetect.status, 'applied');
  assert.deepEqual(redetect.record.picture?.doneSlots, [2]);

  // If all done items are removed, doneSlots becomes undefined rather than stale []
  const cleared = await M.editPicture(rec.id, cur => ({
    ...cur,
    items: cur.items.filter(it => it.slot !== 2),
  }));
  assert.equal(cleared?.picture?.doneSlots, undefined);

  // Restore done slot before backup check
  await M.markPictureSlotDone(rec.id, 1);
  const stored = await M.getPictureRecord(rec.id);
  const problem = M.checkBackup(
    { format: 1, app: '0.13.0', createdAt: Date.now(), ownDir: '/tmp', videos: 1, cards: 0, hadLicense: false, files: false, clips: [] },
    { videos: [stored], cards: [], reviewMeta: [], localStorage: {} },
    '0.13.0',
  );
  assert.equal(problem, null);
  passed++;
}

console.log(`picture-done ok (${passed} tests)`);
