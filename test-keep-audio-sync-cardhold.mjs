/**
 * 保留原声发到手机 · 跨版本为复习卡留的原声（docs/keep-audio.md §8「旧版与为卡留」，第 3 轮复审 R3-2）：
 * 「旧版回听候选」与「为复习卡留」分开存；为卡留的按行 + 物理文件跨版本累积，允许只有部分文件在；读不出卡 = 全留、不据此清理；
 * 只有确认卡已不在、或新版已在本机覆盖同一行，才放掉。四种：连续换版、读卡失败、取消发送、手动删下载后再取消发送。
 * 夹具 dev/keepSyncWorld.mjs。Run with: node test-keep-audio-sync-cardhold.mjs
 */
import assert from 'node:assert/strict';
import { K, runner, world } from './dev/keepSyncWorld.mjs';

const { test, done } = runner('test-keep-audio-sync-cardhold');
const CARD2 = { videoId: 'v1', start: 4, end: 7, text: 'line 2' }; // 第 2 句（LINES[1]）
const lineFile = (w, i) => w.desk.rows.get('v1').lines.find(l => l.start === i * 4)?.file;
const settle = async w => { await w.deskRound(); await w.phoneRound(); await w.phoneRound({ manual: true }); };
const hitsOf = async (w, card = CARD2) => {
  const copies = await w.phone.store.copies();
  return K.cardItems(copies, w.phone.fstate).map(x => K.cardSpanFile(x.item, card)).filter(f => f && w.phone.fstate.ok[f]);
};

await test('连续 3 次换版（第 2 → 3 → 4 → 5 句），手机始终有第 2 句的卡 → 第 2 句的片段一直留着、复习卡回退找得到', async () => {
  const w = world();
  w.phone.cards = [CARD2];
  w.desk.addEpisode('v1', [1], []);
  await settle(w);
  const old2 = lineFile(w, 1);
  for (const [i, covered] of [[2], [3], [4]].entries()) {
    w.desk.addEpisode('v1', covered, [], { prefix: `NEW${i}` });
    await settle(w);
    const hits = await hitsOf(w);
    console.log(`  publish ${i + 1}: file ${w.phone.files.has(old2)} hits ${hits.length}`);
    assert.ok(w.phone.files.has(old2), `第 ${i + 1} 次换版后旧片段还在`);
    assert.deepEqual(hits, [old2]);
  }
  // 卡删了 → 才回收
  w.phone.cards = [];
  await w.phoneRound({ manual: true });
  assert.ok(!w.phone.files.has(old2), '卡不在了才放掉');
});

await test('读卡失败期间连续换版 → 历史引用全留、不据此清理；卡又读得出且还在 → 第 2 句仍可回退', async () => {
  const w = world();
  w.phone.cards = [CARD2];
  w.desk.addEpisode('v1', [1], []);
  await settle(w);
  const old2 = lineFile(w, 1);
  w.desk.addEpisode('v1', [2], [], { prefix: 'NEWa' });
  await settle(w); // 第 2 句转成为卡留
  w.phone.deps.cards = async () => null;
  const mid = [];
  for (const [i, covered] of [[3], [4]].entries()) {
    w.desk.addEpisode('v1', covered, [], { prefix: `NEWb${i}` });
    await settle(w);
    mid.push(lineFile(w, covered[0]));
  }
  assert.ok(w.phone.files.has(old2), `读卡失败时第 2 句片段 ${w.phone.files.has(old2)}`);
  w.phone.deps.cards = async () => w.phone.cards;
  await w.phoneRound({ manual: true });
  assert.ok(w.phone.files.has(old2));
  assert.deepEqual(await hitsOf(w), [old2]);
});

await test('取消发送（电脑把这集移出发送名单）→ 手机上卡要用的那行留着，其余回收', async () => {
  const w = world();
  w.phone.cards = [CARD2];
  w.desk.addEpisode('v1', [1, 2], []);
  await settle(w);
  const f2 = lineFile(w, 1), f3 = lineFile(w, 2);
  w.desk.exclude = ['v1'];
  await settle(w);
  await settle(w);
  console.log(`  exclude: file ${w.phone.files.has(f2)} other ${w.phone.files.has(f3)}`);
  assert.ok(w.phone.files.has(f2), '卡要用的留着');
  assert.ok(!w.phone.files.has(f3), '卡不用的回收');
  assert.deepEqual(await hitsOf(w), [f2]);
  // 再换一版回来（只含第 4 句）也不丢
  w.desk.exclude = [];
  w.desk.addEpisode('v1', [3], [], { prefix: 'BACK' });
  await settle(w);
  assert.ok(w.phone.files.has(f2));
  assert.deepEqual(await hitsOf(w), [f2]);
});

await test('换过一版（第 2 句已转为卡留）后再取消发送 → 第 2 句的片段仍留着', async () => {
  const w = world();
  w.phone.cards = [CARD2];
  w.desk.addEpisode('v1', [1], []);
  await settle(w);
  const old2 = lineFile(w, 1);
  w.desk.addEpisode('v1', [2], [], { prefix: 'NEW' });
  await settle(w);
  w.desk.exclude = ['v1'];
  await settle(w);
  await settle(w);
  console.log(`  swap then exclude: file ${w.phone.files.has(old2)}`);
  assert.ok(w.phone.files.has(old2), 'swap then exclude');
  assert.deepEqual(await hitsOf(w), [old2]);
});

await test('先手动删本地下载（卡要用的留下，整集已不齐）再取消发送 → 卡要用的那行仍留着', async () => {
  const w = world();
  w.phone.cards = [CARD2];
  w.desk.addEpisode('v1', [1, 2], []);
  await settle(w);
  const f2 = lineFile(w, 1);
  const io = { removeFiles: async n => n.forEach(x => w.phone.files.delete(x)), otherHeld: async () => [], cards: async () => [CARD2] };
  await K.removeLocalDownload(w.phone.store, 'v1', io);
  // 手动删除改的是副本库里的 files；夹具的 fstate 跟着它
  assert.ok(w.phone.files.has(f2));
  w.desk.exclude = ['v1'];
  await settle(w);
  await settle(w);
  console.log(`  manual then exclude ${w.phone.files.has(f2)}`);
  assert.ok(w.phone.files.has(f2), 'manual then exclude');
  assert.deepEqual(await hitsOf(w), [f2]);
});

done();
