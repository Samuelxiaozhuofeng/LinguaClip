/**
 * 保留原声发到手机 · 标记回流的确定性（docs/keep-audio.md §8「标记回流」）：字幕改了不误删、同时间戳多手机后写胜与接收顺序无关、
 * 同轮删除与旧新增不复活（持久化墓碑）、暂存队列满 / 保存失败不提前确认（水位不推进）。夹具 dev/keepSyncWorld.mjs。
 * Run with: node test-keep-audio-sync-ops.mjs
 */
import assert from 'node:assert/strict';
import {
  K, DESK, PHONE, PHONE2, T, SRT, SRT_A, LINES, srtOf, mk, argsFor, world, makePhone, manifestOf, deskMark, opsFile, runner, now, tick,
} from './dev/keepSyncWorld.mjs';

const { test, done } = runner('test-keep-audio-sync-ops');
const base = (devId = PHONE) => ({ to: DESK, videoId: 'v1', markId: '4.00', devId, srt: SRT_A });
const PEERS3 = () => [
  { devId: DESK, platform: 'mac', exportedAt: now(), lastMergedAt: now() },
  { devId: PHONE, platform: 'android', exportedAt: now(), lastMergedAt: now() },
  { devId: PHONE2, platform: 'android', exportedAt: now(), lastMergedAt: now() },
];

await test('第 13 条：电脑字幕改了（清单还没重建）→ 旧字幕上的「取消标记」暂存，不删新字幕上的标记', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  // 字幕改了：同一时间换了句子；标记行跟着重定位到新字幕（srt 变），原声清单还是旧字幕的
  const lines2 = LINES.map((l, i) => (i === 1 ? { ...l, text: 'brand new line' } : l));
  w.desk.recs.get('v1').subtitleText = srtOf(lines2);
  w.desk.marks.set('v1', { '4.00': mk(1, { text: 'brand new line', updatedAt: 2 }) });
  w.desk.marksSrt.set('v1', K.srtHash(srtOf(lines2)));
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(), opId: 'r13', kind: 'remove', fields: {}, at: tick(5) }]));
  const r = await w.deskRound();
  assert.ok(deskMark(w, 'v1', 1), `srt changed: current marks ${JSON.stringify(w.desk.marks.get('v1'))} staged ${r.staged}`);
  assert.equal(r.staged, 1);
  assert.equal(w.desk.states[T].staged.length, 1);
});

await test('第 13 条：字幕没变但标记行的字幕指纹不同 / 标记那句已不在覆盖行里 → 暂存不应用', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  w.desk.marksSrt.set('v1', 'some-other-srt');
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(), opId: 'u1', kind: 'understood', fields: { understood: 'blind', understoodAt: 1 }, at: tick(5) }]));
  const r1 = await w.deskRound();
  assert.equal(deskMark(w, 'v1', 1).understood, undefined);
  assert.equal(r1.staged, 1, '标记行字幕指纹对不上 → 暂存');
  w.desk.marksSrt.delete('v1');
  w.desk.marks.set('v1', { '4.00': mk(1, { text: 'edited by hand' }) });
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(), opId: 'u2', kind: 'understood', fields: { understood: 'text', understoodAt: 1 }, at: tick(5) }]));
  const r2 = await w.deskRound();
  assert.equal(deskMark(w, 'v1', 1).understood, undefined, '标记那句文字对不上覆盖行 → 不动');
  assert.ok(r2.staged >= 1);
});

/** 两台手机同一 at 改同一条标记；flip = 先收哪台。返回电脑上最终状态。 */
async function sameAt(order, sameRound) {
  const w = world();
  const p2 = makePhone(w.cloud, PHONE2);
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
  const at = now() + 50_000;
  const files = {
    [PHONE]: opsFile(PHONE, [{ ...base(PHONE), opId: 'pa', kind: 'understood', fields: { understood: 'blind', understoodAt: at }, at }]),
    [PHONE2]: opsFile(PHONE2, [{ ...base(PHONE2), opId: 'pb', kind: 'understood', fields: { understood: 'text', understoodAt: at }, at }]),
  };
  for (const id of order) {
    w.cloud.put(`keep/${id}.ops.json.gz`, files[id]);
    if (!sameRound) await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
  }
  if (sameRound) await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
  void p2;
  return deskMark(w, 'v1', 1).understood;
}

await test('第 14 条：同时间戳两台手机：交换接收顺序结果一样（按 (at, devId) 后写胜，devId 大的赢）', async () => {
  const a = await sameAt([PHONE, PHONE2], false);
  const b = await sameAt([PHONE2, PHONE], false);
  assert.equal(a, b, `blind / text 随顺序变：${a} vs ${b}`);
  assert.equal(a, 'text', 'PHONE2 的 devId 更大，它赢');
  const c = await sameAt([PHONE2, PHONE], true);
  const d = await sameAt([PHONE, PHONE2], true);
  assert.equal(c, 'text'); assert.equal(d, 'text');
});

await test('第 14 条：版本单独记（at, devId），不被本机 updatedAt+1 冲掉；本机之后的手动修改仍按本机时间比', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1, { updatedAt: 100 })]);
  await w.deskRound();
  const at = now() + 10;
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(), opId: 'v1', kind: 'understood', fields: { understood: 'blind', understoodAt: at }, at }]));
  await w.deskRound();
  const ver = w.desk.vers.get('v1')?.['4.00'];
  assert.deepEqual({ at: ver?.at, dev: ver?.dev }, { at, dev: PHONE }, '版本 = 协议 (at, devId)');
  // 电脑上之后手动改（updatedAt 比手机旧操作新）→ 手机迟到的旧操作判旧
  w.desk.marks.get('v1')['4.00'] = { ...deskMark(w, 'v1', 1), understood: 'faded', updatedAt: at + 1000 };
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(), opId: 'v2', kind: 'ununderstood', fields: {}, at: at + 500 }]));
  await w.deskRound();
  assert.equal(deskMark(w, 'v1', 1).understood, 'faded');
});

await test('第 15 条：同轮「删除」和更早的「新增」乱序到达 → 不复活；删除写下持久墓碑', async () => {
  for (const order of [[PHONE, PHONE2], [PHONE2, PHONE]]) {
    const w = world();
    makePhone(w.cloud, PHONE2);
    w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
    await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
    const t0 = now() + 100;
    const files = {
      [PHONE]: opsFile(PHONE, [{ ...base(PHONE), opId: 'rm', kind: 'remove', fields: {}, at: t0 + 20 }]),
      [PHONE2]: opsFile(PHONE2, [{ ...base(PHONE2), opId: 'ad', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at: t0 + 10 }]),
    };
    for (const id of order) w.cloud.put(`keep/${id}.ops.json.gz`, files[id]);
    await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
    assert.equal(deskMark(w, 'v1', 1), undefined, `顺序 ${order.join('>')}：较新的删除胜，不复活`);
    assert.equal(w.desk.vers.get('v1')?.['4.00']?.del, true, '墓碑写进版本表');
    // 下一轮再来一份更早的新增（另一台手机离线很久）也不复活
    w.cloud.put(`keep/${PHONE2}.ops.json.gz`, opsFile(PHONE2, [{ ...base(PHONE2), opId: 'ad2', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at: t0 + 15 }]));
    await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w.desk.deps);
    assert.equal(deskMark(w, 'v1', 1), undefined);
  }
});

await test('第 15 条：删除先于标记出现（电脑上本来没有）也记墓碑，之后收到更早的新增不复活', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], []);
  await w.deskRound();
  const t0 = now() + 100;
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(), opId: 'rm', kind: 'remove', fields: {}, at: t0 + 20 }]));
  await w.deskRound();
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(), opId: 'rm', kind: 'remove', fields: {}, at: t0 + 20 }, { ...base(), devId: PHONE, opId: 'old-add', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at: t0 + 30 }]));
  await w.deskRound();
  assert.ok(deskMark(w, 'v1', 1), '晚于墓碑的新增照样生效');
  const w2 = world();
  makePhone(w2.cloud, PHONE2);
  w2.desk.addEpisode('v1', [0, 1, 2], []);
  await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w2.desk.deps);
  w2.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(PHONE), opId: 'rm', kind: 'remove', fields: {}, at: t0 + 20 }]));
  await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w2.desk.deps);
  w2.cloud.put(`keep/${PHONE2}.ops.json.gz`, opsFile(PHONE2, [{ ...base(PHONE2), opId: 'ad', kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at: t0 + 10 }]));
  await K.desktopKeepRound(argsFor(DESK, { peers: PEERS3() }), w2.desk.deps);
  assert.equal(deskMark(w2, 'v1', 1), undefined, '早于墓碑的新增判旧');
});

await test('第 16 条：暂存队列满（500）→ 水位只推进到放得下的那条，其余不确认、提示；手机保留未确认的', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  const t0 = now() + 10;
  const ops = Array.from({ length: 600 }, (_, i) => ({ ...base(), opId: `s${i}`, srt: 'other-srt', kind: 'understood', fields: { understood: 'blind', understoodAt: 1 }, at: t0 + i }));
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, ops));
  const r = await w.deskRound();
  const st = w.desk.states[T];
  assert.ok(st.staged.length <= 500, `staged ${st.staged.length}`);
  assert.ok(st.opsApplied[PHONE] < t0 + 599, `水位不该确认放不下的操作：${st.opsApplied[PHONE] - t0}`);
  assert.equal(st.opsApplied[PHONE], st.staged.at(-1).at, '水位 = 最后一条放进暂存的');
  assert.equal(r.stagedFull, true, '要提示暂存已满');
  assert.equal(st.stagedFull, true);
  const m = manifestOf(w.cloud);
  assert.ok(m.opsApplied[PHONE] < t0 + 599);
});

await test('第 16 条：暂存保存失败 → 本轮不发布清单（不确认任何操作）；恢复后再确认', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  const before = manifestOf(w.cloud);
  const at = tick(5);
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, opsFile(PHONE, [{ ...base(), opId: 'st', srt: 'other-srt', kind: 'understood', fields: { understood: 'blind', understoodAt: 1 }, at }]));
  w.desk.saveFail = true;
  const r = await w.deskRound();
  assert.equal(r.published, false);
  assert.equal(manifestOf(w.cloud).opsApplied[PHONE] ?? 0, before.opsApplied[PHONE] ?? 0, '保存失败不推进确认水位');
  w.desk.saveFail = false;
  await w.deskRound();
  assert.equal(manifestOf(w.cloud).opsApplied[PHONE], at);
  assert.equal(w.desk.states[T].staged.length, 1);
});

done();
