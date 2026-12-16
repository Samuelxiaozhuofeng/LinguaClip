/**
 * 听辨片段合并定律（docs/relisten.md「同步」「四个万一」）：mergeCard 对 focus / stopped 只做集合运算——六种顺序全排列 + 两两先合，
 * 交换 / 结合 / 幂等都成立；中间原文失配不把片段永久标 lost（读取时按最终原文重找）；同一片段 id 撤销删卡重新盖章后，
 * 旧版本 updatedAt 更大也不会因合并顺序不同而丢（先按生命周期过滤再选胜者）。
 * 外加换视频 id（syncRekey）：目标卡删过又重建（resetAt 更新），源卡的片段和停止不被吞。纯逻辑。Run with: node test-focus-merge-laws.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `focus-merge-laws-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/syncMerge';",
      "export { newCard, lineCardId } from './utils/review';",
      "export { readFocus } from './utils/reviewFocusPure';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  alias: { '@pro': './utils/proStub.ts' },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const S = await import(out);

const T = 10_000_000;
const TEXT = 'I gotta go, see you tomorrow.';
const id = S.lineCardId('v1', 1);
const base = S.newCard({ id, deck: 'line', videoId: 'v1', videoName: 'a.mp4', text: TEXT, start: 1, end: 3 }, 'saved', T);
const baseMeta = () => ({ bornAt: T, base: { ...base.fsrs }, logs: [], savedAt: T });
const F = (fid, a, b, created, over = {}) => ({ id: fid, at: [a, b], text: TEXT.slice(a, b), from: 1 + a / 10, to: 1 + b / 10, kind: 'exact', createdAt: created, updatedAt: created, updatedBy: 'dev-x', ...over });
const ver = (dev, card = {}, meta = {}) => ({ dev, card: { ...base, ...card }, meta: { ...baseMeta(), ...meta } });
const merge2 = (x, y) => { const r = S.mergeCard(x.card, x.meta, x.dev, y.card, y.meta, y.dev); return { dev: x.dev, card: r.card, meta: r.meta }; };
const fold = list => list.slice(1).reduce(merge2, list[0]);
const key = r => JSON.stringify({ text: r.card.text, focus: r.card.focus ?? null, stopped: r.card.stopped ?? null, stopAt: r.meta.stopAt ?? null, focusDel: r.meta.focusDel ?? null, resetAt: r.meta.resetAt ?? null });
const perms = xs => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map(p => [x, ...p])));
const allOrders = ([A, B, C]) => [...perms([A, B, C]).map(fold), merge2(A, merge2(B, C)), merge2(merge2(C, A), B), merge2(B, merge2(C, A))];

let n = 0, failed = 0;
const test = (name, fn) => {
  try { fn(); n++; console.log(`ok - ${name}`); } catch (e) { failed++; console.error(`FAIL - ${name}\n`, e); }
};

test('中间原文失配：A 原文片段 gotta [2,7]、B 改成「Bye.」、C 改成「Well, I gotta go.」→ 任意顺序都不标 lost，读取时在最终原文里找到 [8,13]', () => {
  const A = ver('dev-a', { focus: [F('g', 2, 7, T + 10)] }, { textAt: T + 1, textBy: 'dev-a' });
  const B = ver('dev-b', { text: 'Bye.' }, { textAt: T + 2, textBy: 'dev-b' });
  const C = ver('dev-c', { text: 'Well, I gotta go.' }, { textAt: T + 3, textBy: 'dev-c' });
  const rs = allOrders([A, B, C]);
  const keys = new Set(rs.map(key));
  if (keys.size !== 1) console.log([...keys].join('\n'));
  assert.equal(keys.size, 1, 'commutative + associative');
  const r = rs[0];
  assert.equal(r.card.text, 'Well, I gotta go.');
  assert.equal(r.card.focus[0].lost, undefined, 'merge never writes lost');
  const seen = S.readFocus(r.card);
  assert.deepEqual(seen[0].at, [8, 13]); assert.equal(seen[0].lost, undefined);
  assert.equal(key(merge2(r, r)), key(r), 'idempotent');
});

test('生命周期冲突：同一片段 id 撤销删卡后重新盖章，旧版本 updatedAt 更大 → 任意顺序都留下重新盖章的那份', () => {
  const X = F('f1', 2, 7, T + 10, { updatedAt: T + 900, shift: 0.3 }); // old life, edited on a fast clock
  const Y = F('f1', 2, 7, T + 700, { updatedAt: T + 700 });          // restamped past the delete at T + 600
  const A = ver('dev-a', { focus: [X] });
  const B = ver('dev-b', { focus: [Y] }, { bornAt: T + 601 });
  const C = ver('dev-c', {}, { resetAt: T + 600 });
  const rs = allOrders([A, B, C]);
  const keys = new Set(rs.map(key));
  if (keys.size !== 1) console.log([...keys].join('\n'));
  assert.equal(keys.size, 1, 'order-independent');
  assert.equal(rs[0].card.focus.length, 1);
  assert.equal(rs[0].card.focus[0].createdAt, T + 700, 'the restamped version stays');
  assert.equal(key(merge2(rs[0], rs[0])), key(rs[0]), 'idempotent');
});

test('三端：失配原文 + 删除 + 停止 / 恢复 + resetAt 混在一起，九种合并方式结果一样', () => {
  const A = ver('dev-a', { focus: [F('g', 2, 7, T + 10), F('s', 12, 15, T + 11)] }, { textAt: T + 1, textBy: 'dev-a', focusDel: { z: T + 5 } });
  const B = ver('dev-b', { text: 'Bye.', focus: [F('z', 16, 19, T + 4)], stopped: T + 50 }, { textAt: T + 2, textBy: 'dev-b', stopAt: T + 50 });
  const C = ver('dev-c', { text: 'Well, I gotta go.', focus: [F('s', 12, 15, T + 11, { updatedAt: T + 60, updatedBy: 'dev-c', shift: 0.15 })] }, { textAt: T + 3, textBy: 'dev-c', stopAt: -(T + 70), resetAt: T + 3 });
  const keys = new Set(allOrders([A, B, C]).map(key));
  if (keys.size !== 1) console.log([...keys].join('\n'));
  assert.equal(keys.size, 1);
  const r = fold([A, B, C]);
  assert.deepEqual(r.card.focus.map(f => f.id), ['g', 's']);
  assert.equal(r.card.focus[1].shift, 0.15);
  assert.equal(r.card.stopped, undefined); assert.equal(r.meta.stopAt, -(T + 70));
  const seen = S.readFocus(r.card);
  assert.equal(seen[0].lost, undefined); assert.equal(seen[1].lost, true, 'see is nowhere in the final text: shown as lost, not stored');
});

const snap = (devId, cards, cardMeta, extra = {}) => ({
  v: S.SYNC_FORMAT, devId, platform: 'mac', ownDir: '/own', exportedAt: T + 99_000, lastMergedAt: T + 99_000,
  videos: [], cards, cardMeta, tombstones: { videos: {}, cards: {} },
  daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {}, ...extra,
});
const opts = now => ({ localPlatform: 'mac', localOwnDir: '/own', now, initialized: true, lastSyncAt: T });

test('换视频 id（v1 → v2）：目标卡删过又重建（resetAt 更新），源卡的片段和停止照样留下；各端顺序一样', () => {
  const src = S.newCard({ id: S.lineCardId('v1', 10), deck: 'line', videoId: 'v1', videoName: 'a.mp4', text: TEXT, start: 10, end: 13 }, 'saved', 10000);
  const srcCard = { ...src, focus: [{ ...F('sf', 2, 7, 10000), from: 10.2, to: 10.7 }], stopped: 10000 };
  const srcMeta = { bornAt: 10000, base: { ...src.fsrs }, logs: [], savedAt: 10000, stopAt: 10000 };
  const tid = S.lineCardId('v2', 10);
  const tgt = S.newCard({ id: tid, deck: 'line', videoId: 'v2', videoName: 'a.mp4', text: TEXT, start: 10, end: 13 }, 'saved', 40000);
  const tgtMeta = { bornAt: 40000, base: { ...tgt.fsrs }, logs: [], savedAt: 40000, resetAt: 30000 };
  const a = snap('dev-a', [srcCard], { [srcCard.id]: srcMeta }, { idRedirects: { v1: 'v2' } });
  const b = snap('dev-b', [tgt], { [tid]: tgtMeta });
  const r1 = S.mergeSnapshots(a, [b], opts(T + 100_000)).snapshot, r2 = S.mergeSnapshots(b, [a], opts(T + 100_000)).snapshot;
  for (const r of [r1, r2]) {
    const c = r.cards.find(x => x.id === tid);
    assert.ok(c, 'moved onto v2');
    assert.deepEqual(c.focus?.map(f => f.id), ['sf'], 'source span kept');
    assert.ok(c.focus[0].createdAt > 30000);
    assert.ok(c.stopped > 30000, 'source stop kept');
    assert.equal(r.cardMeta[tid].resetAt, 30000);
  }
  assert.equal(JSON.stringify(r1.cards.find(x => x.id === tid).focus), JSON.stringify(r2.cards.find(x => x.id === tid).focus), 'every device computes the same');
});

test('换视频 id：源卡自己上一世的片段（旧离线副本）不跟着搬过去', () => {
  const srcId = S.lineCardId('v1', 10);
  const src = S.newCard({ id: srcId, deck: 'line', videoId: 'v1', videoName: 'a.mp4', text: TEXT, start: 10, end: 13 }, 'saved', 50000);
  const fresh = { ...src, focus: [F('new', 2, 7, 50001)] }, freshMeta = { bornAt: 50000, base: { ...src.fsrs }, logs: [], resetAt: 45000 };
  const stale = { ...src, createdAt: 10000, focus: [F('old', 12, 15, 10001)] }, staleMeta = { bornAt: 10000, base: { ...src.fsrs }, logs: [] };
  const r = S.mergeSnapshots(snap('dev-a', [fresh], { [srcId]: freshMeta }, { idRedirects: { v1: 'v2' } }), [snap('dev-c', [stale], { [srcId]: staleMeta })], opts(T + 100_000)).snapshot;
  const c = r.cards.find(x => x.id === S.lineCardId('v2', 10));
  assert.deepEqual(c.focus.map(f => f.id), ['new']);
});

if (failed) { console.error(`test-focus-merge-laws: ${failed} failed`); process.exit(1); }
console.log(`test-focus-merge-laws: all passed (${n})`);
