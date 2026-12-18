/**
 * 保留原声的手动备份与恢复（docs/keep-audio.md §7「手动完整备份」「恢复」）：打包结果以原生实际打进 zip 的为准；
 * 恢复按「清单推导的引用 ∪ manifest 名单」核对（名单被清空 / 漏项也查得出，冲突整份拒）；落库前先在暂存目录解码核对时长与哈希，
 * 出现没确认过的缺 / 坏 → 不解包、不动 kept-audio/、不落库。替身世界见 dev/keepBackupHarness.mjs。
 * Run with: node test-keep-audio-restore.mjs
 */
import assert from 'node:assert/strict';
import { BK, K, OWN, env, fake, fresh, library, line, ls, passed, putKept, putRow, row, seg, sha, ss, test, video, SRT } from './dev/keepBackupHarness.mjs';

// --- backups ---
await test('手动备份：只装清单引用且本机哈希对的；缺失 / 损坏照实报不完整并列受影响的集；无关文件不装', async () => {
  const { A, B, S } = await library();
  putKept('unrelated D');
  env.kept.delete(B.name);                                   // missing
  env.kept.set(S.name, { body: Buffer.from('rot'), mtimeMs: 0 }); // damaged
  const done = await K.saveBackup('manual', '/Users/test/Desktop/b.zip');
  const z = env.backups.get('/Users/test/Desktop/b.zip');
  assert.deepEqual([...z.files.keys()], [`files/kept-audio/${A.name}`]);
  assert.deepEqual(done.manifest.keptAudio.map(e => e.name), [A.name, B.name, S.name].sort());
  assert.deepEqual(done.kept.bad.sort(), [B.name, S.name].sort());
  assert.deepEqual(done.kept.affected.sort(), ['Episode One', 'Episode Two']);
});

await test('自动备份：manifest 写 keptAudio 名单，不装文件、不核对文件', async () => {
  const { A, B, S } = await library();
  const done = await K.saveBackup('auto');
  assert.deepEqual(done.manifest.keptAudio.map(e => e.name), [A.name, B.name, S.name].sort());
  assert.equal(env.backups.get(done.path).files.size, 0);
  assert.ok(!env.calls.some(([k]) => k === 'check'));
});

// The restore round trip: back up by hand, empty the computer, restore from the copy.
async function manualBackupThenEmpty() {
  const files = await library();
  await K.addLine({ videoId: 'v1', videoName: 'Episode One', videoPath: `${OWN}/v1.mp4`, start: 10, end: 12, text: 'one' }, 'saved');
  const done = await K.saveBackup('manual', `${BK}/LinguaClip-manual.zip`);
  assert.equal(done.kept.bad.length, 0);
  const zip = env.backups.get(`${BK}/LinguaClip-manual.zip`);
  fresh();
  env.backups.set(`${BK}/LinguaClip-manual.zip`, zip);
  return { ...files, zipPath: `${BK}/LinguaClip-manual.zip` };
}
const restore = async (path, beforeStart) => {
  const c = await K.openBackup(path);
  if (beforeStart) await beforeStart(c);
  await K.startRestore(c);
  return { c, boot: await Promise.race([K.bootRestore(), new Promise(r => setTimeout(() => r('reloading'), 300))]) };
};

await test('空库恢复手动备份：校验通过 → 落库 + 片段解出；原片不在也能按清单出原声；没说不完整', async () => {
  const { A, S, zipPath } = await manualBackupThenEmpty();
  assert.equal(env.kept.size, 0);
  const { c, boot } = await restore(zipPath);
  assert.deepEqual(c.kept.bad, []);
  assert.equal(boot, 'reloading', 'restore finished and reloads');
  assert.ok(env.kept.has(A.name) && env.kept.has(S.name));
  assert.equal((await K.getAllVideosFromDB()).length, 2);
  assert.equal((await K.loadKeepAudio('v1')).status, 'ok');
  // No original file anywhere: the kept line still has a playable source.
  const src = await K.keptSource('v1', 10, 12, 'one');
  assert.deepEqual(src, { path: `${OWN}/kept-audio/${A.name}`, offset: 9.65, span: { from: 9.65, to: 12.5 } });
  assert.equal(JSON.parse(ss.get('linguaclip_restored')).kept, '');
});

await test('确认时就缺 / 坏：确认框列出不完整与受影响的集；用户仍恢复 → 落库，恢复完提示「原声不完整」', async () => {
  const { S, zipPath } = await manualBackupThenEmpty();
  env.backups.get(zipPath).files.set(`files/kept-audio/${S.name}`, Buffer.from('rotten in zip'));
  const { c, boot } = await restore(zipPath);
  assert.deepEqual(c.kept.bad, [S.name]);
  assert.match(c.keptText, /Episode One/);
  assert.match(c.keptText, /Episode Two/);
  assert.equal(boot, 'reloading');
  assert.ok(!env.kept.has(S.name), 'bad bytes never land under a kept name');
  assert.ok(JSON.parse(ss.get('linguaclip_restored')).kept.length > 0);
});

await test('确认之后才坏（解包后哈希不对 / 解码失败）：不落库，现有学习库原样，恢复标记留着', async () => {
  for (const how of ['hash', 'decode']) {
    fresh();
    const { A, zipPath } = await manualBackupThenEmpty();
    await K.saveVideoToDB(video('mine', 'My current episode'));
    const { boot } = await restore(zipPath, async () => {
      if (how === 'hash') env.backups.get(`${BK}/restore-staged.zip`).files.set(`files/kept-audio/${A.name}`, Buffer.from('rotten later'));
      else env.undecodable.add(A.name);
    });
    assert.equal(boot.ok, false, how);
    assert.match(boot.error, /1/, how);
    assert.deepEqual((await K.getAllVideosFromDB()).map(v => v.id), ['mine'], `${how}: current library untouched`);
    assert.equal((await K.loadKeepAudio('v1')).status, 'none', how);
    assert.ok(ls.has('linguaclip_restore_pending'), `${how}: marker stays (retry / back / give up)`);
  }
});

await test('恢复旧库不删新库独有的片段；恢复的是自动备份（不带文件）时核对本机', async () => {
  const { A } = await library();
  const auto = await K.saveBackup('auto');
  const N = putKept('new episode only');
  await K.saveVideoToDB(video('v9', 'Newer'));
  await putRow(row('v9', [seg(N, 0, 2)], [line(N, 0.35, 1.5, 'new')]));
  const { c, boot } = await restore(auto.path);
  assert.deepEqual(c.kept.bad, []);
  assert.equal(boot, 'reloading');
  assert.ok(env.kept.has(N.name) && env.kept.has(A.name), 'nothing in kept-audio/ is deleted by a restore');
  assert.equal((await K.loadKeepAudio('v9')).status, 'none');
  assert.ok(!env.calls.some(([k]) => k === 'remove'));
});

// --- A2-21: what the report says = what the zip really holds ---
await test('手动备份的完整性报告来自实际打好的 zip：超过单文件上限没装进去的照实报不完整', async () => {
  const { A, B, S } = await library();
  env.entryMax = 7; // 'sound A' / 'sound B' 7 bytes fit; 'shared S' (8) does not
  const done = await K.saveBackup('manual', '/Users/test/Desktop/big.zip');
  const z = env.backups.get('/Users/test/Desktop/big.zip').files;
  const inZip = new Set([...z.keys()].map(k => k.slice('files/kept-audio/'.length)));
  assert.ok(!inZip.has(S.name));
  assert.deepEqual(done.kept.bad, [S.name], '报告 = 没进 zip 的那个');
  for (const r of done.manifest.keptAudio) assert.equal(inZip.has(r.name), !done.kept.bad.includes(r.name), `${r.name}: 报告与 zip 一致`);
  assert.ok(inZip.has(A.name) && inZip.has(B.name));
});

// --- A2-6: the restore derives its own reference list from the data ---
await test('恢复按清单推导引用：manifest 名单被清空、包里片段也没了 → 照样查出缺失，确认框说不完整；不确认就不落库', async () => {
  const { A, B, S, zipPath } = await manualBackupThenEmpty();
  const z = env.backups.get(zipPath);
  const m = JSON.parse(z.manifest);
  m.keptAudio = [];
  z.manifest = JSON.stringify(m);
  z.files.clear();
  await K.saveVideoToDB(video('mine', 'My current episode'));
  const c = await K.openBackup(zipPath);
  assert.equal(c.kept.total, 3, '引用数来自清单，不信 manifest 的空名单');
  assert.deepEqual(c.kept.bad.sort(), [A.name, B.name, S.name].sort());
  assert.ok(c.keptText.length > 0, '确认框写「原声不完整」');
  // A confirm that didn't list them (hand-built candidate without `kept`) must not land.
  await K.startRestore({ ...c, kept: undefined });
  const boot = await Promise.race([K.bootRestore(), new Promise(r => setTimeout(() => r('reloading'), 300))]);
  assert.equal(boot.ok, false);
  assert.deepEqual((await K.getAllVideosFromDB()).map(v => v.id), ['mine'], '现有学习库原样');
});

await test('恢复：manifest 名单漏一项 → 仍按清单核对；名单与清单同名不同哈希 / 大小 → 整份拒', async () => {
  const { A, S, zipPath } = await manualBackupThenEmpty();
  const z = env.backups.get(zipPath);
  const m = JSON.parse(z.manifest);
  m.keptAudio = m.keptAudio.filter(e => e.name !== S.name);
  z.manifest = JSON.stringify(m);
  z.files.delete(`files/kept-audio/${S.name}`);
  const c = await K.openBackup(zipPath);
  assert.deepEqual(c.kept.bad, [S.name], '漏掉的那项照样核对出缺失');
  const m2 = JSON.parse(z.manifest);
  m2.keptAudio = m2.keptAudio.map(e => (e.name === A.name ? { ...e, bytes: e.bytes + 1 } : e));
  z.manifest = JSON.stringify(m2);
  await assert.rejects(K.openBackup(zipPath), /conflict/, '摘要冲突整份拒');
  assert.ok(K.checkBackup(m2, JSON.parse(z.data), '1.0.0'), 'checkBackup 也拒');
});

// --- A2-22: decode in staging first, nothing written on failure ---
await test('恢复：片段实际时长装不下它的段 / 解码失败 → 先在暂存目录查出，不解包、不动 kept-audio/、不落库', async () => {
  for (const how of ['short', 'decode']) {
    fresh();
    const { A, zipPath } = await manualBackupThenEmpty();
    const mine = putKept('a file already here');
    await K.saveVideoToDB(video('mine', 'My current episode'));
    const before = new Map([...env.kept].map(([k, v]) => [k, sha(v.body)]));
    const { boot } = await restore(zipPath, async () => {
      if (how === 'short') env.durs.set(A.name, 1.0); // row needs 9.65–12.5 = 2.85 s
      else env.undecodable.add(A.name);
    });
    assert.equal(boot.ok, false, how);
    assert.ok(!env.calls.some(([k, skip]) => k === 'unpack'), `${how}: 主解包（clips / 缓存）一次都没跑`);
    assert.deepEqual(new Map([...env.kept].map(([k, v]) => [k, sha(v.body)])), before, `${how}: kept-audio/ 一个字节都没变`);
    assert.ok(env.kept.has(mine.name));
    assert.equal(env.staging.size, 0, `${how}: 暂存清空`);
    assert.deepEqual((await K.getAllVideosFromDB()).map(v => v.id), ['mine'], `${how}: 现有学习库原样`);
  }
});

await test('恢复成功：片段经暂存校验后才发布，主解包跳过原声条目', async () => {
  const { A, S, zipPath } = await manualBackupThenEmpty();
  const { boot } = await restore(zipPath);
  assert.equal(boot, 'reloading');
  const order = env.calls.map(([k]) => k).filter(k => ['stage', 'promote', 'unpack'].includes(k));
  assert.deepEqual(order, ['stage', 'promote', 'unpack']);
  assert.deepEqual(env.calls.find(([k]) => k === 'unpack'), ['unpack', true]);
  assert.ok(env.kept.has(A.name) && env.kept.has(S.name));
});

console.log(`\n${passed()} keep-audio restore tests passed`);
