/**
 * 批量释放（docs/keep-audio.md §6「批量」，utils/keepAudioBatch.ts）：混合可处理集 + 共享路径 + 外部文件 + 坏音轨 + 空间不足 + 已完成集；
 * 取消、只重试失败、不重复生成、不多次移走、一集失败不影响其他。全部依赖注入（dev/keepReleaseWorld.mjs）。Run with: node test-keep-audio-batch.mjs
 */
import assert from 'node:assert/strict';
import { codes, hex, loadRelease, mark, srt, SRT12, world } from './dev/keepReleaseWorld.mjs';

const R = await loadRelease('batch');

let n = 0;
// RED=1：失败也往下跑，逐条打印（修前取证用）。
const test = async (name, fn) => {
  try { await fn(); n++; console.log(`ok - ${name}`); } catch (e) { if (!process.env.RED) throw e; console.log(`not ok - ${name}: ${String(e.message).split('\n')[0]}`); }
};

// ---------- 批量 ----------
await test('批量混合：可处理 + 共享路径 + 外部文件 + 坏音轨 + 空间不足 + 已完成 + 无可留；确认只处理通过的名单', async () => {
  R.clearReleaseTokens();
  const w = world({
    ok: {},
    s1: { path: '/own/shared.mp4' },
    s2: { path: '/own/shared.mp4' },
    ext: { made: false, path: '/Users/me/ext.mp4', inOwn: false },
    noaud: { tracks: [] },
    full: {},
    done: { gone: true, keep: { lines: [], segs: [], released: { at: 1, how: 'trash' }, updatedAt: 1 } },
    empty: { marks: [] },
  });
  w.flags.free = { full: 1000 };
  const b = R.createBatch(['ok', 's1', 's2', 'ext', 'noaud', 'full', 'done', 'empty', 'ok'].map(id => ({ id, title: id })), w.deps);
  assert.equal(b.items().length, 8, '名单去重');
  await b.run();
  const st = Object.fromEntries(b.items().map(i => [i.id, i.state]));
  assert.deepEqual(st, { ok: 'ready', s1: 'failed', s2: 'failed', ext: 'ready', noaud: 'failed', full: 'failed', done: 'skipped', empty: 'skipped' });
  const why = Object.fromEntries(b.items().map(i => [i.id, i.why]));
  assert.match(why.s1, /shared/); assert.match(why.noaud, /noSource/); assert.match(why.full, /space/); assert.equal(why.done, 'done'); assert.match(why.empty, /nothing/);
  assert.deepEqual(b.readyIds(), ['ok', 'ext']);
  await b.confirm(b.readyIds());
  const after = Object.fromEntries(b.items().map(i => [i.id, i.state]));
  assert.equal(after.ok, 'trashed');
  assert.equal(after.ext, 'external');
  assert.deepEqual(w.calls.trash, ['/own/ok.mp4'], '只移走 App 管理且通过的那一集');
  assert.ok(w.files['/own/shared.mp4'].here && w.files['/own/full.mp4'].here, '失败集的原片不动');
  for (const i of b.items()) { assert.ok(i.prepared <= 1, i.id); assert.ok(i.trashTries <= 1, i.id); }
});

await test('批量：一集生成失败不影响其他；只重试失败的，已就绪的不再生成', async () => {
  const w = world({ a: {}, bad: {}, c: {} });
  w.flags.buildFail.bad = 'ffmpeg:disk full';
  const b = R.createBatch(['a', 'bad', 'c'].map(id => ({ id, title: id })), w.deps);
  await b.run();
  assert.deepEqual(b.items().map(i => i.state), ['ready', 'failed', 'ready']);
  delete w.flags.buildFail.bad;
  await b.retryFailed();
  assert.deepEqual(b.items().map(i => i.state), ['ready', 'ready', 'ready']);
  assert.deepEqual(w.calls.build, ['a', 'bad', 'c', 'bad']);
});

await test('批量：取消排队的集、全部取消时正在生成的那集立刻停，已完成的保留，剩下的原片不动', async () => {
  const w = world({ a: {}, b: {}, c: {}, d: {} });
  let release;
  w.flags.buildGate = (id, signal) => id === 'b' ? new Promise(res => { release = res; signal?.addEventListener('abort', res, { once: true }); }) : Promise.resolve();
  const batch = R.createBatch(['a', 'b', 'c', 'd'].map(id => ({ id, title: id })), w.deps);
  batch.cancel('d');
  const running = batch.run();
  while (!release) await new Promise(r => setTimeout(r, 1));
  batch.cancelAll();
  await running;
  assert.deepEqual(batch.items().map(i => i.state), ['ready', 'cancelled', 'cancelled', 'cancelled']);
  assert.deepEqual(w.calls.build, ['a', 'b']);
  assert.equal(w.calls.trash.length, 0);
});

await test('批量：确认连点两次只处理一次；名单外的集不处理', async () => {
  const w = world({ a: {}, b: {} });
  const batch = R.createBatch([{ id: 'a', title: 'a' }, { id: 'b', title: 'b' }], w.deps);
  await batch.run();
  await Promise.all([batch.confirm(['a']), batch.confirm(['a'])]);
  assert.deepEqual(w.calls.trash, ['/own/a.mp4']);
  assert.equal(batch.items()[1].state, 'ready');
  await batch.confirm(['a']);
  assert.equal(w.calls.trash.length, 1, '已移走的集不会再试');
});

await test('批量：确认时某集原片被替换 → 那一集失败，其余照常', async () => {
  const w = world({ a: {}, b: {} });
  const batch = R.createBatch([{ id: 'a', title: 'a' }, { id: 'b', title: 'b' }], w.deps);
  await batch.run();
  w.files['/own/a.mp4'].mtime = 99;
  await batch.confirm(['a', 'b']);
  const st = batch.items();
  assert.equal(st[0].state, 'failed');
  assert.match(st[0].why, /stale: ident/);
  assert.equal(st[1].state, 'trashed');
  assert.deepEqual(w.calls.trash, ['/own/b.mp4']);
});

await test('批量：废纸篓失败 → 改为手动 → 重新检查后已移走', async () => {
  const w = world({ a: {} });
  w.flags.trashFail['/own/a.mp4'] = 'denied';
  const batch = R.createBatch([{ id: 'a', title: 'a' }], w.deps);
  await batch.run();
  await batch.confirm(['a']);
  assert.equal(batch.items()[0].state, 'failed');
  batch.manual('a');
  assert.equal(batch.items()[0].state, 'external');
  await batch.recheck('a');
  assert.equal(batch.items()[0].state, 'external');
  w.files['/own/a.mp4'].here = false;
  await batch.recheck('a');
  assert.equal(batch.items()[0].state, 'moved');
});

await test('批量确认中取消：第一集移完后点「全部取消」/ 取消第二集 → 第二集不再移走，留在可确认状态之外', async () => {
  for (const how of ['all', 'one']) {
    const w = world({ a: {}, b: {} });
    const batch = R.createBatch([{ id: 'a', title: 'a' }, { id: 'b', title: 'b' }], w.deps);
    await batch.run();
    const trash = w.deps.trash;
    w.deps.trash = async (...args) => { await trash(...args); if (how === 'all') batch.cancelAll(); else batch.cancel('b'); };
    await batch.confirm(['a', 'b']);
    assert.deepEqual(batch.items().map(i => i.state), ['trashed', 'cancelled'], how);
    assert.deepEqual(w.calls.trash, ['/own/a.mp4'], how);
    assert.ok(w.files['/own/b.mp4'].here);
  }
});

await test('批量确认：某集复核时读取出错 → 那一集失败，其余照常，不卡在「确认中」', async () => {
  const w = world({ a: {}, b: {} });
  const batch = R.createBatch([{ id: 'a', title: 'a' }, { id: 'b', title: 'b' }], w.deps);
  await batch.run();
  const gather = w.deps.gather;
  w.deps.gather = async id => { if (id === 'a') throw new Error('idb: read failed'); return gather(id); };
  await batch.confirm(['a', 'b']);
  const st = batch.items();
  assert.deepEqual(st.map(i => i.state), ['failed', 'trashed']);
  assert.match(st[0].why, /idb: read failed/);
  assert.deepEqual(w.calls.trash, ['/own/b.mp4']);
});

await test('批量多音轨：按默认轨处理并在结果里注明', async () => {
  const tracks = [{ index: 0, codec: 'aac', rate: 48000, ch: 2, lang: 'eng', default: false }, { index: 1, codec: 'aac', rate: 48000, ch: 2, lang: 'jpn', default: true }];
  const w = world({ a: { tracks }, b: {} });
  const batch = R.createBatch([{ id: 'a', title: 'a' }, { id: 'b', title: 'b' }], w.deps);
  await batch.run();
  const [a, b] = batch.items();
  assert.equal(a.state, 'ready');
  assert.deepEqual(a.multiTrack, { track: 1, count: 2 });
  assert.equal(b.multiTrack, undefined);
});

console.log(`\n${n} keep-audio batch tests passed`);
