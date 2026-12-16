/**
 * 听辨片段复习 3b 返修：「恢复 / 停止」的撤销（docs/relisten.md「听辨片段复习（第三期）」不变量 3）。utils/reviewFocus.ts：
 *   - 卡片库「恢复」（resumeFromLibrary）= 同一事务去掉停止与听懂了，FSRS 不动；撤销（undoResume）一次还回两者；
 *   - 查词卡「恢复并加入听辨复习」（resumeFocusLine）核对选区确是已记片段；它和加片段顺带解除的停止 / 听懂了，撤销都一次还回；
 *   - 移出复习的撤销（undoStop）只去掉那次停止，移出前的听懂了原样留着；
 *   - 撤销核对身份与状态：删了又同 id 新建、别处又停止 / 恢复 / 标听懂了 → 什么都不写；
 *   - 连点移出：第二次没有凭据（不顶掉第一次的撤销）。
 * 内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。Run with: node test-focus-undo.mjs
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

const out = join(tmpdir(), `focus-undo-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/reviewFocus';",
      "export { addLine, getCard, removeCard, lineCardId, setMastered, recordOutcome, inReview } from './utils/review';",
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
const raw = id => fake.row(DB, 'cards', id);
const TEXT = 'I gotta go, see you tomorrow.';
const ref = (start = 10, text = TEXT) => ({ videoId: 'v1', videoName: 'a.mp4', videoPath: '/v/a.mp4', text, start, end: start + 3 });
const span = (a, b) => ({ at: [a, b], from: 10.2, to: 10.9, kind: 'exact' });
const ID = M.lineCardId('v1', 10);
const realNow = Date.now;
let clock = null;
Date.now = () => (clock ?? realNow());
const tick = () => { clock = (clock ?? realNow()) + 5; };
const fresh = () => {
  for (const stores of fake.data.values()) for (const st of stores.values()) st.clear();
  if (fake.data.has(DB)) fake.setRow(DB, 'meta', { id: 'migrated' });
  ls.clear(); clock = null;
};

let failed = 0;
const test = async (name, fn) => {
  fresh();
  try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.error(`FAIL - ${name}\n`, e); }
};
// A reviewed card marked 听懂了, then taken out (stopped): the card the library shows under 已停止.
const masteredStopped = async () => {
  await M.addLine(ref(), 'wrong');
  await M.recordOutcome(await M.getCard(ID), 3);
  tick(); await M.setMastered(ID, true);
  tick(); const t = await M.takeOutOfReview(ID);
  assert.equal(t.kind, 'stopped'); assert.ok(t.ticket, 'a real stop hands back its ticket');
  assert.ok(raw(ID).stopped > 0 && raw(ID).mastered > 0);
  return t;
};

await test('2 卡片库恢复：已听懂且停止的卡 → 停止与听懂了一起去掉、进复习、FSRS 不动；撤销一次还回两者', async () => {
  await masteredStopped();
  const fsrs = JSON.stringify(raw(ID).fsrs);
  tick(); const r = await M.resumeFromLibrary(ID);
  assert.equal(r.kind, 'resumed');
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).mastered, undefined);
  assert.equal(M.inReview(raw(ID)), true, 'back in review (修前红：只清停止，听懂了还在 → 不进复习)');
  assert.equal(JSON.stringify(raw(ID).fsrs), fsrs, 'schedule untouched');
  assert.ok(meta(ID).stopAt < 0 && meta(ID).unmasteredAt > 0, 'sync meta: resumed + unmastered');
  tick(); assert.equal(await M.undoResume(r.ticket), 'restored');
  assert.ok(raw(ID).stopped > 0, 'stopped again'); assert.ok(raw(ID).mastered > meta(ID).unmasteredAt, '听懂了 back, newer than the unmark');
  assert.equal(meta(ID).stopAt, raw(ID).stopped);
  assert.equal(await M.undoResume(r.ticket), 'noop', 'a second undo finds the state moved on');
  assert.equal((await M.resumeFromLibrary(M.lineCardId('v1', 99))).kind, 'gone');
});

await test('2 移出复习的撤销：只去掉那次停止，移出前的听懂了原样留着（不是所有恢复都清听懂了）', async () => {
  const t = await masteredStopped();
  const mastered = raw(ID).mastered;
  tick(); assert.equal(await M.undoStop(t.ticket), 'resumed');
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).mastered, mastered);
  assert.ok(meta(ID).stopAt < 0);
});

await test('3 查词卡「恢复并加入听辨复习」的撤销：停止 + 听懂了一次还回（修前红：先停止再 setMastered 被拒，听懂了丢了）', async () => {
  await M.addFocusLine(ref(), span(2, 7));
  await M.recordOutcome(await M.getCard(ID), 3);
  tick(); await M.setMastered(ID, true);
  tick(); await M.stopReview(ID);
  tick(); const r = await M.resumeFocusLine(ref(), span(2, 7));
  assert.equal(r.kind, 'resumed');
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).mastered, undefined);
  tick(); assert.equal(await M.undoResume(r.ticket), 'restored');
  assert.ok(raw(ID).stopped > 0, 'stopped'); assert.ok(raw(ID).mastered > 0, '听懂了 kept');
});

await test('3 「恢复并加入听辨复习」只认这句已记的片段（文字重定位，同加片段的校验）', async () => {
  await M.addFocusLine(ref(), span(2, 7));
  tick(); await M.stopReview(ID);
  const moved = `Oh, ${TEXT}`; // the lookup card shows a longer line: same words, other indices
  tick(); assert.equal((await M.resumeFocusLine(ref(10, moved), span(6, 11))).kind, 'resumed', 'same words found once on the card');
  tick(); await M.stopReview(ID);
  assert.equal((await M.resumeFocusLine(ref(), span(12, 15))).kind, 'bad', 'not a saved part: nothing written');
  assert.ok(raw(ID).stopped > 0);
  assert.equal((await M.resumeFocusLine(ref(), span(2, 99))).kind, 'bad', 'out of range');
});

await test('3 加片段顺带解除的停止 + 听懂了：凭据撤销一次还回', async () => {
  await M.addLine(ref(), 'wrong');
  await M.recordOutcome(await M.getCard(ID), 3);
  tick(); await M.setMastered(ID, true);
  tick(); await M.stopReview(ID);
  tick(); const a = await M.addFocusLine(ref(), span(2, 7));
  assert.equal(a.verdict, 'added'); assert.ok(a.ticket?.wasStopped && a.ticket?.wasMastered);
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).mastered, undefined);
  tick(); await M.removeFocus(ID, a.focus.id);
  tick(); assert.equal(await M.undoResume(a.ticket), 'restored');
  assert.ok(raw(ID).stopped > 0 && raw(ID).mastered > 0);
  await M.addLine(ref(20), 'wrong');
  const plain = await M.addFocusLine(ref(20), span(12, 15));
  assert.equal(plain.verdict, 'added'); assert.equal(plain.created, false);
  assert.equal(plain.ticket, undefined, 'nothing lifted on a card already in review: no ticket');
});

await test('4 撤销核对身份：撤销窗口内卡被删并同 id 重建 → 旧撤销不碰新卡（恢复 / 停止 / 查词卡恢复）', async () => {
  const t = await masteredStopped();
  tick(); const r = await M.resumeFromLibrary(ID);
  tick(); await M.removeCard(ID);
  tick(); await M.addLine(ref(), 'wrong');
  await M.recordOutcome(await M.getCard(ID), 3);
  assert.equal(await M.undoResume(r.ticket), 'noop', 'resume undo: not that card');
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).mastered, undefined);
  assert.equal(await M.undoStop(t.ticket), 'noop', 'stop undo: not that card');
  // the new card stopped by someone: an old stop undo still is not ours
  tick(); await M.stopReview(ID);
  assert.equal(await M.undoStop(t.ticket), 'noop');
  assert.ok(raw(ID).stopped > 0);
});

await test('4 同一毫秒删了又建（createdAt 相同，bornAt 不同也算）→ 旧撤销不写', async () => {
  clock = 500000;
  await M.addLine(ref(), 'wrong'); await M.recordOutcome(await M.getCard(ID), 3);
  const t = await M.takeOutOfReview(ID);
  await M.removeCard(ID);
  await M.addLine(ref(), 'wrong'); await M.recordOutcome(await M.getCard(ID), 3);
  await M.stopReview(ID);
  assert.equal(raw(ID).createdAt, t.ticket.createdAt, 'same ms: createdAt alone cannot tell');
  assert.equal(await M.undoStop(t.ticket), 'noop');
  assert.ok(raw(ID).stopped > 0);
});

await test('4 撤销核对状态：别处又停止 / 恢复 / 标听懂了 → 旧撤销不写', async () => {
  const t = await masteredStopped();
  tick(); await M.resumeReview(ID); tick(); await M.stopReview(ID); // resumed and stopped again elsewhere
  assert.equal(await M.undoStop(t.ticket), 'noop', 'a newer stop is not the one we made');
  assert.ok(raw(ID).stopped > 0);
  tick(); const r = await M.resumeFromLibrary(ID);
  tick(); await M.setMastered(ID, true); // marked 听懂了 again meanwhile
  assert.equal(await M.undoResume(r.ticket), 'noop');
  assert.equal(raw(ID).stopped, undefined);
});

await test('7 连点移出：第二次没真写，不交凭据（不顶掉第一次的撤销）', async () => {
  await M.addLine(ref(), 'wrong'); await M.recordOutcome(await M.getCard(ID), 3);
  const [a, b] = await Promise.all([M.takeOutOfReview(ID), M.takeOutOfReview(ID)]);
  assert.equal(a.kind, 'stopped'); assert.ok(a.ticket);
  assert.equal(b.kind, 'stopped'); assert.equal(b.ticket, undefined, 'already stopped: no ticket, no offer');
  tick(); assert.equal(await M.undoStop(a.ticket), 'resumed', 'the first undo still works');
  const [c, d] = await Promise.all([M.resumeFromLibrary(ID), M.resumeFromLibrary(ID)]);
  assert.equal(c.kind, 'noop'); assert.equal(d.kind, 'noop', 'not stopped: nothing to resume, no offer');
});

await test('4 旧撤销不盖过后来的「没听出来」：恢复后又打了一次分 → 撤销恢复什么都不写', async () => {
  await masteredStopped();
  tick(); const r = await M.resumeFromLibrary(ID);
  tick(); await M.recordOutcome(await M.getCard(ID), 1);
  const reps = raw(ID).fsrs.reps;
  tick(); assert.equal(await M.undoResume(r.ticket), 'noop', '修前红：返回 restored，卡又被停止并标回听懂了');
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).mastered, undefined); assert.equal(raw(ID).fsrs.reps, reps);
});

await test('4 旧撤销不盖过后来的重新标听懂：只停止的卡恢复 → 另一处标听懂了 → 撤销什么都不写', async () => {
  await M.addLine(ref(), 'wrong'); await M.recordOutcome(await M.getCard(ID), 3);
  tick(); await M.takeOutOfReview(ID);
  tick(); const r = await M.resumeFromLibrary(ID);
  tick(); await M.setMastered(ID, true);
  tick(); assert.equal(await M.undoResume(r.ticket), 'noop', '修前红：仍重新停止');
  assert.equal(raw(ID).stopped, undefined); assert.ok(raw(ID).mastered > 0);
});

await test('4 旧撤销不盖过「标听懂了又取消」：听懂了的卡查词恢复 → 另一处标听懂再取消 → 撤销什么都不写', async () => {
  await M.addLine(ref(), 'wrong'); await M.recordOutcome(await M.getCard(ID), 3);
  await M.addFocusLine(ref(), span(2, 7));
  tick(); await M.setMastered(ID, true);
  tick(); const r = await M.resumeFocusLine(ref(), span(2, 7));
  assert.equal(r.kind, 'resumed');
  tick(); await M.setMastered(ID, true); tick(); await M.setMastered(ID, false);
  tick(); assert.equal(await M.undoResume(r.ticket), 'noop', '修前红：重新标回听懂了');
  assert.equal(raw(ID).mastered, undefined);
});

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log('focus undo: all passed');
