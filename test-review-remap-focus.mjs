/**
 * 改字幕 / 重转录 / 搬卡时听辨片段跟着走（docs/relisten.md「改字幕 / 重转录 / 搬卡」）：
 *   utils/reviewRemap.ts（真模块 + 内存 IndexedDB）：改 start（换 id、时间平移）、只改 end、改原文（唯一 → 改 at；没有 → lost 留原时间）、
 *   多句合一（按最终原文校验）、搬到删过的 id（重新盖章）；utils/syncRekey.ts 换视频 id 调起止；
 *   utils/reviewFocusTimes.ts 重转录后按 words.json 重算时间（没有 words.json 不动；写回前复核原文）。
 * 不碰真实数据。Run with: node test-review-remap-focus.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k),
  key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; },
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
const fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;
globalThis.__words = new Map(); // recordId -> words.json text (the desktop stub reads it)

const out = join(tmpdir(), `review-remap-focus-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export { remapVideoCards } from './utils/reviewRemap';",
      "export { alignCardToWinner } from './utils/syncRekey';",
      "export { refreshFocusTimes, unitSelOf } from './utils/reviewFocusTimes';",
      "export { invalidateWordsCache } from './utils/wordTimes';",
      "export { addFocusLine, readFocus } from './utils/reviewFocus';",
      "export { addLine, deleteCards, getCard, lineCardId, recordOutcome } from './utils/review';",
      "export { mergeSnapshots } from './utils/syncMerge';",
      "export { stopReview } from './utils/reviewFocus';",
      "export { mergeCard } from './utils/syncCardMerge';",
      "export { saveVideoToDB } from './utils/fileSystemAccess';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  plugins: [{
    name: 'stub-desktop',
    setup(b) {
      b.onResolve({ filter: /(?:^|\/)desktop$/ }, () => ({ path: 'desktop-stub', namespace: 'stub' }));
      b.onLoad({ filter: /^desktop-stub$/, namespace: 'stub' }, () => ({
        contents: [
          "export const readCacheText = async (id, kind) => { if (kind !== 'words' || !globalThis.__words.has(id)) throw new Error('none'); return globalThis.__words.get(id); };",
          "export const jaDictStatus = async () => null; export const installJaDict = async () => {}; export const removeJaDict = async () => {};",
          "export const readBinaryFile = async () => { throw new Error('none'); }; export const onJaDictProgress = () => () => {};",
        ].join('\n'),
        loader: 'js',
      }));
    },
  }],
});
const M = await import(out);

const DB = 'linguaclip_review';
const raw = id => fake.row(DB, 'cards', id);
const metaOf = id => fake.row(DB, 'meta', 'sync_cards')?.map?.[id];
const tombOf = id => fake.row(DB, 'meta', 'sync_tombstones')?.cards?.[id];
const realNow = Date.now;
let clock = null;
Date.now = () => (clock ?? realNow());
const srt = lines => lines.map((l, i) => `${i + 1}\n00:00:${String(l[0]).padStart(2, '0')},000 --> 00:00:${String(l[1]).padStart(2, '0')},000\n${l[2]}\n`).join('\n');
const fresh = () => {
  for (const stores of fake.data.values()) for (const st of stores.values()) st.clear();
  if (fake.data.has(DB)) fake.setRow(DB, 'meta', { id: 'migrated' });
  ls.clear(); globalThis.__words.clear(); clock = null;
};
const TEXT = 'I gotta go, see you tomorrow.';
const setup = async (vid = 'v1') => {
  await M.saveVideoToDB({ id: vid, displayName: 'a', videoFileName: 'a.mp4', videoPath: '/a.mp4', subtitleFileName: 'a.srt', subtitleText: srt([[10, 13, TEXT]]), currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0 });
  const r = await M.addFocusLine({ videoId: vid, videoName: 'a.mp4', videoPath: '/a.mp4', text: TEXT, start: 10, end: 13 }, { at: [2, 7], from: 10.3, to: 10.8, shift: 0.15, kind: 'exact' });
  assert.equal(r.verdict, 'added');
  return r.focus;
};
let seq = 0;
const remap = (vid, pairs, lines) => M.remapVideoCards({ videoId: vid, remapId: `r${++seq}`, newSubtitleText: srt(lines), newSubsAt: Date.now(), newSubsBy: 'dev-a', pairs });

let failed = 0;
const test = async (name, fn) => {
  fresh();
  try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.error(`FAIL - ${name}\n`, e); }
};

await test('改 start：卡换 id，片段跟过去，时间按新句起点平移，shift 保留', async () => {
  const f = await setup();
  await remap('v1', [{ fromStart: 10, toStart: 11.5, toEnd: 14 }], [[11, 14, TEXT]]);
  assert.equal(raw(M.lineCardId('v1', 10)), undefined);
  const c = raw(M.lineCardId('v1', 11.5));
  assert.equal(c.focus[0].id, f.id);
  assert.ok(Math.abs(c.focus[0].from - 11.8) < 1e-9 && Math.abs(c.focus[0].to - 12.3) < 1e-9);
  assert.equal(c.focus[0].shift, 0.15);
  assert.ok(c.focus[0].updatedAt > f.updatedAt || c.focus[0].updatedBy === 'dev-a');
});

await test('只改 end：同一张卡，片段不动', async () => {
  const f = await setup();
  await remap('v1', [{ fromStart: 10, toStart: 10, toEnd: 15 }], [[10, 15, TEXT]]);
  const c = raw(M.lineCardId('v1', 10));
  assert.deepEqual([c.focus[0].from, c.focus[0].to, c.focus[0].at], [f.from, f.to, f.at]);
});

await test('改原文：片段原文唯一出现 → 改 at；找不到 → lost，保留原时间', async () => {
  await setup();
  await remap('v1', [{ fromStart: 10, toStart: 10, toEnd: 13, toText: 'Well, I gotta go now.' }], [[10, 13, 'Well, I gotta go now.']]);
  let c = raw(M.lineCardId('v1', 10));
  assert.deepEqual(c.focus[0].at, [8, 13]); assert.equal(c.focus[0].lost, undefined);
  await remap('v1', [{ fromStart: 10, toStart: 10, toEnd: 13, toText: 'Bye now.' }], [[10, 13, 'Bye now.']]);
  c = raw(M.lineCardId('v1', 10));
  assert.equal(c.focus[0].lost, true); assert.equal(c.focus[0].from, 10.3);
  assert.equal(M.readFocus(c)[0].lost, true);
});

await test('多句合一：两张卡并成一张，片段并集，按最终原文校验', async () => {
  await setup();
  await M.addFocusLine({ videoId: 'v1', videoName: 'a.mp4', videoPath: '/a.mp4', text: 'See you.', start: 14, end: 15 }, { at: [0, 3], from: 14, to: 14.3, kind: 'estimate' });
  const merged = 'I gotta go, see you tomorrow. See you.';
  await remap('v1', [{ fromStart: 10, toStart: 10, toEnd: 15, toText: merged }, { fromStart: 14, toStart: 10, toEnd: 15, toText: merged }], [[10, 15, merged]]);
  const c = raw(M.lineCardId('v1', 10));
  assert.equal(raw(M.lineCardId('v1', 14)), undefined);
  assert.equal(c.focus.length, 2);
  const gotta = c.focus.find(f => f.text === 'gotta'), see = c.focus.find(f => f.text === 'See');
  assert.deepEqual(gotta.at, [2, 7]);
  assert.deepEqual(see.at, [30, 33], 'moved onto its unique place in the final text');
  for (const f of M.readFocus(c)) assert.equal(f.lost, undefined);
});

await test('多句合一、各对给的中间原文不同：片段不因中间原文对不上被永久标 lost，按最终原文定位（修前红）', async () => {
  await setup();
  await M.addFocusLine({ videoId: 'v1', videoName: 'a.mp4', videoPath: '/a.mp4', text: 'See you.', start: 14, end: 15 }, { at: [0, 3], from: 14, to: 14.3, kind: 'estimate' });
  const final = 'I gotta go. See you.';
  await remap('v1', [{ fromStart: 10, toStart: 10, toEnd: 15, toText: 'See you.' }, { fromStart: 14, toStart: 10, toEnd: 15, toText: final }], [[10, 15, final]]);
  const c = raw(M.lineCardId('v1', 10));
  assert.equal(c.text, final);
  const gotta = c.focus.find(f => f.text === 'gotta');
  assert.equal(gotta.lost, undefined, 'not lost on the in-between text'); assert.deepEqual(gotta.at, [2, 7]);
});

await test('搬到删过的 id 上：片段重新盖章（盖在那次删除之后）', async () => {
  await M.addLine({ videoId: 'v1', videoName: 'a.mp4', text: 'x', start: 11.5, end: 12 }, 'saved');
  await M.deleteCards([M.lineCardId('v1', 11.5)]);
  const tomb = fake.row(DB, 'meta', 'sync_tombstones').cards[M.lineCardId('v1', 11.5)];
  await setup();
  await remap('v1', [{ fromStart: 10, toStart: 11.5, toEnd: 14 }], [[11, 14, TEXT]]);
  const c = raw(M.lineCardId('v1', 11.5));
  assert.ok(c.focus[0].createdAt > tomb);
});

await test('搬到删过的 id：目标 resetAt = 那次删除；再导入目标的旧离线副本，上一世的片段 / 停止不回来（修前红）', async () => {
  const T12 = M.lineCardId('v1', 12);
  clock = 1_000_000; await setup();
  const r = await M.addFocusLine({ videoId: 'v1', videoName: 'a.mp4', videoPath: '/a.mp4', text: TEXT, start: 12, end: 15 }, { at: [8, 10], from: 12.8, to: 13, kind: 'exact' });
  assert.equal(r.verdict, 'added');
  await M.stopReview(T12);
  const offline = { card: raw(T12), meta: metaOf(T12) }; // an old offline copy of the 12 s card
  clock = 2_000_000; await M.deleteCards([T12]);
  const tomb = tombOf(T12);
  clock = 3_000_000; await remap('v1', [{ fromStart: 10, toStart: 12, toEnd: 15 }], [[12, 15, TEXT]]);
  assert.equal(metaOf(T12).resetAt, tomb, 'the consumed tombstone becomes resetAt');
  assert.equal(tombOf(T12), undefined);
  const m = M.mergeCard(raw(T12), metaOf(T12), 'dev-a', offline.card, offline.meta, 'dev-old');
  assert.deepEqual(m.card.focus.map(f => f.text), ['gotta'], 'only the moved span');
  assert.equal(m.card.stopped, undefined, 'the previous life\'s stop stays out (the source card was not stopped)');
});

await test('搬到删过又重建的目标卡上：源卡的片段和停止不被目标 resetAt 吞掉（修前红）', async () => {
  const T12 = M.lineCardId('v1', 12);
  clock = 10_000; const f = await setup();
  await M.stopReview(M.lineCardId('v1', 10));
  clock = 20_000; await M.addLine({ videoId: 'v1', videoName: 'a.mp4', text: TEXT, start: 12, end: 15 }, 'saved');
  clock = 30_000; await M.deleteCards([T12]);
  clock = 40_000; await M.addLine({ videoId: 'v1', videoName: 'a.mp4', text: TEXT, start: 12, end: 15 }, 'saved');
  assert.equal(metaOf(T12).resetAt, 30_000);
  clock = 50_000; await remap('v1', [{ fromStart: 10, toStart: 12, toEnd: 15 }], [[12, 15, TEXT]]);
  const c = raw(T12);
  assert.deepEqual(c.focus?.map(x => x.id), [f.id], 'source span kept');
  assert.ok(c.focus[0].createdAt > 30_000);
  assert.ok(c.stopped > 30_000, 'source stop kept'); assert.equal(metaOf(T12).stopAt, c.stopped);
  const self = M.mergeCard(c, metaOf(T12), 'dev-a', c, metaOf(T12), 'dev-a');
  assert.equal(self.card.focus.length, 1); assert.ok(self.card.stopped > 0);
});

const R = (start, text = TEXT) => ({ videoId: 'v1', videoName: 'a.mp4', videoPath: '/a.mp4', text, start, end: start + 3 });
const sp = (a, b, from) => ({ at: [a, b], from, to: from + 0.3, kind: 'exact' });
// 12 秒卡的历史：150000 建（带片段 go）→ 200000 删 → 210000 重建（带片段 see，resetAt = 200000）。交回 12 秒卡上一世的旧离线副本。
const history12 = async () => {
  const T12 = M.lineCardId('v1', 12);
  clock = 150000; assert.equal((await M.addFocusLine(R(12), sp(8, 10, 12.8))).verdict, 'added');
  const offline = { card: raw(T12), meta: metaOf(T12) };
  clock = 200000; await M.deleteCards([T12]);
  clock = 210000; assert.equal((await M.addFocusLine(R(12), sp(12, 15, 13.2))).verdict, 'added');
  assert.equal(metaOf(T12).resetAt, 200000);
  return offline;
};

await test('B2① 重转录 10→12、12→12，12 秒卡删过重建：10 秒卡的 gotta 与停止不被 12 的 resetAt 吞掉（修前红）', async () => {
  const T12 = M.lineCardId('v1', 12);
  clock = 100000; await setup(); await M.stopReview(M.lineCardId('v1', 10));
  const offline = await history12();
  clock = 300000; await remap('v1', [{ fromStart: 10, toStart: 12, toEnd: 15 }, { fromStart: 12, toStart: 12, toEnd: 15 }], [[12, 15, TEXT]]);
  assert.deepEqual(raw(T12).focus.map(f => f.text).sort(), ['gotta', 'see']);
  assert.ok(raw(T12).stopped > 200000, 'stop kept');
  const m = M.mergeCard(raw(T12), metaOf(T12), 'dev-a', offline.card, offline.meta, 'dev-old');
  assert.deepEqual(m.card.focus.map(f => f.text).sort(), ['gotta', 'see'], 'old go stays out');
});

await test('B2② 重转录 10→12、12→14，12 秒卡删过重建：12 号保住 resetAt，合并 12 的旧离线副本旧片段 go 不复活（修前红）', async () => {
  const T12 = M.lineCardId('v1', 12);
  clock = 100000; await setup(); await M.stopReview(M.lineCardId('v1', 10));
  const offline = await history12();
  clock = 300000; await remap('v1', [{ fromStart: 10, toStart: 12, toEnd: 15 }, { fromStart: 12, toStart: 14, toEnd: 17 }], [[12, 15, TEXT], [14, 17, TEXT]]);
  assert.ok(metaOf(T12).resetAt >= 200000, `resetAt ${metaOf(T12).resetAt}`);
  assert.deepEqual(raw(T12).focus.map(f => f.text), ['gotta']); assert.ok(raw(T12).stopped > 0);
  assert.deepEqual(raw(M.lineCardId('v1', 14)).focus.map(f => f.text), ['see']);
  const m = M.mergeCard(raw(T12), metaOf(T12), 'dev-a', offline.card, offline.meta, 'dev-old');
  assert.deepEqual(m.card.focus.map(f => f.text), ['gotta'], 'old go stays out');
});

const snapOf = devId => {
  const cards = fake.data.get(DB)?.get('cards');
  return {
    v: 1, devId, platform: 'mac', ownDir: '/own', exportedAt: 400000, lastMergedAt: 400000,
    videos: [], cards: cards ? [...cards.values()] : [], cardMeta: fake.row(DB, 'meta', 'sync_cards')?.map ?? {},
    tombstones: { videos: {}, cards: { ...(fake.row(DB, 'meta', 'sync_tombstones')?.cards ?? {}) } },
    daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
  };
};
const mergeOpts = { localPlatform: 'mac', localOwnDir: '/own', now: 400000, initialized: true, lastSyncAt: 90000 };

await test('B1 改字幕回拨后换 id：源卡墓碑照 main 规则；另一端独立删建的源 id 新卡和复习记录保留（修前红）', async () => {
  const T10 = M.lineCardId('v1', 10);
  clock = 100000; await setup();
  clock = 300000; await M.stopReview(T10);
  clock = 130000; await remap('v1', [{ fromStart: 10, toStart: 12, toEnd: 15 }], [[12, 15, TEXT]]);
  assert.equal(tombOf(T10), 130000, 'tombstone = bumpTs(born, now)');
  const snapA = snapOf('dev-a');
  fresh(); // B：同一张 10 秒卡，140000 独立删、150000 重建并打一次 Good
  clock = 100000; await M.addLine(R(10), 'saved');
  clock = 140000; await M.deleteCards([T10]);
  clock = 150000; await M.addLine(R(10), 'saved');
  clock = 155000; await M.recordOutcome(await M.getCard(T10), 3);
  const snapB = snapOf('dev-b');
  for (const r of [M.mergeSnapshots(snapA, [snapB], mergeOpts).snapshot, M.mergeSnapshots(snapB, [snapA], mergeOpts).snapshot]) {
    const c = r.cards.find(x => x.id === T10);
    assert.ok(c, 'B\'s new card survives'); assert.equal(c.fsrs.reps, 1);
    assert.equal(r.cardMeta[T10].logs.length, 1, 'its review log kept');
  }
});

await test('B3 回拨后重转录 10→12、12→14：12 秒新卡 bornAt 晚于 12 的旧墓碑，与留着旧墓碑的设备合并不消失（修前红）', async () => {
  const T12 = M.lineCardId('v1', 12);
  clock = 100000; await setup(); await M.stopReview(M.lineCardId('v1', 10));
  clock = 110000; await M.addLine(R(12), 'saved');
  clock = 200000; await M.deleteCards([T12]);
  const oldTomb = { ...snapOf('dev-b'), cards: [], cardMeta: {} }; // 仍保留 12 秒卡墓碑 200000 的设备
  assert.equal(oldTomb.tombstones.cards[T12], 200000);
  clock = 300000; await M.addLine(R(12), 'saved');
  clock = 150000; await remap('v1', [{ fromStart: 10, toStart: 12, toEnd: 15 }, { fromStart: 12, toStart: 14, toEnd: 17 }], [[12, 15, TEXT], [14, 17, TEXT]]);
  assert.ok(metaOf(T12).bornAt > 200000, `bornAt ${metaOf(T12).bornAt}`);
  const r = M.mergeSnapshots(snapOf('dev-a'), [oldTomb], mergeOpts).snapshot;
  const c = r.cards.find(x => x.id === T12);
  assert.ok(c, 'the new 12 s card survives');
  assert.deepEqual(c.focus.map(f => f.text), ['gotta']); assert.ok(c.stopped > 0);
});

await test('换视频 id（播客 / 入门素材，syncRekey）：起止对齐到赢家，片段时间一起平移', () => {
  const card = { id: 'a|10.00', deck: 'line', videoId: 'a', start: 10, end: 13, text: TEXT, focus: [{ id: 'f', at: [2, 7], text: 'gotta', from: 10.3, to: 10.8, kind: 'exact', createdAt: 1, updatedAt: 1, updatedBy: 'd' }] };
  const idx = new Map([['b', [{ start: 11, end: 14, norm: TEXT.normalize('NFC').toLowerCase().replace(/[\s\p{P}]+/gu, ' ').trim() }]]]);
  const moved = M.alignCardToWinner(card, 'b', idx);
  assert.equal(moved.start, 11); assert.equal(moved.videoId, 'b');
  assert.ok(Math.abs(moved.focus[0].from - 11.3) < 1e-9 && Math.abs(moved.focus[0].to - 11.8) < 1e-9);
  const stay = M.alignCardToWinner(card, 'b', new Map());
  assert.equal(stay.focus[0].from, 10.3, 'no alignment found: start and times stay');
});

await test('重转录后重算时间：没有 words.json 不动；有就按新词时间重算（复核原文）', async () => {
  const f = await setup();
  await M.refreshFocusTimes('v1');
  assert.equal(raw(M.lineCardId('v1', 10)).focus[0].from, f.from, 'no words.json: nothing changes');
  globalThis.__words.set('v1', JSON.stringify([
    { w: 'I', from: 10000, to: 10200 }, { w: 'gotta', from: 10500, to: 11000 }, { w: 'go,', from: 11000, to: 11300 },
    { w: 'see', from: 11500, to: 11800 }, { w: 'you', from: 11800, to: 12000 }, { w: 'tomorrow.', from: 12000, to: 12800 },
  ]));
  M.invalidateWordsCache('v1');
  await M.refreshFocusTimes('v1');
  const g = raw(M.lineCardId('v1', 10)).focus[0];
  assert.equal(g.kind, 'exact');
  assert.ok(g.from > 10.3 && g.from < 10.8, `re-timed from words.json (from=${g.from})`);
  assert.equal(g.id, f.id);
});

await test('unitSelOf：字符起止 → 词单位下标', () => {
  assert.deepEqual(M.unitSelOf(TEXT, [2, 7]).sel, { from: 1, to: 1 });
  assert.deepEqual(M.unitSelOf(TEXT, [2, 10]).sel, { from: 1, to: 2 });
  assert.equal(M.unitSelOf(TEXT, [10, 11]), null, 'just a comma: no word');
});

Date.now = realNow;
if (failed) { console.error(`test-review-remap-focus: ${failed} failed`); process.exit(1); }
console.log('test-review-remap-focus: all passed');
