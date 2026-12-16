/**
 * 听辨片段复习 3a 第三轮返修：卡的生命周期边界（docs/relisten.md「听辨片段复习（第三期）」）。真模块 + 内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。
 *   B1 时钟回拨后删卡：墓碑照 main 规则（只看出生），另一端独立删建的同 id 新卡与复习记录不被误删（回拨后旧片段可能复活，见「已知局限」）；
 *   B4 同毫秒删了又建：迟到的「撤销加入」认不出新卡就什么都不做（不删、不取消收藏、不改停止）；
 *   B7 去片段后整卡删了又同 id 新建：迟到的「撤销去片段」核对 createdAt / bornAt，对不上就不写；
 *   B5 选区越界 / 形状不对 → bad；B6 bad / exists / full / noop 不写 sync_cards / sync_tombstones。
 * Run with: node test-focus-lifecycle.mjs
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

const out = join(tmpdir(), `focus-lifecycle-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/reviewFocus';",
      "export { addLine, undoAddLine, removeCard, deleteCards, lineCardId, getCard, recordOutcome } from './utils/review';",
      "export { mergeSnapshots } from './utils/syncMerge';",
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

const tombs = () => fake.row(DB, 'meta', 'sync_tombstones') ?? { videos: {}, cards: {} };
const snapOf = devId => {
  const cards = fake.data.get(DB)?.get('cards');
  return {
    v: 1, devId, platform: 'mac', ownDir: '/own', exportedAt: 400000, lastMergedAt: 400000,
    videos: [], cards: cards ? [...cards.values()] : [], cardMeta: fake.row(DB, 'meta', 'sync_cards')?.map ?? {},
    tombstones: { videos: {}, cards: { ...tombs().cards } }, daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
  };
};
// 复审反例：整卡删建的存活裁决与 main 一致（墓碑 = bumpTs(max(出生, 旧墓碑), now)，不看片段 / 停止时间）。
for (const [how, del] of [['removeCard', () => M.removeCard(ID)], ['deleteCards', () => M.deleteCards([ID])]]) {
  await test(`B1 回拨后删卡（${how}）：墓碑照 main 规则；另一端独立删建的同 id 新卡和复习记录保留（修前红）`, async () => {
    // A：100000 建，300000 加片段并停止，时钟回拨到 130000 删卡。
    clock = 100000; await M.addLine(ref(), 'saved');
    clock = 300000;
    assert.equal((await M.addFocusLine(ref(), span(2, 7))).verdict, 'added');
    assert.equal(await M.stopReview(ID), 'stopped');
    clock = 130000; await del();
    assert.equal(tombs().cards[ID], 130000, 'tombstone = bumpTs(born, now), not pushed past the span / stop');
    const snapA = snapOf('dev-a');
    // B：同一张卡（100000 建），140000 独立删、150000 重建并打一次 Good。
    fresh();
    clock = 100000; await M.addLine(ref(), 'saved');
    clock = 140000; await M.deleteCards([ID]);
    clock = 150000; await M.addLine(ref(), 'saved');
    clock = 155000; await M.recordOutcome(await M.getCard(ID), 3);
    const snapB = snapOf('dev-b');
    assert.equal(snapB.cardMeta[ID].logs.length, 1);
    const opts = { localPlatform: 'mac', localOwnDir: '/own', now: 400000, initialized: true, lastSyncAt: 90000 };
    for (const r of [M.mergeSnapshots(snapA, [snapB], opts).snapshot, M.mergeSnapshots(snapB, [snapA], opts).snapshot]) {
      const c = r.cards.find(x => x.id === ID);
      assert.ok(c, 'B\'s new card survives');
      assert.equal(c.fsrs.reps, 1, 'its Good review kept');
      assert.equal(r.cardMeta[ID].logs.length, 1, 'its review log kept');
      assert.equal(r.tombstones.cards[ID], undefined);
    }
  });
}

for (const [how, gap] of [['隔一会儿', 1000], ['同毫秒', 0]]) {
  await test(`B7 去片段 → 删整卡 → 同 id 新建（${how}）→ 迟到的撤销去片段不把旧片段加进新卡（修前红）`, async () => {
    clock = 100000; assert.equal((await M.addFocusLine(ref(), span(2, 7))).verdict, 'added');
    const gone = await M.removeFocus(ID, raw(ID).focus[0].id);
    assert.ok(gone);
    await M.deleteCards([ID]);
    clock += gap; await M.addLine(ref(), 'saved');
    const before = JSON.stringify(raw(ID));
    assert.equal(await M.undoRemoveFocus(ID, gone), null);
    assert.equal(JSON.stringify(raw(ID)), before, 'the new card is untouched');
    assert.equal(raw(ID).focus, undefined);
  });
}
await test('B7 撤销去片段照常：同一张卡上去掉后马上撤销 → 换新 id 加回', async () => {
  clock = 100000; await M.addFocusLine(ref(), span(2, 7));
  const gone = await M.removeFocus(ID, raw(ID).focus[0].id);
  clock = 100500; const back = await M.undoRemoveFocus(ID, gone);
  assert.ok(back); assert.deepEqual(raw(ID).focus.map(f => f.at), [[2, 7]]);
});

await test('B4 同毫秒：显式加入新卡 → 删 → 新建同 id 收藏卡 → 撤销第一次加入，新卡不动', async () => {
  clock = 100000;
  const r = await M.addLineToReview(ref());
  assert.equal(r.kind, 'added');
  await M.removeCard(ID);
  await M.addLine(ref(), 'saved');
  const before = raw(ID);
  assert.equal(await M.undoAddLineToReview(r.res), 'noop');
  assert.deepEqual(raw(ID), before, 'the new card is untouched');
});

await test('B4 同毫秒：停止卡显式加入（恢复）→ 删 → 新建 → 撤销，不把新卡停止 / 取消收藏', async () => {
  clock = 100000;
  await M.addLine(ref(), 'wrong');
  await M.stopReview(ID);
  const r = await M.addLineToReview(ref());
  assert.equal(r.res.prevStopped > 0, true);
  await M.removeCard(ID);
  await M.addLine(ref(), 'saved');
  const before = raw(ID);
  assert.equal(await M.undoAddLineToReview(r.res), 'noop');
  assert.deepEqual(raw(ID), before);
  assert.equal(raw(ID).stopped, undefined); assert.equal(raw(ID).saved, true);
});

await test('B4 普通 undoAddLine：同毫秒删了又建，撤销不删新卡', async () => {
  clock = 100000;
  const r = await M.addLine(ref(), 'saved');
  await M.removeCard(ID);
  await M.addLine(ref(), 'saved');
  const before = raw(ID);
  assert.equal(await M.undoAddLine(r, 'saved'), 'noop');
  assert.deepEqual(raw(ID), before);
});

await test('B4 正常撤销照常：加入后马上撤销 → 删掉刚建的卡', async () => {
  clock = 100000;
  const r = await M.addLineToReview(ref());
  assert.equal(await M.undoAddLineToReview(r.res), 'deleted');
  assert.equal(raw(ID), undefined);
  const r2 = await M.addLine(ref(), 'saved');
  assert.equal(await M.undoAddLine(r2, 'saved'), 'deleted');
});

await test('B5 选区越界 / 形状不对 → bad，什么都不写', async () => {
  const short = ref(10, 'I gotta');
  for (const at of [[2, 999], [-1, 3], [3, 3], [5, 2], [2], [2, 7, 9], 'x', [2.5, 4]]) {
    const r = await M.addFocusLine(short, { ...span(0, 1), at });
    assert.equal(r?.verdict, 'bad', `at=${JSON.stringify(at)} → ${r?.verdict}`);
  }
  assert.equal(raw(ID), undefined, 'no card made');
  assert.equal((await M.addFocusLine(short, span(2, 7))).verdict, 'added', 'in range still fine');
  // 库里卡原文更长（查词卡上是 'I gotta'）：越界选区曾被按 'gotta' 重找后记成 added
  fresh();
  await M.addLine(ref(), 'saved');
  assert.equal((await M.addFocusLine(short, span(2, 999))).verdict, 'bad');
  assert.equal(raw(ID).focus, undefined);
});

await test('B6 bad / exists / full / noop：不再写 sync_cards / sync_tombstones', async () => {
  assert.equal((await M.addFocusLine(ref(), span(2, 7))).verdict, 'added');
  for (const [a, b] of [[8, 10], [12, 15], [16, 19], [20, 23]]) assert.equal((await M.addFocusLine(ref(), span(a, b))).verdict, 'added');
  const puts = [];
  fake.hooks.beforePut = (store, val) => { if (store === 'meta') puts.push(val.id); };
  assert.equal((await M.addFocusLine(ref(), span(2, 7))).verdict, 'exists');
  assert.equal((await M.addFocusLine(ref(), span(24, 28))).verdict, 'full');
  assert.equal((await M.addFocusLine(ref(), span(2, 999))).verdict, 'bad');
  assert.equal(await M.resumeReview(ID), 'noop');
  assert.equal(await M.removeFocus(ID, 'nope'), null);
  assert.equal(await M.stopReview(M.lineCardId('v1', 99)), 'gone');
  assert.deepEqual(puts.filter(p => p === 'sync_cards' || p === 'sync_tombstones'), [], `meta rows rewritten: ${puts}`);
});

Date.now = realNow;
if (failed) { console.error(`test-focus-lifecycle: ${failed} failed`); process.exit(1); }
console.log('test-focus-lifecycle: all passed');
