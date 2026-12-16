/**
 * Checks the mark-replay helper row (docs/relisten.md「回听里的求助入口」第一批):
 *   - utils/markReviewToggle.ts over the real utils/review.ts (in-memory IndexedDB below):
 *     add / undo / take out only a never-reviewed card, undo puts it back whole (clip included),
 *     a card reviewed in between is never deleted (utils/reviewSafeDelete.ts: check and delete in one
 *     transaction, its review log kept), late undos never overwrite or delete a later card,
 *     late results after the button moved on let held clip files go, generated material gets nothing.
 *   - utils/markDictationPure.ts: what a dictation result writes and what Enter does.
 * Run with: node test-mark-helpers.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// --- A small in-memory IndexedDB: enough for review.ts (get / getAll / put / delete over several stores). ---
const dbs = new Map();
const clone = v => (v === undefined ? undefined : structuredClone(v));
const storeOf = (db, name) => { let m = dbs.get(db); if (!m) dbs.set(db, m = new Map()); let s = m.get(name); if (!s) m.set(name, s = new Map()); return s; };
class FakeDB {
  constructor(name) { this.name = name; this.objectStoreNames = { contains: s => !!dbs.get(name)?.has(s) }; }
  createObjectStore(s) { storeOf(this.name, s); return {}; }
  transaction(names) {
    const list = Array.isArray(names) ? names : [names];
    const dbName = this.name;
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, pending: 0, done: false,
      run(work) {
        const req = { result: undefined, onsuccess: null, onerror: null };
        this.pending++;
        queueMicrotask(() => {
          if (this.done) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); } catch (e) { this.error = e; this.done = true; this.onerror?.(); return; }
          if (--this.pending === 0 && !this.done) { this.done = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore(name) {
        if (!list.includes(name)) throw new Error(`store ${name} not in tx`);
        const m = () => storeOf(dbName, name);
        return {
          get: k => tx.run(() => clone(m().get(k))),
          getAll: () => tx.run(() => [...m().values()].map(clone)),
          put: v => tx.run(() => { m().set(v.id, clone(v)); return v.id; }),
          delete: k => tx.run(() => { m().delete(k); }),
          clear: () => tx.run(() => { m().clear(); }),
        };
      },
      abort() { this.done = true; queueMicrotask(() => this.onabort?.()); },
    };
    queueMicrotask(() => { if (tx.pending === 0 && !tx.done) { tx.done = true; tx.oncomplete?.(); } });
    return tx;
  }
}
const opened = new Map();
globalThis.indexedDB = {
  open(name) {
    const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      const fresh = !opened.has(name);
      if (fresh) opened.set(name, new FakeDB(name));
      req.result = opened.get(name);
      if (fresh) req.onupgradeneeded?.({ target: req, oldVersion: 0 });
      req.onsuccess?.({ target: req });
    });
    return req;
  },
};
const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k), clear: () => ls.clear() };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;

const out = join(tmpdir(), `mark-helpers-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/markReviewToggle';",
      "export * from './utils/markDictationPure';",
      "export { addLine, undoAddLine, getCard, removeCard, restoreCard, setClip, setMastered, recordOutcome, lineCardId, readAll } from './utils/review';",
      "export { saveVideoToDB } from './utils/fileSystemAccess';",
      "export { removeIfNeverReviewed, neverReviewed } from './utils/reviewSafeDelete';",
      "export { addLineToReview, undoAddLineToReview } from './utils/reviewFocus';",
    ].join('\n'),
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const M = await import(out);

// Clip files: who holds them and when they are let go.
let holds = [], releases = 0, fills = 0;
const deps = (over = {}) => ({
  getCard: M.getCard, addLineToReview: M.addLineToReview, undoAddLine: res => M.undoAddLineToReview(res), removeIfNeverReviewed: M.removeIfNeverReviewed, restoreCard: M.restoreCard,
  holdClips: card => { holds.push(card.clip); return () => { releases++; }; },
  fillClips: async () => { fills++; },
  ...over,
});
const settle = () => new Promise(r => setTimeout(r, 0));
const ref = (start, videoId = 'v1') => ({ videoId, videoName: 'a.mp4', videoPath: '/v/a.mp4', text: `Line at ${start}`, start, end: start + 2 });
const clip = { file: 'c1.m4a', image: 'c1.jpg', from: 0.9, to: 3.1 };

// --- Pure: button state and the "never reviewed" verdict ---
const base = { fsrs: { reps: 0, state: 0 } };
assert.equal(M.reviewBtnState(null), 'none');
assert.equal(M.reviewBtnState({ ...base }), 'in');
assert.equal(M.reviewBtnState({ ...base, mastered: 5 }), 'mastered');
assert.deepEqual(M.removeVerdict(base), { kind: 'fresh' });
assert.deepEqual(M.removeVerdict({ fsrs: { reps: 3, state: 2 } }), { kind: 'reviewed', reps: 3 });
assert.deepEqual(M.removeVerdict({ fsrs: { reps: 0, state: 0 }, mastered: 7 }), { kind: 'mastered' });
assert.deepEqual(M.removeVerdict({ fsrs: { reps: 0, state: 2 } }), { kind: 'touched' });

// 1. Add a new card → in review; undo (the button's own window) deletes it again.
let id = M.lineCardId('v1', 10);
let added = await M.addToReview(deps(), id, ref(10));
assert.equal(added.kind, 'added');
assert.equal(added.undoable, true);
assert.equal((await M.getCard(id)).saved, true);
assert.equal(M.reviewBtnState(await M.getCard(id)), 'in');
assert.equal(await M.undoAddLine(added.res, 'saved'), 'deleted');
assert.equal(await M.getCard(id), null);

// 2. Take out a never-reviewed card (clip and all), then undo: back whole, files held until a clip pass.
added = await M.addToReview(deps(), id, ref(10));
await M.setClip([id], clip);
holds = []; releases = 0; fills = 0;
let rm = await M.removeIfFresh(deps(), id);
assert.equal(rm.kind, 'removed');
assert.equal(await M.getCard(id), null);
assert.deepEqual(holds.slice(-1), [clip], 'clip files held from the moment the card is gone');
assert.equal(releases, 1, 'only the pre-delete hold is let go; the deleted card\'s own hold stays');
await M.undoRemove(deps(), rm.held);
await settle();
const back = await M.getCard(id);
assert.deepEqual(back.clip, clip, 'undo brings the clip back');
assert.equal(back.saved, true);
assert.equal(fills, 1);
assert.equal(releases, 2, 'files let go only after the clip pass');

// 3. Reviewed (reps > 0): never deleted, the verdict says how many times.
await M.recordOutcome(back, { correct: true, helped: false });
rm = await M.removeIfFresh(deps(), id);
assert.deepEqual(rm, { kind: 'kept', verdict: { kind: 'reviewed', reps: 1 } });
assert.ok(await M.getCard(id), 'a reviewed card stays');

// 4. Never graded but marked "got it" in review: not deleted either; adding again leaves it alone.
const id2 = M.lineCardId('v1', 20);
await M.addToReview(deps(), id2, ref(20));
await M.setMastered(id2, true);
rm = await M.removeIfFresh(deps(), id2);
assert.deepEqual(rm, { kind: 'kept', verdict: { kind: 'mastered' } });
const mastered = await M.getCard(id2);
assert.ok(mastered && mastered.mastered);
assert.deepEqual(await M.addToReview(deps(), id2, ref(20)), { kind: 'mastered' });
assert.deepEqual(await M.getCard(id2), mastered, 'adding to a "got it" card changes nothing');

// 5. Reviewed between the check and the delete: the delete's own read sees it, nothing is written at all —
//    no delete-then-restore, so the sync review log, savedAt and the clip stay exactly as they were.
const syncCards = () => storeOf('linguaclip_review', 'meta').get('sync_cards')?.map ?? storeOf('linguaclip_review', 'meta').get('sync_cards');
const id3 = M.lineCardId('v1', 30);
await M.addToReview(deps(), id3, ref(30));
await M.setClip([id3], clip);
holds = []; releases = 0;
let metaBefore;
rm = await M.removeIfFresh(deps({
  removeIfNeverReviewed: async cid => {
    await M.recordOutcome(await M.getCard(cid), { correct: false, helped: false });
    metaBefore = structuredClone(syncCards()[cid]);
    return M.removeIfNeverReviewed(cid);
  },
}), id3);
assert.deepEqual(rm, { kind: 'kept', verdict: { kind: 'reviewed', reps: 1 } });
const raced = await M.getCard(id3);
assert.equal(raced.fsrs.reps, 1);
assert.deepEqual(raced.clip, clip);
assert.ok(metaBefore.logs.length === 1, 'the review was logged');
assert.deepEqual(syncCards()[id3], metaBefore, 'sync meta (review log, savedAt, unmasteredAt) untouched');
assert.ok(!storeOf('linguaclip_review', 'meta').get('sync_tombstones')?.cards?.[id3], 'no tombstone written');
assert.equal(releases, holds.length, 'every hold let go');
//    Store level: strict check, a missing field never counts as "never reviewed".
assert.equal(M.neverReviewed({ fsrs: { state: 0, reps: 0 } }), true);
assert.equal(M.neverReviewed({ fsrs: { state: 0 } }), false);
assert.equal(M.neverReviewed({ fsrs: { reps: 0 } }), false);
assert.equal(M.neverReviewed({ fsrs: { state: 0, reps: 0 }, mastered: 1 }), false);
assert.equal(M.neverReviewed({}), false);
const kept3 = await M.removeIfNeverReviewed(id3);
assert.equal(kept3.kind, 'kept');
assert.equal(kept3.card.fsrs.reps, 1);
assert.deepEqual((await M.removeIfNeverReviewed(M.lineCardId('v1', 998))), { kind: 'gone' });

// 6. A late undo never overwrites what was written since.
//    a) Undo of a removal after the same line was added again (another reason): the new card stays.
const id4 = M.lineCardId('v1', 40);
await M.addToReview(deps(), id4, ref(40));
rm = await M.removeIfFresh(deps(), id4);
assert.equal(rm.kind, 'removed');
await M.addLine(ref(40), 'wrong');
await M.undoRemove(deps(), rm.held);
await settle();
const later = await M.getCard(id4);
assert.deepEqual(later.reasons, ['wrong'], 'the card written since stays as it is');
assert.ok(!later.saved);
//    b) Undo of an add after the card was reviewed: not deleted, only this add's own bookmark comes off.
const id5 = M.lineCardId('v1', 50);
added = await M.addToReview(deps(), id5, ref(50));
await M.setClip([id5], clip);
await M.recordOutcome(await M.getCard(id5), { correct: true, helped: false });
assert.equal(await M.undoAddLine(added.res, 'saved'), 'updated');
const kept = await M.getCard(id5);
assert.ok(kept, 'a reviewed card is never deleted by a late undo');
assert.equal(kept.fsrs.reps, 1);
assert.deepEqual(kept.clip, clip);
assert.ok(!kept.saved);
//    c) Adding a line already bookmarked: nothing to undo.
const id6 = M.lineCardId('v1', 60);
await M.addLine(ref(60), 'saved');
added = await M.addToReview(deps(), id6, ref(60));
assert.equal(added.kind, 'added');
assert.equal(added.undoable, false);

//    d) Undo of an add after another place marked the card "got it" (still new, never graded): kept,
//       only this add's bookmark comes off.
const id7 = M.lineCardId('v1', 70);
added = await M.addToReview(deps(), id7, ref(70));
await M.setClip([id7], clip);
await M.setMastered(id7, true);
assert.equal(await M.undoAddLine(added.res, 'saved'), 'updated');
const gotIt = await M.getCard(id7);
assert.ok(gotIt && gotIt.mastered, 'a card marked "got it" is never deleted by an undo');
assert.deepEqual(gotIt.clip, clip);
assert.ok(!gotIt.saved);
//    e) Undo of an add after the card was deleted and the same line added again (a new card, same id):
//       the new card is not deleted.
const id8 = M.lineCardId('v1', 80);
added = await M.addToReview(deps(), id8, ref(80));
assert.equal(typeof added.res.createdAt, 'number');
await M.removeIfNeverReviewed(id8);
await new Promise(r => setTimeout(r, 5));
await M.addLine(ref(80), 'saved');
const reborn = await M.getCard(id8);
assert.notEqual(reborn.createdAt, added.res.createdAt);
const rebornMeta = JSON.stringify((await M.readAll()).meta.find(r => r.id === 'sync_cards')?.map?.[id8] ?? null);
assert.equal(await M.undoAddLine(added.res, 'saved'), 'noop', 'an old undo leaves a card re-created since alone');
const after8 = await M.getCard(id8);
assert.deepEqual(after8, reborn, 'the re-created card keeps its bookmark and reasons');
assert.equal(JSON.stringify((await M.readAll()).meta.find(r => r.id === 'sync_cards')?.map?.[id8] ?? null), rebornMeta, 'and its sync stamps');

// 6b. Late results after the button moved on (createOpGate + settleRemove).
const gate = M.createOpGate('a');
let fresh = gate.start();
assert.equal(fresh(), true);
gate.setKey('a');
assert.equal(fresh(), true, 'same line: still fresh');
gate.setKey('b');
assert.equal(fresh(), false, 'another line: stale');
fresh = gate.start();
const older = fresh;
fresh = gate.start();
assert.equal(older(), false, 'a newer action makes the older one stale');
gate.close();
assert.equal(fresh(), false, 'unmounted: stale');
gate.open();
assert.equal(fresh(), false, 'reopening (strict-mode remount) never revives an earlier action');
assert.equal(gate.start()(), true);
//    Delayed removal that lands after unmount: the card is gone, the files are let go at once, nothing to show.
const id9 = M.lineCardId('v1', 90);
await M.addToReview(deps(), id9, ref(90));
await M.setClip([id9], clip);
holds = []; releases = 0;
const g9 = M.createOpGate(id9);
const fresh9 = g9.start();
let landed;
const slow = M.removeIfFresh(deps({
  removeIfNeverReviewed: cid => new Promise(r => { landed = () => r(M.removeIfNeverReviewed(cid)); }),
}), id9);
await settle();
g9.close(); // the panel opened / subtitles hidden / replay left: the button is gone
landed();
assert.equal(M.settleRemove(await slow, fresh9()), null, 'stale removal: nothing to show');
assert.equal(await M.getCard(id9), null);
assert.equal(releases, holds.length, 'stale removal lets every held clip go (no permanent hold)');
//    Same, but the line changed instead of unmounting; and a fresh one is handed through untouched.
const id10 = M.lineCardId('v1', 100);
await M.addToReview(deps(), id10, ref(100));
holds = []; releases = 0;
const g10 = M.createOpGate(id10);
const fresh10 = g10.start();
const out10 = await M.removeIfFresh(deps(), id10);
g10.setKey('other');
assert.equal(M.settleRemove(out10, fresh10()), null);
assert.equal(releases, holds.length);
await M.addToReview(deps(), id10, ref(100));
const live = await M.removeIfFresh(deps(), id10);
assert.equal(M.settleRemove(live, true), live);
live.held.release();

// 7. Gone already: nothing happens.
assert.deepEqual(await M.removeIfFresh(deps(), M.lineCardId('v1', 999)), { kind: 'gone' });

// 8. Generated (auto subtitles) material: addLine refuses, no card.
await M.saveVideoToDB({ id: 'gen', videoFileName: 'g.mp4', videoPath: '/v/g.mp4', generated: true, subtitleText: '', createdAt: 1 });
assert.deepEqual(await M.addToReview(deps(), M.lineCardId('gen', 1), ref(1, 'gen')), { kind: 'refused' });
assert.equal(await M.getCard(M.lineCardId('gen', 1)), null);

// --- Dictation: what a result writes, what Enter does (never FSRS, never a card) ---
assert.equal(M.markDictationVerdict({ correct: true, peeked: false, markHelped: false }), 'blind');
assert.equal(M.markDictationVerdict({ correct: true, peeked: false, markHelped: true }), 'right');
assert.equal(M.markDictationVerdict({ correct: true, peeked: true, markHelped: false }), 'right');
assert.equal(M.markDictationVerdict({ correct: false, peeked: false, markHelped: false }), 'wrong');
assert.equal(M.markDictationVerdict({ correct: false, peeked: true, markHelped: true }), 'wrong');
assert.equal(M.verdictNotesHelped('wrong', false), true);
assert.equal(M.verdictNotesHelped('right', true), true, 'a peek counts as help');
assert.equal(M.verdictNotesHelped('right', false), false);
assert.equal(M.verdictNotesHelped('blind', false), false);
assert.equal(M.dictationEnterAction('blind', true), 'next');
assert.equal(M.dictationEnterAction('blind', false), 'next');
assert.equal(M.dictationEnterAction('right', false), 'understood');
assert.equal(M.dictationEnterAction('right', true), 'next', 'never un-understands a line already understood');
assert.equal(M.dictationEnterAction('wrong', false), 'retry');

console.log('mark-helpers: all checks passed');
