/**
 * 写一句反馈选词收藏与原子撤销（utils/exprWrite/keep.ts、pickHold.ts、source.ts、reviewLegacy.findOrphanCards、
 * reviewSchedule.inReview、deckLang、savedWordMatch、syncSnapshotBuild、syncMerge、syncApply）：
 * - 表达：无来源存入 exprStore、去重不覆盖排期/来源、原子撤销只撤本次新建或本次恢复移出
 * - 词卡：独立来源 expr-write-${lang}、start=end=-1、无假媒体/无全文、inReview 纳入复习、
 *   findOrphanCards 排除、语言与词匹配正确、去重不覆盖排期、原子撤销绝不误删已复习/改写/同毫秒重建卡
 * - 双设备同步：可撤销期间不发布本次新增（不进快照/cardMeta/keptOrphans）；撤销无新全局墓碑、不吞 B 独立创建且已复习的同词卡；
 *   既有墓碑保留防旧卡复活且不挡 B 新建；同步重叠带入 B 同词卡后撤销拒删；TTL 到期发布且拒撤；关题 releasePick 落库发布；恢复锁拦截
 * - 旧端/回退兼容：建卡、去重、快照、合并、findOrphanCards 自愈 keptOrphans，模拟旧版孤卡判定不误删
 * - 内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。
 * Run with: node test-expr-write-picks.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTxIdb } from './dev/txIdb.mjs';

const makeLs = () => {
  const ls = new Map();
  return {
    map: ls,
    api: {
      getItem: k => (ls.has(k) ? ls.get(k) : null),
      setItem: (k, v) => ls.set(k, String(v)),
      removeItem: k => ls.delete(k),
      key: i => [...ls.keys()][i] ?? null,
      get length() { return ls.size; },
    },
  };
};

let activeLs = makeLs();
globalThis.localStorage = activeLs.api;
globalThis.window = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, dispatchEvent() {} };
globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };

let fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const outPath = join(tmpdir(), `expr-write-picks-main-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      import * as KeepMod from './utils/exprWrite/keep.ts';
      export const keepPick = KeepMod.keepPick;
      export const hasPick = KeepMod.hasPick;
      export const releasePick = KeepMod.releasePick;
      export { pickSourceId, pickSourceLang } from './utils/exprWrite/source.ts';
      export { loadExpr, saveExpr, reportExprAttempt, setExprFlag, resetExprStoreForTest } from './utils/speakDrill/exprStore.ts';
      export { getCard, getAllCards, addWord, recordOutcome, setMastered, orphanCards, wordCardId, removeCard, deleteCards, openReviewDb, txFinished, keepOrphans, newCard } from './utils/review.ts';
      export { inReview, isDue, dueQueue } from './utils/reviewSchedule.ts';
      export { cardLangs } from './utils/deckLang.ts';
      export { hasRealSourceWordCard } from './utils/savedWordMatch.ts';
      export { buildLocalSnapshot } from './utils/syncSnapshotBuild.ts';
      export { mergeSnapshots } from './utils/syncMerge.ts';
      export { applyMergeToLocal } from './utils/syncApply.ts';
      export { getSyncDeviceId } from './utils/syncConfig.ts';
      export { META_SYNC_CARDS, META_SYNC_TOMBSTONES } from './utils/syncMeta.ts';
      export { PENDING_KEY } from './utils/backup.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: outPath,
  logLevel: 'silent',
  plugins: [{
    name: 'mock-fsa',
    setup(b) {
      b.onResolve({ filter: /^\.\/fileSystemAccess$|\.\.\/fileSystemAccess$/ }, () => ({ path: 'fsa', namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
        contents: `
          export const initDB = () => new Promise((resolve, reject) => {
            const req = indexedDB.open('linguaclip_db', 1);
            req.onupgradeneeded = () => {
              if (!req.result.objectStoreNames.contains('videos')) req.result.createObjectStore('videos', { keyPath: 'id' });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          export const getAllVideosFromDB = async () => {
            const db = await initDB();
            const tx = db.transaction(['videos'], 'readonly');
            const req = tx.objectStore('videos').getAll();
            return new Promise((res, rej) => {
              tx.oncomplete = () => res(req.result ?? []);
              tx.onerror = tx.onabort = () => rej(tx.error);
            });
          };
          export const getVideoFromDB = async () => null;
          export const notifyVideosChanged = () => {};
        `,
      }));
    },
  }],
});

const outUrl = pathToFileURL(outPath).href;
const M = await import(outUrl);
const makeDevice = async (tag) => {
  const mod = await import(`${outUrl}?dev=${tag}-${Math.random().toString(36).slice(2)}`);
  const dev = { mod, idb: createTxIdb(), ls: makeLs() };
  return dev;
};
const onDev = async (dev, fn) => {
  const prevLs = globalThis.localStorage;
  const prevIdb = globalThis.indexedDB;
  globalThis.localStorage = dev.ls.api;
  globalThis.indexedDB = dev.idb.indexedDB;
  try { return await fn(dev.mod); }
  finally {
    globalThis.localStorage = prevLs;
    globalThis.indexedDB = prevIdb;
  }
};

const fresh = async () => {
  activeLs = makeLs();
  globalThis.localStorage = activeLs.api;
  M.resetExprStoreForTest();
  const db = await M.openReviewDb();
  const tx = db.transaction(['cards', 'meta'], 'readwrite');
  tx.objectStore('cards').clear();
  tx.objectStore('meta').clear();
  await M.txFinished(tx);
};

const DB = 'linguaclip_review';
const exprRows = () => fake.row(DB, 'meta', 'speaking_expr')?.items ?? {};
const cardRow = id => fake.row(DB, 'cards', id);
const keptList = (ls = activeLs.map) => {
  try { return JSON.parse(ls.get('linguaclip_kept_orphans') || '[]'); } catch { return []; }
};
// Simulate an older client's findOrphanCards (does NOT know pickSourceLang)
const oldClientOrphans = (cards, liveIds, ls) => {
  const live = new Set(liveIds);
  const kept = new Set(keptList(ls));
  const keptVideos = new Set(cards.filter(c => kept.has(c.id)).map(c => c.videoId));
  return cards.filter(c => c.videoId && !c.videoId.startsWith('img-') && !live.has(c.videoId) && !kept.has(c.id) && !keptVideos.has(c.videoId) && !c.clip);
};
const seedRawCard = async (mod, card, meta, tombAt = 0) => {
  const db = await mod.openReviewDb();
  const tx = db.transaction(['cards', 'meta'], 'readwrite');
  const s = tx.objectStore('cards');
  const m = tx.objectStore('meta');
  s.put(card);
  const rc = m.get(mod.META_SYNC_CARDS);
  const rt = m.get(mod.META_SYNC_TOMBSTONES);
  let cRow, tRow, n = 0;
  const done = () => {
    if (++n < 2) return;
    const map = { ...(cRow?.map ?? {}), [card.id]: meta };
    m.put({ id: mod.META_SYNC_CARDS, map });
    const tombCards = { ...(tRow?.cards ?? {}) };
    if (tombAt > 0) tombCards[card.id] = tombAt;
    m.put({ id: mod.META_SYNC_TOMBSTONES, videos: tRow?.videos ?? {}, cards: tombCards });
  };
  rc.onsuccess = () => { cRow = rc.result; done(); };
  rt.onsuccess = () => { tRow = rt.result; done(); };
  await mod.txFinished(tx);
};

let n = 0;
const failed = [];
const test = async (name, fn) => {
  try {
    await fresh();
    await fn();
    n++;
    console.log(`  ok ${name}`);
  } catch (e) {
    failed.push(name);
    console.error(`  FAIL ${name}\n   `, e?.message ?? e);
  }
};

const phrase = { text: 'es que', base: 'es que', meaning: '说明原因' };
const word = { text: 'repentinos', base: 'repentino', meaning: '突然的' };

await test('expr: save without source, hasPick, dedup without clobbering schedule, atomic undo', async () => {
  assert.equal(await M.hasPick('expr', 'es', phrase), false);
  const undo = await M.keepPick('expr', 'es', phrase);
  assert.equal(typeof undo, 'function');
  assert.equal(await M.hasPick('expr', 'es', phrase), true);
  assert.equal(await M.hasPick('expr', 'en', phrase), false);

  const ids = Object.keys(exprRows());
  assert.equal(ids.length, 1);
  const saved = exprRows()[ids[0]];
  assert.equal(saved.lang, 'es');
  assert.equal(saved.base, 'es que');
  assert.equal(saved.text, 'es que');
  assert.equal(saved.meaning, '说明原因');
  assert.deepEqual(saved.sources, []);

  // Duplicate keeps schedule and returns null (no undo)
  await M.reportExprAttempt(ids[0], {
    roundId: 'r1',
    attempt: {
      roundId: 'r1', occurrenceId: 'x', attemptId: 'a1', way: 'typed',
      hintLevel: 0, sawTranslation: false, sawExample: false, sawTarget: false,
      targetUse: 'used', evidence: 'ai', again: false,
    },
    topic: null,
    write: true,
  });
  const schedBefore = structuredClone(exprRows()[ids[0]].sched);
  assert.equal(await M.keepPick('expr', 'es', { ...phrase, text: 'Es que' }), null);
  assert.deepEqual(exprRows()[ids[0]].sched, schedBefore);

  // Undo will NOT delete an expression that gained a log entry meanwhile
  await undo();
  assert.equal(Object.keys(exprRows()).length, 1);

  // Fresh expr without sources/logs IS deleted on undo
  const undo2 = await M.keepPick('expr', 'es', { text: 'de rutinas', base: 'de rutinas', meaning: '爱按规律的' });
  assert.equal(Object.keys(exprRows()).length, 2);
  await undo2();
  assert.equal(Object.keys(exprRows()).length, 1);
  assert.equal(await M.hasPick('expr', 'es', { text: 'de rutinas', base: 'de rutinas', meaning: '爱按规律的' }), false);

  // Fresh expr that later gained a source is NOT deleted by old undo
  const undo3 = await M.keepPick('expr', 'es', { text: 'por si acaso', base: 'por si acaso', meaning: '以防万一' });
  await M.saveExpr({
    lang: 'es', base: 'por si acaso', text: 'por si acaso', meaning: '以防万一',
    source: { videoId: 'v1', srt: 'h1', line: 0, at: 0, len: 12, start: 1, end: 2, text: 'por si acaso' },
  });
  await undo3();
  assert.equal(Object.keys(exprRows()).length, 2);
});

await test('expr: restoring an out expression returns undo that restores out without losing schedule', async () => {
  const r = await M.saveExpr({ lang: 'es', base: 'es que', text: 'es que', meaning: '说明原因' });
  await M.setExprFlag(r.id, 'out', true, 12345);
  assert.equal(await M.hasPick('expr', 'es', phrase), false);
  const schedBefore = structuredClone(exprRows()[r.id].sched);
  const undo = await M.keepPick('expr', 'es', phrase);
  assert.equal(typeof undo, 'function');
  assert.equal(await M.hasPick('expr', 'es', phrase), true);
  assert.equal(exprRows()[r.id].out, undefined);
  await undo();
  assert.equal(exprRows()[r.id].out, 12345);
  assert.deepEqual(exprRows()[r.id].sched, schedBefore);
});

await test('word: independent expr-write-${lang} source, no fake media, inReview, dueQueue, dedup, orphan exclusion, lang match', async () => {
  const srcId = M.pickSourceId('es');
  assert.equal(srcId, 'expr-write-es');
  assert.equal(M.pickSourceLang(srcId), 'es');
  assert.equal(M.pickSourceLang('expr-write-xx'), undefined);

  assert.equal(await M.hasPick('word', 'es', word), false);
  const undo = await M.keepPick('word', 'es', word);
  assert.equal(typeof undo, 'function');
  assert.equal(await M.hasPick('word', 'es', word), true);
  assert.equal(await M.hasPick('word', 'es', { text: 'repentino', base: 'repentino', meaning: '别的释义' }), true);
  assert.equal(await M.hasPick('word', 'en', word), false);

  const id = M.wordCardId(srcId, -1, 'repentino');
  const card = await M.getCard(id);
  assert.ok(card);
  assert.equal(card.deck, 'word');
  assert.equal(card.videoId, 'expr-write-es');
  assert.equal(card.start, -1);
  assert.equal(card.end, -1);
  assert.equal(card.text, 'repentinos');
  assert.equal(card.word, 'repentino');
  assert.equal(card.definition, '突然的');
  assert.equal(card.example, '');
  assert.equal(card.videoPath, undefined);
  assert.equal(card.clip, undefined);
  assert.equal(M.inReview(card), true);
  assert.equal(M.isDue(card, Date.now() + 1000), true);
  assert.equal(M.dueQueue([card], 'all', Date.now() + 1000).length, 1);

  // Non-word or unknown lang with start=-1 stays out of review
  assert.equal(M.inReview({ ...card, deck: 'line' }), false);
  assert.equal(M.inReview({ ...card, videoId: 'expr-write-xx' }), false);

  // Deck language & savedWordMatch recognize expr-write-${lang}
  assert.equal(M.cardLangs([card], []).get(id), 'es');
  assert.equal(M.hasRealSourceWordCard([card], 'repentino', 'es'), true);
  assert.equal(M.hasRealSourceWordCard([card], 'repentino', 'en'), false);

  // findOrphanCards skips expr-write-* word cards, still catches real orphan video cards
  await M.addWord({ videoId: 'gone-video-1', videoName: 'Gone', text: 'Hola mundo', start: 1, end: 2 }, 'hola', '你好', '');
  const orphans = await M.orphanCards();
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].videoId, 'gone-video-1');

  // Duplicate save returns null and does not overwrite schedule or fields
  await M.recordOutcome(card, 3, Date.now() + 1000);
  const afterReview = await M.getCard(id);
  assert.ok(afterReview.fsrs.reps > 0);
  assert.equal(await M.keepPick('word', 'es', { text: 'repentino', base: 'Repentino', meaning: '覆盖释义' }), null);
  const stillSame = await M.getCard(id);
  assert.deepEqual(stillSame.fsrs, afterReview.fsrs);
  assert.equal(stillSame.definition, '突然的');
  assert.equal(stillSame.text, 'repentinos');

  // Old undo refuses to delete a card that was reviewed
  await undo();
  assert.ok(await M.getCard(id));
});

await test('word: atomic undo deletes untouched card, handles double undo, and refuses modified/recreated cards', async () => {
  const undo1 = await M.keepPick('word', 'es', word);
  const id = M.wordCardId(M.pickSourceId('es'), -1, 'repentino');
  assert.ok(cardRow(id));
  await undo1();
  assert.equal(await M.getCard(id), null);
  assert.equal(await M.hasPick('word', 'es', word), false);
  // Double undo is a safe no-op
  await undo1();
  assert.equal(await M.getCard(id), null);

  // Refuse undo if definition was updated meanwhile
  const undo2 = await M.keepPick('word', 'es', word);
  await M.addWord({ videoId: M.pickSourceId('es'), videoName: '写一句', text: 'repentinos', start: -1, end: -1 }, 'repentino', '改过的释义', '');
  await undo2();
  assert.ok(await M.getCard(id));
  assert.equal((await M.getCard(id)).definition, '改过的释义');

  // Refuse undo if card was mastered meanwhile
  await M.deleteCards([id]);
  const undo3 = await M.keepPick('word', 'es', word);
  await M.setMastered(id, true);
  await undo3();
  assert.ok(await M.getCard(id));

  // Refuse undo if card was deleted and re-created (new bornAt)
  await M.deleteCards([id]);
  const undo4 = await M.keepPick('word', 'es', word);
  await M.removeCard(id);
  const undo5 = await M.keepPick('word', 'es', word);
  assert.equal(typeof undo5, 'function');
  await undo4();
  assert.ok(await M.getCard(id));
  await undo5();
  assert.equal(await M.getCard(id), null);
});

await test('invalid language or empty gloss is rejected cleanly', async () => {
  await assert.rejects(() => M.keepPick('word', 'xx', word));
  await assert.rejects(() => M.keepPick('word', 'es', { text: 'hola', base: 'hola', meaning: '   ' }));
  await assert.rejects(() => M.keepPick('expr', 'es', { text: 'hola', base: 'hola', meaning: '' }));
  assert.equal(await M.hasPick('word', 'xx', word), false);
  assert.equal(await M.hasPick('expr', 'es', { text: 'hola', base: 'hola', meaning: '' }), false);
});

await test('restore lock blocks word save & undo', async () => {
  const undo = await M.keepPick('word', 'es', word);
  localStorage.setItem(M.PENDING_KEY, '1');
  try {
    await assert.rejects(() => undo());
    await assert.rejects(() => M.keepPick('word', 'es', { text: 'cambios', base: 'cambio', meaning: '变化' }));
  } finally {
    localStorage.removeItem(M.PENDING_KEY);
  }
  await undo();
  assert.equal(await M.hasPick('word', 'es', word), false);
});

await test('P0 two-device real merge: A creates & undoes word pick -> MUST NOT swallow B independently created & reviewed same word card', async () => {
  const devA = await makeDevice('a');
  const devB = await makeDevice('b');
  const id = M.wordCardId(M.pickSourceId('es'), -1, 'repentino');
  const now = Date.now();

  // Device B independently creates and reviews the same word card.
  let bCard, bSnap;
  await onDev(devB, async mod => {
    await mod.keepPick('word', 'es', word);
    const created = await mod.getCard(id);
    await mod.recordOutcome(created, 3, now + 100);
    bCard = await mod.getCard(id);
    assert.ok(bCard && bCard.fsrs.reps === 1);
    bSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/b', now: now + 200 })).snapshot;
  });

  // Device A creates the same word card and undoes it within the undo window.
  let aSnap;
  await onDev(devA, async mod => {
    const undo = await mod.keepPick('word', 'es', word);
    assert.equal(typeof undo, 'function');
    // While undoable, A must NOT publish the new card, its cardMeta, or its keptOrphans.
    const heldSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: now + 150 })).snapshot;
    assert.equal(heldSnap.cards.some(c => c.id === id), false, 'held card must not be published');
    assert.equal(id in heldSnap.cardMeta, false, 'held cardMeta must not be published');
    assert.equal((heldSnap.keptOrphans ?? []).includes(id), false, 'held card must not leak into snapshot keptOrphans');
    await undo();
    assert.equal(await mod.getCard(id), null);
    aSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: now + 250 })).snapshot;
  });

  // A's undo must produce NO new global tombstone.
  assert.equal(aSnap.tombstones.cards[id], undefined, 'undo of unpublished pick must not create a tombstone');

  // Merge both directions with real mergeSnapshots.
  const opts = { localPlatform: 'mac', localOwnDir: '/b', now: now + 300, initialized: true, lastSyncAt: now };
  const mergedOnB = M.mergeSnapshots(bSnap, [aSnap], opts);
  const mergedOnA = M.mergeSnapshots(aSnap, [bSnap], { ...opts, localOwnDir: '/a' });
  const cardOnB = mergedOnB.snapshot.cards.find(c => c.id === id);
  const cardOnA = mergedOnA.snapshot.cards.find(c => c.id === id);
  assert.ok(cardOnB, 'B card must survive merge after A undo');
  assert.deepEqual(cardOnB.fsrs, bCard.fsrs, 'B review progress must stay intact');
  assert.ok(cardOnA, 'A should receive B card when syncing after undo');
  assert.deepEqual(cardOnA.fsrs, bCard.fsrs);
});

await test('P0 existing tombstone preservation: undo restores prevTomb (blocks old resurrection, allows newer B card), release clears it', async () => {
  const devA = await makeDevice('tomb-a');
  const devD = await makeDevice('tomb-d');
  const devB = await makeDevice('tomb-b');
  const id = M.wordCardId(M.pickSourceId('es'), -1, 'repentino');
  const now = Date.now();
  const oldBorn = now - 60_000;
  const prevTomb = now - 30_000;

  // Seed peer D with an old pre-tombstone version of the card.
  let dSnap;
  await onDev(devD, async mod => {
    const oldCard = mod.newCard({
      id, deck: 'word', videoId: mod.pickSourceId('es'), videoName: '写一句',
      text: 'repentinos', word: 'repentino', definition: 'old', example: '', start: -1, end: -1,
    }, 'lookup', oldBorn);
    await seedRawCard(mod, oldCard, { bornAt: oldBorn, base: { ...oldCard.fsrs }, logs: [] });
    dSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/d', now })).snapshot;
  });

  // Device A previously deleted the card at prevTomb, then creates via keepPick (held), inspects snapshot, then undoes.
  let aHeldSnap, aUndoneSnap;
  await onDev(devA, async mod => {
    const db = await mod.openReviewDb();
    const tx = db.transaction(['meta'], 'readwrite');
    tx.objectStore('meta').put({ id: mod.META_SYNC_TOMBSTONES, videos: {}, cards: { [id]: prevTomb } });
    await mod.txFinished(tx);

    const undo = await mod.keepPick('word', 'es', word);
    aHeldSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: now + 50 })).snapshot;
    assert.equal(aHeldSnap.cards.some(c => c.id === id), false, 'held card omitted');
    assert.equal(aHeldSnap.tombstones.cards[id], prevTomb, 'prevTomb preserved during hold');
    await undo();
    assert.equal(await mod.getCard(id), null);
    aUndoneSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: now + 100 })).snapshot;
  });

  assert.equal(aUndoneSnap.tombstones.cards[id], prevTomb, 'undo keeps exact prevTomb without bumping');
  const opts = { localPlatform: 'mac', localOwnDir: '/a', now: now + 200, initialized: true, lastSyncAt: now };
  assert.equal(M.mergeSnapshots(aUndoneSnap, [dSnap], opts).snapshot.cards.some(c => c.id === id), false, 'old deleted card must NOT resurrect');

  // Newer card created by B after prevTomb survives A's undo.
  let bSnap;
  await onDev(devB, async mod => {
    const newCard = mod.newCard({
      id, deck: 'word', videoId: mod.pickSourceId('es'), videoName: '写一句',
      text: 'repentinos', word: 'repentino', definition: '突然的', example: '', start: -1, end: -1,
    }, 'lookup', now + 10);
    await seedRawCard(mod, newCard, { bornAt: now + 10, base: { ...newCard.fsrs }, logs: [] });
    bSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/b', now: now + 20 })).snapshot;
  });
  assert.equal(M.mergeSnapshots(aUndoneSnap, [bSnap], opts).snapshot.cards.some(c => c.id === id), true, 'newer B card survives');

  // Re-adding and releasing publishes the card cleanly over prevTomb.
  await onDev(devA, async mod => {
    const undo2 = await mod.keepPick('word', 'es', word);
    assert.equal(typeof mod.releasePick, 'function');
    await mod.releasePick(undo2);
    const pubSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: now + 300 })).snapshot;
    assert.equal(pubSnap.cards.some(c => c.id === id), true, 'released card is published');
    assert.equal(pubSnap.tombstones.cards[id], undefined, 'prevTomb cleared on release');
    await undo2(); // stale undo after release is a safe no-op
    assert.ok(await mod.getCard(id), 'stale undo after release must not delete card');
  });
});

await test('P0 sync overlap while held: incoming B card (reviewed or identical) clears hold so A undo refuses to delete it', async () => {
  const devA = await makeDevice('ov-a');
  const devB = await makeDevice('ov-b');
  const id = M.wordCardId(M.pickSourceId('es'), -1, 'repentino');
  const now = Date.now();

  let bSnap, bCard;
  await onDev(devB, async mod => {
    await mod.keepPick('word', 'es', word);
    bCard = await mod.getCard(id);
    await mod.recordOutcome(bCard, 3, now + 50);
    bCard = await mod.getCard(id);
    bSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/b', now: now + 60 })).snapshot;
  });

  await onDev(devA, async mod => {
    const undo = await mod.keepPick('word', 'es', word);
    const aSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: now + 80 })).snapshot;
    const res = mod.mergeSnapshots(aSnap, [bSnap], {
      localPlatform: 'mac', localOwnDir: '/a', now: now + 100, initialized: true, lastSyncAt: now,
    });
    await mod.applyMergeToLocal({ result: res, downloadedSubs: {}, platform: 'mac', localOwnDir: '/a' });
    // Now A clicks undo after sync brought in B's card!
    await undo();
    const after = await mod.getCard(id);
    assert.ok(after, 'undo must refuse to delete card merged from peer B');
    assert.deepEqual(after.fsrs, bCard.fsrs, 'B review progress must stay intact after undo attempt');
  });
});

await test('P0 sync overlap with identical untouched peer card clears hold so undo refuses to delete peer copy', async () => {
  const devA = await makeDevice('eq-a');
  const devB = await makeDevice('eq-b');
  const id = M.wordCardId(M.pickSourceId('es'), -1, 'repentino');
  const now = Date.now();

  let bSnap;
  await onDev(devB, async mod => {
    const undoB = await mod.keepPick('word', 'es', word);
    assert.equal(typeof mod.releasePick, 'function');
    await mod.releasePick(undoB);
    bSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/b', now: now + 20 })).snapshot;
  });

  await onDev(devA, async mod => {
    const undoA = await mod.keepPick('word', 'es', word);
    const aSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: now + 30 })).snapshot;
    const res = mod.mergeSnapshots(aSnap, [bSnap], {
      localPlatform: 'mac', localOwnDir: '/a', now: now + 40, initialized: true, lastSyncAt: now,
    });
    await mod.applyMergeToLocal({ result: res, downloadedSubs: {}, platform: 'mac', localOwnDir: '/a' });
    await undoA();
    assert.ok(await mod.getCard(id), 'undo must not delete untouched peer card merged during hold');
  });
});

await test('P0 undo TTL expiry & restore lock on releasePick & peer newer tombstone during hold', async () => {
  const devA = await makeDevice('ttl-a');
  const devB = await makeDevice('ttl-b');
  const id = M.wordCardId(M.pickSourceId('es'), -1, 'repentino');
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    await onDev(devA, async mod => {
      const undo = await mod.keepPick('word', 'es', word);
      assert.equal(typeof mod.releasePick, 'function');
      // Restore lock blocks releasePick too.
      globalThis.localStorage.setItem(mod.PENDING_KEY, '1');
      try {
        await assert.rejects(() => mod.releasePick(undo));
      } finally {
        globalThis.localStorage.removeItem(mod.PENDING_KEY);
      }
      // Advance past hold TTL (10 min): snapshot publishes it and undo refuses to delete or tombstone.
      clock += 11 * 60_000;
      const snap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: clock })).snapshot;
      assert.equal(snap.cards.some(c => c.id === id), true, 'expired hold publishes card');
      await undo();
      assert.ok(await mod.getCard(id), 'expired undo must not delete card');
      const snapAfter = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: clock + 10 })).snapshot;
      assert.equal(snapAfter.tombstones.cards[id], undefined, 'expired undo creates no tombstone');
    });

    // Peer newer tombstone deletes held card on apply; undo afterwards is a safe no-op.
    await onDev(devB, async mod => {
      const undo = await mod.keepPick('word', 'es', word);
      const localSnap = (await mod.buildLocalSnapshot({ platform: 'mac', ownDir: '/b', now: clock + 20 })).snapshot;
      const peerSnap = {
        ...localSnap, devId: 'peer-del',
        tombstones: { videos: {}, cards: { [id]: clock + 500 } },
      };
      const res = mod.mergeSnapshots(localSnap, [peerSnap], {
        localPlatform: 'mac', localOwnDir: '/b', now: clock + 600, initialized: true, lastSyncAt: clock,
      });
      await mod.applyMergeToLocal({ result: res, downloadedSubs: {}, platform: 'mac', localOwnDir: '/b' });
      assert.equal(await mod.getCard(id), null);
      await undo();
      assert.equal(await mod.getCard(id), null);
    });
  } finally {
    Date.now = realNow;
  }
});

await test('P0 keptOrphans for new, pre-existing, old-client and rollback compatibility', async () => {
  const srcId = M.pickSourceId('es');
  const idNew = M.wordCardId(srcId, -1, 'repentino');
  const idOld = M.wordCardId(srcId, -1, 'alarma');

  // 1. Pre-existing card saved before this fix (missing from linguaclip_kept_orphans)
  const oldCard = M.newCard({
    id: idOld, deck: 'word', videoId: srcId, videoName: '写一句',
    text: 'alarma', word: 'alarma', definition: '闹钟', example: '', start: -1, end: -1,
  }, 'lookup', Date.now() - 10_000);
  await seedRawCard(M, oldCard, { bornAt: oldCard.createdAt, base: { ...oldCard.fsrs }, logs: [] });
  assert.equal(keptList().includes(idOld), false);

  // Snapshot self-heals keptOrphans even before keepPick or orphanCards runs.
  const snap = (await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/a', now: Date.now() })).snapshot;
  assert.ok((snap.keptOrphans ?? []).includes(idOld), 'buildLocalSnapshot must include pre-existing expr-write card in keptOrphans');

  // mergeSnapshots self-heals keptOrphans even when the incoming peer snapshot omits keptOrphans.
  const peerNoKept = { ...snap, devId: 'old-peer', keptOrphans: undefined };
  const emptyLocal = { ...snap, devId: 'local-empty', cards: [], cardMeta: {}, keptOrphans: undefined };
  const merged = M.mergeSnapshots(emptyLocal, [peerNoKept], {
    localPlatform: 'mac', localOwnDir: '/empty', now: Date.now(), initialized: true, lastSyncAt: 0,
  });
  assert.ok(merged.keptOrphans.includes(idOld), 'mergeSnapshots must self-heal keptOrphans for expr-write card');
  assert.ok((merged.snapshot.keptOrphans ?? []).includes(idOld));

  // applyMergeToLocal persists keptOrphans into localStorage (protects old client / rollback).
  await M.applyMergeToLocal({ result: merged, downloadedSubs: {}, platform: 'mac', localOwnDir: '/a' });
  assert.ok(keptList().includes(idOld), 'applyMergeToLocal must persist keptOrphans to localStorage');

  // Reset keptOrphans and verify orphanCards() also self-heals for pre-existing cards.
  activeLs.map.delete('linguaclip_kept_orphans');
  assert.equal(keptList().includes(idOld), false);
  await M.orphanCards();
  assert.ok(keptList().includes(idOld), 'findOrphanCards must self-heal keptOrphans for pre-existing cards');

  // Reset again and verify duplicate keepPick() also self-heals keptOrphans.
  activeLs.map.delete('linguaclip_kept_orphans');
  assert.equal(await M.keepPick('word', 'es', { text: 'alarma', base: 'alarma', meaning: '闹钟' }), null);
  assert.ok(keptList().includes(idOld), 'duplicate keepPick must self-heal keptOrphans');

  // 2. New card via keepPick writes keptOrphans immediately; undo removes it only if it was newly added.
  const undoNew = await M.keepPick('word', 'es', word);
  assert.ok(keptList().includes(idNew), 'new keepPick card must write keptOrphans immediately');
  // Simulate old client (without pickSourceLang check) + real orphan card.
  await M.addWord({ videoId: 'gone-video-old', videoName: 'Gone', text: 'Hola', start: 1, end: 2 }, 'hola', '你好', '');
  const all = await M.getAllCards();
  const oldOrphans = oldClientOrphans(all, [], activeLs.map);
  assert.equal(oldOrphans.length, 1, 'old client must only flag real orphan video card');
  assert.equal(oldOrphans[0].videoId, 'gone-video-old');

  await undoNew();
  assert.equal(keptList().includes(idNew), false, 'undo removes keptOrphans entry it added');
  assert.ok(keptList().includes(idOld), 'undo must keep pre-existing keptOrphans entries');
});

await test('P0 releasePick keeps card & keptOrphans, notifySyncDirty fires on release and not on held create/undo', async () => {
  const id = M.wordCardId(M.pickSourceId('es'), -1, 'repentino');
  const syncState = () => JSON.parse(activeLs.map.get('linguaclip_sync_state') || '{}');
  const undo = await M.keepPick('word', 'es', word);
  assert.equal(!!syncState().dirty, false, 'held create must not mark sync dirty');
  await undo();
  assert.equal(!!syncState().dirty, false, 'undo of unpublished pick must not mark sync dirty');

  const undo2 = await M.keepPick('word', 'es', word);
  assert.equal(typeof M.releasePick, 'function');
  await M.releasePick(undo2);
  assert.equal(syncState().dirty, true, 'releasePick marks sync dirty so card publishes');
  assert.ok(await M.getCard(id));
  assert.ok(keptList().includes(id));
  // Double release is a safe no-op.
  await M.releasePick(undo2);
});

if (failed.length) {
  console.error(`\nexpr-write-picks: ${failed.length} FAILED: ${failed.join(' | ')}`);
  process.exit(1);
}
console.log(`\nexpr-write-picks: ${n} passed`);
