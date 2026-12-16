/**
 * 听辨片段复习 3a 返修回归（docs/relisten.md「听辨片段复习（第三期）」）：真模块 + 内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。
 *   1 时钟回拨 / 删了马上建：本世的片段、撤销、停止、恢复都盖在 resetAt 之后，和自己合并不丢；
 *   6 「确定从没复习过」只认一个判定（卡 + 同一事务的 sync_cards）：取消收藏 / 撤销加入 / 回听移出 / 手机取消难点 / 移出复习都不误删；
 *   7 回听「加入复习」单事务（恢复挂起不半写）、撤销连停止一起还、停止且听懂了的点了恢复并去掉听懂了；restoreCard 受恢复锁；
 *   8 库里卡原文和查词卡不一样：按选中的文字核对 / 唯一重找，找不到 = bad，什么都不写；
 *   9 writeFocusTimes 遇到坏项不回滚整张卡；10 手机卡片库计数与列表一起排除停止卡；11 原子性（meta 写失败卡也回滚）、撤销删卡的停止状态重新盖章。
 * Run with: node test-focus-fixes.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k),
  key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; },
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
const fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const out = join(tmpdir(), `focus-fixes-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/reviewFocus';",
      "export { addLine, undoAddLine, unsaveLine, getCard, restoreCard, removeCard, lineCardId, setMastered, recordOutcome } from './utils/review';",
      "export { removeIfNeverReviewed } from './utils/reviewSafeDelete';",
      "export { addToReview } from './utils/markReviewToggle';",
      "export { removeMissedFromReview, planSummaryRemoveCard } from './mobile/listenMissed';",
      "export { buildLangPills, filterLibraryCards, listableCards } from './mobile/review/cardFilter';",
      "export { mergeCard } from './utils/syncCardMerge';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  alias: { '@pro': './utils/proStub.ts' },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const M = await import(out);

const DB = 'linguaclip_review';
const meta = id => fake.row(DB, 'meta', 'sync_cards')?.map?.[id];
const setMeta = (id, patch) => { const r = fake.row(DB, 'meta', 'sync_cards'); r.map[id] = { ...r.map[id], ...patch }; fake.setRow(DB, 'meta', r); };
const tombOf = id => fake.row(DB, 'meta', 'sync_tombstones')?.cards?.[id];
const raw = id => fake.row(DB, 'cards', id);
const TEXT = 'I gotta go, see you tomorrow.';
const ref = (start = 10, text = TEXT) => ({ videoId: 'v1', videoName: 'a.mp4', videoPath: '/v/a.mp4', text, start, end: start + 3 });
const span = (a, b) => ({ at: [a, b], from: 10.2, to: 10.9, kind: 'exact' });
const ID = M.lineCardId('v1', 10);
const realNow = Date.now;
let clock = null;
Date.now = () => (clock ?? realNow());
const fresh = () => {
  for (const stores of fake.data.values()) for (const st of stores.values()) st.clear();
  if (fake.data.has(DB)) fake.setRow(DB, 'meta', { id: 'migrated' });
  ls.clear(); clock = null; fake.hooks.beforePut = null;
};

let failed = 0;
const test = async (name, fn) => {
  fresh();
  try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.error(`FAIL - ${name}\n`, e); }
};
const selfMerge = id => M.mergeCard(raw(id), meta(id), 'dev-a', raw(id), meta(id), 'dev-a');

await test('1 时钟回拨：100000 建、200000 删、回拨到 150000 重建加片段再停止 → 盖在 resetAt 之后，和自己合并不丢', async () => {
  clock = 100000; await M.addLine(ref(), 'saved');
  clock = 200000; await M.removeCard(ID);
  assert.equal(tombOf(ID), 200000);
  clock = 150000;
  assert.equal((await M.addFocusLine(ref(), span(2, 7))).verdict, 'added');
  assert.equal(await M.stopReview(ID), 'stopped');
  assert.equal(meta(ID).resetAt, 200000);
  assert.ok(raw(ID).focus[0].createdAt > 200000, `focus createdAt ${raw(ID).focus[0].createdAt}`);
  assert.ok(raw(ID).stopped > 200000 && meta(ID).stopAt > 200000);
  const m = selfMerge(ID);
  assert.equal(m.card.focus?.length, 1, 'merging with itself keeps the span');
  assert.ok(m.card.stopped > 0, 'and the stop');
  // 撤销去片段、恢复：同样盖在边界之后
  const gone = await M.removeFocus(ID, raw(ID).focus[0].id);
  clock = 150001;
  const back = await M.undoRemoveFocus(ID, gone);
  assert.ok(back.createdAt > 200000);
  assert.equal(await M.resumeReview(ID), 'resumed');
  assert.ok(meta(ID).stopAt < -200000);
  const m2 = selfMerge(ID);
  assert.equal(m2.card.focus?.length, 1); assert.equal(m2.card.stopped, undefined); assert.ok(m2.meta.stopAt < 0);
});

await test('6 同步信息里有复习记录（卡还是新卡 reps 0）：取消收藏 / 撤销加入 / 回听移出都不删卡', async () => {
  const res = await M.addLine(ref(), 'saved');
  setMeta(ID, { logs: [['abcd1234', 3, 5000]] });
  await M.unsaveLine('v1', 10);
  assert.ok(raw(ID), 'unsaveLine keeps it'); assert.equal(raw(ID).saved, false);
  assert.equal(meta(ID).logs.length, 1, 'log kept');
  await M.addLine(ref(), 'saved');
  assert.equal(await M.undoAddLine({ ...res, createdAt: raw(ID).createdAt }, 'saved'), 'updated');
  assert.ok(raw(ID), 'undoAddLine keeps it');
  const r = await M.removeIfNeverReviewed(ID);
  assert.equal(r.kind, 'kept'); assert.ok(raw(ID));
});

await test('6 手机取消难点：同步信息里有复习记录 → 只去难点不删卡（事务里读 meta）', async () => {
  await M.addLine(ref(), 'missed');
  setMeta(ID, { logs: [['abcd1234', 3, 5000]] });
  assert.equal(M.planSummaryRemoveCard(raw(ID), meta(ID)), 'strip');
  await M.removeMissedFromReview({ id: 'v1', videoFileName: 'a.mp4' }, { startTime: 10 });
  assert.ok(raw(ID), 'card kept'); assert.deepEqual(raw(ID).reasons, []);
  assert.equal(meta(ID).logs.length, 1);
});

await test('6 移出复习：State.New + reps 0 + last_review 有值 → 停止，不删', async () => {
  await M.addLine(ref(), 'saved');
  const c = raw(ID);
  fake.setRow(DB, 'cards', { ...c, fsrs: { ...c.fsrs, last_review: 1234 } });
  assert.equal((await M.takeOutOfReview(ID)).kind, 'stopped');
  assert.ok(raw(ID));
  // 缺 reps → 同样算有痕迹
  const id2 = M.lineCardId('v1', 20);
  await M.addLine(ref(20), 'saved');
  const c2 = raw(id2); const { reps: _r, ...f2 } = c2.fsrs;
  fake.setRow(DB, 'cards', { ...c2, fsrs: f2 });
  assert.equal((await M.takeOutOfReview(id2)).kind, 'stopped');
});

const deps = () => ({ getCard: M.getCard, addLineToReview: M.addLineToReview });

await test('7 回听「加入复习」遇到停止卡：恢复；撤销连停止状态一起还', async () => {
  await M.addLine(ref(), 'wrong');
  await M.stopReview(ID);
  const stoppedAt = raw(ID).stopped;
  const r = await M.addToReview(deps(), ID, ref());
  assert.equal(r.kind, 'added'); assert.equal(r.undoable, true);
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).saved, true);
  assert.equal(r.res.prevStopped, stoppedAt);
  assert.equal(await M.undoAddLineToReview(r.res), 'updated');
  assert.ok(raw(ID).stopped > stoppedAt, 'stopped again'); assert.equal(meta(ID).stopAt, raw(ID).stopped);
  assert.equal(raw(ID).saved, false); assert.deepEqual(raw(ID).reasons, ['wrong']);
});

await test('7 停止且听懂了：点「加入复习」= 恢复复习并去掉听懂了；撤销两样都还', async () => {
  await M.addLine(ref(), 'wrong');
  await M.setMastered(ID, true);
  await M.stopReview(ID);
  const mastered = raw(ID).mastered;
  const r = await M.addToReview(deps(), ID, ref());
  assert.equal(r.kind, 'added');
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).mastered, undefined);
  assert.equal(await M.undoAddLineToReview(r.res), 'updated');
  assert.ok(raw(ID).stopped > 0); assert.ok(raw(ID).mastered >= mastered);
  // 只听懂了、没停止：不动它
  await M.resumeReview(ID);
  assert.deepEqual(await M.addToReview(deps(), ID, ref()), { kind: 'mastered' });
});

await test('7 恢复挂起：加入复习一点不写（不会半写）；restoreCard 也拒写', async () => {
  await M.addLine(ref(), 'wrong');
  await M.stopReview(ID);
  const before = raw(ID), metaBefore = meta(ID);
  const removed = await M.removeCard(M.lineCardId('v1', 99)) ?? null;
  assert.equal(removed, null);
  await M.addLine(ref(30), 'saved');
  const gone = await M.removeCard(M.lineCardId('v1', 30));
  ls.set('linguaclip_restore_pending', '{"staged":"x","use":"staged"}');
  assert.deepEqual(await M.addToReview(deps(), ID, ref()), { kind: 'refused' });
  assert.deepEqual(raw(ID), before); assert.deepEqual(meta(ID), metaBefore);
  await M.restoreCard(gone);
  assert.equal(raw(M.lineCardId('v1', 30)), undefined, 'restoreCard waits for the restore');
});

await test('8 库里卡原文「I wanna go」、查词卡「I gotta go」选 gotta → bad，收藏 / 停止都不动', async () => {
  await M.addLine(ref(10, 'I wanna go, see you tomorrow.'), 'wrong');
  await M.stopReview(ID);
  const before = raw(ID);
  const r = await M.addFocusLine(ref(), span(2, 7));
  assert.equal(r.verdict, 'bad');
  assert.deepEqual(raw(ID), before);
});

await test('8 卡原文与查词卡不同但选中的字唯一出现 → 按卡原文的位置记', async () => {
  await M.addLine(ref(10, 'Well, I gotta go now.'), 'wrong');
  const r = await M.addFocusLine(ref(), span(2, 7));
  assert.equal(r.verdict, 'added');
  assert.deepEqual(raw(ID).focus[0].at, [8, 13]); assert.equal(raw(ID).focus[0].text, 'gotta');
});

await test('9 writeFocusTimes：focus 里有坏项（null）→ 好项照写，坏项原样留', async () => {
  const a = await M.addFocusLine(ref(), span(2, 7));
  const c = raw(ID);
  fake.setRow(DB, 'cards', { ...c, focus: [null, ...c.focus] });
  const n = await M.writeFocusTimes(ID, TEXT, { [a.focus.id]: { from: 10.5, to: 11, kind: 'exact' } });
  assert.equal(n, 1);
  assert.equal(raw(ID).focus[0], null); assert.equal(raw(ID).focus[1].from, 10.5);
});

await test('10 手机卡片库：语言计数 / 列表都排除停止卡', () => {
  const card = (id, over = {}) => ({ id, deck: 'line', videoId: 'v1', text: 'x', start: 1, end: 2, reasons: [], saved: false, fsrs: { due: 1, state: 0, reps: 0 }, createdAt: 1, ...over });
  const cards = [card('a'), card('b', { stopped: 5 })];
  const langs = new Map([['a', 'en'], ['b', 'en']]);
  const pills = M.buildLangPills(cards, langs, 'line');
  assert.deepEqual(pills.map(p => [p.lang, p.count]), [['all', 1], ['en', 1]]);
  assert.deepEqual(M.filterLibraryCards(cards, { deck: 'line', lang: 'all', langs, query: '' }).map(c => c.id), ['a']);
  assert.deepEqual(M.listableCards(cards).map(c => c.id), ['a']);
});

await test('11 原子性：sync_cards 写失败 → 卡也回滚（加入听辨复习 / 停止）', async () => {
  await M.addLine(ref(), 'wrong');
  const before = raw(ID), metaBefore = meta(ID);
  fake.hooks.beforePut = (store, val) => { if (store === 'meta' && val?.id === 'sync_cards') throw new Error('disk full'); };
  const err = console.error; console.error = () => {}; // the failures are logged on purpose
  try {
    assert.equal(await M.addFocusLine(ref(), span(2, 7)), null);
    assert.equal(await M.stopReview(ID), null);
    assert.equal(await M.addLineToReview(ref(20)), null);
  } finally { console.error = err; fake.hooks.beforePut = null; }
  assert.deepEqual(raw(ID), before); assert.deepEqual(meta(ID), metaBefore);
  assert.equal(raw(M.lineCardId('v1', 20)), undefined);
});

await test('11 撤销删卡：停止状态重新盖章（stopAt 推到墓碑之后，卡上 stopped 跟着）', async () => {
  await M.addLine(ref(), 'wrong');
  await M.recordOutcome(await M.getCard(ID), 3);
  await M.stopReview(ID);
  const oldStop = raw(ID).stopped;
  const removed = await M.removeCard(ID);
  const tomb = tombOf(ID);
  await M.restoreCard(removed);
  assert.ok(meta(ID).stopAt > tomb && meta(ID).stopAt >= oldStop);
  assert.equal(raw(ID).stopped, meta(ID).stopAt);
});

Date.now = realNow;
if (failed) { console.error(`test-focus-fixes: ${failed} failed`); process.exit(1); }
console.log('test-focus-fixes: all passed');
