/**
 * 释放确认的竞态（docs/keep-audio.md §6「授权」）：确认途中（最后一次片段核对期间）新增标记 / 删清单 / 同步合入清空授权 → 不移走；
 * 确认全程持有释放锁（与标记 / 清单写入、同步合入、恢复互斥）；构建期间卡片 / 标记句尾变了 → 不签发；请求范围超出覆盖行；
 * 同路径换了文件 → 不许重建覆盖旧清单；原生计划摘要含引用指纹。全部依赖注入（dev/keepReleaseWorld.mjs）。
 * Run with: node test-keep-audio-race.mjs
 */
import assert from 'node:assert/strict';
import { hex, loadRelease, mark, world } from './dev/keepReleaseWorld.mjs';

const R = await loadRelease('race');

let n = 0;
const test = async (name, fn) => {
  try { await fn(); n++; console.log(`ok - ${name}`); } catch (e) { if (!process.env.RED) throw e; console.log(`not ok - ${name}: ${String(e.message).split('\n')[0]}`); }
};
const untouched = (w, path = '/own/v1.mp4') => {
  assert.equal(w.calls.trash.length, 0, '废纸篓一次都没调');
  assert.ok(w.files[path].here, '原片还在');
};
const ready = async (w, id = 'v1') => {
  const pf = await R.preflightRelease(id, w.deps);
  assert.equal(pf.status, 'ready', JSON.stringify(pf.blockers));
  const prep = await R.prepareRelease(pf, w.deps);
  assert.equal(prep.status, 'ready', JSON.stringify(prep));
  return prep;
};
// 只在确认那一次核对片段时注入变化（准备阶段的核对照常）。
const duringConfirmFiles = (w, change) => {
  const orig = w.deps.checkFiles;
  let armed = false;
  w.deps.checkFiles = async row => { if (armed) { armed = false; await change(); } return orig(row); };
  return () => { armed = true; };
};

// ---------- A-1 确认途中引用变了 ----------
await test('lateMark：确认时最后一次片段核对期间新增标记 → 不移走', async () => {
  const w = world({ v1: {} });
  const prep = await ready(w);
  duringConfirmFiles(w, () => { w.marks.v1.push(mark(8)); })();
  const conf = await R.confirmRelease(prep.token, w.deps);
  assert.equal(conf.status, 'stale', JSON.stringify(conf));
  untouched(w);
});

await test('lateDelete：核对期间清单被删 → 不移走', async () => {
  const w = world({ v1: {} });
  const prep = await ready(w);
  duringConfirmFiles(w, () => { delete w.keep.v1; })();
  const conf = await R.confirmRelease(prep.token, w.deps);
  assert.equal(conf.status, 'stale', JSON.stringify(conf));
  untouched(w);
});

await test('midClear：核对期间同步合入清空授权（失效代数）→ 不移走', async () => {
  const w = world({ v1: {} });
  const prep = await ready(w);
  duringConfirmFiles(w, () => { R.clearReleaseTokens(); })();
  const conf = await R.confirmRelease(prep.token, w.deps);
  assert.equal(conf.status, 'stale', JSON.stringify(conf));
  untouched(w);
});

await test('引用写入通知（标记 / 卡片 / 清单 / 记录）在确认途中到达 → 不移走；别的集的标记写入不影响', async () => {
  const w = world({ v1: {}, v2: {} });
  const prep = await ready(w);
  duringConfirmFiles(w, () => { R.noteReleaseRefWrite('v1'); })();
  assert.equal((await R.confirmRelease(prep.token, w.deps)).status, 'stale');
  untouched(w);
  const prep2 = await ready(w);
  duringConfirmFiles(w, () => { R.noteReleaseRefWrite('v2'); })();
  assert.equal((await R.confirmRelease(prep2.token, w.deps)).status, 'trashed');
});

await test('释放锁：确认开始前正在进行的写入先做完（确认看得到它）；确认期间开始的写入等确认做完', async () => {
  // 一把简单的互斥替身：确认走 exclusive，写入走 shared（与 utils/picture/localLocks.ts 同语义）。
  let ex = false, sh = 0;
  const waiters = [];
  const pump = () => { while (waiters.length) { const h = waiters[0]; if (h.ex ? (ex || sh) : ex) break; waiters.shift(); h.ex ? (ex = true) : sh++; h.go(); } };
  const lock = (isEx, fn) => new Promise((res, rej) => { waiters.push({ ex: isEx, go: () => fn().then(res, rej).finally(() => { isEx ? (ex = false) : sh--; pump(); }) }); pump(); });
  const w = world({ v1: {} });
  w.deps.exclusive = fn => lock(true, fn);
  const prep = await ready(w);
  let release;
  const writing = lock(false, async () => { await new Promise(r => { release = r; }); w.marks.v1.push(mark(8)); });
  const conf = R.confirmRelease(prep.token, w.deps);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(w.calls.trash.length, 0);
  release();
  await writing;
  assert.equal((await conf).status, 'stale', '确认要看到锁前开始的写入');
  untouched(w);
  // 确认先拿到锁：之后开始的写入排在确认后面。
  const w2 = world({ v1: {} });
  w2.deps.exclusive = fn => lock(true, fn);
  const prep2 = await ready(w2);
  const order = [];
  const trash = w2.deps.trash;
  w2.deps.trash = async (g, d) => { order.push('trash'); return trash(g, d); };
  const c2 = R.confirmRelease(prep2.token, w2.deps);
  const later = lock(false, async () => { order.push('write'); });
  assert.equal((await c2).status, 'trashed');
  await later;
  assert.deepEqual(order, ['trash', 'write']);
});

// ---------- A-2 卡片 / 标记句尾 ----------
const card2 = { id: 'c2', deck: 'line', start: 4, end: 7, text: 'line 2' };
await test('cardEnd：构建期间卡片句尾从 7 s 改到 31 s → 不签发（构建开始时的引用指纹 vs 最新）', async () => {
  const w = world({ v1: { cards: [structuredClone(card2)] } });
  w.flags.buildGate = async () => { w.cards.v1[0].end = 31; };
  const pf = await R.preflightRelease('v1', w.deps);
  const prep = await R.prepareRelease(pf, w.deps);
  assert.equal(prep.status, 'failed', `不应 ${prep.status}`);
  assert.equal(prep.code, 'changed');
  untouched(w);
});

await test('构建期间标记句尾 / 听辨选区改了 → 不签发；构建期间只删了一条标记 → 照常', async () => {
  for (const change of [w => { w.marks.v1[1].end = 30; }, w => { w.cards.v1[0].focus = [{ from: 4.2, to: 4.9, text: 'x' }]; }]) {
    const w = world({ v1: { cards: [structuredClone(card2)] } });
    w.flags.buildGate = async () => change(w);
    const prep = await R.prepareRelease(await R.preflightRelease('v1', w.deps), w.deps);
    assert.equal(prep.status, 'failed');
    untouched(w);
  }
  const w = world({ v1: {} });
  w.flags.buildGate = async () => { w.marks.v1.pop(); };
  assert.equal((await R.prepareRelease(await R.preflightRelease('v1', w.deps), w.deps)).status, 'ready');
});

await test('请求范围超出覆盖行：标记句尾超过字幕句尾 → 需核实（阻塞）；卡片句尾超过 → 算找不到行的卡（不赋原声）', async () => {
  const w = world({ v1: { marks: [mark(0), mark(4, { end: 25 })] } });
  const pf = await R.preflightRelease('v1', w.deps);
  assert.equal(pf.status, 'blocked');
  assert.ok(pf.blockers.some(b => b.code === 'needCheck'));
  assert.equal(pf.needCheck[0].kind, 'range');
  const w2 = world({ v1: { cards: [{ ...card2, end: 31 }] } });
  const pf2 = await R.preflightRelease('v1', w2.deps);
  assert.equal(pf2.plan.stats.unmatchedCards, 1);
});

await test('R3-6：预先就超出覆盖的卡（找不到行 / 句尾超出）照样允许释放，但预检逐张列出「会没有原声」的卡（文字 + 原时间）；自带片段的卡不列', async () => {
  const cards = [
    { ...card2, id: 'far', end: 31, text: 'line 2' },                  // 句尾超出
    { id: 'gone', deck: 'line', start: 50, end: 51, text: 'nope' },    // 找不到行
    { id: 'own', deck: 'line', start: 50, end: 51, text: 'clip', clip: { file: 'x.m4a' } }, // 自带片段
    structuredClone(card2),
  ];
  const w = world({ v1: { cards } });
  const pf = await R.preflightRelease('v1', w.deps);
  assert.equal(pf.status, 'ready', '不阻塞');
  assert.deepEqual((pf.lostCards ?? []).map(c => [c.text, c.start, c.end]), [['line 2', 4, 31], ['nope', 50, 51]]);
  assert.deepEqual(R.lostCardLines(pf), ['0:04 「line 2」', '0:50 「nope」']);
});

await test('原生计划摘要含引用指纹：只差一张找不到行的卡，摘要也不同', async () => {
  const digests = [];
  for (const cards of [[], [{ id: 'x', deck: 'line', start: 50, end: 51, text: 'nope' }]]) {
    const w = world({ v1: { cards } });
    const auth = w.deps.authorize;
    w.deps.authorize = async (p, i, d) => { digests.push(d); return auth(p, i, d); };
    await ready(w);
  }
  assert.notEqual(digests[0], digests[1]);
});

// ---------- A-3 同路径换片 ----------
await test('rebuild after swap：已有 A 的清单，同路径换成 B → 预检阻塞（先重新关联），不重建、不覆盖', async () => {
  const w = world({ v1: {} });
  await ready(w); // 建好 A 的清单
  const before = structuredClone(w.keep.v1);
  w.files['/own/v1.mp4'].head = hex('c');
  w.files['/own/v1.mp4'].size = 400e6;
  const pf = await R.preflightRelease('v1', w.deps);
  assert.equal(pf.status, 'blocked');
  assert.ok(pf.blockers.some(b => b.code === 'swapped'), JSON.stringify(pf.blockers));
  assert.equal((await R.prepareRelease(pf, w.deps)).status, 'blocked');
  assert.deepEqual(w.keep.v1, before, '旧清单原样');
});

await test('设置页「原片在不在」三态：只有身份对上才算「照常能播放」；换了文件 / 读不出不承诺', async () => {
  const media = { bytes: 5, head: hex('a') };
  assert.equal(R.originalVerdict(media, { ident: { size: 5, head: hex('a') } }), 'ok');
  assert.equal(R.originalVerdict(media, { ident: { size: 5, head: hex('c') } }), 'swapped');
  assert.equal(R.originalVerdict(media, { error: 'missing:video /a' }), 'gone');
  assert.equal(R.originalVerdict(media, { error: 'keep:read EACCES' }), 'unknown');
  assert.equal(R.originalVerdict(media, { error: 'keep:unsupported' }), 'unknown');
});

console.log(`\n${n} keep-audio release race tests passed`);
