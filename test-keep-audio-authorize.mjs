/**
 * 释放授权的完整性（docs/keep-audio.md §6「授权」）：构建期间新增标记 / 改听辨范围 / 删或改清单 / 片段坏了 → 不签发或签发后作废；
 * 原生一次性授权（短时有效、只能消费一次、和计划摘要绑定）；所有权证据绑定文件身份、释放后撤销；「重新检查」只认明确不存在；多音轨选择绑定计划。
 * 全部依赖注入（dev/keepReleaseWorld.mjs），不碰真实文件。Run with: node test-keep-audio-authorize.mjs
 */
import assert from 'node:assert/strict';
import { hex, loadRelease, mark, world } from './dev/keepReleaseWorld.mjs';

const R = await loadRelease('authorize');

let n = 0;
// RED=1：失败也往下跑，逐条打印（修前取证用）；平时第一条失败就退出。
const test = async (name, fn) => {
  try { await fn(); n++; console.log(`ok - ${name}`); } catch (e) { if (!process.env.RED) throw e; console.log(`not ok - ${name}: ${String(e.message).split('\n')[0]}`); }
};

// 走一遍：预检 → 生成校验 → （ready 才）确认。返回两步结果。
const attempt = async (w, id = 'v1', between = () => {}) => {
  const pf = await R.preflightRelease(id, w.deps);
  assert.equal(pf.status, 'ready', JSON.stringify(pf.blockers));
  const prep = await R.prepareRelease(pf, w.deps);
  if (prep.status !== 'ready') return { prep, conf: null };
  await between();
  return { prep, conf: await R.confirmRelease(prep.token, w.deps) };
};
const untouched = (w, path = '/own/v1.mp4') => {
  assert.equal(w.calls.trash.length, 0, '废纸篓一次都没调');
  assert.ok(w.files[path].here, '原片还在');
};

// ---------- 1. 构建期间引用变了 ----------
await test('构建期间新增标记：清单没覆盖最新引用 → 不签发令牌（重新准备），原片不动', async () => {
  const w = world({ v1: {} });
  w.flags.buildGate = async () => { w.marks.v1.push(mark(8)); };
  const { prep, conf } = await attempt(w);
  assert.equal(prep.status, 'failed', `应失败而不是 ${prep.status} / ${conf?.status}`);
  assert.equal(prep.code, 'changed');
  untouched(w);
});

await test('构建期间新增卡片 / 改字幕：同样不签发', async () => {
  for (const change of [
    w => w.cards.v1.push({ id: 'c7', deck: 'line', start: 28, end: 31, text: 'line 8' }),
    w => { w.recs.v1.subtitleText = w.recs.v1.subtitleText.replace('line 2\n', 'line two\n'); },
  ]) {
    const w = world({ v1: {} });
    w.flags.buildGate = async () => change(w);
    const { prep } = await attempt(w);
    assert.equal(prep.status, 'failed');
    untouched(w);
  }
});

await test('构建期间删掉一条标记：最新引用仍被清单覆盖 → 照常签发', async () => {
  const w = world({ v1: {} });
  w.flags.buildGate = async () => { w.marks.v1.pop(); };
  const { prep, conf } = await attempt(w);
  assert.equal(prep.status, 'ready');
  assert.equal(conf.status, 'trashed');
});

// ---------- 2. 清单被删 / 被改 / 片段坏了 ----------
await test('校验后清单被删 → 确认作废，不移走', async () => {
  const w = world({ v1: {} });
  const { conf } = await attempt(w, 'v1', () => { delete w.keep.v1; });
  assert.equal(conf.status, 'stale');
  untouched(w);
});

await test('播放校验期间清单被删 → 不签发', async () => {
  const w = world({ v1: {} });
  const play = w.deps.playCheck;
  w.deps.playCheck = async row => { delete w.keep.v1; return play(row); };
  const { prep } = await attempt(w);
  assert.notEqual(prep.status, 'ready');
  untouched(w);
});

await test('校验后清单被改（少了覆盖行 / 换了片段 / 任务 planId 变了）→ 确认作废', async () => {
  const changes = [
    w => { w.keep.v1 = { ...w.keep.v1, lines: w.keep.v1.lines.slice(1), updatedAt: w.keep.v1.updatedAt }; },
    w => { w.keep.v1 = { ...w.keep.v1, segs: w.keep.v1.segs.map(s => ({ ...s, to: 20 })) }; },
    w => { w.jobs.v1 = { ...w.jobs.v1, planId: 'other' }; },
  ];
  for (const change of changes) {
    const w = world({ v1: {} });
    const { conf } = await attempt(w, 'v1', () => change(w));
    assert.equal(conf.status, 'stale', JSON.stringify(conf));
    untouched(w);
  }
});

await test('确认前片段文件丢了 / 哈希不对 → 作废；签发前就坏 → 不签发', async () => {
  const w = world({ v1: {} });
  const { conf } = await attempt(w, 'v1', () => { w.flags.badFiles = [`${'b'.repeat(32)}.m4a`]; });
  assert.deepEqual(conf, { status: 'stale', why: 'files' });
  untouched(w);
  const w2 = world({ v1: {} });
  w2.flags.badFiles = [`${'b'.repeat(32)}.m4a`];
  const { prep } = await attempt(w2);
  assert.equal(prep.status, 'failed');
  untouched(w2);
});

// ---------- 5. 卡片 / 听辨范围 / 句尾 ----------
await test('听辨选区改了 / 卡片句尾改了 / 标记句尾改了 → 旧授权作废', async () => {
  const card = { id: 'c9', deck: 'line', start: 32, end: 35, text: 'line 9', focus: [{ from: 32.5, to: 33.2, text: 'x' }] };
  const changes = [
    w => { w.cards.v1[0].focus = [{ from: 31.2, to: 34.6, text: 'y' }]; },
    w => { w.cards.v1[0].end = 35.4; },
    w => { w.marks.v1[0].end = 2.5; },
  ];
  for (const change of changes) {
    const w = world({ v1: { cards: [structuredClone(card)] } });
    const { prep, conf } = await attempt(w, 'v1', () => change(w));
    assert.equal(prep.status, 'ready');
    assert.equal(conf.status, 'stale', JSON.stringify(conf));
    untouched(w);
  }
});

// ---------- 4. 原生一次性授权 ----------
await test('原生授权：App 管理的集签发时向原生要一张授权（绑定路径、身份、计划摘要），确认时消费；外部文件不要', async () => {
  const w = world({ v1: {}, ext: { made: false } });
  const { prep, conf } = await attempt(w);
  assert.deepEqual(w.calls.authorize, ['/own/v1.mp4']);
  assert.equal(conf.status, 'trashed');
  assert.equal(w.grants.size, 0, '用掉就没了');
  await attempt(w, 'ext');
  assert.deepEqual(w.calls.authorize, ['/own/v1.mp4'], '外部文件不走原生移走');
  assert.ok(prep.token);
});

await test('原生授权过期 → 作废，不移走；授权要不到 → 不签发', async () => {
  const w = world({ v1: {} });
  const { conf } = await attempt(w, 'v1', () => w.tick(w.flags.grantTtl + 1));
  assert.equal(conf.status, 'stale');
  assert.match(conf.why, /expired/);
  untouched(w);
  const w2 = world({ v1: {} });
  w2.flags.authFail = 'keep:symlink';
  const { prep } = await attempt(w2);
  assert.equal(prep.status, 'failed');
  untouched(w2);
});

// ---------- 3. 所有权证据绑定文件身份 ----------
await test('所有权：同一路径换成别的文件（身份不符）/ 老证据没有身份 / 规范路径变了 → 外部文件', async () => {
  const w = world({ v1: {} });
  w.files['/own/v1.mp4'].head = hex('c');
  assert.deepEqual((await R.preflightRelease('v1', w.deps)).owner, { kind: 'external', why: 'changed' });
  const w2 = world({ v1: {} });
  delete w2.made['/own/v1.mp4'].ident;
  assert.deepEqual((await R.preflightRelease('v1', w2.deps)).owner, { kind: 'external', why: 'noEvidence' });
  const w3 = world({ v1: {} });
  w3.made['/own/v1.mp4'].ident.canon = '/own/elsewhere.mp4';
  assert.deepEqual((await R.preflightRelease('v1', w3.deps)).owner, { kind: 'external', why: 'changed' });
  assert.deepEqual((await R.preflightRelease('v1', world({ v1: {} }).deps)).owner, { kind: 'app', by: 'download' });
});

await test('证据表：记身份；释放后撤销这条证据', async () => {
  let raw = null;
  const store = { get: () => raw, set: v => { raw = v; } };
  const ident = { canon: '/own/a.mp4', size: 5, mtimeMs: 1, dev: '1', ino: '2', head: hex('a') };
  R.recordAppMade('/own/a.mp4', 'v1', 'download', 5, store, ident);
  assert.deepEqual(R.appMadeFor('/own/a.mp4', 'v1', store).ident, ident);
  R.revokeAppMade('/own/a.mp4', store);
  assert.equal(R.appMadeFor('/own/a.mp4', 'v1', store), null);
  const w = world({ v1: {} });
  const { conf } = await attempt(w);
  assert.equal(conf.status, 'trashed');
  assert.deepEqual(w.calls.forgot, ['/own/v1.mp4']);
  assert.equal(w.made['/own/v1.mp4'], undefined);
});

// ---------- 28. 「我已移走，重新检查」只认明确不存在 ----------
await test('重新检查：探测说不清（无权限 / 卷没挂上）→ 不写已释放', async () => {
  const w = world({ v1: { made: false } });
  const { conf } = await attempt(w);
  assert.equal(conf.status, 'external');
  w.flags.presence['/own/v1.mp4'] = 'unknown';
  const r = await R.recheckExternal('v1', '/own/v1.mp4', w.deps);
  assert.notEqual(r.status, 'released');
  assert.ok(!w.keep.v1.released);
  w.flags.presence['/own/v1.mp4'] = 'absent';
  assert.deepEqual(await R.recheckExternal('v1', '/own/v1.mp4', w.deps), { status: 'released' });
});

// ---------- 30a. 多音轨 ----------
const twoTracks = [{ index: 0, codec: 'aac', rate: 48000, ch: 2, lang: 'eng', default: true }, { index: 1, codec: 'aac', rate: 48000, ch: 2, lang: 'jpn', default: false }];
await test('多音轨：预检列出音轨、默认选默认轨；选第 2 轨 → 生成用第 2 轨、授权绑定；确认时清单音轨不符 → 作废', async () => {
  const w = world({ v1: { tracks: twoTracks } });
  const pf0 = await R.preflightRelease('v1', w.deps);
  assert.equal(pf0.tracks.length, 2);
  assert.equal(pf0.track, 0);
  const pf = await R.preflightRelease('v1', w.deps, { track: 1 });
  assert.equal(pf.track, 1);
  assert.notEqual(pf.needKey, pf0.needKey, '音轨进覆盖需求指纹');
  const prep = await R.prepareRelease(pf, w.deps);
  assert.equal(prep.status, 'ready', JSON.stringify(prep));
  assert.deepEqual(w.calls.tracks, [1]);
  assert.equal(w.keep.v1.media.track, 1);
  w.keep.v1 = { ...w.keep.v1, media: { ...w.keep.v1.media, track: 0 } };
  assert.equal((await R.confirmRelease(prep.token, w.deps)).status, 'stale');
  untouched(w);
});

await test('多音轨：选了不存在的音轨 → 预检阻塞', async () => {
  const w = world({ v1: { tracks: twoTracks } });
  const pf = await R.preflightRelease('v1', w.deps, { track: 5 });
  assert.equal(pf.status, 'blocked');
  assert.ok(pf.blockers.some(b => b.code === 'noSource'));
});

console.log(`\n${n} keep-audio authorize tests passed`);
