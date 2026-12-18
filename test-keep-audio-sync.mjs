/**
 * 保留原声发到手机（docs/keep-audio.md §8）：两台独立设备（电脑资料库 + 安卓资料库）+ 内存 WebDAV 完整往返。
 * 电脑建清单 → 开开关 → 同步 → 手机收齐、校验可离线 → 手机改标记 → 回传 → 电脑应用 → 水位清掉手机操作；关开关零请求；
 * 乱序、重复收包、部分损坏、断网续传、远端清理（全部手机确认后才删）、离线并发、删除后重加、旧端回写、字幕改版、ID 合并、
 * 流量上限分轮、电脑消失收起副本、手机删本地下载、配对码。真模块用 esbuild 打包，依赖全部注入。
 * Run with: node test-keep-audio-sync.mjs
 */
import assert from 'node:assert/strict';
import {
  K, DESK, PHONE, PHONE2, T, SRT_A, segOf, mk, argsFor, world, manifestOf, deskMark, runner, now, tick,
} from './dev/keepSyncWorld.mjs';

const { test, done } = runner('test-keep-audio-sync');

await test('配对码：开着才带 o:1（不撞 AI 的 k 键），解码回来；旧码 / 关着 = 不开', async () => {
  const base = { preset: 'custom', url: 'https://dav.example.com/dav/', username: 'u', password: 'p', rootDir: 'LinguaClip', syncClips: true, wifiOnlyClips: false };
  const on = K.encodePairCode({ ...base, keepAudioToPhone: true });
  const off = K.encodePairCode({ ...base, keepAudioToPhone: false });
  const json = c => JSON.parse(Buffer.from(c.slice('linguaclip-sync://v1/'.length).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
  assert.equal(json(on).o, 1);
  assert.equal(json(off).o, undefined);
  assert.equal(json(on).k, undefined);
  assert.equal(K.decodePairCode(on).keepAudioToPhone, true);
  assert.equal(K.decodePairCode(off).keepAudioToPhone, undefined);
});

await test('完整往返：电脑传片段 + 发清单 → 手机收齐校验可离线 → 回传 got/have', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 4, 5, 6], [mk(0), mk(5, { understood: 'blind', understoodAt: 5 })]);
  const r1 = await w.deskRound();
  assert.equal(r1.uploaded, 5);
  assert.equal(r1.published, true);
  const m = manifestOf(w.cloud);
  assert.equal(m.items.length, 1);
  assert.equal(m.items[0].marks.length, 2);
  assert.deepEqual(m.items[0].lines.map(l => l.idx), [0, 1, 4, 5, 6], '字幕行序号带上：手机只在真相邻时显示前后句');
  const p1 = await w.phoneRound();
  assert.equal(p1.downloaded, 5);
  assert.equal(w.phone.files.size, 5);
  const list = await K.listPhoneKeep(w.phone.store);
  assert.equal(list[0].state, 'offline');
  assert.equal(list[0].replay.length, 2);
  const ops = JSON.parse(w.cloud.files.get(`keep/${PHONE}.ops.json.gz`).content);
  assert.equal(ops.got[DESK], m.at);
  assert.equal(ops.have.length, 5);
  await w.deskRound();
  assert.equal(w.desk.states[T].phones[PHONE].got, m.at);
  assert.equal(w.desk.states[T].phones[PHONE].have.length, 5);
  const again = await w.deskRound();
  assert.equal(again.published, false, '内容没变不重发');
});

await test('标记回传：手机「懂了」乐观生效 → 电脑按 opId 应用 → 清单带 opsApplied 水位 → 手机清掉已确认操作', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  const [e] = await K.listPhoneKeep(w.phone.store);
  tick(10);
  await K.recordKeepOp(w.phone.store, PHONE, { from: e.from, target: e.target, item: e.item, kind: 'understood', markId: '4.00', fields: { understood: 'blind', understoodAt: now() } }, now());
  await K.recordKeepOp(w.phone.store, PHONE, { from: e.from, target: e.target, item: e.item, kind: 'visit', markId: '4.00', fields: { visitedAt: now() } }, now());
  assert.equal((await K.listPhoneKeep(w.phone.store))[0].marks[0].understood, 'blind', '本地乐观生效');
  await w.phoneRound();
  const r = await w.deskRound();
  assert.equal(r.applied, 2);
  assert.equal(deskMark(w, 'v1', 1).understood, 'blind');
  assert.ok(deskMark(w, 'v1', 1).visitedAt);
  const m = manifestOf(w.cloud);
  assert.ok(m.opsApplied[PHONE] >= w.phone.opsOf().ops.at(-1).at);
  await w.phoneRound();
  assert.equal(w.phone.opsOf().ops.length, 0, '水位清掉已确认的操作');
  assert.equal((await K.listPhoneKeep(w.phone.store))[0].marks[0].understood, 'blind', '清掉后看到的是电脑确认的版本');
});

await test('重复收包 / 乱序：同一份操作再来一次不重复应用；数组顺序乱了按 at 后写胜', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  const base = { to: DESK, videoId: 'v1', markId: '4.00', devId: PHONE, srt: SRT_A };
  const file = { v: 1, devId: PHONE, at: now() + 5, got: {}, have: [], ops: [
    { ...base, opId: 'b', kind: 'ununderstood', fields: {}, at: now() + 3 },
    { ...base, opId: 'a', kind: 'understood', fields: { understood: 'faded', understoodAt: now() + 2 }, at: now() + 2 },
  ] };
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify(file));
  const r1 = await w.deskRound();
  assert.equal(r1.applied, 2);
  assert.equal(deskMark(w, 'v1', 1).understood, undefined, 'at 更晚的「取消懂了」胜');
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify(file)); // 新 etag，同样内容
  const r2 = await w.deskRound();
  assert.equal(r2.applied, 0, '重复收包不再应用');
  // 电脑丢了水位（极端：状态被清）也幂等：应用后 updatedAt ≥ op.at，同一条判旧
  w.desk.states[T].opsApplied = {}; w.desk.states[T].seen = [];
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify(file));
  const r3 = await w.deskRound();
  assert.equal(r3.applied, 0);
});

await test('同句并发 / 离线并发：(at, devId) 后写胜；取消只认晚于 updatedAt 的显式 remove', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1, { updatedAt: 50_000 })]);
  await w.deskRound(); await w.phoneRound();
  const base = { to: DESK, videoId: 'v1', markId: '4.00', devId: PHONE, srt: SRT_A };
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify({ v: 1, devId: PHONE, at: 1, got: {}, have: [], ops: [
    { ...base, opId: 'x1', kind: 'remove', fields: {}, at: 40_000 },
    { ...base, opId: 'x2', kind: 'understood', fields: { understood: 'text', understoodAt: 40_000 }, at: 40_001 },
  ] }));
  const r = await w.deskRound();
  assert.equal(r.applied, 0);
  assert.ok(deskMark(w, 'v1', 1), '早于电脑改动的取消不删');
  assert.equal(deskMark(w, 'v1', 1).understood, undefined);
  const tie = K.applyKeepOp({ '4.00': mk(1, { updatedAt: 7 }) }, { ...base, opId: 't', kind: 'understood', fields: { understood: 'blind', understoodAt: 7 }, at: 7 }, { covered: () => true, localDev: DESK });
  assert.equal(tie.outcome, 'applied', '平局按 devId 比（手机 id 更大）');
});

await test('删除后重加 / 不复活：电脑删了 → 清单 gone；手机更早的「新增」判旧，更晚的重加生效；改状态不复活已删的', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1), mk(2)]);
  await w.deskRound(); await w.phoneRound();
  const tBefore = now() + 1;
  delete w.desk.marks.get('v1')['4.00']; // 电脑上取消标记
  await w.deskRound();
  const m = manifestOf(w.cloud);
  assert.deepEqual(m.gone.map(g => g.m), ['4.00']);
  const base = { to: DESK, videoId: 'v1', markId: '4.00', devId: PHONE, srt: SRT_A };
  const add = at => ({ ...base, opId: `add${at}`, kind: 'add', fields: { start: 4, end: 7, text: 'line 2' }, at });
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify({ v: 1, devId: PHONE, at: 1, got: {}, have: [], ops: [add(tBefore), { ...base, opId: 'u', kind: 'understood', fields: { understood: 'blind', understoodAt: 1 }, at: tBefore + 1 }] }));
  await w.deskRound();
  assert.equal(deskMark(w, 'v1', 1), undefined, '离线期间的旧新增不复活');
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify({ v: 1, devId: PHONE, at: 2, got: {}, have: [], ops: [add(now() + 500)] }));
  await w.deskRound();
  assert.ok(deskMark(w, 'v1', 1), '晚于删除的重加生效');
  assert.equal(manifestOf(w.cloud).gone.length, 0, '重新标上的墓碑去掉');
  // 新增必须在覆盖内
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify({ v: 1, devId: PHONE, at: 3, got: {}, have: [], ops: [{ ...base, opId: 'nc', markId: '40.00', kind: 'add', fields: { start: 40, end: 43, text: 'line 11' }, at: now() + 900 }] }));
  await w.deskRound();
  assert.equal(w.desk.marks.get('v1')['40.00'], undefined, '不在覆盖行里的新增拒绝');
});

await test('旧端回写 / 缺字段 / 空包 / 未知版本 / 远端缺文件：都不代表删除，且挡住远端清理', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  await w.deskRound(); await w.phoneRound();
  const before = JSON.stringify(w.desk.marks.get('v1'));
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify({ v: 1, devId: PHONE, at: 1, got: {}, ops: [{ opId: 'r', to: DESK, videoId: 'v1', kind: 'remove', at: now() + 5, devId: PHONE, srt: SRT_A, fields: {} }] }));
  await w.deskRound();
  assert.equal(JSON.stringify(w.desk.marks.get('v1')), before, '缺 markId 的 remove 跳过');
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify({ v: 1, devId: PHONE, at: 1, ops: [] }));
  await w.deskRound();
  assert.equal(JSON.stringify(w.desk.marks.get('v1')), before, '空包无事');
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify({ v: 2, devId: PHONE, at: 1, ops: [] }));
  await w.deskRound();
  assert.equal(w.desk.states[T].phones[PHONE].readFailed, true, '未知版本 = 读失败');
  assert.equal(K.deleteAllowed(w.desk.states[T], argsFor(DESK), 0), false, '读失败挡删除');
  w.cloud.files.delete(`keep/${PHONE}.ops.json.gz`);
  await w.deskRound();
  assert.equal(JSON.stringify(w.desk.marks.get('v1')), before, '远端文件没了也不删');
  // 手机：清单缺字段（旧电脑）→ 整份不用，旧副本照用
  const good = w.phone.copy().manifest;
  const bad = JSON.parse(w.cloud.files.get(`keep/${DESK}.json.gz`).content);
  delete bad.items[0].marks; bad.at += 99;
  w.cloud.put(`keep/${DESK}.json.gz`, JSON.stringify(bad));
  await w.phoneRound();
  assert.equal(w.phone.copy().readFailed, 'bad');
  assert.deepEqual(w.phone.copy().manifest, good);
  assert.equal(w.phone.files.size, 3, '坏清单不删已下载的副本');
  // 未知字段忽略
  const extra = JSON.parse(JSON.stringify(good)); extra.future = { x: 1 }; extra.items[0].future = 1; extra.at += 999;
  assert.ok(K.parseKeepManifest(JSON.stringify(extra)));
  assert.equal(K.parseKeepManifest(JSON.stringify({ ...extra, v: 2 })), null);
});

await test('at 不新的清单忽略；ETag 没变不读', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  await w.deskRound(); await w.phoneRound();
  const old = JSON.parse(w.cloud.files.get(`keep/${DESK}.json.gz`).content);
  old.items = []; old.at -= 1;
  w.cloud.put(`keep/${DESK}.json.gz`, JSON.stringify(old));
  await w.phoneRound();
  assert.equal(w.phone.copy().manifest.items.length, 1, '回退的清单不覆盖');
  w.cloud.calls.length = 0;
  await w.phoneRound();
  assert.equal(w.cloud.calls.filter(c => c.includes(':get:')).length, 0);
});

await test('字幕改版：电脑清单 srt 变了 → 手机旧操作暂存不应用；ID 合并：按 redirects 应用到新 id', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(1)]);
  w.desk.addEpisode('v9', [0, 1, 2], [mk(1)], { tag: 'v9' });
  await w.deskRound(); await w.phoneRound();
  w.desk.rows.get('v1').srt = 'srtB';
  const base = { to: DESK, markId: '4.00', devId: PHONE };
  w.cloud.put(`keep/${PHONE}.ops.json.gz`, JSON.stringify({ v: 1, devId: PHONE, at: 1, got: {}, have: [], ops: [
    { ...base, opId: 's1', videoId: 'v1', srt: SRT_A, kind: 'understood', fields: { understood: 'blind', understoodAt: 1 }, at: now() + 5 },
    { ...base, opId: 'm1', videoId: 'vOld', srt: SRT_A, kind: 'understood', fields: { understood: 'faded', understoodAt: 1 }, at: now() + 6 },
  ] }));
  w.desk.redirects = { vOld: 'v9' };
  const r = await w.deskRound();
  assert.equal(r.staged, 1);
  assert.equal(deskMark(w, 'v1', 1).understood, undefined, '字幕改了不应用');
  assert.equal(w.desk.states[T].staged.length, 1);
  assert.equal(deskMark(w, 'v9', 1).understood, 'faded', '旧 id 的操作落到合并后的 id');
});

await test('部分损坏 / 解码失败 / 断网续传 / 存储不足：失败的留原因可重试，好的照常可离线，旧副本不被覆盖', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2, 3], [mk(0)]);
  await w.deskRound();
  const m = manifestOf(w.cloud);
  const [s0, s1, s2] = m.items[0].segs;
  w.cloud.put(`keep/${DESK}/${s0.file}`, 'tampered');
  w.cloud.fail.download = rel => (rel.endsWith(s2.file) ? 'sync:network:reset' : null);
  const r = await w.phoneRound();
  assert.equal(r.failed, 2, '坏的 1 个 + 断网 1 个（断网就停本轮）');
  assert.equal(w.phone.fstate.failed[s0.file].err, 'corrupt');
  assert.equal(w.phone.fstate.failed[s2.file].err, 'network');
  assert.ok(w.phone.fstate.ok[s1.file]);
  assert.equal((await K.listPhoneKeep(w.phone.store))[0].state, 'failed');
  await w.phoneRound();
  assert.equal(Object.keys(w.phone.fstate.ok).length, 2, '下一轮续上没试过的第 4 个；失败的两个在退避期内不重试');
  assert.ok(w.phone.fstate.failed[s0.file] && w.phone.fstate.failed[s2.file]);
  w.cloud.fail = {};
  w.cloud.put(`keep/${DESK}/${s0.file}`, w.desk.files.get(s0.file));
  await w.phoneRound({ manual: true });
  assert.equal(Object.keys(w.phone.fstate.ok).length, 4, '手动同步立刻重试，续上');
  assert.equal((await K.listPhoneKeep(w.phone.store))[0].state, 'offline');
  assert.equal(K.keepDlErr(new Error('sync:io:No space left on device (os error 28)')), 'nospace');
  assert.equal(K.keepDlErr(new Error('keep:decode invalid')), 'decode');
  // 解码失败：不落地
  const w2 = world();
  w2.desk.addEpisode('v2', [0], [mk(0)]);
  w2.desk.files.set(w2.desk.rows.get('v2').segs[0].file, 'x');
  const body = 'UNDECODABLE-bytes';
  const s = segOf(body, 0, 4); w2.desk.rows.get('v2').segs = [s]; w2.desk.rows.get('v2').lines[0].file = s.file; w2.desk.files.set(s.file, body);
  await w2.deskRound(); await w2.phoneRound();
  assert.equal(w2.phone.fstate.failed[s.file].err, 'decode');
  assert.equal(w2.phone.files.size, 0);
});

await test('流量上限分轮：每轮 ≤30 个 / 60 MB；清单只列片段齐了的素材；仅 Wi-Fi 时不传', async () => {
  const w = world();
  const many = Array.from({ length: 12 }, (_, i) => i);
  for (let e = 0; e < 4; e++) w.desk.addEpisode(`e${e}`, many, [mk(0)], { tag: `e${e}` });
  w.cloud.net = false;
  const r0 = await w.deskRound();
  assert.equal(r0.uploaded, 0, '网络不允许（仅 Wi-Fi）不传');
  w.cloud.net = true;
  const r1 = await w.deskRound();
  assert.equal(r1.uploaded, 30);
  assert.equal(manifestOf(w.cloud).items.length, 2, '只列片段齐了的两集');
  const r2 = await w.deskRound();
  assert.equal(r2.uploaded, 18);
  assert.equal(manifestOf(w.cloud).items.length, 4);
  const big = world();
  big.desk.addEpisode('b', [0, 1, 2, 3], [mk(0)], { bytesEach: 25 * 1024 * 1024 });
  assert.equal((await big.deskRound()).uploaded, 2, '60 MB：25 MB 的片段一轮两个');
  await big.deskRound(); await big.phoneRound();
  assert.equal(Object.keys(big.phone.fstate.ok).length, 2, '手机下载同样受 60 MB 限制');
});

await test('远端清理：不再引用的片段要等所有活跃手机确认新清单才删；对端读不全不删；久不同步的手机不挡；手机同步清掉本地', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  w.desk.addEpisode('v2', [2, 3], [mk(2)], { tag: 'v2' });
  await w.deskRound(); await w.phoneRound(); await w.deskRound();
  const v2files = w.desk.rows.get('v2').segs.map(s => s.file);
  w.desk.exclude = ['v2'];
  const r1 = await w.deskRound();
  assert.equal(r1.published, true);
  assert.equal(r1.deleted, 0, '手机还没确认新清单');
  assert.deepEqual(w.desk.states[T].pendingDeletes.map(p => p.name).sort(), [...v2files].sort());
  assert.ok(v2files.every(f => w.cloud.files.has(`keep/${DESK}/${f}`)));
  await w.phoneRound();
  assert.ok(v2files.every(f => !w.phone.files.has(f)), '手机按引用清掉不再要的本地片段');
  assert.equal((await w.deskRound({ peersIncomplete: true })).deleted, 0, '对端快照读不全不删');
  const peers2 = [{ devId: DESK, platform: 'mac', exportedAt: now(), lastMergedAt: now() }, { devId: PHONE, platform: 'android', exportedAt: now(), lastMergedAt: now() }, { devId: PHONE2, platform: 'android', exportedAt: now(), lastMergedAt: now() }];
  assert.equal((await w.deskRound({ peers: peers2 })).deleted, 0, '另一台活跃手机没确认也不删');
  const stale = peers2.map(p => (p.devId === PHONE2 ? { ...p, exportedAt: 1, lastMergedAt: 1 } : p));
  const r2 = await w.deskRound({ peers: stale });
  assert.equal(r2.deleted, 2, '30 天没同步的手机不挡');
  assert.ok(v2files.every(f => !w.cloud.files.has(`keep/${DESK}/${f}`)));
  assert.ok(w.desk.rows.get('v1').segs.every(s => w.cloud.files.has(`keep/${DESK}/${s.file}`)), '别的素材的片段不碰');
  assert.ok(w.desk.files.size >= 4, '电脑本机片段一个不删');
});

await test('电脑从 devices/ 消失 → 手机收起它的副本并清掉同步下载的片段（备份恢复来的不碰）；标记读不出 → 不发清单', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  await w.deskRound(); await w.phoneRound();
  const keepFile = [...w.phone.files.keys()][0];
  w.phone.other = [keepFile];
  await w.phoneRound({ devices: [PHONE] });
  assert.equal(w.phone.copies.size, 0);
  assert.deepEqual([...w.phone.files.keys()], [keepFile], '本机清单引用的留下');
  const w2 = world();
  w2.desk.addEpisode('v1', [0, 1], [mk(0)]);
  w2.desk.marksStatus = 'error';
  const r = await w2.deskRound();
  assert.equal(r.published, false);
  assert.equal(w2.cloud.files.has(`keep/${DESK}.json.gz`), false);
  w2.phone.other = null;
  w2.desk.marksStatus = 'ok';
  await w2.deskRound(); await w2.phoneRound();
  w2.desk.exclude = ['v1']; await w2.deskRound();
  await w2.phoneRound();
  assert.equal(w2.phone.files.size, 2, '持有者读不出（null）→ 一个不删');
});

await test('手机删本地下载：只删这集的同步片段、不自动重下、网盘与电脑不动；重新下载恢复', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  await w.deskRound(); await w.phoneRound();
  const cloudBefore = [...w.cloud.files.keys()].sort();
  w.cloud.calls.length = 0;
  const io = { removeFiles: async ns => ns.forEach(x => w.phone.files.delete(x)), otherHeld: async () => [], cards: async () => [] };
  assert.equal(await K.removeLocalDownload(w.phone.store, 'v1', io), 2);
  assert.equal(w.phone.files.size, 0);
  assert.equal(w.cloud.calls.length, 0, '删本地下载不发任何网络请求');
  assert.equal((await K.listPhoneKeep(w.phone.store))[0].state, 'removed');
  await w.phoneRound();
  assert.equal(w.phone.files.size, 0, '不自动重下');
  assert.deepEqual([...w.cloud.files.keys()].filter(k => !k.includes('.ops.')).sort(), cloudBefore.filter(k => !k.includes('.ops.')));
  await K.retryKeepDownload(w.phone.store, 'v1');
  await w.phoneRound();
  assert.equal(w.phone.files.size, 2);
});

await test('关开关 / 手机没有电脑清单：零请求或零写入；清理保护名单读坏 = null', async () => {
  const w = world();
  await w.phoneRound();
  assert.equal(w.cloud.calls.filter(c => !c.includes(':list:')).length, 0, '网盘上没有电脑清单：手机不写回传文件');
  const store = new Map();
  globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  store.set(K.KEEP_SYNC_KEY, JSON.stringify({ t: { a: { want: ['a.m4a'], uploaded: ['b.m4a'], pendingDeletes: [{ name: 'c.m4a', since: 1 }] } } }));
  assert.deepEqual(K.keepSyncHeld().sort(), ['a.m4a', 'b.m4a', 'c.m4a']);
  store.set(K.KEEP_SYNC_KEY, '{bad');
  assert.equal(K.keepSyncHeld(), null);
});

done();
