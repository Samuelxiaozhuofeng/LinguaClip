/**
 * 保留原声发到手机 · 手机端持有者与发送授权（docs/keep-audio.md §2.3 / §8，第 2 轮复审 B-4 / B-5 / B-g1）：
 * 新版收齐后旧版里复习卡还要用的行转成「为卡留」（读不出卡 = 旧版整份留）；手动删本地下载也不删卡要用的片段；
 * 重置发送进度绝不把旧的排除名单变成全选（能迁就迁，迁不了 = 暂停发送等用户重选）；进度按去重后的文件计数。
 * 夹具 dev/keepSyncWorld.mjs。Run with: node test-keep-audio-sync-hold.mjs
 */
import assert from 'node:assert/strict';
import { K, runner, world } from './dev/keepSyncWorld.mjs';

const { test, done } = runner('test-keep-audio-sync-hold');
const CARD2 = { videoId: 'v1', start: 4, end: 7, text: 'line 2' }; // 第 2 句（LINES[1]）
const lineFile = (w, i) => w.desk.rows.get('v1').lines.find(l => l.start === i * 4).file;

await test('B-4：旧版覆盖第 2 句且手机有这句复习卡，新版只覆盖第 3 句 → 新版收齐后第 2 句的旧片段转成为卡留、复习卡回退还找得到', async () => {
  const w = world();
  w.phone.cards = [CARD2];
  w.desk.addEpisode('v1', [1], []);
  await w.deskRound(); await w.phoneRound();
  const old2 = lineFile(w, 1);
  assert.ok(w.phone.files.has(old2));
  w.desk.addEpisode('v1', [2], [], { prefix: 'NEW' });
  await w.deskRound(); await w.phoneRound(); await w.phoneRound({ manual: true });
  const [e] = await K.listPhoneKeep(w.phone.store);
  assert.equal(e.state, 'offline');
  assert.ok(e.item.lines.every(l => l.start === 8), '列表显示新版');
  const copies = await w.phone.store.copies();
  const hits = K.cardItems(copies, w.phone.fstate).map(x => K.cardSpanFile(x.item, CARD2)).filter(Boolean);
  assert.ok(w.phone.files.has(old2), `oldCard file kept: ${w.phone.files.has(old2)} hits ${JSON.stringify(hits)}`);
  assert.deepEqual(hits, [old2], '复习卡回退找得到旧片段');
  assert.deepEqual(copies[0].held ?? {}, {}, '旧版槽已回收');
  const held = Object.values(K.cardHeldOf(copies[0])).flat(); // 为卡留的条目（R3-2 起与旧版槽分开存）
  assert.equal(held.length, 1);
  assert.deepEqual(held[0].lines.map(l => l.start), [4], '只留卡要用的那行');
});

await test('B-4：新版收齐时读不出复习卡 → 旧版整份留着（不删任何旧片段）', async () => {
  const w = world();
  w.desk.addEpisode('v1', [1, 3], []);
  await w.deskRound(); await w.phoneRound();
  const olds = [lineFile(w, 1), lineFile(w, 3)];
  w.phone.deps.cards = async () => null;
  w.desk.addEpisode('v1', [2], [], { prefix: 'NEW' });
  await w.deskRound(); await w.phoneRound(); await w.phoneRound({ manual: true });
  assert.ok(olds.every(f => w.phone.files.has(f)), `old files kept ${olds.map(f => w.phone.files.has(f))}`);
  assert.equal((await K.listPhoneKeep(w.phone.store))[0].item.lines[0].start, 8, '显示照用新版');
  // 卡片又读得出且没卡 → 旧版回收
  w.phone.deps.cards = async () => [];
  await w.phoneRound({ manual: true });
  assert.ok(olds.every(f => !w.phone.files.has(f)), '确认没卡要用才回收');
});

await test('B-4：手动「删本地下载」也读复习卡：卡要用的片段留着；读不出卡 = 一个不删', async () => {
  const w = world();
  w.desk.addEpisode('v1', [1, 2], []);
  await w.deskRound(); await w.phoneRound();
  const f2 = lineFile(w, 1), f3 = lineFile(w, 2);
  const io = { removeFiles: async n => n.forEach(x => w.phone.files.delete(x)), otherHeld: async () => [], cards: async () => null };
  await assert.rejects(K.removeLocalDownload(w.phone.store, 'v1', io));
  assert.ok(w.phone.files.has(f2) && w.phone.files.has(f3), '读不出卡 → 不删');
  io.cards = async () => [CARD2];
  const n = await K.removeLocalDownload(w.phone.store, 'v1', io);
  assert.ok(w.phone.files.has(f2), `card file kept (removed ${n})`);
  assert.ok(!w.phone.files.has(f3), '卡不用的删掉');
  await w.phoneRound({ manual: true });
  assert.ok(w.phone.files.has(f2), '下一轮同步也不回收');
});

await test('B-g1：13 段共用 2 个文件 → 手机进度按去重后的文件计数（1/2，不是 7/13）', async () => {
  const segs = Array.from({ length: 13 }, (_, i) => ({ file: i % 2 ? 'b.m4a' : 'a.m4a', sha256: 'x', bytes: 1, from: i, to: i + 1, id: `k${i}` }));
  const item = { videoId: 'v', title: 't', srt: 's', dur: 1, marks: [], lines: [], segs };
  const st = K.entryState(item, { ok: { 'a.m4a': { sha256: 'x', at: 1 } }, failed: {}, skip: [] });
  assert.deepEqual([st.okFiles, st.totalFiles, st.state], [1, 2, 'pending']);
  const st2 = K.entryState(item, { ok: { 'a.m4a': { sha256: 'x', at: 1 }, 'b.m4a': { sha256: 'x', at: 1 } }, failed: {}, skip: [] });
  assert.deepEqual([st2.okFiles, st2.totalFiles, st2.state], [2, 2, 'offline']);
});

// --- B-5：发送授权 ---
const mem = new Map();
globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
const fresh = obj => { mem.clear(); for (const [k, v] of Object.entries(obj)) mem.set(k, v); };

await test('B-5：旧版进度里有 exclude、进度坏了 → 重置后照旧排除（迁到发送名单），不变成全选', async () => {
  fresh({ [K.KEEP_SYNC_KEY]: JSON.stringify({ exclude: ['private'], t: null }) });
  assert.equal(K.getKeepExclude(), null, 'before reset: 未知');
  assert.ok(K.resetKeepSyncState());
  assert.deepEqual(K.getKeepExclude(), ['private'], `after reset ${JSON.stringify(K.getKeepExclude())}`);
  assert.ok(K.keepSyncStateOk());
});

await test('B-5：进度整份读不出（旧名单无从知道）→ 重置后发送暂停、等用户重选；用户选了才恢复', async () => {
  for (const raw of ['{not json', '', JSON.stringify({ exclude: 'private', t: {} })]) {
    fresh({ [K.KEEP_SYNC_KEY]: raw });
    assert.equal(K.getKeepExclude(), null, `before ${JSON.stringify(raw)}`);
    assert.ok(K.resetKeepSyncState());
    assert.equal(K.getKeepExclude(), null, `after reset ${JSON.stringify(raw)} → ${JSON.stringify(K.getKeepExclude())}`);
    assert.equal(K.keepExcludeStatus(), 'paused');
    assert.ok(K.keepSyncStateOk(), '进度本身已重置');
    assert.ok(K.setKeepExclude(['a']));
    assert.deepEqual(K.getKeepExclude(), ['a']);
    assert.equal(K.keepExcludeStatus(), 'ok');
  }
});

await test('B-5：已有独立的发送名单 → 重置进度不动它；进度是空串 = 坏（不当初次使用）', async () => {
  fresh({ [K.KEEP_SYNC_KEY]: '{bad', [K.KEEP_EXCLUDE_KEY]: JSON.stringify(['x']) });
  assert.ok(K.resetKeepSyncState());
  assert.deepEqual(K.getKeepExclude(), ['x']);
  fresh({ [K.KEEP_SYNC_KEY]: '' });
  assert.equal(K.keepSyncStateOk(), false, '空串 = 坏');
  assert.equal(K.loadKeepSyncState('t'), null);
  fresh({});
  assert.deepEqual(K.getKeepExclude(), [], '真没有任何记录 = 初次使用（默认全选）');
});

done();
