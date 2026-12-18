/**
 * 保留标记原声 · 「唯一原声不会被别的路径删掉」的真实文件检查（产品必测行为 4；docs/keep-audio.md §7）：
 * 真模块 + 真 ffmpeg + 真临时文件（dev/keepAudioApp.mjs）。先真释放一集（原片进废纸篓、只剩片段），然后强制触发：
 * 卡片片段清扫（clips.ts fillClips → sweepClips 只扫 clips/）、零复习卡、自动备份轮换（9 份 → 只留 7 份）、
 * 同步合入（syncKeepAudioBatch：换 id 搬清单、远端删除只改 orphan）、恢复旧库（旧库里没有这集）、删掉最后一条标记与最后一张卡、
 * 「清理没人用的文件」——每一步之后 kept-audio/ 的片段文件都还在、哈希不变、解码出的声音仍是那几句；
 * 最后换空库恢复手动备份：这台电脑没有原片 → 片段模式；另一台电脑把原片放回原路径 → 整集模式（能力每台设备各自实时探测，清单不变）。
 * 没有 ffmpeg / ffprobe 时打印「跳过」并以 0 退出。Run with: node test-keep-audio-guard.mjs
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeS16, dominant, fingerprint, hasFfmpeg } from './dev/keepAudioWorld.mjs';
import { bootApp } from './dev/keepAudioApp.mjs';
import { makeShelf } from './dev/keepAudioShelf.mjs';

if (!hasFfmpeg()) { console.log('跳过：没有 ffmpeg / ffprobe'); process.exit(0); }

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };
const t0 = Date.now();
const app = await bootApp('guard');
const { world } = app;
const shelf = await makeShelf(app);
const K = () => app.K;
const CANDS = [500, 600, 700, 800, 900, 1000];
const quiet = async fn => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };

// 旧库：还没有这集时的手动备份。
await K().saveVideoToDB({ id: 'older', displayName: 'Older', videoFileName: 'older.mp4', videoPath: join(world.own, 'older.mp4'), subtitleText: shelf.SRT, dateAdded: 1, lastPracticed: 1 });
const oldZip = (await K().saveBackup('manual', join(world.backups, 'old-library.zip'))).path;

await shelf.episode('g1');
const ref = i => ({ videoId: 'g1', videoName: 'Episode g1', videoPath: shelf.P('g1'), text: shelf.LINES[i][2], start: shelf.LINES[i][0], end: shelf.LINES[i][1] });
await K().addLine(ref(8), 'saved');
const deps = K().releaseDeps();
const r = await K().prepareRelease(await K().preflightRelease('g1', deps), deps);
assert.equal(r.status, 'ready');
assert.equal((await K().confirmRelease(r.token, deps)).status, 'trashed');
const KEPT = r.row.segs.map(s => join(world.kept, s.file));
const keptPrint = () => fingerprint(KEPT);
const PRINT = keptPrint();
const COVERED = r.row.lines.map(l => shelf.LINES.findIndex(x => x[0] === l.start));

/** 片段文件一个不少、哈希与 mtime 不变，每条覆盖行（按 id）解码出的声音对。 */
async function intact(id, tag, { fresh = false } = {}) {
  const shaOnly = fp => Object.fromEntries(Object.entries(fp).map(([k, v]) => [k, v && v.sha]));
  if (fresh) assert.deepEqual(shaOnly(keptPrint()), shaOnly(PRINT), `${tag}: 片段从备份解出，内容一字不差`);
  else assert.deepEqual(keptPrint(), PRINT, `${tag}: 片段文件哈希 / mtime 不变`);
  for (const i of COVERED) {
    const [s, e, text] = shelf.LINES[i];
    const src = await K().keptSource(id, s, e, text);
    assert.ok(src, `${tag}: 第 ${i + 1} 句应有原声`);
    assert.equal(dominant(decodeS16(src.path), s - src.offset, e - src.offset, CANDS), 500 + 100 * Math.floor(s / 30), `${tag}: 第 ${i + 1} 句`);
  }
}

await test('强制卡片片段清扫：只扫 clips/（多余的卡片片段被清），kept-audio/ 一个不动', async () => {
  writeFileSync(join(world.clips, 'stray.m4a'), 'stray card clip');
  await quiet(() => K().fillClips());
  assert.ok(world.calls.sweep.length >= 1, '清扫真的跑了');
  assert.ok(!existsSync(join(world.clips, 'stray.m4a')));
  assert.deepEqual(world.calls.remove, []);
  await intact('g1', '清扫后');
});

await test('零复习卡：清扫不跑（卡片库可能刚丢），标记仍能回听', async () => {
  await K().deleteVideoCards('g1');
  assert.equal((await K().getAllCards()).length, 0);
  const sweeps = world.calls.sweep.length;
  writeFileSync(join(world.clips, 'keep-me.m4a'), 'x');
  await quiet(() => K().fillClips());
  assert.equal(world.calls.sweep.length, sweeps);
  assert.ok(existsSync(join(world.clips, 'keep-me.m4a')));
  await intact('g1', '零卡');
});

await test('自动备份轮换：连做 9 份只留 7 份，每份 manifest 都记着片段名；片段不动；清理没人用的文件 = 无可清', async () => {
  for (let i = 0; i < 9; i++) await K().saveBackup('auto');
  const autos = readdirSync(world.backups).filter(f => f.startsWith('LinguaClip-auto-'));
  assert.equal(autos.length, 7);
  const names = await world.bridge.backupKeptAudio();
  assert.deepEqual(names, r.row.segs.map(s => s.file).sort());
  const plan = await K().planOrphanClean(Date.now() + 48 * 3600_000);
  assert.deepEqual(plan.status === 'ok' && plan.names, []);
  await intact('g1', '轮换后');
});

await test('同步合入：换 id 清单搬过去；远端删掉素材只改 orphan；片段都不动', async () => {
  await K().syncKeepAudioBatch({ gone: [], moved: [{ from: 'g1', to: 'g1b', same: true }] });
  assert.equal((await K().loadKeepAudio('g1')).status, 'none');
  await intact('g1b', '换 id 后');
  await K().syncKeepAudioBatch({ gone: ['g1b'], moved: [] });
  assert.equal((await K().loadKeepAudio('g1b')).row.orphan, true);
  await intact('g1b', '远端删除后');
  await K().syncKeepAudioBatch({ gone: [], moved: [{ from: 'g1b', to: 'g1', same: true }] });
  await intact('g1', '搬回来');
});

await test('删掉最后一条标记、最后一张卡：清单一字不变，原声照样在', async () => {
  const before = JSON.stringify((await K().loadKeepAudio('g1')).row);
  for (const m of (await K().loadWatchMarks('g1')).marks) await K().removeWatchMark('g1', m.id);
  assert.equal((await K().loadWatchMarks('g1')).marks.length, 0);
  assert.equal(JSON.stringify((await K().loadKeepAudio('g1')).row), before);
  await intact('g1', '最后引用删掉后');
});

let newZip;
await test('恢复旧库（没有这集）：不删任何片段；24 小时内也不算没人用；再恢复新备份 → 原声回来', async () => {
  newZip = (await K().saveBackup('manual', join(world.backups, 'new-library.zip'))).path;
  const c = await K().openBackup(oldZip);
  await K().startRestore(c);
  assert.equal(await Promise.race([K().bootRestore(), new Promise(res => setTimeout(() => res('reloading'), 3000))]), 'reloading');
  await app.restart();
  assert.equal((await K().loadKeepAudio('g1')).status, 'none', '旧库里没有这集');
  assert.deepEqual(keptPrint(), PRINT, '恢复不删 kept-audio/ 里的文件');
  const plan = await K().planOrphanClean();
  assert.deepEqual(plan.status === 'ok' && plan.names, [], '新近的、备份引用的都不算没人用');
  const c2 = await K().openBackup(newZip);
  assert.deepEqual(c2.kept.bad, []);
  await K().startRestore(c2);
  await Promise.race([K().bootRestore(), new Promise(res => setTimeout(res, 3000))]);
  await app.restart();
  await intact('g1', '恢复新备份后');
});

await test('换空库恢复手动备份：这台电脑没有原片 → 片段模式离线可播；另一台把原片放回原路径 → 整集模式（清单不变）', async () => {
  await app.wipe();
  const c = await K().openBackup(newZip);
  await K().startRestore(c);
  await Promise.race([K().bootRestore(), new Promise(res => setTimeout(res, 3000))]);
  await app.restart();
  const rec = await K().getVideoFromDB('g1');
  assert.equal((await K().mediaCaps(rec)).mode, 'kept');
  await intact('g1', '空库恢复后', { fresh: true });
  const row = JSON.stringify((await K().loadKeepAudio('g1')).row);
  copyFileSync(shelf.sample, shelf.P('g1')); // 另一台设备：原片就在记录的路径上
  assert.equal((await K().mediaCaps(rec)).mode, 'full');
  assert.equal(JSON.stringify((await K().loadKeepAudio('g1')).row), row, '能力每台设备实时探测，不写清单');
});

app.done();
console.log(`\n${n} keep-audio guard tests passed (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
