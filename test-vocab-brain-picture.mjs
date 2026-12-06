/**
 * Verifies vocabBrain tracks mobile & orphan picture word cards (`img-<lang>-...`) on add,
 * review outcome (stability >= 7), mastered/anki promotion, fresh cold backfill, and
 * incremental backfill when `vocab_migrated` was already written before this release.
 * Run with: node test-vocab-brain-picture.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
const dbs = new Map();
const ls = new Map();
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
          clear: () => tx._schedule(() => { map.clear(); }),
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
const waitTick = () => new Promise(r => setTimeout(r, 20));

const out = join(tmpdir(), `vocab-brain-pic-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/vocabBrain';
      export { META_VOCAB_PIC_MIGRATED } from './utils/vocabSync';
      export { addWord, setMastered, markAnkiSent, recordOutcome, getAllCards, newCard } from './utils/review';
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
    name: 'stub-desktop-brain-pic',
    setup(b) {
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
          export const readBinaryFile = async () => new Uint8Array();
          export const installJaDict = async () => {};
          export const removeJaDict = async () => {};
          export const onJaDictProgress = async () => () => {};
          export const ankiRequest = async () => '{}';
          export const fetch = globalThis.fetch;
        `,
        loader: 'js',
      }));
    },
  }],
});

const M = await import(out);

// 1. Live mobile & orphan picture word cards without DB records
{
  dbs.clear(); ls.clear(); M.resetVocabCache();
  await M.addWord({ videoId: 'img-en-k1', videoName: 'Kitchen', text: 'kettle', start: 0, end: 0 }, 'kettle', '水壶', '');
  await M.addWord({ videoId: 'img-no-k2', videoName: 'Kjøkken', text: 'kopp', start: 1, end: 1 }, 'kopp', '杯子', '');
  await M.addWord({ videoId: 'img-de-k3', videoName: 'Küche', text: 'Tasse', start: 2, end: 2 }, 'Tasse', '杯子', '');
  await waitTick();
  assert.equal((await M.getVocabEntry('en', 'kettle'))?.[0], 2, 'img-en- enters bookmark');
  assert.equal((await M.getVocabEntry('no', 'kopp'))?.[0], 2, 'img-no- enters bookmark');
  assert.equal((await M.getVocabEntry('de', 'tasse'))?.[0], 2, 'img-de- enters bookmark');

  const enCard = (await M.getAllCards()).find(c => c.videoId === 'img-en-k1');
  const seeded = {
    ...enCard,
    fsrs: { ...enCard.fsrs, state: 2, stability: 6.5, difficulty: 4.5, elapsed_days: 5, scheduled_days: 6, reps: 2, last_review: 1_000 },
  };
  ensureStore('linguaclip_review', 'cards').set(enCard.id, seeded);
  await M.recordOutcome(seeded, 3, 1_000 + 7 * 86_400_000);
  await waitTick();
  const afterOutcome = (await M.getAllCards()).find(c => c.id === enCard.id);
  assert.ok(afterOutcome.fsrs.stability >= 7);
  assert.equal((await M.getVocabEntry('en', 'kettle'))?.[0], 3, 'stability >= 7 promotes img-en- to known');

  const noCard = (await M.getAllCards()).find(c => c.videoId === 'img-no-k2');
  const deCard = (await M.getAllCards()).find(c => c.videoId === 'img-de-k3');
  await M.setMastered(noCard.id, true);
  await M.markAnkiSent(deCard.id, 3000);
  await waitTick();
  assert.equal((await M.getVocabEntry('no', 'kopp'))?.[0], 3, 'setMastered promotes img-no- to known');
  assert.equal((await M.getVocabEntry('de', 'tasse'))?.[0], 3, 'markAnkiSent promotes img-de- to known');
}

// 2. Normal startup path (`getVocabEntry` directly, without manual `ensureVocabMigrated`) backfills for upgraded users
//    AND protects existing known/ignored entries from downgrading to learning via `fsrs.last_review`
{
  dbs.clear(); ls.clear(); M.resetVocabCache();
  const preKnownPic = M.newCard({
    id: 'img-fr-pre|4.00|w|bouilloire',
    deck: 'word',
    videoId: 'img-fr-pre',
    videoName: 'Cuisine',
    text: 'bouilloire',
    start: 4,
    end: 4,
    word: 'bouilloire',
    definition: '水壶',
    example: '',
  }, 'lookup', 10);
  preKnownPic.fsrs.stability = 8;

  // Reviewed ordinary card (`last_review = 30`, `stability = 4 < 7`) whose word is ALREADY known (`r=3 @ 20`)
  const preReviewedTasse = M.newCard({
    id: 'img-fr-pre|5.00|w|tasse',
    deck: 'word',
    videoId: 'img-fr-pre',
    videoName: 'Cuisine',
    text: 'tasse',
    start: 5,
    end: 5,
    word: 'tasse',
    definition: '杯子',
    example: '',
  }, 'lookup', 10);
  preReviewedTasse.fsrs.stability = 4;
  preReviewedTasse.fsrs.last_review = 30;

  ensureStore('linguaclip_review', 'cards').set(preKnownPic.id, preKnownPic);
  ensureStore('linguaclip_review', 'cards').set(preReviewedTasse.id, preReviewedTasse);
  ensureStore('linguaclip_review', 'meta').set('migrated', { id: 'migrated', at: 1, count: 0 });
  ensureStore('linguaclip_review', 'meta').set('vocab_migrated', { id: 'vocab_migrated', v: 1 });
  ensureStore('linguaclip_review', 'meta').set('vocab_delta:fr', {
    id: 'vocab_delta:fr',
    entries: { tasse: [3, 20, 'devA', 2, 20, 'devA'] },
  });

  // Normal startup path: caller only invokes getVocabEntry (never calls ensureVocabMigrated manually)
  assert.equal((await M.getVocabEntry('fr', 'bouilloire'))?.[0], 3, 'normal startup backfills img-fr- even when vocab_migrated=1');
  assert.deepEqual(
    await M.getVocabEntry('fr', 'tasse'),
    [3, 20, 'devA', 2, 20, 'devA'],
    'existing r=3 @ 20 MUST NOT downgrade to r=2 @ 30 via fsrs.last_review',
  );
  assert.equal(ensureStore('linguaclip_review', 'meta').get('vocab_migrated')?.v, 1, 'vocab_migrated preserved');
  assert.equal(ensureStore('linguaclip_review', 'meta').get(M.META_VOCAB_PIC_MIGRATED)?.v, 1, 'vocab_pic_migrated recorded');
}

console.log('test-vocab-brain-picture: all passed');
