/**
 * 保留原声发到手机 · 不丢原声（docs/keep-audio.md §8）：手机收新版失败留旧版可播、电脑新版没传齐先发旧版、换同步目标不删
 * 另一目标的副本 / 片段 / 待回传操作、手机卡片还要用的片段不清、电脑远端清理的门槛（清单未知 / 发布失败 / 仍在同步的手机）、
 * 远端清单 / 片段丢了自动补、发送名单与进度读坏不乱发、下载核对时长。夹具 dev/keepSyncWorld.mjs。
 * Run with: node test-keep-audio-sync-safe.mjs
 */
import assert from 'node:assert/strict';
import {
  K, DESK, PHONE, PHONE2, T, mk, argsFor, world, makeCloud, makePhone, manifestOf, runner, now,
} from './dev/keepSyncWorld.mjs';

const { test, done } = runner('test-keep-audio-sync-safe');
const segPath = f => `keep/${DESK}/${f}`;

await test('第 7 条：电脑重建了一集，手机下载新版断网 → 旧版片段留着、照常可离线；新版收齐才切换并回收旧文件', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(0)]);
  await w.deskRound(); await w.phoneRound();
  const oldFiles = [...w.phone.files.keys()].sort();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(0)], { prefix: 'NEW' });
  const r = await w.deskRound();
  assert.equal(r.uploaded, 3);
  w.cloud.fail.download = () => 'sync:network:reset';
  const p = await w.phoneRound();
  assert.ok(oldFiles.every(f => w.phone.files.has(f)), `removed:${p.removed} ... files ${w.phone.files.size} items ${(await K.listPhoneKeep(w.phone.store)).length}`);
  const [e] = await K.listPhoneKeep(w.phone.store);
  assert.equal(e?.state, 'offline', '手机还能回听旧版');
  assert.deepEqual([...new Set(e.item.segs.map(s => s.file))].sort(), oldFiles, '显示的是旧版（片段都在本机）');
  w.cloud.fail = {};
  await w.phoneRound({ manual: true });
  const [e2] = await K.listPhoneKeep(w.phone.store);
  assert.equal(e2.state, 'offline');
  assert.ok(e2.item.segs.every(s => !oldFiles.includes(s.file)), '新版收齐后切到新版');
  assert.ok(oldFiles.every(f => !w.phone.files.has(f)), '切换后旧文件回收');
});

await test('第 7 条：电脑重建后新版没传齐 → 清单继续列上次发布的旧版（不让这集从手机消失）', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(0)]);
  await w.deskRound(); await w.phoneRound();
  const oldFiles = [...w.phone.files.keys()].sort();
  w.desk.addEpisode('v1', [0, 1, 2, 3], [mk(0), mk(3)], { prefix: 'NEW' });
  w.cloud.fail.upload = () => 'sync:network:reset';
  await w.deskRound();
  const items = manifestOf(w.cloud).items;
  assert.equal(items.length, 1, `files ${w.phone.files.size} items ${items.length}`);
  assert.deepEqual([...new Set(items[0].segs.map(s => s.file))].sort(), oldFiles, '列的是上次发布的旧版');
  assert.ok(oldFiles.every(f => w.cloud.files.has(segPath(f))), '旧版片段不进远端删除');
  await w.phoneRound();
  assert.ok(oldFiles.every(f => w.phone.files.has(f)));
  assert.equal((await K.listPhoneKeep(w.phone.store))[0].state, 'offline');
  w.cloud.fail = {};
  await w.deskRound({ manual: true });
  assert.equal(manifestOf(w.cloud).items[0].segs.length, 4, '新版传齐后发新版');
});

await test('第 8 条：手机换了同步目标 → 原目标的副本、片段、没回传的操作都不动；新目标的副本另存', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(0)]);
  await w.deskRound(); await w.phoneRound();
  const [e] = await K.listPhoneKeep(w.phone.store);
  await K.recordKeepOp(w.phone.store, PHONE, { from: e.from, target: e.target ?? T, item: e.item, kind: 'understood', markId: '0.00', fields: { understood: 'blind', understoodAt: now() } }, now() + 1);
  const cloud2 = makeCloud();
  cloud2.desk = w.desk; cloud2.phones.phone = w.phone;
  w.phone.deps.dav = cloud2.dav('phone');
  await K.phoneKeepRound(argsFor(PHONE, { target: 'target-2', devices: [PHONE] }), w.phone.deps);
  const copies = await w.phone.store.copies();
  assert.equal(w.phone.files.size, 3, `newTarget files ${w.phone.files.size} ops ${w.phone.opsOf(T).ops.length} copies ${copies.length}`);
  assert.equal(w.phone.opsOf(T).ops.length, 1, '原目标没回传的操作留着');
  assert.equal(copies.length, 1);
  // 新目标上同一台电脑也发了 → 两份副本并存
  const deskDav = w.desk.deps.dav;
  w.desk.deps.dav = cloud2.dav('desk');
  await K.desktopKeepRound(argsFor(DESK, { target: 'target-2' }), w.desk.deps);
  await K.phoneKeepRound(argsFor(PHONE, { target: 'target-2' }), w.phone.deps);
  assert.equal((await w.phone.store.copies()).length, 2, '按目标分开存');
  assert.equal(w.phone.opsOf(T).ops.length, 1, '新目标那轮不碰原目标的操作');
  // 切回原目标：操作照常回传、确认
  w.desk.deps.dav = deskDav; w.phone.deps.dav = w.cloud.dav('phone');
  await w.phoneRound(); await w.deskRound(); await w.phoneRound();
  assert.equal(w.phone.opsOf(T).ops.length, 0, '回到原目标后回传并确认');
});

await test('第 9 条：手机复习卡还要用的同步片段不清（电脑不再发这集也留着），卡没了才清；读不出卡片 = 一个不删', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  w.desk.addEpisode('v2', [2, 3], [mk(2)], { tag: 'v2' });
  await w.deskRound(); await w.phoneRound(); await w.deskRound();
  const [f2, f3] = w.desk.rows.get('v2').segs.map(s => s.file);
  w.phone.cards = [{ videoId: 'v2', start: 8, end: 11, text: 'line 3' }];
  w.desk.exclude = ['v2'];
  await w.deskRound(); await w.phoneRound();
  assert.ok(w.phone.files.has(f2), '卡片要用的留着');
  assert.equal(w.phone.files.has(f3), false, '没卡要用的清掉');
  w.phone.cards = null;
  await w.phoneRound();
  assert.ok(w.phone.files.has(f2), '读不出卡片：不删');
  w.phone.cards = [];
  await w.phoneRound();
  assert.equal(w.phone.files.has(f2), false, '卡没了再清');
  assert.equal(K.phoneKeepHolders({ files: new Set(['a.m4a']), unknown: ['vX'] }, false), null, '本机有读不出的原声清单 = 未知');
  assert.equal(K.phoneKeepHolders({ files: new Set(['a.m4a']), unknown: [] }, true), null, '正在恢复 = 未知');
  assert.deepEqual(K.phoneKeepHolders({ files: new Set(['a.m4a']), unknown: [] }, false), ['a.m4a']);
});

await test('第 9 条：同一片段被两个目标的副本引用 → 一个目标不要了也不删', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  await w.deskRound(); await w.phoneRound();
  const cloud2 = makeCloud(); cloud2.desk = w.desk; cloud2.phones.phone = w.phone;
  const d1 = w.desk.deps.dav, p1 = w.phone.deps.dav;
  w.desk.deps.dav = cloud2.dav('desk'); w.phone.deps.dav = cloud2.dav('phone');
  await K.desktopKeepRound(argsFor(DESK, { target: 'target-2' }), w.desk.deps);
  await K.phoneKeepRound(argsFor(PHONE, { target: 'target-2' }), w.phone.deps);
  w.desk.deps.dav = d1; w.phone.deps.dav = p1;
  w.desk.exclude = ['v1'];
  await w.deskRound(); await w.phoneRound();
  assert.equal(w.phone.files.size, 2, '另一目标还引用 → 留着');
});

async function pendingWorld() {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  w.desk.addEpisode('v2', [2, 3], [mk(2)], { tag: 'v2' });
  await w.deskRound(); await w.phoneRound(); await w.deskRound();
  w.desk.exclude = ['v2'];
  const r = await w.deskRound();
  assert.equal(r.deleted, 0);
  assert.equal(w.desk.states[T].pendingDeletes.length, 2);
  return w;
}

await test('第 11 条：本轮有读不出的原声清单 / 清单发布失败 → 不进远端删除', async () => {
  const w = await pendingWorld();
  await w.phoneRound();
  w.desk.unknown = ['vX'];
  const r = await w.deskRound();
  assert.equal(r.deleted, 0, `unknown row: clean ${r.clean} deleted ${r.deleted}`);
  w.desk.unknown = [];
  w.desk.marks.get('v1')['4.00'] = mk(1); // 清单要变，发布却失败
  w.cloud.fail.put = rel => (rel === `keep/${DESK}.json.gz` ? 'sync:network:reset' : null);
  const r2 = await w.deskRound();
  assert.equal(r2.published, false);
  assert.equal(r2.deleted, 0, '发布失败不删');
  w.cloud.fail = {};
  w.desk.excludeBad = true;
  assert.equal((await w.deskRound()).deleted, 0, '发送名单读不出不删');
  w.desk.excludeBad = false;
  assert.equal((await w.deskRound()).deleted, 2, '都正常了才删（手机早已确认过）');
});

await test('第 12 条：手机主快照过期但它的回传文件还新、没确认新清单 → 不删；回传读不出的手机也挡', async () => {
  const w = await pendingWorld();
  const stalePeers = [{ devId: DESK, platform: 'mac', exportedAt: now(), lastMergedAt: now() }, { devId: PHONE, platform: 'android', exportedAt: 1, lastMergedAt: 1 }];
  const r = await w.deskRound({ peers: stalePeers });
  assert.equal(r.deleted, 0, '回传文件 30 天内还在写的手机算活跃');
  // 另一台手机的回传文件读不出（主快照里根本没有它）
  const w2 = await pendingWorld();
  await w2.phoneRound();
  w2.cloud.put(`keep/${PHONE2}.ops.json.gz`, 'garbage');
  const r2 = await w2.deskRound();
  assert.equal(r2.deleted, 0, '回传读不出 / 身份不明 → 保守不删');
});

await test('第 17 条：远端清单被删 → 下一轮强制重发；远端片段丢了：手机报 notfound / 手动同步核对 → 电脑补传', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1, 2], [mk(0)]);
  await w.deskRound(); await w.phoneRound(); await w.deskRound();
  w.cloud.files.delete(`keep/${DESK}.json.gz`);
  const r = await w.deskRound();
  assert.equal(r.published, true, `published: ${r.published}`);
  assert.ok(w.cloud.files.has(`keep/${DESK}.json.gz`));
  const [s0, s1] = manifestOf(w.cloud).items[0].segs.map(s => s.file);
  // 手机报 notfound
  w.cloud.files.delete(segPath(s0));
  w.phone.files.delete(s0); delete w.phone.fstate.ok[s0];
  await w.phoneRound();
  assert.equal(w.phone.fstate.failed[s0]?.err, 'notfound');
  await w.deskRound();
  assert.ok(w.cloud.files.has(segPath(s0)), '手机报 notfound 后电脑补传');
  await w.phoneRound({ manual: true });
  assert.ok(w.phone.files.has(s0));
  // 没有手机报告：手动同步时核对远端片段
  w.cloud.files.delete(segPath(s1));
  await w.deskRound({ manual: true });
  assert.ok(w.cloud.files.has(segPath(s1)), '手动同步核对出缺失并补传');
});

await test('第 27 条：发送名单读坏 → 不上传、不发布并提示；进度读坏 → 本轮什么都不做（不拿空进度重来）', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  w.desk.excludeBad = true;
  const r = await w.deskRound();
  assert.equal(r.uploaded, 0, '名单读不出 ≠ 全选');
  assert.equal(r.published, false);
  assert.equal(r.authBad, true);
  w.desk.excludeBad = false;
  w.desk.stateBad = true;
  const r2 = await w.deskRound();
  assert.equal(r2.uploaded, 0);
  assert.equal(r2.stateBad, true);
  assert.equal(w.cloud.calls.filter(c => c.startsWith('desk:') && !c.includes(':list:')).length, 0, '进度读坏：零写入');
});

await test('第 27 条：本机存储——名单与进度分开存；读坏不覆盖（另存一份待恢复）；持有者结构错 = 未知；旧名单迁移', async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  store.set(K.KEEP_SYNC_KEY, JSON.stringify({ exclude: ['v9'], t: {} }));
  assert.deepEqual(K.getKeepExclude(), ['v9'], '旧版存在进度里的名单照认');
  store.set(K.KEEP_SYNC_KEY, '{bad');
  assert.equal(K.getKeepExclude(), null, '进度读坏且没有新名单 → 名单未知，不当全选');
  assert.equal(K.loadKeepSyncState(T), null, '进度读坏 = 未知');
  assert.equal(K.saveKeepSyncState(T, K.emptyDesktopState()), false, '读坏的进度不覆盖');
  assert.equal(store.get(K.KEEP_SYNC_KEY), '{bad');
  K.setKeepExclude(['a']);
  assert.deepEqual(K.getKeepExclude(), ['a'], '名单单独存，进度坏不影响');
  store.set(K.KEEP_EXCLUDE_KEY, '{also bad');
  assert.equal(K.getKeepExclude(), null);
  K.setKeepExclude(['b']);
  assert.equal(store.get(`${K.KEEP_EXCLUDE_KEY}.bad`), '{also bad', '覆盖前把读坏的原样另存');
  assert.deepEqual(K.getKeepExclude(), ['b']);
  store.set(K.KEEP_SYNC_KEY, JSON.stringify({ t: { a: { want: 'x.m4a' } } }));
  assert.equal(K.keepSyncHeld(), null, '持有者字段结构错 = 未知');
  store.set(K.KEEP_SYNC_KEY, JSON.stringify({ t: { a: { pendingDeletes: [{ name: 1 }] } } }));
  assert.equal(K.keepSyncHeld(), null);
});

await test('第 23 条：手机下载要求解码时长覆盖声明区间；不够长的不落地', async () => {
  const w = world();
  w.desk.addEpisode('v1', [0, 1], [mk(0)]);
  w.desk.addEpisode('v2', [3], [mk(3)], { tag: 'v2', prefix: 'SHORT' });
  await w.deskRound(); await w.phoneRound();
  const segs = manifestOf(w.cloud).items.flatMap(i => i.segs);
  for (const d of w.cloud.downloads) {
    const s = segs.find(x => x.file === d.name);
    assert.ok(d.minDur > 0 && Math.abs(d.minDur - (s.to - s.from)) < 1e-9, `下载带上声明时长：${d.minDur}`);
  }
  const short = w.desk.rows.get('v2').segs[0].file;
  assert.equal(w.phone.fstate.failed[short]?.err, 'decode');
  assert.equal(w.phone.files.has(short), false);
});

done();
