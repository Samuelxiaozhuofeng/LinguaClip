/**
 * 保留标记原声 · 每个阶段杀进程 + 批量混合（产品必测行为 3 的「每一阶段杀进程」、行为 5；docs/keep-audio.md §6）：
 * 真模块 + 真 ffmpeg + 真临时文件（dev/keepAudioApp.mjs）。「杀进程」= 任务日志写到某个 phase 那一刻起原生调用全挂住、本机存储拒写，
 * 再起一份新模块实例（内存里的授权、队列全丢，库与文件还在）跑启动时的中断恢复。
 * - 切到一半 / cutting / built / verified / confirmed / trashing / 已进废纸篓未回报 / done：重启后恢复结果正确且再跑一次不变；
 *   原片（未获授权前）与相邻文件 sha256 + mtime 不变；重试只补没做完的、按 cutKey 复用；每个原片最终只移一次；没有多余片段与 .part。
 * - 批量：可处理 + 共享路径 + 外部文件 + 无音轨 + 空间不足 + 已完成同一批；确认时换文件 / 改标记 → 那两集旧授权失效、其余照常；
 *   重复提交只处理一次；只重试失败（就绪 / 已移走的不再生成）；全部取消（正在切的立刻停、原片不动）；重启后旧批次的授权全部作废。
 * 没有 ffmpeg / ffprobe 时打印「跳过」并以 0 退出。Run with: node test-keep-audio-kill.mjs
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { hasFfmpeg } from './dev/keepAudioWorld.mjs';
import { bootApp } from './dev/keepAudioApp.mjs';
import { makeShelf } from './dev/keepAudioShelf.mjs';

if (!hasFfmpeg()) { console.log('跳过：没有 ffmpeg / ffprobe'); process.exit(0); }

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };
const t0 = Date.now();
const app = await bootApp('kill');
const { world } = app;
const shelf = await makeShelf(app);
const { P, episode } = shelf;
const K = () => app.K;
const deps = () => app.K.releaseDeps();
const quiet = async fn => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };
const restart = async () => { await app.restart(); await quiet(() => app.K.recoverKeepJobsAtStart()); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const moved = id => readdirSync(world.trash).filter(f => f.endsWith(`-${id}.mp4`)).length;
const noParts = () => !readdirSync(world.kept).some(f => f.endsWith('.part'));

/** 走「预检 → 生成 → 确认」，直到进程在注入点死掉（或走完）。 */
async function flow(id) {
  const pf = await K().preflightRelease(id, deps());
  const r = await K().prepareRelease(pf, deps());
  return r.status === 'ready' ? K().confirmRelease(r.token, deps()) : r;
}
async function killCase(id, arm, expect) {
  await episode(id);
  const before = shelf.others('');
  arm();
  const done = flow(id).catch(e => ({ died: e.message }));
  for (let i = 0; i < 1200 && !world.faults.dead; i++) await Promise.race([done, sleep(50)]);
  assert.ok(world.faults.dead, `${id}: 进程应在注入点死掉`);
  await restart();
  const after1 = JSON.stringify(app.jobs()[id]);
  expect(app.jobs()[id]);
  await restart();
  assert.equal(JSON.stringify(app.jobs()[id]), after1, `${id}: 中断恢复幂等`);
  if (existsSync(P(id))) {
    assert.deepEqual(shelf.others(''), before, `${id}: 授权移走前，原片与相邻文件零变化`);
    const cut0 = world.calls.cut;
    const pf = await K().preflightRelease(id, deps());
    const r = await K().prepareRelease(pf, deps());
    assert.equal(r.status, 'ready', `${id}: ${JSON.stringify(r)}`);
    assert.ok(world.calls.cut - cut0 <= r.row.segs.length);
    assert.deepEqual(await K().confirmRelease(r.token, deps()), { status: 'trashed' });
    return { cuts: world.calls.cut - cut0, row: r.row, before };
  }
  assert.deepEqual(shelf.others(id), shelf.without(before, id), `${id}: 只动了授权的原片`);
  return { cuts: 0, row: (await K().loadKeepAudio(id)).row, before };
}
const finish = async (id, r) => {
  assert.equal(moved(id), 1, `${id}: 原片只移一次`);
  assert.ok(shelf.ownsAll(r.row), `${id}: 每段一个文件`);
  assert.ok(noParts(), `${id}: 没有 .part 残留`);
  assert.equal((await K().loadKeepAudio(id)).row.released.how, 'trash');
  assert.equal(app.jobs()[id].phase, 'done');
};

await test('切到一半被杀：恢复记 failed(interrupted)、已验证段留着；重试只补切剩下的', async () => {
  const c0 = world.calls.cut;
  const r = await killCase('midcut', () => { world.faults.hangCut = i => i === c0 + 2; }, job => {
    assert.equal(job.phase, 'failed'); assert.equal(job.err, 'interrupted'); assert.equal(job.done.length, 2);
  });
  world.faults.hangCut = null;
  assert.equal(r.cuts, r.row.segs.length - 2);
  await finish('midcut', r);
});

for (const [phase, check, cuts] of [
  ['cutting', job => { assert.equal(job.phase, 'failed'); assert.equal(job.err, 'interrupted'); }, 'all'],
  ['built', job => assert.equal(job.phase, 'built'), 0],
  ['verified', job => assert.equal(job.phase, 'verified'), 0],
  ['confirmed', job => assert.equal(job.phase, 'confirmed'), 0],
  ['trashing', job => { assert.equal(job.phase, 'verified'); assert.equal(job.err, 'interrupted'); }, 0],
]) {
  await test(`${phase} 后被杀：恢复后日志 = 预期，原片零变化，重试复用全部已验证段，最终只移一次`, async () => {
    const r = await killCase(phase, () => app.killAt(phase, phase), check);
    if (cuts === 0) assert.equal(r.cuts, 0, '按 cutKey 全部复用');
    await finish(phase, r);
  });
}

await test('已进废纸篓、还没回报就被杀：恢复按日志补写 released(trash)、记 done；不会再尝试移走', async () => {
  const r = await killCase('gone', () => { world.faults.dieAfterTrash = true; }, job => assert.equal(job.phase, 'done'));
  world.faults.dieAfterTrash = false;
  assert.equal(world.calls.trash.filter(p => p === P('gone')).length, 1);
  await finish('gone', r);
});

await test('done 之后被杀：重启什么都不做', async () => {
  const r = await killCase('fin', () => app.killAt('fin', 'done'), job => assert.equal(job.phase, 'done'));
  await finish('fin', r);
});

await test('批量混合：可处理 / 共享路径 / 外部文件 / 无音轨 / 空间不足 / 已完成；确认时换文件、改标记 → 只那两集失效；重复提交只处理一次', async () => {
  for (const id of ['ok', 'swap', 'remark', 'space']) await episode(id);
  await episode('shared');
  await K().saveVideoToDB({ id: 'twin', displayName: 'Twin', videoFileName: 'shared.mp4', videoPath: P('shared'), subtitleText: shelf.SRT, dateAdded: 1, lastPracticed: 1 });
  mkdirSync(join(app.root, 'outside'), { recursive: true });
  copyFileSync(shelf.sample, join(app.root, 'outside', 'ext.mp4'));
  await episode('ext', { path: join(app.root, 'outside', 'ext.mp4'), copy: false, made: null });
  const mute = P('mute');
  (await import('./dev/keepAudioWorld.mjs')).must(['-i', P('ok'), '-an', '-c', 'copy', mute]);
  await episode('mute', { copy: false });
  world.faults.free = p => (p === P('space') ? 1024 : undefined);
  const list = ['ok', 'shared', 'ext', 'mute', 'space', 'fin', 'swap', 'remark'].map(id => ({ id, title: id }));
  const before = shelf.others('');
  const batch = K().createBatch(list, deps());
  await batch.run();
  const st = () => Object.fromEntries(batch.items().map(i => [i.id, i.state]));
  assert.deepEqual(st(), { ok: 'ready', shared: 'failed', ext: 'ready', mute: 'failed', space: 'failed', fin: 'skipped', swap: 'ready', remark: 'ready' });
  const why = Object.fromEntries(batch.items().map(i => [i.id, i.why]));
  assert.match(why.shared, /shared/); assert.match(why.mute, /noSource/); assert.match(why.space, /space/); assert.equal(why.fin, 'done');
  copyFileSync(shelf.sample, P('swap'));
  await shelf.mark('remark', 11);
  await Promise.all([batch.confirm(batch.readyIds()), batch.confirm(batch.readyIds())]);
  const items = Object.fromEntries(batch.items().map(i => [i.id, i]));
  assert.equal(items.ok.state, 'trashed');
  assert.equal(items.ext.state, 'external');
  assert.deepEqual([items.swap.state, items.swap.why], ['failed', 'stale: ident']);
  assert.deepEqual([items.remark.state, items.remark.why], ['failed', 'stale: refs']);
  assert.ok(batch.items().every(i => i.trashTries <= 1));
  assert.equal(moved('ok'), 1);
  assert.ok(existsSync(P('swap')) && existsSync(P('remark')) && existsSync(join(app.root, 'outside', 'ext.mp4')));
  const keep = shelf.without(shelf.without(before, 'ok'), 'swap');
  const now = shelf.others('ok'); delete now[P('swap')];
  assert.deepEqual(now, keep, '一集失败不影响其他；没授权的文件零变化');

  // 只重试失败的：换过的文件 / 改过的标记重新生成（复用已验证段），无音轨 / 空间不足照旧失败；已移走 / 外部 / 已完成的不再进队列。
  world.faults.free = undefined;
  const cut0 = world.calls.cut;
  await batch.retryFailed();
  const again = Object.fromEntries(batch.items().map(i => [i.id, i]));
  assert.deepEqual([again.swap.state, again.remark.state, again.space.state, again.mute.state, again.shared.state], ['ready', 'ready', 'ready', 'failed', 'failed']);
  assert.deepEqual([again.ok.prepared, again.ext.prepared, again.fin.prepared], [1, 1, 0]);
  assert.ok(world.calls.cut - cut0 <= 3 + 3, '换文件的那集内容没变：按内容身份复用；改标记那集只补新句');

  // 重启 / 同步合入 / 恢复都清空授权表（重启时整个内存都没了，旧批次本来就不在）：旧批次确认什么都不移。
  K().clearReleaseTokens();
  await batch.confirm(batch.readyIds());
  await restart();
  assert.ok(['swap', 'remark', 'space'].every(id => existsSync(P(id))));
  assert.ok(batch.items().filter(i => ['swap', 'remark', 'space'].includes(i.id)).every(i => i.state === 'failed' && i.why === 'noToken'));
  const fresh = K().createBatch(['swap', 'remark', 'space'].map(id => ({ id, title: id })), deps());
  const cut1 = world.calls.cut;
  await fresh.run();
  assert.equal(world.calls.cut, cut1, '重启后全部复用');
  await fresh.confirm(fresh.readyIds());
  // 被换过的那个文件和导入时记的身份不符：不再算 App 管理，只给路径让用户自己移（不进废纸篓）。
  assert.deepEqual(fresh.items().map(i => [i.id, i.state]), [['swap', 'external'], ['remark', 'trashed'], ['space', 'trashed']]);
  for (const id of ['ok', 'remark', 'space']) assert.equal(moved(id), 1, id);
  assert.equal(moved('swap'), 0);
});

await test('批量全部取消：正在切的那集立刻停、排队的取消；原片零变化；再开一批只补没切完的', async () => {
  for (const id of ['c1', 'c2']) await episode(id);
  const before = shelf.others('');
  let batch;
  const c0 = world.calls.cut;
  world.faults.hangCut = null;
  const origCut = world.bridge.keepAudioCut;
  world.bridge.keepAudioCut = async (...a) => { const r = await origCut(...a); if (world.calls.cut === c0 + 2) batch.cancelAll(); return r; };
  batch = K().createBatch([{ id: 'c1', title: 'c1' }, { id: 'c2', title: 'c2' }], deps());
  await batch.run();
  world.bridge.keepAudioCut = origCut;
  assert.deepEqual(batch.items().map(i => i.state), ['cancelled', 'cancelled']);
  assert.ok(world.calls.cancel >= 1, '停掉了正在跑的 ffmpeg');
  assert.equal((await K().loadKeepAudio('c1')).status, 'none', '取消不写清单');
  assert.deepEqual(shelf.others(''), before);
  const again = K().createBatch([{ id: 'c1', title: 'c1' }], deps());
  const c1 = world.calls.cut;
  await again.run();
  assert.equal(again.items()[0].state, 'ready');
  assert.ok(world.calls.cut - c1 < 3, '已验证的段复用');
});

app.done();
console.log(`\n${n} keep-audio kill / batch tests passed (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
