/**
 * 保留标记原声 · 故障注入矩阵（产品必测行为 3；docs/keep-audio.md §6、§9）：真模块 + 真 ffmpeg + 真临时文件（dev/keepAudioApp.mjs），
 * 在真实链路上注入：空间不足、转码器缺失、写到一半（.part 残留）、坏片段文件、坏索引（清单新版本 / 结构坏、任务日志坏）、
 * 数据库拒写、确认后原片被替换（App 复核前 / 复核后原生调用前）、系统废纸篓拒绝、已移走但最后落库失败。
 * 每项都查：原片与相邻文件 sha256 + mtime（未获授权零变化）、重启（新实例）后中断恢复幂等、重试不重复生成副本（按 cutKey 复用）、
 * 每张授权最多尝试移走一次。每个 phase 后杀进程另见 test-keep-audio-kill.mjs。
 * 没有 ffmpeg / ffprobe 时打印「跳过」并以 0 退出。Run with: node test-keep-audio-faults.mjs
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint, hasFfmpeg } from './dev/keepAudioWorld.mjs';
import { bootApp } from './dev/keepAudioApp.mjs';
import { makeShelf } from './dev/keepAudioShelf.mjs';

if (!hasFfmpeg()) { console.log('跳过：没有 ffmpeg / ffprobe'); process.exit(0); }

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };
const t0 = Date.now();
const app = await bootApp('faults');
const { world, fake } = app;
const shelf = await makeShelf(app);
const { P, episode, others, m4a } = shelf;
const K = () => app.K;
const deps = () => app.K.releaseDeps();
const ready = async id => {
  const pf = await K().preflightRelease(id, deps());
  assert.equal(pf.status, 'ready', `${id}: ${JSON.stringify(pf.blockers)}`);
  return K().prepareRelease(pf, deps());
};
const quiet = async fn => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };
const restart = async () => { await app.restart(); await quiet(() => app.K.recoverKeepJobsAtStart()); };

await test('空间不足：预检阻塞 space，一刀不切，文件零变化', async () => {
  await episode('space');
  const before = others('');
  world.faults.free = p => (p.endsWith('space.mp4') ? 10 * 1024 * 1024 : undefined);
  const pf = await K().preflightRelease('space', deps());
  world.faults.free = undefined;
  assert.deepEqual(pf.blockers.map(b => b.code), ['space']);
  assert.equal((await K().prepareRelease(pf, deps())).status, 'blocked');
  assert.equal(world.calls.cut, 0);
  assert.deepEqual(others(''), before);
});

await test('转码器缺失：该集失败（missing:ffmpeg），没有片段、原片不动；装好后重试能完成，只移一次', async () => {
  await episode('noff');
  const before = others('');
  world.faults.noFfmpeg = true;
  const r = await quiet(() => ready('noff'));
  world.faults.noFfmpeg = false;
  assert.equal(r.status, 'failed');
  assert.match(r.err, /missing:ffmpeg/);
  assert.equal(app.jobs().noff.phase, 'failed');
  assert.equal(m4a().length, 0);
  assert.deepEqual(others(''), before);
  await restart();
  const ok = await ready('noff');
  assert.equal(ok.status, 'ready');
  assert.deepEqual(await K().confirmRelease(ok.token, deps()), { status: 'trashed' });
  assert.deepEqual(world.calls.trash, [P('noff')]);
  assert.deepEqual(others('noff'), shelf.without(before, 'noff'));
});

await test('写到一半（第 2 刀失败留下 .part）：失败、已验证段留着；重启后重试只补切缺的、.part 清掉、不重复生成副本', async () => {
  await episode('half');
  const before = others('');
  const cut0 = world.calls.cut;
  world.faults.cutErr = i => (i === cut0 + 1 ? 'No space left on device' : null);
  const r = await quiet(() => ready('half'));
  world.faults.cutErr = null;
  assert.equal(r.status, 'failed');
  assert.equal(r.failures.length, 1, '按段报告受影响的句子');
  assert.ok(readdirSync(world.kept).some(f => f.endsWith('.part')), '.part 残留');
  assert.equal(app.jobs().half.done.length, 1, '第 1 段已验证、记在日志里待复用');
  await restart();
  assert.ok(readdirSync(world.kept).some(f => f.endsWith('.part')), '不到 1 小时的 .part 启动时不删（可能正在写）');
  const cut1 = world.calls.cut;
  const ok = await ready('half');
  assert.equal(ok.status, 'ready');
  assert.equal(world.calls.cut - cut1, ok.row.segs.length - 1, '只补切没完成的段');
  assert.ok(!readdirSync(world.kept).some(f => f.endsWith('.part')), '任务开始时清掉 .part');
  assert.ok(shelf.ownsAll(ok.row), '每段一个文件、都在');
  assert.deepEqual(others(''), before, '确认前原片零变化');
});

await test('坏片段文件：重建时校验哈希不对就重切同一段（同名替换），好的段照常复用', async () => {
  const row = (await K().loadKeepAudio('half')).row;
  const bad = join(world.kept, row.segs[0].file);
  writeFileSync(bad, 'rotten bytes');
  await restart();
  const cut1 = world.calls.cut;
  const ok = await ready('half');
  assert.equal(ok.status, 'ready');
  assert.equal(world.calls.cut - cut1, 1, '只重切坏的那一段');
  assert.equal(shelf.sha(bad), row.segs[0].sha256, '同名文件换回正确内容');
  assert.deepEqual(await K().confirmRelease(ok.token, deps()), { status: 'trashed' });
});

await test('坏索引：清单新版本 / 结构坏、任务日志坏 → 预检阻塞、不切、不清理；中断恢复连 .part 都不碰', async () => {
  await episode('idx');
  const before = others('');
  const cut0 = world.calls.cut;
  for (const [bad, code] of [[{ id: 'keep_audio:idx', v: 2, videoId: 'idx' }, 'keepUnknown'], [{ id: 'keep_audio:idx', v: 1, videoId: 'idx', segs: 'x' }, 'keepUnknown']]) {
    fake.data.get('linguaclip_review').get('meta').set('keep_audio:idx', bad);
    K().clearKeepCapsCache();
    const pf = await K().preflightRelease('idx', deps());
    assert.ok(pf.blockers.some(b => b.code === code), JSON.stringify(pf.blockers));
    assert.equal((await K().prepareRelease(pf, deps())).status, 'blocked');
  }
  fake.data.get('linguaclip_review').get('meta').delete('keep_audio:idx');
  const goodJobs = app.ls.get('linguaclip_keep_jobs');
  app.ls.set('linguaclip_keep_jobs', '{"idx": "not a job"');
  const old = join(world.kept, `${'c'.repeat(32)}.part`);
  writeFileSync(old, 'old part');
  utimesSync(old, new Date(Date.now() - 3 * 3600_000), new Date(Date.now() - 3 * 3600_000));
  const pf = await K().preflightRelease('idx', deps());
  assert.ok(pf.blockers.some(b => b.code === 'jobsUnknown'));
  await restart();
  assert.ok(existsSync(old), '日志读不出：中断恢复什么都不动');
  assert.equal(app.ls.get('linguaclip_keep_jobs'), '{"idx": "not a job"', '坏日志不被覆盖');
  const r = await quiet(() => K().prepareRelease({ ...pf, status: 'ready', blockers: [] }, deps()));
  assert.equal(r.status, 'failed', '就算绕过预检，构建也停在 jobsUnknown');
  assert.equal(r.code, 'jobsUnknown');
  app.ls.set('linguaclip_keep_jobs', goodJobs);
  await restart();
  assert.ok(!existsSync(old), '日志好了：超过 1 小时的 .part 启动时清掉');
  assert.equal(world.calls.cut, cut0);
  assert.deepEqual(others(''), before);
});

await test('数据库拒写：清单写不进 → 该集失败、不发授权；片段留给下次；库好了重试 0 刀', async () => {
  await episode('dbw');
  fake.hooks.beforePut = (store, val) => { if (store === 'meta' && val?.id === 'keep_audio:dbw') throw new Error('QuotaExceededError'); };
  const r = await quiet(() => ready('dbw'));
  fake.hooks.beforePut = null;
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'write');
  assert.equal((await K().loadKeepAudio('dbw')).status, 'none');
  assert.equal(K().releaseTokenCount(), 0);
  await restart();
  const cut0 = world.calls.cut;
  const ok = await ready('dbw');
  assert.equal(ok.status, 'ready');
  assert.equal(world.calls.cut, cut0, '全部按 cutKey 复用');
  assert.ok(shelf.ownsAll(ok.row));
  assert.ok(existsSync(P('dbw')));
});

await test('确认后原片被替换：App 复核时发现 → stale(ident)；复核后、原生调用前被换 → 原生拒绝；两次都 0 移走、换上的文件原样', async () => {
  const ok = await ready('dbw');
  copyFileSync(shelf.sample, P('dbw')); // 同名同内容，但 mtime / inode 都变了
  const swapped = fingerprint([P('dbw')]);
  assert.deepEqual(await K().confirmRelease(ok.token, deps()), { status: 'stale', why: 'ident' });
  assert.equal(app.jobs().dbw.phase, 'verified');
  // 换上的文件和导入时记的身份不符：所有权证据不再算数，之后按外部文件（只给路径让用户自己处理）。
  assert.deepEqual((await K().preflightRelease('dbw', deps())).owner, { kind: 'external', why: 'changed' });
  await episode('dbw2');
  const again = await ready('dbw2');
  world.faults.beforeTrash = p => { writeFileSync(p + '.tmp', 'x'); copyFileSync(shelf.sample, p); };
  const r = await K().confirmRelease(again.token, deps());
  world.faults.beforeTrash = null;
  assert.deepEqual(r, { status: 'stale', why: 'ident' });
  assert.ok(!world.calls.trash.includes(P('dbw')) && !world.calls.trash.includes(P('dbw2')));
  assert.ok(existsSync(P('dbw')) && existsSync(P('dbw2')));
  assert.deepEqual(fingerprint([P('dbw')]), swapped, '第一次换上的文件原样（没被移、没被改）');
  assert.equal(app.jobs().dbw2.phase, 'verified', '回到 verified，要求重新预检');
});

await test('系统废纸篓拒绝：保持双份、回 verified；每张授权只试一次；重启后重试成功只移一次', async () => {
  await episode('refuse');
  const before = others('');
  const ok = await ready('refuse');
  world.faults.trashErr = 'Finder: operation not permitted';
  const r = await K().confirmRelease(ok.token, deps());
  world.faults.trashErr = null;
  assert.equal(r.status, 'trashFailed');
  assert.equal(app.jobs().refuse.phase, 'verified');
  assert.deepEqual(others(''), before, '原片、相邻文件零变化');
  assert.equal((await K().loadKeepAudio('refuse')).row.released, undefined);
  assert.equal((await K().confirmRelease(ok.token, deps())).status, 'noToken');
  await restart();
  const cut0 = world.calls.cut;
  const again = await ready('refuse');
  assert.equal(world.calls.cut, cut0);
  assert.deepEqual(await K().confirmRelease(again.token, deps()), { status: 'trashed' });
  assert.equal(world.calls.trash.filter(p => p === P('refuse')).length, 2, '两张授权各试一次（第一次被拒）');
  assert.equal(readdirSync(world.trash).filter(f => f.endsWith('-refuse.mp4')).length, 1, '真正移走一次');
});

await test('已移走但最后落库失败：报已移走（logPending），日志停在 trashing；重启恢复补写 released，再重启无事可做', async () => {
  await episode('late');
  const ok = await ready('late');
  fake.hooks.beforePut = (store, val) => { if (store === 'meta' && val?.id === 'keep_audio:late' && val.released) throw new Error('disk I/O error'); };
  const r = await quiet(() => K().confirmRelease(ok.token, deps()));
  fake.hooks.beforePut = null;
  assert.deepEqual(r, { status: 'trashed', logPending: true });
  assert.equal(app.jobs().late.phase, 'trashing');
  assert.ok(!existsSync(P('late')));
  await restart();
  assert.equal(app.jobs().late.phase, 'done');
  assert.equal((await K().loadKeepAudio('late')).row.released.how, 'trash');
  const snap = JSON.stringify(app.jobs());
  await restart();
  assert.equal(JSON.stringify(app.jobs()), snap, '幂等');
  assert.equal(world.calls.trash.filter(p => p === P('late')).length, 1);
});

await test('全程：kept-audio/ 只有白名单名字，每个片段都被某份清单引用（没有多出来的副本）；废纸篓里的都是原样的原片', async () => {
  const rows = (await K().readAllKeepAudio());
  const used = new Set();
  for (const id of Object.keys(rows.summary)) for (const s of (await K().loadKeepAudio(id)).row.segs) used.add(s.file);
  const loose = m4a().filter(f => !used.has(f));
  const held = new Set(Object.values(app.jobs()).flatMap(j => (j.done ?? []).map(s => s.file)));
  assert.deepEqual(loose.filter(f => !held.has(f)), [], '没人引用的片段');
  for (const f of readdirSync(world.trash)) assert.equal(shelf.sha(join(world.trash, f)), shelf.sampleSha);
});

app.done();
console.log(`\n${n} keep-audio fault tests passed (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
