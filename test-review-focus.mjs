/**
 * 听辨片段复习 3a 数据层（docs/relisten.md「听辨片段复习（第三期）」）：utils/reviewFocus.ts 写入口 + 各老路径对 focus / stopped 的守护。
 *   - 加片段 + 建卡 / 加原因同一事务、保留 clip、本机上限 5、at 校验、同一范围不重复、去片段留卡、撤销换新 id；
 *   - 停止 / 恢复不写 FSRS；停止卡不进到期队列、不算记住了；旧队列迟到打分 / 「听懂了」不写；普通收藏 / 错句不恢复；
 *   - 「移出复习」删还是停（含「听懂了但 reps=0」、同步信息里有复习记录、有片段）；撤销删卡连元数据一起还；
 *   - unsaveLine / undoAddLine / 手机取消难点：有学习痕迹的卡不删（修前红）；恢复挂起拒写；读取逐项校验。
 * 内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。Run with: node test-review-focus.mjs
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

const out = join(tmpdir(), `review-focus-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/reviewFocus';",
      "export { relocateCardFocus, readFocus as readFocusPure, focusItemProblem } from './utils/reviewFocusPure';",
      "export { addLine, undoAddLine, unsaveLine, getCard, getAllCards, setClip, setMastered, recordOutcome, restoreCard, removeCard, lineCardId, readAll, lineCardsFor, dueQueue, deckCounts, isRemembered, inReview, hasLearningTrace } from './utils/review';",
      "export { reviewBtnState, addToReview } from './utils/markReviewToggle';",
      "export { canRemoveUnmarkedCard, isMissedLineCard } from './mobile/listenMissed';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const M = await import(out);

const DB = 'linguaclip_review';
const meta = id => fake.row(DB, 'meta', 'sync_cards')?.map?.[id];
const tombOf = id => fake.row(DB, 'meta', 'sync_tombstones')?.cards?.[id];
const raw = id => fake.row(DB, 'cards', id);
const TEXT = 'I gotta go, no, no, see you tomorrow.';
const ref = (start = 10, videoId = 'v1') => ({ videoId, videoName: 'a.mp4', videoPath: '/v/a.mp4', text: TEXT, start, end: start + 3 });
const span = (a, b, extra = {}) => ({ at: [a, b], from: 10.2, to: 10.9, kind: 'exact', ...extra });
const ID = M.lineCardId('v1', 10);
// review.ts keeps its connection open: empty every store instead of swapping the fake (the 'migrated' mark is put back).
const fresh = () => {
  for (const stores of fake.data.values()) for (const st of stores.values()) st.clear();
  if (fake.data.has(DB)) fake.setRow(DB, 'meta', { id: 'migrated' });
  ls.clear();
};

let failed = 0;
const test = async (name, fn) => {
  fresh();
  try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.error(`FAIL - ${name}\n`, e); }
};

await test('加入听辨复习：没卡就建（saved 原因）+ 片段 + sync_cards，同一事务', async () => {
  const r = await M.addFocusLine(ref(), span(2, 9));
  assert.equal(r.verdict, 'added'); assert.equal(r.created, true);
  const c = raw(ID);
  assert.deepEqual(c.reasons, ['saved']); assert.equal(c.saved, true);
  assert.equal(c.focus.length, 1);
  assert.equal(c.focus[0].text, 'gotta g'); assert.deepEqual(c.focus[0].at, [2, 9]);
  assert.ok(c.focus[0].id && c.focus[0].updatedBy !== undefined);
  assert.ok(meta(ID)?.bornAt > 0, 'meta written in the same transaction');
  assert.ok(meta(ID).savedAt > 0);
});

await test('加到已有卡：{...old} 保留 clip、复习历史不动', async () => {
  await M.addLine(ref(), 'wrong');
  const clip = { kind: 'audio', file: 'c1.m4a', from: 9 };
  await M.setClip([ID], clip);
  await M.recordOutcome(await M.getCard(ID), 3);
  const before = raw(ID);
  const r = await M.addFocusLine(ref(), span(12, 14));
  assert.equal(r.verdict, 'added'); assert.equal(r.created, false);
  const c = raw(ID);
  assert.deepEqual(c.clip, clip);
  assert.deepEqual(c.fsrs, before.fsrs);
  assert.deepEqual(c.reasons, ['wrong', 'saved']);
  assert.equal(meta(ID).logs.length, 1, 'review log kept');
});

await test('at 校验：越界 / 空 / 非整数 → bad，什么都不写；同一范围 → exists；本机上限 5 → full', async () => {
  assert.equal((await M.addFocusLine(ref(), span(30, 99))).verdict, 'bad');
  assert.equal((await M.addFocusLine(ref(), span(3, 3))).verdict, 'bad');
  assert.equal((await M.addFocusLine(ref(), span(1.5, 4))).verdict, 'bad');
  assert.equal((await M.addFocusLine(ref(), span(2, 4, { from: 5, to: 4 }))).verdict, 'bad');
  assert.equal(raw(ID), undefined, 'a refused add does not create the card');
  for (let i = 0; i < 5; i++) assert.equal((await M.addFocusLine(ref(), span(i * 2, i * 2 + 2))).verdict, 'added');
  assert.equal((await M.addFocusLine(ref(), span(0, 2))).verdict, 'exists');
  assert.equal((await M.addFocusLine(ref(), span(20, 22))).verdict, 'full');
  assert.equal(raw(ID).focus.length, 5);
});

await test('去片段：focusDel 记删除时刻；去掉最后一个留卡、删 focus 键；撤销换新 id 加回', async () => {
  const a = await M.addFocusLine(ref(), span(2, 9));
  const gone = await M.removeFocus(ID, a.focus.id);
  assert.equal(gone.focus.id, a.focus.id);
  const c = raw(ID);
  assert.ok(c, 'card kept'); assert.equal('focus' in c, false, 'no empty []');
  assert.ok(meta(ID).focusDel[a.focus.id] > 0);
  assert.equal(await M.removeFocus(ID, a.focus.id), null, 'second remove: nothing');
  const back = await M.undoRemoveFocus(ID, gone);
  assert.notEqual(back.id, gone.focus.id, 'ids are never reused');
  assert.deepEqual(raw(ID).focus.map(f => f.at), [[2, 9]]);
});

await test('停止 / 恢复：不写 FSRS；停止卡不进到期队列、不算记住了、不进自选重练', async () => {
  await M.addLine(ref(), 'wrong');
  const before = raw(ID);
  assert.equal(await M.stopReview(ID), 'stopped');
  const c = raw(ID);
  assert.ok(c.stopped > 0); assert.equal(meta(ID).stopAt, c.stopped);
  assert.deepEqual(c.fsrs, before.fsrs);
  assert.equal(M.inReview(c), false);
  assert.equal(M.dueQueue([c], 'all', Date.now() + 1e9, 15, {}).length, 0);
  assert.equal(M.isRemembered({ ...c, fsrs: { ...c.fsrs, stability: 99 } }), false);
  assert.equal(M.deckCounts([c], Date.now() + 1e9).line.due, 0);
  assert.equal((await M.lineCardsFor('v1', [{ startTime: 10 }])).length, 0);
  assert.equal(await M.stopReview(ID), 'noop');
  assert.equal(await M.resumeReview(ID), 'resumed');
  const r = raw(ID);
  assert.equal('stopped' in r, false); assert.ok(meta(ID).stopAt < 0); assert.ok(Math.abs(meta(ID).stopAt) > c.stopped);
  assert.deepEqual(r.fsrs, before.fsrs);
  assert.equal(await M.resumeReview(ID), 'noop');
});

await test('旧队列迟到打分 / 「听懂了」：卡已停止 → 不写排期、不记 revlog、不标 mastered', async () => {
  await M.addLine(ref(), 'wrong');
  const snapshot = await M.getCard(ID); // the round's stale copy
  await M.stopReview(ID);
  const before = raw(ID), logs = meta(ID).logs?.length ?? 0;
  await M.recordOutcome(snapshot, 3);
  await M.setMastered(ID, true);
  assert.deepEqual(raw(ID).fsrs, before.fsrs);
  assert.equal(raw(ID).mastered, undefined);
  assert.equal(meta(ID).logs?.length ?? 0, logs);
});

await test('普通收藏 / 看剧标记 / 听写错句 / 难点都不恢复；「加入听辨复习」恢复', async () => {
  await M.addLine(ref(), 'wrong');
  await M.stopReview(ID);
  for (const why of ['saved', 'wrong', 'missed', 'breakdown']) await M.addLine(ref(), why);
  assert.ok(raw(ID).stopped > 0, 'addLine never clears stopped');
  assert.equal(M.reviewBtnState(raw(ID)), 'none', 'a stopped card shows as not in review');
  await M.addFocusLine(ref(), span(2, 9));
  assert.equal(raw(ID).stopped, undefined);
  assert.ok(meta(ID).stopAt < 0);
});

await test('回听「加入复习」遇到停止卡：恢复', async () => {
  await M.addLine(ref(), 'wrong');
  await M.stopReview(ID);
  const deps = { getCard: M.getCard, addLineToReview: M.addLineToReview };
  const r = await M.addToReview(deps, ID, ref());
  assert.equal(r.kind, 'added');
  assert.equal(raw(ID).stopped, undefined);
});

await test('「移出复习」：确定没复习过才删（可撤销、连元数据还），其余一律停止', async () => {
  await M.addLine(ref(), 'saved');
  const r1 = await M.takeOutOfReview(ID);
  assert.equal(r1.kind, 'removed'); assert.equal(raw(ID), undefined); assert.ok(tombOf(ID) > 0);
  assert.ok(r1.removed.meta?.savedAt > 0, 'Removed carries its meta');
  await M.restoreCard(r1.removed);
  assert.ok(raw(ID)); assert.equal(tombOf(ID), undefined);
  assert.equal(meta(ID).savedAt, r1.removed.meta.savedAt, 'undo hands the meta back, not a re-birth');

  // 听懂了但 reps=0 → 停止
  await M.setMastered(ID, true);
  assert.equal((await M.takeOutOfReview(ID)).kind, 'stopped');
  assert.ok(raw(ID).stopped > 0 && raw(ID).mastered > 0);
});

await test('「移出复习」：复习过 / 有片段 / 同步信息里有复习记录（证据冲突）→ 停止', async () => {
  await M.addLine(ref(), 'wrong');
  await M.recordOutcome(await M.getCard(ID), 3);
  assert.equal((await M.takeOutOfReview(ID)).kind, 'stopped');
  assert.ok(raw(ID).stopped > 0);

  await M.addFocusLine(ref(20), span(2, 9));
  assert.equal((await M.takeOutOfReview(M.lineCardId('v1', 20))).kind, 'stopped');

  const id3 = M.lineCardId('v1', 30);
  await M.addLine(ref(30), 'saved');
  const m = fake.row(DB, 'meta', 'sync_cards');
  m.map[id3].logs = [['abcd1234', 3, Date.now()]]; // card still says reps 0: evidence conflicts
  fake.setRow(DB, 'meta', m);
  assert.equal((await M.takeOutOfReview(id3)).kind, 'stopped');
  assert.equal((await M.takeOutOfReview('nope')).kind, 'gone');
});

await test('撤销删卡：片段 / 停止状态重新盖章，盖在删除时刻之后（同步不把它当上一世）', async () => {
  await M.addFocusLine(ref(), span(2, 9));
  assert.equal(await M.stopReview(ID), 'stopped');
  const stoppedAt = meta(ID).stopAt;
  const removed = await M.removeCard(ID);
  const tomb = tombOf(ID);
  assert.ok(removed.meta?.stopAt === stoppedAt, 'removeCard hands back meta (with its stop)');
  await M.restoreCard(removed);
  const c = raw(ID);
  assert.ok(c.focus[0].createdAt > tomb);
  assert.equal(c.focus[0].id, removed.card.focus[0].id);
  assert.ok(meta(ID).stopAt > tomb, 'stop restamped past the delete'); assert.equal(c.stopped, meta(ID).stopAt);
});

await test('unsaveLine：只有收藏原因但复习过 / 有片段 → 不删，只去收藏（修前红）；新卡照旧删', async () => {
  await M.addLine(ref(), 'saved');
  await M.recordOutcome(await M.getCard(ID), 3);
  await M.unsaveLine('v1', 10);
  const c = raw(ID);
  assert.ok(c, 'reviewed card kept');
  assert.equal(c.saved, false); assert.deepEqual(c.reasons, []);
  assert.ok(meta(ID).savedAt < 0); assert.equal(meta(ID).logs.length, 1);

  await M.addFocusLine(ref(20), span(2, 9));
  await M.unsaveLine('v1', 20);
  assert.ok(raw(M.lineCardId('v1', 20)), 'card with focus kept');

  await M.addLine(ref(30), 'saved');
  await M.unsaveLine('v1', 30);
  assert.equal(raw(M.lineCardId('v1', 30)), undefined, 'a bookmark-only new card still goes');
});

await test('undoAddLine：刚建的卡后来加了片段 → 不删，只去本次原因', async () => {
  const res = await M.addLine(ref(), 'wrong');
  const createdAt = raw(ID).createdAt;
  const s = fake.row(DB, 'cards', ID);
  fake.setRow(DB, 'cards', { ...s, focus: [{ id: 'fx', at: [2, 9], text: 'gotta g', from: 1, to: 2, kind: 'exact', createdAt, updatedAt: createdAt, updatedBy: 'd' }] });
  assert.equal(await M.undoAddLine(res, 'wrong'), 'updated');
  assert.ok(raw(ID)); assert.deepEqual(raw(ID).reasons, []);
});

await test('手机取消难点：有片段 / 停止的卡不删；停止卡不当难点回显', () => {
  const base = { deck: 'line', saved: false, reasons: ['missed'], fsrs: { state: 0, reps: 0 }, text: TEXT, start: 1 };
  assert.equal(M.canRemoveUnmarkedCard(base), true);
  assert.equal(M.canRemoveUnmarkedCard({ ...base, focus: [{ id: 'x' }] }), false);
  assert.equal(M.canRemoveUnmarkedCard({ ...base, stopped: 5 }), false);
  assert.equal(M.isMissedLineCard({ ...base, stopped: 5 }), false);
});

await test('恢复挂起：所有写入拒绝（返回 null），库不动', async () => {
  await M.addLine(ref(), 'wrong');
  const before = raw(ID);
  ls.set('linguaclip_restore_pending', '{"staged":"x","use":"staged"}');
  assert.equal(await M.addFocusLine(ref(), span(2, 9)), null);
  assert.equal(await M.stopReview(ID), null);
  assert.equal(await M.takeOutOfReview(ID), null);
  assert.deepEqual(raw(ID), before);
});

await test('读取逐项校验：骨架坏 / id 重复的不显示、原样保留不覆写；位置对不上当 lost', async () => {
  await M.addFocusLine(ref(), span(2, 9));
  const c = raw(ID);
  const good = c.focus[0];
  const bad = { id: 'b1', at: [1], text: '', from: 'x' };
  const dupA = { ...good, id: 'dup' }, dupB = { ...good, id: 'dup', at: [3, 5], text: 'otta'.slice(0, 2) };
  const moved = { ...good, id: 'mv', at: [0, 7] }; // text 'gotta g' no longer at [0,7], but unique in the text: re-found
  const gone = { ...good, id: 'gn', at: [0, 3], text: 'wanna' }; // nowhere in the text: lost
  fake.setRow(DB, 'cards', { ...c, focus: [good, bad, dupA, dupB, moved, gone] });
  const seen = M.readFocus(raw(ID));
  assert.deepEqual(seen.map(f => f.id), [good.id, 'mv', 'gn']);
  assert.equal(seen[1].lost, undefined); assert.deepEqual(seen[1].at, [2, 9], 're-found by its text when read');
  assert.equal(seen[2].lost, true);
  assert.equal(raw(ID).focus[4].lost, undefined, 'reading never writes');
  await M.addFocusLine(ref(), span(12, 14));
  const after = raw(ID).focus;
  assert.deepEqual(after[1], bad, 'a bad item stays as it was');
  assert.equal(after.length, 7);
});

await test('重定位：位置还对 → 只平移；对不上且唯一 → 改 at；多次出现 → lost 留原时间；lost 不动', () => {
  const f = { id: 'a', at: [2, 7], text: 'gotta', from: 10, to: 11, kind: 'exact', createdAt: 1, updatedAt: 1, updatedBy: 'd' };
  const card = { text: TEXT, focus: [f] };
  assert.equal(M.relocateCardFocus(card), card, 'unchanged = same object');
  const shifted = M.relocateCardFocus(card, { delta: 2 });
  assert.deepEqual([shifted.focus[0].from, shifted.focus[0].to, shifted.focus[0].at], [12, 13, [2, 7]]);
  const re = M.relocateCardFocus({ text: 'Well, I gotta go.', focus: [f] }, { delta: -1, now: 50, by: 'me' });
  assert.deepEqual(re.focus[0].at, [8, 13]); assert.equal(re.focus[0].from, 9); assert.equal(re.focus[0].updatedAt, 50);
  const no = { ...f, at: [12, 14], text: 'no' };
  const twice = M.relocateCardFocus({ text: 'no way, no', focus: [no] });
  assert.equal(twice.focus[0].lost, true); assert.equal(twice.focus[0].from, 10);
  const none = M.relocateCardFocus({ text: 'Bye.', focus: [f] });
  assert.equal(none.focus[0].lost, true);
  assert.equal(M.relocateCardFocus({ text: 'gotta', focus: [none.focus[0]] }, { delta: 3 }).focus[0].from, 10, 'lost stays put');
});

if (failed) { console.error(`test-review-focus: ${failed} failed`); process.exit(1); }
console.log('test-review-focus: all passed');
