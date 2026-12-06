/**
 * Old bookmarks (`linguaclip_saved_lines`) survive a restore and still migrate after it
 * (docs/backup.md「localStorage 范围」, KEEP_IF_PRESENT in utils/backup.ts): the restore keeps
 * a present copy, fills in a missing one, never removes it; on the next launch the one-time
 * move (utils/reviewLegacy.ts) turns them into cards when the restored review data lacks `migrated`.
 * Run with: node test-backup-saved-lines.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
let env;
const reset = () => { env = { dbs: new Map(), ls: new Map() }; };
reset();
const storeMap = (db, name) => {
  if (!env.dbs.has(db)) env.dbs.set(db, new Map());
  const d = env.dbs.get(db);
  if (!d.has(name)) d.set(name, new Map());
  return d.get(name);
};

// Minimal in-memory IndexedDB: requests run in order on microtasks, the transaction completes after the last one.
class FakeDB {
  constructor(name) { this.name = name; this.objectStoreNames = { contains: s => !!env.dbs.get(name)?.has(s) }; }
  createObjectStore(s) { storeMap(this.name, s); return {}; }
  transaction(stores) {
    const names = Array.isArray(stores) ? stores : [stores];
    const dbName = this.name;
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _n: 0, _done: false,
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

const out = join(tmpdir(), `backup-saved-lines-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export { planLocalStorage } from './utils/backup';",
      "export { replaceAllVideos } from './utils/fileSystemAccess';",
      "export { getAllCards, replaceAll } from './utils/review';",
      "export { createMigrateSavedLines } from './utils/reviewLegacy';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  alias: { '@pro': './utils/proStub.ts' },
});
const M = await import(out);

const SL = 'linguaclip_saved_lines';
const record = {
  id: 'v1', displayName: 'show.mp4', videoFileName: 'show.mp4', subtitleFileName: 'show.srt',
  subtitleText: '1\n00:01:23,000 --> 00:01:25,000\nSee you tomorrow.\n',
  currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
};
const bookmarks = JSON.stringify([{ id: 'b1', text: 'See you tomorrow.', dateSaved: 5, videoName: 'show.mp4', timeDisplay: '01:23' }]);

// Restore exactly as utils/restore.ts run() does, then "relaunch": a fresh migration instance on the same review DB.
async function restoreThenRelaunch(backupLocal) {
  await M.replaceAllVideos([record]);
  await M.replaceAll([], []); // an old backup: no cards yet and no `migrated` mark
  const plan = M.planLocalStorage(Object.fromEntries(env.ls), backupLocal);
  for (const [k, v] of plan.set) localStorage.setItem(k, v);
  for (const k of plan.remove) localStorage.removeItem(k);
  const openReview = () => new Promise((res, rej) => {
    const r = indexedDB.open('linguaclip_review', 1);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  await M.createMigrateSavedLines({ db: openReview, store: 'cards', meta: 'meta', onChanged() {} })();
  return M.getAllCards();
}

// 1. Fresh computer, old backup carrying the bookmarks: filled in, then migrated into a card.
{
  reset();
  const cards = await restoreThenRelaunch({ [SL]: bookmarks, linguaclip_lang: 'zh' });
  assert.equal(localStorage.getItem(SL), bookmarks, 'missing saved_lines is filled in from the backup');
  assert.deepEqual(cards.map(c => [c.id, c.text]), [['v1|83.00', 'See you tomorrow.']], 'old bookmark shows up as a card after relaunch');
}

// 2. This computer still has its bookmarks; the backup lacks them: they are not removed, so the move still finds them.
{
  reset();
  localStorage.setItem(SL, bookmarks);
  const cards = await restoreThenRelaunch({ linguaclip_lang: 'zh' });
  assert.equal(localStorage.getItem(SL), bookmarks, 'a restore never removes saved_lines');
  assert.equal(cards.length, 1, 'bookmarks still migrate after restoring a backup without them');
}

// 3. Both have a copy: this computer's stays (read-only original, never overwritten).
{
  reset();
  localStorage.setItem(SL, bookmarks);
  await restoreThenRelaunch({ [SL]: '[]' });
  assert.equal(localStorage.getItem(SL), bookmarks, 'a present saved_lines is never overwritten');
}

console.log('test-backup-saved-lines: all passed');
