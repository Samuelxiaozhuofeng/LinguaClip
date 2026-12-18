/**
 * 保留原声的备份 / 恢复 / 清理保护 / 删除素材 / 换 id（docs/keep-audio.md §7）。真模块（backupData、restore、keepAudioManage、
 * keepAudioIds、keepAudioStore、watchMarks、review）+ 内存 IndexedDB（dev/txIdb.mjs）+ 假的 utils/desktop（文件在内存里、哈希真算）。
 * - 打包名单 = 清单引用闭包；缺失 / 损坏报不完整、不装进 zip；自动备份只写名单不装文件。
 * - 恢复：确认时报不完整；落库前再核对并解码，确认时没列出的缺 / 坏 → 不落库（现有学习库原样、标记留着）；空库恢复后无原片能按清单出声；
 *   恢复旧库不删新库独有的片段。
 * - 清理：持有者（清单 / 备份名单 / 任务日志 / 同步名单）任一读不出 → 不清；不到 24 小时不清。
 * - 删除素材三种分支；取消最后一个标记 / 删卡 / 改字幕重定位 / 清标记都不动清单；同步换 id 清单跟着搬。
 * 恢复相关见 test-keep-audio-restore.mjs。Run with: node test-keep-audio-backup.mjs
 */
import assert from 'node:assert/strict';
import { BK, K, OWN, env, fake, fresh, library, line, ls, passed, putKept, putRow, row, seg, sha, ss, test, video, SRT } from './dev/keepBackupHarness.mjs';

// --- refs (pure) ---
await test('keptAudioRefs：去重、记录归属；新版本行能认出的也算；同名不同哈希报问题；坏行跳过', async () => {
  const A = putKept('a'), B = putKept('b');
  const r1 = row('v1', [seg(A, 0, 2)], [line(A, 0, 1, 'x')]);
  const r2 = row('v2', [seg(A, 0, 2), seg(B, 3, 5)], [line(B, 3, 4, 'y')]);
  const newer = { ...row('v3', [seg(B, 3, 5)], []), v: 2 };
  const broken = { ...row('v4', [seg(B, 3, 5)], []), media: null };
  const r = K.keptAudioRefs([r1, r2, newer, broken, { id: 'watch_marks:v1' }]);
  assert.deepEqual(r.refs.map(x => x.name), [A.name, B.name].sort());
  assert.deepEqual(r.owners.get(A.name), ['v1', 'v2']);
  assert.deepEqual(r.owners.get(B.name), ['v2', 'v3']);
  assert.equal(r.problem, null);
  const clash = K.keptAudioRefs([r1, row('v5', [{ ...seg(A, 0, 2), bytes: 999 }], [])]);
  assert.match(clash.problem, /differs/);
});

await test('checkBackup：manifest.keptAudio 缺省放行；坏名字 / 哈希与名字不符 / 重复 / 不是数组 → 整份拒', async () => {
  const A = putKept('a');
  const base = { format: 1, app: '1.0.0', createdAt: 1, platform: 'mac', ownDir: OWN, videos: 0, cards: 0, hadLicense: false, files: true, clips: [] };
  const data = { videos: [], cards: [], reviewMeta: [], localStorage: {} };
  assert.equal(K.checkBackup(base, data, '1.0.0'), null);
  assert.equal(K.checkBackup({ ...base, keptAudio: [A] }, data, '1.0.0'), null);
  for (const bad of [
    'x', [{ ...A, name: '../x.m4a' }], [{ ...A, sha256: 'f'.repeat(64) }], [A, A], [{ ...A, bytes: 0 }], [{ name: A.name }],
  ]) assert.ok(K.checkBackup({ ...base, keptAudio: bad }, data, '1.0.0'), JSON.stringify(bad));
});

// --- cleanup protection ---
const OLD = Date.now() - 48 * 3600_000;
await test('清理没人用的文件：只删没人持有且超过 24 小时的；自动备份名单、任务日志、同步名单都算持有', async () => {
  const { A } = await library();
  const inBackup = putKept('only in an auto backup', OLD);
  const inJob = putKept('verified, not yet in a list', OLD);
  const fresh24 = putKept('orphan but new', Date.now());
  const orphan = putKept('nobody', OLD);
  const viaSync = putKept('waiting to upload', OLD);
  env.kept.get(A.name).mtimeMs = OLD;
  env.backups.set(`${BK}/LinguaClip-auto-2026-01-01.zip`, { manifest: JSON.stringify({ keptAudio: [inBackup] }), data: '{}', files: new Map() });
  ls.set(K.KEEP_JOBS_KEY, JSON.stringify({ v1: { phase: 'failed', planId: 'p', at: 1, done: [seg(inJob, 0, 2)] } }));
  const off = K.registerKeptAudioHolder(async () => [viaSync.name]);
  const plan = await K.planOrphanClean();
  assert.deepEqual(plan, { status: 'ok', names: [orphan.name], bytes: orphan.bytes });
  assert.deepEqual(await K.cleanOrphanFiles(plan.names), { status: 'ok', removed: 1 });
  assert.ok(!env.kept.has(orphan.name) && env.kept.has(A.name) && env.kept.has(fresh24.name) && env.kept.has(inBackup.name) && env.kept.has(inJob.name) && env.kept.has(viaSync.name));
  off();
});

await test('清理：任一持有者读不出（清单坏 / 新版本、备份 manifest 坏、任务日志坏、同步名单读不出、列目录失败）→ 一个都不删', async () => {
  const cases = [
    ['rowsUnknown', async () => { fake.setRow('linguaclip_review', 'meta', { id: 'keep_audio:zz', v: 9 }); }],
    ['backups', async () => { env.backups.set(`${BK}/LinguaClip-pre-1.zip`, { manifest: '{broken', data: '', files: new Map() }); }],
    ['jobs', async () => { ls.set(K.KEEP_JOBS_KEY, '{not json'); }],
    ['sync', null],
    ['list', async () => { globalThis.__BRIDGE__.keepAudioList = async () => { throw new Error('io'); }; }],
  ];
  const list = globalThis.__BRIDGE__.keepAudioList;
  for (const [why, breakIt] of cases) {
    fresh();
    await library();
    const orphan = putKept('nobody', OLD);
    const offs = [];
    if (why === 'sync') offs.push(K.registerKeptAudioHolder(async () => null));
    else await breakIt();
    const plan = await K.planOrphanClean();
    assert.deepEqual(plan, { status: 'unknown', why }, why);
    assert.equal((await K.cleanOrphanFiles([orphan.name])).status, 'unknown', why);
    assert.ok(env.kept.has(orphan.name), why);
    offs.forEach(f => f());
    globalThis.__BRIDGE__.keepAudioList = list;
  }
});

// --- delete material ---
await test('删除素材「保留复习卡」：清单改 orphan，片段一个不动，卡仍能从原声出声', async () => {
  const { A } = await library();
  await K.addLine({ videoId: 'v1', videoName: 'Episode One', videoPath: `${OWN}/v1.mp4`, start: 10, end: 12, text: 'one' }, 'saved');
  const before = await K.keptBeforeDelete('v1');
  assert.equal(before.status, 'ok');
  assert.equal(before.covered, 1);
  await K.deleteVideoCards('v1', true);
  await K.keptAfterDelete('v1', before.row, true, true);
  const after = await K.loadKeepAudio('v1');
  assert.equal(after.row.orphan, true);
  assert.equal(env.kept.size, 3);
  assert.ok(await K.keptSource('v1', 10, 12, 'one'));
  assert.ok(!env.calls.some(([k]) => k === 'remove'));
});

await test('删除素材不保留卡：清单行删掉，只删它独占的片段（与别集共用的、备份引用的留着）', async () => {
  const { A, B, S } = await library();
  env.backups.set(`${BK}/LinguaClip-auto-1.zip`, { manifest: JSON.stringify({ keptAudio: [B] }), data: '{}', files: new Map() });
  const before = await K.keptBeforeDelete('v2');
  await K.keptAfterDelete('v2', before.row, false, true); // 删卡成功、这集已没有卡
  assert.equal((await K.loadKeepAudio('v2')).status, 'none');
  assert.ok(env.kept.has(S.name), 'shared with v1');
  assert.ok(env.kept.has(B.name), 'an automatic backup still names it');
  const r = await K.dropKeptEpisode('v1', (await K.loadKeepAudio('v1')).row.updatedAt);
  assert.deepEqual(r, { status: 'ok', removed: 2, held: 0 });
  assert.ok(!env.kept.has(A.name) && !env.kept.has(S.name));
});

await test('删除素材时删卡失败 / 卡片状态未知 / 还有剩下的卡：清单改 orphan 留着，片段一个不删', async () => {
  const { B, S } = await library();
  // 删卡事务失败：调用方告诉它卡没删成。
  let before = await K.keptBeforeDelete('v2');
  assert.equal(await K.keptAfterDelete('v2', before.row, false, false), 'orphan');
  assert.equal((await K.loadKeepAudio('v2')).row.orphan, true);
  assert.ok(env.kept.has(B.name) && env.kept.has(S.name));
  assert.ok(!env.calls.some(([k]) => k === 'remove'));
  // 卡说删成了，但重新确认时这集还有卡：照样留着。
  fresh();
  await library();
  await K.addLine({ videoId: 'v1', videoName: 'Episode One', videoPath: `${OWN}/v1.mp4`, start: 10, end: 12, text: 'one' }, 'saved');
  before = await K.keptBeforeDelete('v1');
  assert.equal(await K.keptAfterDelete('v1', before.row, false, true), 'orphan');
  assert.equal((await K.loadKeepAudio('v1')).row.orphan, true);
  // 确认不了（读卡失败）：同样留着。
  fresh();
  await library();
  before = await K.keptBeforeDelete('v2');
  assert.equal(await K.keptAfterDelete('v2', before.row, false, true, async () => { throw new Error('cards unreadable'); }), 'orphan');
  assert.equal((await K.loadKeepAudio('v2')).row.orphan, true);
  // 真的没有卡了才删。
  assert.equal(await K.keptAfterDelete('v2', (await K.loadKeepAudio('v2')).row, false, true), 'dropped');
  assert.equal((await K.loadKeepAudio('v2')).status, 'none');
});

await test('删除某集原声：期间被改过 → stale 不删；清单读不出 → 不动；持有者读不出 → 只删清单行，文件全留', async () => {
  const { A, S } = await library();
  const cur = (await K.loadKeepAudio('v1')).row;
  assert.equal((await K.dropKeptEpisode('v1', cur.updatedAt - 1)).status, 'stale');
  assert.equal((await K.loadKeepAudio('v1')).status, 'ok');
  fake.setRow('linguaclip_review', 'meta', { id: 'keep_audio:bad', v: 9 });
  assert.equal((await K.dropKeptEpisode('bad', 1)).status, 'unknown');
  assert.equal((await K.keptBeforeDelete('bad')).status, 'unknown');
  ls.set(K.KEEP_JOBS_KEY, '{not json');
  const r = await K.dropKeptEpisode('v1', cur.updatedAt);
  assert.equal(r.status, 'ok');
  assert.equal(r.removed, 0);
  assert.ok(r.filesUnknown);
  assert.ok(env.kept.has(A.name) && env.kept.has(S.name));
  assert.equal((await K.loadKeepAudio('v1')).status, 'none');
});

await test('取消最后一个标记 / 删卡 / 改字幕重定位 / 清标记：清单一个字都不变', async () => {
  await library();
  const before = JSON.stringify((await K.loadKeepAudio('v1')).row);
  const lines = [{ start: 10, end: 12, text: 'one' }, { start: 20, end: 22, text: 'two' }, { start: 60, end: 62, text: 'three' }];
  const args = { line: lines[0], session: 1, srt: 's', lines, now: 50 };
  assert.equal((await K.toggleWatchMark('v1', args)).action, 'added');
  assert.equal((await K.toggleWatchMark('v1', args)).action, 'removed'); // the last mark goes
  const card = await K.addLine({ videoId: 'v1', videoName: 'E', videoPath: `${OWN}/v1.mp4`, start: 10, end: 12, text: 'one' }, 'saved');
  await K.removeCard(card.id);
  await K.reviseWatchMarks('v1', SRT.replace('one', 'uno'));
  await K.purgeWatchMarks(['v1']);
  assert.equal(JSON.stringify((await K.loadKeepAudio('v1')).row), before);
});

// --- id moves (sync rekey) ---
await test('同步换 id：清单搬到新 id；字幕不同按起点 + 文本重新对齐（对不上标 lost）；目标已有 → 原行改 orphan 留着；同步删除只改 orphan', async () => {
  const { A } = await library();
  await K.syncKeepAudioBatch({ gone: [], moved: [{ from: 'v1', to: 'v1b', same: true }] });
  assert.equal((await K.loadKeepAudio('v1')).status, 'none');
  const moved = (await K.loadKeepAudio('v1b')).row;
  assert.equal(moved.videoId, 'v1b');
  assert.deepEqual(moved.lines.map(l => !!l.lost), [false, false]);
  assert.ok(await K.keptSource('v1b', 10, 12, 'one'));
  // Different subtitles: 'one' is now 'uno' → lost; 'three' still there → kept.
  await K.syncKeepAudioBatch({ gone: [], moved: [{ from: 'v1b', to: 'v1c', same: false, subtitleText: SRT.replace('one', 'uno') }] });
  const re = (await K.loadKeepAudio('v1c')).row;
  assert.deepEqual(re.lines.map(l => [l.text, !!l.lost]), [['one', true], ['three', false]]);
  assert.ok(!(await K.keptSource('v1c', 10, 12, 'one')));
  // Target already has its own: the source row stays (orphan), nothing lost.
  await K.syncKeepAudioBatch({ gone: [], moved: [{ from: 'v1c', to: 'v2', same: true }] });
  assert.equal((await K.loadKeepAudio('v1c')).row.orphan, true);
  assert.equal((await K.loadKeepAudio('v2')).row.orphan, undefined);
  // Gone by a sync tombstone: orphan only, files untouched.
  await K.syncKeepAudioBatch({ gone: ['v2'], moved: [] });
  assert.equal((await K.loadKeepAudio('v2')).row.orphan, true);
  assert.equal(env.kept.size, 3);
  assert.ok(env.kept.has(A.name));
});

console.log(`\n${passed()} keep-audio backup / cleanup tests passed`);
