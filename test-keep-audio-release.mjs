/**
 * 释放原片（docs/keep-audio.md §6）：预检阻塞原因全集、所有权判断、证据表、执行链与一次性令牌（换文件 / 改标记 / 重复提交 / 重启作废）、
 * 废纸篓失败转手动、外部文件重新检查、片段播放校验。批量见 test-keep-audio-batch.mjs，重新关联见 test-keep-audio-relink.mjs。
 * 全部依赖注入（dev/keepReleaseWorld.mjs），不碰真实文件。Run with: node test-keep-audio-release.mjs
 */
import assert from 'node:assert/strict';
import { codes, hex, loadRelease, mark, srt, SRT12, world } from './dev/keepReleaseWorld.mjs';

const R = await loadRelease('release');

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

// ---------- 证据表 ----------
await test('证据表：网址下载 / 本地转码记、原文件不记；读坏 = 没有证据且不覆盖', async () => {
  assert.equal(R.madeByOf('https://youtu.be/x', '/own/a.mp4'), 'download');
  assert.equal(R.madeByOf('/Users/me/a.mkv', '/own/a.mp4'), 'convert');
  assert.equal(R.madeByOf('/Users/me/a.mp4', '/Users/me/a.mp4'), null);
  let raw = null;
  const store = { get: () => raw, set: v => { raw = v; } };
  R.recordAppMade('/own/a.mp4', 'v1', 'download', 5, store);
  assert.deepEqual(R.appMadeFor('/own/a.mp4', 'v1', store), { id: 'v1', by: 'download', at: 5 });
  assert.equal(R.appMadeFor('/own/a.mp4', 'v2', store), null, '别的记录的证据不算');
  assert.equal(R.appMadeFor('/own/b.mp4', 'v1', store), null);
  raw = '{broken';
  assert.equal(R.appMadeFor('/own/a.mp4', 'v1', store), null);
  R.recordAppMade('/own/c.mp4', 'v3', 'convert', 6, store);
  assert.equal(raw, '{broken', '读坏的表不覆盖');
});

// ---------- 预检 ----------
await test('预检：App 管理的单集 ready，数字与指纹齐全', async () => {
  const w = world({ v1: { cards: [{ id: 'c9', deck: 'word', start: 32, end: 35, text: 'line 9' }] } });
  const pf = await R.preflightRelease('v1', w.deps);
  assert.equal(pf.status, 'ready', JSON.stringify(pf.blockers));
  assert.deepEqual(pf.owner, { kind: 'app', by: 'download' });
  assert.equal(pf.marks, 4);
  assert.equal(pf.extraCards, 1);
  assert.equal(pf.covered, 9); // 1,2,4,5,6,7,9,11,12
  assert.ok(pf.newBytes > 0 && pf.saving > 0);
  assert.equal(pf.path, '/own/v1.mp4');
  assert.match(pf.refsKey, /^[0-9a-f]{64}$/);
});

await test('预检：阻塞原因全集（每个都给具体码）', async () => {
  const cases = [
    ['nothing', { marks: [], cards: [] }, 'skip'],
    ['noSaving', { size: 1000 }, 'skip'],
    ['importing', { importJob: true }, 'blocked'],
    ['missing', { gone: true }, 'blocked'],
    ['noSource', { noPath: true }, 'blocked'],
    ['noSource', { tracks: [] }, 'blocked'],
    ['subsBad', { srt: 'not a subtitle' }, 'blocked'],
    ['needCheck', { marks: [mark(0), mark(3, { lost: true })] }, 'blocked'],
  ];
  for (const [code, o, status] of cases) {
    const w = world({ v1: o });
    const pf = await R.preflightRelease('v1', w.deps);
    assert.ok(codes(pf).includes(code), `${code}: ${codes(pf)}`);
    assert.equal(pf.status, status, code);
  }
  const lost = await R.preflightRelease('v1', world({ v1: { marks: [mark(0), mark(3, { lost: true })] } }).deps);
  assert.deepEqual(lost.needCheck.map(x => [x.kind, x.start, x.text]), [['lost', 12, 'line 4']], '列出原文与原时间');
  // 单集预检与批量结果都用这一份：逐条「原时间 「原文」」，超过 1 小时带小时。
  assert.deepEqual(R.needCheckLines(lost), ['0:12 「line 4」']);
  assert.deepEqual(R.needCheckLines({ needCheck: [{ kind: 'missing', markId: 'x', start: 3725.4, end: 3727, text: 'later' }] }), ['1:02:05 「later」']);
  const flagCases = [
    ['space', w => { w.flags.free = 1000; }],
    ['space', w => { w.flags.freeNull = true; }],
    ['inUse', w => { w.flags.uploading.v1 = true; }],
    ['restore', w => { w.flags.restore = true; }],
    ['sync', w => { w.flags.syncing = true; }],
    ['keepUnknown', w => { w.flags.keepBad.v1 = true; }],
    ['marksUnknown', w => { w.flags.marksBad.v1 = true; }],
    ['jobsUnknown', w => { w.flags.jobsBad = true; }],
    ['probe', w => { w.files['/own/v1.mp4'].probeErr = 'ffmpeg:boom'; }],
  ];
  for (const [code, f] of flagCases) {
    const w = world({ v1: {} });
    f(w);
    const pf = await R.preflightRelease('v1', w.deps);
    assert.ok(codes(pf).includes(code), `${code}: ${codes(pf)}`);
    assert.equal(pf.status, 'blocked', code);
  }
});

await test('预检：重复引用按原路径、规范路径、dev/ino 都认', async () => {
  for (const other of [{ path: '/own/v1.mp4' }, { path: '/alias/v1.mp4', canon: '/own/v1.mp4' }, { path: '/hard/v1.mp4', ino: 'X' }]) {
    const w = world({ v1: { ino: 'X' }, v2: other });
    const pf = await R.preflightRelease('v1', w.deps);
    assert.ok(codes(pf).includes('shared'), JSON.stringify(other));
    assert.deepEqual(pf.shared, [{ id: 'v2', title: 'Ep v2' }]);
  }
});

await test('预检：已释放（原片不在 + 清单 released）= done，不再阻塞', async () => {
  const w = world({ v1: { gone: true, keep: { lines: [], segs: [], released: { at: 1, how: 'trash' }, updatedAt: 1 } } });
  const pf = await R.preflightRelease('v1', w.deps);
  assert.equal(pf.status, 'done');
});

await test('所有权：没有证据 / 自有目录外 / 符号链接 / 硬链接 / Windows 读不出链接数 → 外部文件', async () => {
  const cases = [['noEvidence', { made: false }], ['outside', { inOwn: false }], ['symlink', { symlink: true }], ['hardlink', { nlink: 2 }], ['hardlink', { nlink: null }]];
  for (const [why, o] of cases) {
    const pf = await R.preflightRelease('v1', world({ v1: o }).deps);
    assert.deepEqual(pf.owner, { kind: 'external', why }, why);
  }
  const w = world({ v1: {} });
  w.made['/own/v1.mp4'] = { id: 'other', by: 'download', at: 1 };
  assert.equal((await R.preflightRelease('v1', w.deps)).owner.why, 'noEvidence', '证据要对上这条记录');
});

const ready = async (w, id = 'v1') => {
  const pf = await R.preflightRelease(id, w.deps);
  assert.equal(pf.status, 'ready', JSON.stringify(pf.blockers));
  const r = await R.prepareRelease(pf, w.deps);
  assert.equal(r.status, 'ready', JSON.stringify(r));
  return r;
};


await test('单集：生成 → 校验 → 确认 → 废纸篓一次 → released(trash)，日志 verified→confirmed→trashing→done', async () => {
  R.clearReleaseTokens();
  const w = world({ v1: {} });
  const r = await ready(w);
  assert.equal(w.jobs.v1.phase, 'verified');
  assert.equal(r.covered, 8); // 4 条标记 + 前后句（替身构建按真计划出清单）
  assert.equal(r.actualBytes, 4000);
  const c = await R.confirmRelease(r.token, w.deps);
  assert.deepEqual(c, { status: 'trashed' });
  assert.deepEqual(w.calls.trash, ['/own/v1.mp4']);
  assert.deepEqual(w.keep.v1.released.how, 'trash');
  assert.deepEqual(w.calls.phases.filter(p => p[0] === 'v1').map(p => p[1]).slice(-4), ['verified', 'confirmed', 'trashing', 'done']);
  assert.equal(w.jobs.v1.how, 'trash');
});

await test('令牌一次性：重复提交拿不到第二次，废纸篓只调一次', async () => {
  const w = world({ v1: {} });
  const r = await ready(w);
  const [a, b] = await Promise.all([R.confirmRelease(r.token, w.deps), R.confirmRelease(r.token, w.deps)]);
  assert.deepEqual([a.status, b.status].sort(), ['noToken', 'trashed']);
  assert.equal(w.calls.trash.length, 1);
});

await test('确认时换了文件 → stale(ident)，废纸篓 0 次，原片不动', async () => {
  const w = world({ v1: {} });
  const r = await ready(w);
  w.files['/own/v1.mp4'].head = hex('c');
  const c = await R.confirmRelease(r.token, w.deps);
  assert.deepEqual(c, { status: 'stale', why: 'ident' });
  assert.equal(w.calls.trash.length, 0);
  assert.ok(w.files['/own/v1.mp4'].here);
});

await test('确认时改了标记 / 加了卡 → stale(refs)，旧授权失效', async () => {
  for (const change of [w => w.marks.v1.push(mark(8)), w => w.cards.v1.push({ id: 'c1', deck: 'line', start: 4, end: 7, text: 'line 2' })]) {
    const w = world({ v1: {} });
    const r = await ready(w);
    change(w);
    const c = await R.confirmRelease(r.token, w.deps);
    assert.deepEqual(c, { status: 'stale', why: 'refs' });
    assert.equal(w.calls.trash.length, 0);
  }
});

await test('重启 / 同步合入 / 恢复清空令牌：旧授权作废', async () => {
  const w = world({ v1: {} });
  const r = await ready(w);
  assert.ok(R.releaseTokenCount() > 0);
  R.clearReleaseTokens();
  assert.deepEqual(await R.confirmRelease(r.token, w.deps), { status: 'noToken' });
  assert.equal(w.calls.trash.length, 0);
});

await test('确认时有恢复 / 同步在写 → stale，不移走', async () => {
  const w = world({ v1: {} });
  const r = await ready(w);
  w.flags.syncing = true;
  const c = await R.confirmRelease(r.token, w.deps);
  assert.equal(c.status, 'stale');
  assert.equal(w.calls.trash.length, 0);
});

await test('废纸篓拒绝 → 保持双份、回 verified；改为手动移走 → 重新检查：还在 / 移走后 released(external)', async () => {
  const w = world({ v1: {} });
  w.flags.trashFail['/own/v1.mp4'] = 'no trash on this drive';
  const r = await ready(w);
  const c = await R.confirmRelease(r.token, w.deps);
  assert.deepEqual(c, { status: 'trashFailed', err: 'no trash on this drive' });
  assert.equal(w.jobs.v1.phase, 'verified');
  assert.ok(w.files['/own/v1.mp4'].here && !w.keep.v1.released);
  assert.equal(R.switchToManual('v1', w.deps), true);
  assert.deepEqual(await R.recheckExternal('v1', '/own/v1.mp4', w.deps), { status: 'still' });
  w.files['/own/v1.mp4'].here = false;
  assert.deepEqual(await R.recheckExternal('v1', '/own/v1.mp4', w.deps), { status: 'released' });
  assert.equal(w.keep.v1.released.how, 'external');
  assert.equal(w.jobs.v1.phase, 'done');
  assert.equal(w.calls.trash.length, 1);
});

await test('原生端身份不符（keep:ident）→ stale，不算移走', async () => {
  const w = world({ v1: {} });
  const r = await ready(w);
  const orig = w.deps.trash;
  w.deps.trash = async () => { throw new Error('keep:ident'); };
  const c = await R.confirmRelease(r.token, w.deps);
  w.deps.trash = orig;
  assert.deepEqual(c, { status: 'stale', why: 'ident' });
  assert.ok(!w.keep.v1.released);
});

await test('外部文件：确认只记 how external、不调废纸篓；没确认前重新检查无效', async () => {
  const w = world({ v1: { made: false } });
  assert.deepEqual(await R.recheckExternal('v1', '/own/v1.mp4', w.deps), { status: 'notReady' });
  const r = await ready(w);
  const c = await R.confirmRelease(r.token, w.deps);
  assert.deepEqual(c, { status: 'external', path: '/own/v1.mp4' });
  assert.equal(w.calls.trash.length, 0);
  assert.equal(w.jobs.v1.how, 'external');
  assert.ok(!w.keep.v1.released, '用户移走前不显示已释放');
  w.files['/own/v1.mp4'].here = false;
  assert.deepEqual(await R.recheckExternal('v1', '/own/v1.mp4', w.deps), { status: 'released' });
});

await test('片段播放校验不过 → 失败、不发令牌', async () => {
  const w = world({ v1: {} });
  w.flags.playBad.v1 = [{ start: 0, text: 'line 1', why: 'window' }];
  const pf = await R.preflightRelease('v1', w.deps);
  const before = R.releaseTokenCount();
  const r = await R.prepareRelease(pf, w.deps);
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'playCheck');
  assert.equal(R.releaseTokenCount(), before);
  assert.equal(w.jobs.v1.phase, 'failed');
});

await test('移走后清单写不上 → 仍报已移走（logPending），日志停在 trashing 留给中断恢复', async () => {
  const w = world({ v1: {} });
  const r = await ready(w);
  w.flags.releaseFail = true;
  const c = await R.confirmRelease(r.token, w.deps);
  assert.deepEqual(c, { status: 'trashed', logPending: true });
  assert.equal(w.jobs.v1.phase, 'trashing');
});

await test('预检阻塞时 prepare 不生成', async () => {
  const w = world({ v1: { tracks: [] } });
  const pf = await R.preflightRelease('v1', w.deps);
  const r = await R.prepareRelease(pf, w.deps);
  assert.equal(r.status, 'blocked');
  assert.equal(w.calls.build.length, 0);
});

// ---------- 片段播放校验（纯判断）----------
await test('checkKeptLines：首尾窗口在解码声音里才过；解码失败 / 片段太短报出；lost 行跳过', async () => {
  const seg = { file: 'f.m4a', from: 10, to: 20 };
  const row = { segs: [seg], lines: [{ start: 11, end: 13, text: 'a', file: 'f.m4a' }, { start: 18, end: 25, text: 'b', file: 'f.m4a' }, { start: 30, end: 31, text: 'x', file: 'f.m4a', lost: true }] };
  const dec = { duration: 10, sampleRate: 100, length: 1000, data: new Float32Array(1000).fill(0.1) };
  const bad = R.checkKeptLines(row, new Map([['f.m4a', dec]]));
  assert.deepEqual(bad.map(b => [b.text, b.why]), [['b', 'range']]);
  assert.deepEqual(R.checkKeptLines(row, new Map([['f.m4a', new Error('boom')]])).map(b => b.why), ['decode: boom', 'decode: boom']);
  const nan = { ...dec, data: new Float32Array(1000).fill(NaN) };
  assert.equal(R.checkKeptLines({ segs: [seg], lines: [row.lines[0]] }, new Map([['f.m4a', nan]]))[0].why, 'window');
});

await test('播放校验按文件逐个：解码一个文件、校验完它的行再解下一个（同时只握一份 PCM）；共用文件的逻辑段各按自己的偏移', async () => {
  const fa = `${'a'.repeat(32)}.m4a`, fb = `${'b'.repeat(32)}.m4a`;
  const sg = (file, from, to, cutKey) => ({ file, sha256: file.slice(0, 32).repeat(2), bytes: 10, from, to, cutKey, verifiedAt: 1 });
  // A 文件被两个逻辑段共用（10–14 与 50–54），B 一个段。
  const row = { segs: [sg(fa, 10, 14, 'k1'), sg(fa, 50, 54, 'k2'), sg(fb, 30, 34, 'k3')], lines: [
    { start: 10.4, end: 13, text: 'a1', file: fa, seg: 'k1' }, { start: 30.4, end: 33, text: 'b1', file: fb, seg: 'k3' }, { start: 50.4, end: 53, text: 'a2', file: fa, seg: 'k2' },
  ] };
  const log = [];
  let live = 0, maxLive = 0;
  const decode = async url => {
    log.push(`decode ${url}`);
    live++; maxLive = Math.max(maxLive, live);
    const data = new Float32Array(400).fill(0.1);
    const d = { duration: 4, sampleRate: 100, length: 400 };
    Object.defineProperty(d, 'data', { get() { log.push(`read ${url}`); return data; } });
    return d;
  };
  const bad = await R.playCheckRow(row, async f => f, decode, () => { live--; });
  assert.deepEqual(bad, [], '共用文件的第二个逻辑段按 50 s 起算，句子在范围内');
  const firstB = log.indexOf(`decode ${fb}`);
  assert.ok(log.slice(0, firstB).some(x => x === `read ${fa}`), 'A 的行校验完才解 B');
  assert.ok(!log.slice(firstB).includes(`read ${fa}`), '解 B 之后不再回头读 A 的 PCM');
  assert.equal(log.filter(x => x.startsWith('decode')).length, 2, '每个物理文件只解一次');
  assert.equal(maxLive, 1, '同时只握一份解码结果');
});

console.log(`\n${n} keep-audio release tests passed`);
