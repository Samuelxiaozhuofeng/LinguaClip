/**
 * 听辨片段 / 停止复习的跨端合并（docs/relisten.md「同步」「四个万一」）：三端乱序合并结果一样、大量 focusDel 不截断、
 * 跨端超 5 个不裁、同毫秒决胜、时钟回拨、撤销删卡（重新盖章）、同 id 删了重建（resetAt）、旧离线包再导入、
 * 重定位撞删除、外来快照清洗、变化摘要算进「更新了几张卡」。纯逻辑，不碰真实数据。Run with: node test-sync-focus.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `sync-focus-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/syncMerge';",
      "export { parsePeerSnapshot } from './utils/syncSnapshotBuild';",
      "export { newCard, lineCardId } from './utils/review';",
      "export { restampFocusState, withResetAt, nextStopAt, readFocus, MAX_LOCAL_FOCUS } from './utils/reviewFocusPure';",
      "export { metaOnAddLine, metaOnDeleteCards } from './utils/syncMeta';",
      "export { rekeyBounds, rekeyFocusState } from './utils/syncRekey';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  alias: { '@pro': './utils/proStub.ts' },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const S = await import(out);

const T = 10_000_000;
const TEXT = 'I gotta go, see you tomorrow.';
const id = S.lineCardId('v1', 1);
const base = S.newCard({ id, deck: 'line', videoId: 'v1', videoName: 'a.mp4', text: TEXT, start: 1, end: 3 }, 'saved', T);
const baseMeta = () => ({ bornAt: T, base: { ...base.fsrs }, logs: [], savedAt: T });
const F = (fid, a, b, created, over = {}) => ({ id: fid, at: [a, b], text: TEXT.slice(a, b), from: 1 + a / 10, to: 1 + b / 10, kind: 'exact', createdAt: created, updatedAt: created, updatedBy: 'dev-x', ...over });
const ver = (dev, card = {}, meta = {}) => ({ dev, card: { ...base, ...card }, meta: { ...baseMeta(), ...meta } });
const fold = list => list.slice(1).reduce((acc, v) => {
  const r = S.mergeCard(acc.card, acc.meta, acc.dev, v.card, v.meta, v.dev);
  return { dev: acc.dev, card: r.card, meta: r.meta };
}, list[0]);
const key = r => JSON.stringify({ focus: r.card.focus ?? null, stopped: r.card.stopped ?? null, stopAt: r.meta.stopAt ?? null, focusDel: r.meta.focusDel ?? null, resetAt: r.meta.resetAt ?? null });
const perms = xs => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map(p => [x, ...p])));

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

test('三端乱序合并：6 种顺序 + 两两先合，结果一模一样（并集、删除永远赢、停止 / 恢复按时间戳）', () => {
  const A = ver('dev-a', { focus: [F('f1', 2, 7, T + 10), F('f2', 8, 10, T + 11)] }, { focusDel: { f9: T + 30 } });
  const B = ver('dev-b', { focus: [F('f1', 2, 7, T + 10, { shift: 0.15, from: 1.35, updatedAt: T + 40, updatedBy: 'dev-b' }), F('f3', 12, 15, T + 12)], stopped: T + 50 }, { stopAt: T + 50, focusDel: { f2: T + 45 } });
  const C = ver('dev-c', { focus: [F('f9', 16, 19, T + 13)] }, { stopAt: -(T + 60) });
  const results = perms([A, B, C]).map(p => key(fold(p)));
  results.push(key(fold([A, fold([B, C])])), key(fold([fold([C, A]), B])));
  if (new Set(results).size !== 1) console.log([...new Set(results)].join('\n'));
  assert.equal(new Set(results).size, 1, 'order-independent');
  const r = fold([A, B, C]);
  assert.deepEqual(r.card.focus.map(f => f.id), ['f1', 'f3'], 'f2 deleted on B, f9 deleted on A');
  assert.equal(r.card.focus[0].shift, 0.15, 'same id: the later edit wins');
  assert.equal(r.card.stopped, undefined, 'the later resume wins');
  assert.equal(r.meta.stopAt, -(T + 60));
  assert.equal(key(fold([r, r])), key(r), 'idempotent');
});

test('大量墓碑：5000 个 focusDel 全留、不截断', () => {
  const del = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`d${i}`, T + i]));
  const r = fold([ver('dev-a', {}, { focusDel: del }), ver('dev-b', { focus: [F('d4999', 2, 7, T)] }, { focusDel: { x: T } })]);
  assert.equal(Object.keys(r.meta.focusDel).length, 5001);
  assert.equal(r.card.focus, undefined);
});

test('跨端超 5 个：两边各 4 个 → 合并后 8 个，不裁（只限本机新增）', () => {
  const a = Array.from({ length: 4 }, (_, i) => F(`a${i}`, i, i + 1, T + i));
  const b = Array.from({ length: 4 }, (_, i) => F(`b${i}`, i + 10, i + 11, T + 10 + i));
  const r = fold([ver('dev-a', { focus: a }), ver('dev-b', { focus: b })]);
  assert.equal(r.card.focus.length, 8);
  assert.ok(r.card.focus.length > S.MAX_LOCAL_FOCUS);
});

test('同毫秒：停止与恢复同一时刻 → 停止胜；同 id 同 updatedAt → 比 updatedBy，两个方向一样', () => {
  const r1 = fold([ver('dev-a', { stopped: T + 5 }, { stopAt: T + 5 }), ver('dev-b', {}, { stopAt: -(T + 5) })]);
  const r2 = fold([ver('dev-b', {}, { stopAt: -(T + 5) }), ver('dev-a', { stopped: T + 5 }, { stopAt: T + 5 })]);
  assert.equal(r1.card.stopped, T + 5); assert.equal(key(r1), key(r2));
  const x = F('f', 2, 7, T, { updatedBy: 'dev-a', shift: 0.3 }), y = F('f', 2, 7, T, { updatedBy: 'dev-b', shift: -0.3 });
  const s1 = fold([ver('dev-a', { focus: [x] }), ver('dev-b', { focus: [y] })]), s2 = fold([ver('dev-b', { focus: [y] }), ver('dev-a', { focus: [x] })]);
  assert.equal(s1.card.focus[0].shift, -0.3); assert.equal(key(s1), key(s2));
});

test('只有卡上 stopped、没有 stopAt（旧数据 / 别的路径）：先规范成正时间戳再合并', () => {
  const r = fold([ver('dev-a', { stopped: T + 9 }), ver('dev-b', {}, { stopAt: -(T + 3) })]);
  assert.equal(r.card.stopped, T + 9); assert.equal(r.meta.stopAt, T + 9);
});

test('时钟回拨：本机写恢复时时间倒退，仍压过之前的停止；删片段的时刻早于它的创建也照样删', () => {
  const stopped = ver('dev-a', { stopped: T + 100 }, { stopAt: T + 100 });
  const resumeAt = S.nextStopAt(stopped.card, stopped.meta, false, T); // clock went back to T
  assert.ok(Math.abs(resumeAt) > T + 100 && resumeAt < 0);
  const r = fold([stopped, ver('dev-b', {}, { stopAt: resumeAt })]);
  assert.equal(r.card.stopped, undefined);
  const del = fold([ver('dev-a', { focus: [F('f', 2, 7, T + 500)] }), ver('dev-b', {}, { focusDel: { f: T + 1 } })]);
  assert.equal(del.card.focus, undefined, 'a delete always wins');
});

const snap = (devId, cards, cardMeta, tombCards = {}, at = T + 1000) => ({
  v: S.SYNC_FORMAT, devId, platform: 'mac', ownDir: '/own', exportedAt: at, lastMergedAt: at,
  videos: [], cards, cardMeta, tombstones: { videos: {}, cards: tombCards },
  daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
});
const opts = now => ({ localPlatform: 'mac', localOwnDir: '/own', now, initialized: true, lastSyncAt: T });

test('同 id 删了重建：旧离线设备上一世的片段 / 停止状态不并回来（resetAt）；旧离线包再导入也不回来', () => {
  const DEL = T + 200;
  const stale = ver('dev-c', { focus: [F('old', 2, 7, T + 50)], stopped: T + 60 }, { stopAt: T + 60 });
  // dev-a deleted at DEL, then made the card anew (metaOnAddLine sees the tombstone → resetAt).
  const cards = {}, tomb = { videos: {}, cards: { [id]: DEL } };
  const reborn = S.newCard({ id, deck: 'line', videoId: 'v1', videoName: 'a.mp4', text: TEXT, start: 1, end: 3 }, 'saved', DEL + 50);
  S.metaOnAddLine(cards, tomb, id, null, reborn, 'saved', DEL + 50);
  assert.equal(cards[id].resetAt, DEL);
  const local = snap('dev-a', [{ ...reborn, focus: [F('new', 8, 10, DEL + 60)] }], cards);
  const res = S.mergeSnapshots(local, [snap('dev-c', [stale.card], { [id]: stale.meta })], opts(T + 5000));
  const c = res.snapshot.cards.find(x => x.id === id);
  assert.deepEqual(c.focus.map(f => f.id), ['new']);
  assert.equal(c.stopped, undefined);
  // Merged peer that only knew the tombstone (dev-b) + the stale one: the tombstone is passed, resetAt carries it.
  const viaTomb = S.mergeSnapshots(snap('dev-b', [{ ...reborn }], { [id]: { bornAt: DEL + 50, base: { ...reborn.fsrs }, logs: [] } }, { [id]: DEL }), [snap('dev-c', [stale.card], { [id]: stale.meta })], opts(T + 5000));
  const vc = viaTomb.snapshot.cards.find(x => x.id === id);
  assert.equal(vc.focus, undefined); assert.equal(vc.stopped, undefined);
  assert.equal(viaTomb.snapshot.cardMeta[id].resetAt, DEL);
  assert.equal(viaTomb.snapshot.tombstones.cards[id], undefined, 'tombstone dropped after re-birth');
  // Later the same old offline pack comes in again: no tombstone left, resetAt still keeps it out.
  const again = S.mergeSnapshots(viaTomb.snapshot, [snap('dev-c', [stale.card], { [id]: stale.meta })], opts(T + 9000));
  const ac = again.snapshot.cards.find(x => x.id === id);
  assert.equal(ac.focus, undefined); assert.equal(ac.stopped, undefined);
});

test('撤销删卡（重新盖章）：另一端只看到墓碑，片段和停止状态照样留下；不盖章就会被当成上一世', () => {
  const DEL = T + 300;
  const card = { ...base, focus: [F('f1', 2, 7, T + 10)], stopped: T + 20 }, meta = { ...baseMeta(), stopAt: T + 20 };
  const re = S.restampFocusState(card, { ...meta, bornAt: DEL + 1 }, DEL, DEL + 5, 'dev-a');
  assert.ok(re.card.focus[0].createdAt > DEL && re.meta.stopAt > DEL && re.card.stopped === re.meta.stopAt);
  const peer = snap('dev-b', [], {}, { [id]: DEL });
  const ok = S.mergeSnapshots(snap('dev-a', [re.card], { [id]: re.meta }), [peer], opts(T + 5000)).snapshot.cards[0];
  assert.deepEqual(ok.focus.map(f => f.id), ['f1']); assert.ok(ok.stopped > DEL);
  const bad = S.mergeSnapshots(snap('dev-a', [card], { [id]: { ...meta, bornAt: DEL + 1 } }), [peer], opts(T + 5000)).snapshot.cards[0];
  assert.equal(bad.focus, undefined, 'without the new stamp the restore would lose its spans');
});

test('重定位撞删除：一端改了字幕（片段被重定位），另一端删了这个片段 → 删除赢，不被重定位复活', () => {
  const NEW = 'Well, I gotta go, see you tomorrow.';
  const moved = ver('dev-a', { text: NEW, focus: [F('f1', 2, 7, T + 10, { at: [8, 13], updatedAt: T + 90 })] }, { textAt: T + 90, textBy: 'dev-a' });
  const deleted = ver('dev-b', {}, { focusDel: { f1: T + 40 } });
  const r = fold([moved, deleted]);
  assert.equal(r.card.text, NEW); assert.equal(r.card.focus, undefined);
  // Without the delete: relocated against the merged (new) text.
  const keep = fold([ver('dev-b', { focus: [F('f1', 2, 7, T + 10)] }), ver('dev-a', { text: NEW }, { textAt: T + 90, textBy: 'dev-a' })]);
  assert.deepEqual(keep.card.focus[0].at, [2, 7], 'merge never moves or loses a span');
  assert.deepEqual(S.readFocus(keep.card)[0].at, [8, 13], 'reading re-finds it in the merged text');
});

test('外来快照清洗：坏片段丢弃、坏 stopped / stopAt / focusDel / resetAt 丢弃，好的留下', () => {
  const good = F('ok', 2, 7, T);
  const raw = snap('dev-z', [{ ...base, focus: [good, { id: 'x', at: [5, 1] }, 'junk', { ...good, kind: 'nope', id: 'k' }], stopped: 'yes' }], {
    [id]: { ...baseMeta(), stopAt: 'later', focusDel: { a: T, b: 'x' }, resetAt: -5 },
  });
  const p = S.parsePeerSnapshot(JSON.stringify(raw));
  assert.deepEqual(p.cards[0].focus.map(f => f.id), ['ok']);
  assert.equal('stopped' in p.cards[0], false);
  const m = p.cardMeta[id];
  assert.equal('stopAt' in m, false); assert.deepEqual(m.focusDel, { a: T }); assert.equal('resetAt' in m, false);
  const allBad = S.parsePeerSnapshot(JSON.stringify(snap('dev-z', [{ ...base, focus: 'nope' }], {})));
  assert.equal('focus' in allBad.cards[0], false);
});

test('变化摘要：只改了片段 / 停止也算「更新了几张卡」', () => {
  const local = snap('dev-a', [{ ...base }], { [id]: baseMeta() });
  const peer = snap('dev-b', [{ ...base, focus: [F('f', 2, 7, T + 5)] }], { [id]: baseMeta() });
  assert.equal(S.mergeSnapshots(local, [peer], opts(T + 5000)).summary.updatedCards, 1);
  const peer2 = snap('dev-b', [{ ...base, stopped: T + 5 }], { [id]: { ...baseMeta(), stopAt: T + 5 } });
  assert.equal(S.mergeSnapshots(local, [peer2], opts(T + 5000)).summary.updatedCards, 1);
});

test('旧版设备（不认识新字段）同步过：它那份没片段，新版再合并时并集补回', () => {
  const mine = ver('dev-a', { focus: [F('f1', 2, 7, T + 10)], stopped: T + 20 }, { stopAt: T + 20, focusDel: { g: T } });
  const old = ver('dev-old');
  const r = fold([old, mine]);
  assert.deepEqual(r.card.focus.map(f => f.id), ['f1']); assert.equal(r.card.stopped, T + 20);
});

test('B3 换视频 id：源卡已被自己的墓碑删掉，不借目标边界重新盖章复活（修前红）', () => {
  const src = { ...base, id: 'a|1.00', videoId: 'a', focus: [F('f1', 2, 7, T)], stopped: T + 2 };
  const moved = { ...src, id: 'b|1.00', videoId: 'b' };
  const meta = { ...baseMeta(), stopAt: T + 2 };
  const snaps = [
    { cardMeta: { 'a|1.00': meta, 'b|1.00': { bornAt: T + 500, resetAt: T + 400 } }, tombstones: { cards: { 'a|1.00': T + 200 } } },
  ];
  const r = S.rekeyFocusState(src, moved, meta, S.rekeyBounds(snaps));
  assert.equal(r.card.focus, undefined, 'dead source span not re-stamped');
  assert.equal(r.card.stopped, undefined); assert.ok(!(r.meta.stopAt > 0));
  // 源卡活着（墓碑早于出生，这一世的片段 / 停止都在墓碑之后）：照常盖到目标边界之后
  const src2 = { ...src, focus: [F('f1', 2, 7, T + 250)], stopped: T + 260 }, moved2 = { ...src2, id: 'b|1.00', videoId: 'b' };
  const live = S.rekeyFocusState(src2, moved2, { ...meta, bornAt: T + 240, stopAt: T + 260 }, S.rekeyBounds(snaps));
  assert.ok(live.card.focus?.length === 1 && live.card.focus[0].createdAt > T + 400 && live.card.stopped > T + 400);
});

console.log(`test-sync-focus: all passed (${n})`);
