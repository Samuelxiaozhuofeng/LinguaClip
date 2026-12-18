/**
 * 恢复时命中本机已有片段（docs/keep-audio.md §7「恢复」）：备份里没有、本机 kept-audio/ 有同名同哈希的文件时，
 * 也要按引用它的最长逻辑段解码核对实际时长（哈希对 ≠ 能放够长）；短了 / 解不出 → 和暂存里的坏条目一样，没确认过就不落库。
 * 替身世界见 dev/keepBackupHarness.mjs。Run with: node test-keep-audio-restore-local.mjs
 */
import assert from 'node:assert/strict';
import { BK, K, OWN, env, fresh, library, passed, sha, test } from './dev/keepBackupHarness.mjs';

// Manual backup whose zip lacks A, while this computer still has A in kept-audio/ (hash right).
async function backupWithoutA() {
  const files = await library();
  await K.addLine({ videoId: 'v1', videoName: 'Episode One', videoPath: `${OWN}/v1.mp4`, start: 10, end: 12, text: 'one' }, 'saved');
  const path = `${BK}/LinguaClip-manual.zip`;
  await K.saveBackup('manual', path);
  env.backups.get(path).files.delete(`files/kept-audio/${files.A.name}`);
  return { ...files, path };
}

await test('本机副本哈希对但实际时长装不下它的段 / 解不出 → 查出来；没确认过就不落库、kept-audio/ 不变', async () => {
  for (const how of ['short', 'decode']) {
    fresh();
    const { A, path } = await backupWithoutA();
    const c = await K.openBackup(path);
    assert.deepEqual(c.kept.bad, [], `${how}: 确认时按哈希看本机副本是对的`);
    if (how === 'short') env.durs.set(A.name, 1.0); // its segment needs 9.65–12.5 = 2.85 s
    else env.undecodable.add(A.name);
    const before = new Map([...env.kept].map(([k, v]) => [k, sha(v.body)]));
    await K.startRestore(c);
    const boot = await Promise.race([K.bootRestore(), new Promise(r => setTimeout(() => r('reloading'), 300))]);
    assert.equal(boot.ok, false, `${how}: 不落库`);
    assert.ok(!env.calls.some(([k]) => k === 'unpack'), `${how}: 主解包一次都没跑`);
    assert.deepEqual(new Map([...env.kept].map(([k, v]) => [k, sha(v.body)])), before, `${how}: kept-audio/ 一个字节都没变`);
  }
});

await test('本机副本解码够长：照常恢复，不报不完整', async () => {
  const { A, path } = await backupWithoutA();
  const c = await K.openBackup(path);
  await K.startRestore(c);
  const boot = await Promise.race([K.bootRestore(), new Promise(r => setTimeout(() => r('reloading'), 300))]);
  assert.equal(boot, 'reloading');
  assert.ok(env.kept.has(A.name));
});

console.log(`\n${passed()} keep-audio restore (local copy) tests passed`);
