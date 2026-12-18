/**
 * 保留原声发到手机 · 删除墓碑的时刻（docs/keep-audio.md §8「标记回流」，第 3 轮复审 R3-3）：
 * 墓碑带完整协议版本 (at, devId)，所有比较统一按 (at, devId) 全序（同毫秒不提前拒绝）；手机删除后发布失败、电脑又重新标记再手动删除 →
 * 旧手机墓碑失效，按电脑这次删除算，另一台手机更早的新增不复活。电脑标记走真 utils/watchMarks.ts（内存 IndexedDB dev/txIdb.mjs）。
 * Run with: node test-keep-audio-sync-tomb.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';
import { K, DESK, PHONE, PHONE2, T, SRT_A, LINES, mk, argsFor, world, makePhone, manifestOf, deskMark, opsFile, runner, now, tick } from './dev/keepSyncWorld.mjs';

const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k), key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; } };
globalThis.IDBKeyRange = { bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }) };
const out = join(tmpdir(), `keep-sync-tomb-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { addWatchMark, removeWatchMark, loadWatchMarks, editWatchMarksVersioned, resetWatchMarksForTest } from './utils/watchMarks.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const W = await import(out);

const { test, done } = runner('test-keep-audio-sync-tomb');
const base = devId => ({ to: DESK, videoId: 'v1', markId: '4.00', devId, srt: SRT_A });
const PEERS3 = () => [
  { devId: DESK, platform: 'mac', exportedAt: now(), lastMergedAt: now() },
  { devId: PHONE, platform: 'android', exportedAt: now(), lastMergedAt: now() },
  { devId: PHONE2, platform: 'android', exportedAt: now(), lastMergedAt: now() },
];
const desk3 = w => K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);

await test('同毫秒：手机 1 删除、手机 2 同 at 重加（devId 更大）→ 同轮与跨轮结果一样（都在）', async () => {
  const res = [];
  for (const sameRound of [true, false]) {
    const w = world();
    makePhone(w.cloud, PHONE2);
    w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
    await desk3(w);
    const at = now() + 50_000;
    const rm = opsFile(PHONE, [{ ...base(PHONE), opId: 'rm', kind: 'remove', fields: {}, at }]);
    const ad = opsFile(PHONE2, [{ ...base(PHONE2), opId: 'ad', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at }]);
    w.cloud.put(`keep/${PHONE}.ops.json.gz`, rm);
    if (!sameRound) await desk3(w);
    w.cloud.put(`keep/${PHONE2}.ops.json.gz`, ad);
    await desk3(w);
    res.push(!!deskMark(w, 'v1', 1));
  }
  console.log('  same round / cross round:', res);
  assert.deepEqual(res, [true, true]);
});

await test('手机删除后发布失败；电脑重新标记再手动删除 → 墓碑按电脑这次删除算，另一台手机更早的新增不复活', async () => {
  const fake = createTxIdb();
  globalThis.indexedDB = fake.indexedDB;
  W.resetWatchMarksForTest();
  const w = world();
  makePhone(w.cloud, PHONE2);
  w.desk.addEpisode('v1', [0, 1, 2], []);
  // 电脑的标记走真 watchMarks（本机标记 / 删除走 addWatchMark / removeWatchMark，手机操作走 editWatchMarksVersioned）
  w.desk.deps.readMarks = id => W.loadWatchMarks(id);
  w.desk.deps.editMarks = (id, edit) => W.editWatchMarksVersioned(id, edit);
  const lines = LINES.map(l => ({ ...l }));
  const ctx = { srt: SRT_A, lines };
  const markIt = at => W.addWatchMark('v1', { line: lines[1], session: 1, ...ctx, now: at });
  await markIt(tick(1));
  await desk3(w);
  assert.equal((await W.loadWatchMarks('v1')).marks.length, 1);
  const t1 = tick(10);
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(PHONE), opId: 'rm', kind: 'remove', fields: {}, at: t1 }]));
  w.cloud.fail.put = rel => (rel === `keep/${DESK}.json.gz` ? 'sync:network' : null);
  await desk3(w);
  assert.equal((await W.loadWatchMarks('v1')).marks.length, 0, '手机删除已应用');
  const t2 = tick(10); // 另一台手机离线时的新增（晚于手机删除、早于电脑重新标记再删除）
  await markIt(tick(10));
  const t4 = tick(10);
  await W.removeWatchMark('v1', '4.00', { now: t4 });
  delete w.cloud.fail.put;
  await desk3(w);
  const g = manifestOf(w.cloud).gone.find(x => x.m === '4.00');
  console.log('  gone at', g && g.at - t1, '(0 = 沿用旧手机删除时刻)');
  w.cloud.put(`keep/${PHONE2}.ops.json.gz`, opsFile(PHONE2, [{ ...base(PHONE2), opId: 'ad', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at: t2 }]));
  await desk3(w);
  const back = (await W.loadWatchMarks('v1')).marks.length > 0;
  console.log('  older add resurrected', back);
  assert.equal(back, false);
  assert.ok(g && g.at >= t4, '墓碑时刻不早于电脑这次删除');
});

await test('只有手机删除（没被本机改过）→ 墓碑仍用那条操作的协议版本 (at, devId)；另一台手机稍晚的新增照样生效', async () => {
  const fake = createTxIdb();
  globalThis.indexedDB = fake.indexedDB;
  W.resetWatchMarksForTest();
  const w = world();
  makePhone(w.cloud, PHONE2);
  w.desk.addEpisode('v1', [0, 1, 2], []);
  w.desk.deps.readMarks = id => W.loadWatchMarks(id);
  w.desk.deps.editMarks = (id, edit) => W.editWatchMarksVersioned(id, edit);
  await W.addWatchMark('v1', { line: { ...LINES[1] }, session: 1, srt: SRT_A, lines: LINES, now: tick(1) });
  await desk3(w);
  const t1 = tick(10);
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(PHONE), opId: 'rm', kind: 'remove', fields: {}, at: t1 }]));
  w.cloud.fail.put = rel => (rel === `keep/${DESK}.json.gz` ? 'sync:network' : null);
  await desk3(w);
  delete w.cloud.fail.put;
  await desk3(w);
  const g = manifestOf(w.cloud).gone.find(x => x.m === '4.00');
  assert.equal(g.at, t1, '协议时刻');
  assert.equal(g.dev, PHONE, '带 devId');
  w.cloud.put(`keep/${PHONE2}.ops.json.gz`, opsFile(PHONE2, [{ ...base(PHONE2), opId: 'ad', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at: t1 + 1 }]));
  await desk3(w);
  assert.equal((await W.loadWatchMarks('v1')).marks.length, 1, '晚于墓碑的新增生效');
});

void T;
done();
