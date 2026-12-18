/**
 * 保留原声发到手机 · 电脑端的门（docs/keep-audio.md §8，第 2 轮复审 B-6 / B-i1 / B-i2 / B-i3 / B-i5）：
 * 网盘清单被回滚到旧版时先重新发布、删片段前重读远端清单确认不再引用；暂存满时不缓存回传文件 etag、腾空后重收；
 * 事务内对不上的操作也受 500 上限、只有暂存成功的才推进水位；手机删除墓碑用协议版本（与到达顺序无关）；
 * 每日核对 / 待删 / 暂存会让早退探测认为有活。夹具 dev/keepSyncWorld.mjs。Run with: node test-keep-audio-sync-gate.mjs
 */
import assert from 'node:assert/strict';
import { K, DESK, PHONE, PHONE2, T, SRT_A, mk, argsFor, world, makePhone, manifestOf, deskMark, opsFile, runner, now, tick } from './dev/keepSyncWorld.mjs';

const { test, done } = runner('test-keep-audio-sync-gate');
const MAN = `keep/${DESK}.json.gz`;
const OPS = id => `keep/${id}.ops.json.gz`;
const base = (devId = PHONE) => ({ to: DESK, videoId: 'v1', markId: '4.00', devId, srt: SRT_A });
const PEERS3 = () => [
  { devId: DESK, platform: 'mac', exportedAt: now(), lastMergedAt: now() },
  { devId: PHONE, platform: 'android', exportedAt: now(), lastMergedAt: now() },
  { devId: PHONE2, platform: 'android', exportedAt: now(), lastMergedAt: now() },
];
/** 网盘上清单引用的片段都还在。 */
const refsIntact = w => manifestOf(w.cloud).items.flatMap(i => i.segs.map(s => s.file)).every(f => w.cloud.files.has(`keep/${DESK}/${f}`));

async function rolledBack() {
  const w = world();
  w.desk.addEpisode('v1', [0], [mk(0)]);
  w.desk.addEpisode('v2', [1], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  const old = w.cloud.files.get(MAN).content;
  w.desk.exclude = ['v2'];
  await w.deskRound();
  assert.equal(w.desk.states[T].pendingDeletes.length, 1);
  await w.phoneRound();
  w.cloud.put(MAN, old); // 网盘恢复了旧版清单（还引用 v2 的片段）
  return w;
}

await test('B-6：网盘清单被回滚成旧版 → 重新发布，且网盘清单引用的片段一个不删', async () => {
  const w = await rolledBack();
  const r = await w.deskRound();
  assert.ok(r.published && refsIntact(w), `rollback published ${r.published} deleted ${r.deleted} intact ${refsIntact(w)}`);
  assert.equal(manifestOf(w.cloud).items.length, 1, '网盘上是新版');
});

await test('B-6：回滚后重新发布失败 → 不删任何片段', async () => {
  const w = await rolledBack();
  w.cloud.fail.put = rel => (rel === MAN ? 'sync:network:reset' : null);
  const r = await w.deskRound();
  assert.equal(r.deleted, 0, `deleted ${r.deleted}`);
  assert.ok(refsIntact(w));
});

await test('B-6：本轮列目录之后、删片段之前网盘清单被写回旧版 → 删前重读发现仍引用，不删；下一轮重新发布', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0], [mk(0)]);
  w.desk.addEpisode('v2', [1], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  const old = w.cloud.files.get(MAN).content;
  w.desk.exclude = ['v2'];
  await w.deskRound();      // 发新版，v2 片段排队等手机确认
  await w.deskRound();      // 没变：远端清单核对过
  await w.phoneRound();     // 手机确认新版
  let wrote = false;
  w.cloud.fail.get = (rel, who) => { if (who === 'desk' && rel === OPS(PHONE) && !wrote) { wrote = true; w.cloud.put(MAN, old); } return null; };
  const r = await w.deskRound();
  assert.ok(wrote);
  assert.ok(r.deleted === 0 && refsIntact(w), `deleted ${r.deleted} intact ${refsIntact(w)}`);
  w.cloud.fail = {};
  const r2 = await w.deskRound();
  assert.ok(r2.published, '下一轮发现被改写 → 重新发布');
  assert.equal(manifestOf(w.cloud).items.length, 1);
  assert.ok(refsIntact(w));
});

await test('R3-5：网盘清单被改成「同 at 不同内容」（etag 变了）→ 重读时比内容哈希，不一致就重新发布，不删它引用的片段', async () => {
  const w = await rolledBack();
  await w.deskRound(); // 回滚后重新发布，网盘与本机一致
  const cur = manifestOf(w.cloud);
  const forged = JSON.parse(w.cloud.files.get(MAN).content);
  const oldItems = (await (async () => { const x = world(); x.desk.addEpisode('v2', [1], [mk(1)]); await x.deskRound(); return manifestOf(x.cloud).items; })());
  w.cloud.put(MAN, JSON.stringify({ ...forged, at: cur.at, items: [...forged.items, ...oldItems] })); // 同 at、多引用一集
  const r = await w.deskRound();
  console.log('  sameAt different content', r.published, r.deleted);
  assert.ok(r.published, '内容不同 → 重新发布');
  assert.equal(manifestOf(w.cloud).items.length, 1);
  assert.ok(refsIntact(w));
});

const visitOps = (n, srt, phone = PHONE) => {
  const t0 = now() + 10;
  return Array.from({ length: n }, (_, i) => ({ ...base(phone), srt, opId: `v${i}`, kind: 'visit', fields: { visitedAt: t0 + i }, at: t0 + i }));
};

await test('B-i1：600 条字幕对不上的操作只暂存 500 → 不缓存这份回传文件的 etag，下一轮仍提示满；队列腾空后收剩下的 100 条', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound();
  const ops = visitOps(600, 'wrong-srt');
  w.cloud.put(OPS(PHONE), opsFile(PHONE, ops));
  const r1 = await w.deskRound();
  let st = w.desk.states[T];
  assert.deepEqual([st.staged.length, st.opsApplied[PHONE], !!r1.stagedFull], [500, ops[499].at, true]);
  const r2 = await w.deskRound();
  st = w.desk.states[T];
  assert.ok(r2.stagedFull && st.stagedFull, `subsequent ${st.staged.length} full ${!!r2.stagedFull}`);
  assert.ok(K.keepDesktopPending(st, K.splitKeepEntries([{ name: `${PHONE}.ops.json.gz`, etag: w.cloud.files.get(OPS(PHONE)).etag }]), DESK, now()), '早退探测认为还有活');
  st.staged = [];
  await w.deskRound();
  st = w.desk.states[T];
  assert.deepEqual([st.staged.length, st.opsApplied[PHONE], !!st.stagedFull], [100, ops[599].at, false]);
});

await test('B-i2：事务里才发现对不上（标记行字幕指纹不同）的 600 条也受 500 上限；水位只到暂存成功的那条', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound();
  w.desk.marksSrt.set('v1', 'other-srt');
  const ops = visitOps(600, SRT_A);
  w.cloud.put(OPS(PHONE), opsFile(PHONE, ops));
  const r = await w.deskRound();
  const st = w.desk.states[T];
  assert.ok(st.staged.length <= 500, `wrongMarkSrt staged ${st.staged.length} water ${st.opsApplied[PHONE] - ops[0].at} full ${!!r.stagedFull}`);
  assert.equal(st.opsApplied[PHONE], ops[499].at);
  assert.ok(r.stagedFull);
  assert.equal(manifestOf(w.cloud).opsApplied[PHONE], ops[499].at, '发布的确认也只到这条');
});

/** 手机 1 在 t 删、手机 2 在 t+5 重新加；together = 同一轮收到。返回最后标记在不在。 */
async function removeThenAdd(together) {
  const w = world();
  makePhone(w.cloud, PHONE2);
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
  const t = now() + 2;
  w.cloud.put(OPS(PHONE), opsFile(PHONE, [{ ...base(PHONE), opId: 'rm', kind: 'remove', fields: {}, at: t }]));
  const add = opsFile(PHONE2, [{ ...base(PHONE2), opId: 'ad', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at: t + 5 }]);
  if (together) w.cloud.put(OPS(PHONE2), add);
  await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
  if (!together) {
    w.cloud.put(OPS(PHONE2), add);
    await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
  }
  return [!!deskMark(w, 'v1', 1), manifestOf(w.cloud).items[0].marks.some(m => m.id === '4.00')];
}

await test('B-i3：跨轮的「手机删 → 另一手机更晚重加」与收到顺序无关（删除墓碑用协议版本，不用发布时刻）', async () => {
  const split = await removeThenAdd(false);
  const same = await removeThenAdd(true);
  assert.deepEqual(same, [true, true]);
  assert.deepEqual(split, same, `remove add ${split} vs ${same}`);
});

await test('B-i3：本机删掉的标记仍按发现时刻记墓碑（更早的手机新增不复活）', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound();
  const t = now() + 2;
  w.desk.marks.set('v1', {});
  await w.deskRound();
  w.cloud.put(OPS(PHONE), opsFile(PHONE, [{ ...base(PHONE), opId: 'ad', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at: t }]));
  await w.deskRound();
  assert.equal(deskMark(w, 'v1', 1), undefined);
});

await test('B-i5：没有新操作、主快照没变时，每日远端核对 / 没删完的片段 / 暂存满 也让早退探测认为有活', async () => {
  const st = { ...K.emptyDesktopState(), uploaded: ['a.m4a'], want: ['a.m4a'], verifiedAt: now() };
  const none = K.splitKeepEntries([]);
  assert.equal(K.keepDesktopPending(st, none, DESK, now() + 1000), false, '刚核对过、没别的活 = 不做');
  assert.equal(K.keepDesktopPending(st, none, DESK, now() + 25 * 3600_000), true, 'verify due');
  assert.equal(K.keepDesktopPending({ ...st, pendingDeletes: [{ name: 'b.m4a', since: 1 }], deleteMore: true }, none, DESK, now() + 1000), true, '上轮没删完');
  assert.equal(K.keepDesktopPending({ ...st, stagedFull: true }, none, DESK, now() + 1000), true, '暂存满');
  assert.equal(K.keepDesktopPending({ ...st, staged: [{ at: 1 }], stagedAt: now() - 25 * 3600_000 }, none, DESK, now()), true, '暂存每天重试 / 过期清理');
});

done();
