/**
 * 看剧标记存储与偏好（utils/watchMarks.ts、utils/watchMarksPure.ts、utils/markReviewPref.ts）：
 * 单事务并发不丢写、撤销、同句合并、取消标记不碰复习卡、删视频清行（含坏行）、回听改标 replaceWatchMark、
 * 恢复锁拒写、骨架坏 / v>1 不覆写、单条坏原样保留、500 上限、前缀一次读未回听数、偏好默认判定各情形。
 * 重定位与冲突保护用例见 test-watch-marks-relocate.mjs。内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。
 * Run with: node test-watch-marks.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k),
  key: i => [...ls.keys()][i] ?? null,
  get length() { return ls.size; },
};
globalThis.IDBKeyRange = {
  bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }),
};

let fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const outPath = tag => join(tmpdir(), `watch-marks-${tag}-${process.pid}.mjs`);
const buildBundle = async tag => {
  const out = outPath(tag);
  await build({
    stdin: {
      contents: [
        "export * from './utils/watchMarks.ts';",
        "export * from './utils/markReviewPref.ts';",
        "export { srtHash } from './utils/syncClock.ts';",
        "export { savePracticeConfig } from './utils/storage.ts';",
      ].join('\n'),
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    outfile: out,
    logLevel: 'silent',
  });
  return out;
};

const outA = await buildBundle('a');
const outB = await buildBundle('b');
const A = await import(outA);
const B = await import(outB); // 第二个窗口：独立模块、独立连接、共享同一份内存库
let prefSeq = 0;
const freshPrefMod = () => import(`${outA}?pref=${++prefSeq}`);

const DB_REV = 'linguaclip_review';
const DB_VID = 'linguaclip_db';
const row = id => fake.row(DB_REV, 'meta', id);
const fresh = () => {
  fake = createTxIdb();
  globalThis.indexedDB = fake.indexedDB;
  A.resetWatchMarksForTest();
  B.resetWatchMarksForTest();
  A.resetMarkReviewPrefForTest();
  B.resetMarkReviewPrefForTest();
  ls.clear();
};

const makeSrt = entries => entries.map(([s, e, text], i) => {
  const fmt = sec => {
    const ms = Math.round((sec % 1) * 1000);
    const tot = Math.floor(sec);
    const hh = String(Math.floor(tot / 3600)).padStart(2, '0');
    const mm = String(Math.floor((tot % 3600) / 60)).padStart(2, '0');
    const ss = String(tot % 60).padStart(2, '0');
    return `${hh}:${mm}:${ss},${String(ms).padStart(3, '0')}`;
  };
  return `${i + 1}\n${fmt(s)} --> ${fmt(e)}\n${text}\n`;
}).join('\n');

const LINES = [
  { start: 1, end: 3, text: 'Mira, Cris, yo creo que sí.' },
  { start: 4, end: 6, text: '¿Te gustan los panes a ti?' },
  { start: 7, end: 9, text: 'La verdad es que me encantan.' },
];
const SRT1 = makeSrt(LINES.map(l => [l.start, l.end, l.text]));
const H1 = A.srtHash(SRT1);

let n = 0;
const test = async (name, fn) => { fresh(); await fn(); n++; console.log(`  ok ${name}`); };

await test('empty store reads as ok + empty without creating row', async () => {
  const s = await A.loadWatchMarks('v1');
  assert.equal(s.status, 'ok');
  assert.deepEqual(s.marks, []);
  assert.equal(row('watch_marks:v1'), undefined);
});

await test('single-transaction concurrency: two connections writing simultaneously lose nothing', async () => {
  const lines = Array.from({ length: 12 }, (_, i) => ({ start: i * 2 + 1, end: i * 2 + 2, text: `line ${i}` }));
  await Promise.all(lines.map((line, i) => (i % 2 ? A : B).toggleWatchMark('v1', { line, session: 1000, srt: H1, lines, now: 2000 + i })));
  const r = row('watch_marks:v1');
  assert.equal(r.v, 1);
  assert.equal(Object.keys(r.items).length, 12);
  assert.equal('at' in r, false, 'no at field on row');
  for (const m of Object.values(r.items)) assert.equal('at' in m, false, 'no at field on mark');
});

await test('same-line toggle: same session removes & leaves no empty row; previous session requeues & undo restores', async () => {
  const r1 = await A.toggleWatchMark('v1', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1001 });
  assert.equal(r1.action, 'added');
  assert.equal(r1.marks.length, 1);

  // 模拟之前会话回听并懂了
  await A.updateWatchMarkStatus('v1', r1.mark.id, { visitedAt: 1500, helped: true, understood: 'faded', understoodAt: 1600 }, 1600);
  const afterStatus = (await A.loadWatchMarks('v1')).marks[0];
  assert.equal(afterStatus.understood, 'faded');
  assert.equal(afterStatus.visitedAt, 1500);

  // 新会话再按 S → 不取消，重置为没回听并归入本次
  const r2 = await A.toggleWatchMark('v1', { line: LINES[0], session: 2000, srt: H1, lines: LINES, now: 2001 });
  assert.equal(r2.action, 'requeued');
  assert.equal(r2.mark.session, 2000);
  assert.equal(r2.mark.visitedAt, undefined);
  assert.equal(r2.mark.understood, undefined);
  assert.equal(r2.mark.helped, undefined);

  // 撤销 requeue → 恢复旧会话和懂了状态
  const u2 = await A.undoWatchMark('v1', r2.undo, { srt: H1, lines: LINES, now: 2010 });
  assert.equal(u2.applied, true);
  assert.equal(u2.marks[0].session, 1000);
  assert.equal(u2.marks[0].understood, 'faded');

  // 回到旧会话再按 S → 取消标记，空了删行
  const r3 = await A.toggleWatchMark('v1', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 2020 });
  assert.equal(r3.action, 'removed');
  assert.equal(row('watch_marks:v1'), undefined, 'empty row deleted');

  // 迟到状态回调不复活已删的标记
  const late = await B.updateWatchMarkStatus('v1', r1.mark.id, { visitedAt: 3000 }, 3000);
  assert.equal(late, null);
  assert.equal(row('watch_marks:v1'), undefined);

  // 撤销取消 → 恢复标记且 updatedAt 推进
  const u3 = await A.undoWatchMark('v1', r3.undo, { srt: H1, lines: LINES, now: 2030 });
  assert.equal(u3.applied, true);
  assert.equal(u3.marks.length, 1);
  assert.ok(u3.marks[0].updatedAt >= 2030);
});

await test('shiftWatchMark: switches to previous line, or withdraws mistaken mark if previous already marked', async () => {
  const r1 = await A.toggleWatchMark('v1', { line: LINES[2], session: 1000, srt: H1, lines: LINES, now: 1001 });
  const sh1 = await A.shiftWatchMark('v1', { fromUndo: r1.undo, toLine: LINES[1], session: 1000, srt: H1, lines: LINES, now: 1002 });
  assert.equal(sh1.action, 'shifted');
  assert.deepEqual(sh1.marks.map(m => m.id), ['4.00']);

  // 再标第 3 句后按 A（第 2 句本来就标过）→ 撤掉误标的第 3 句，第 2 句不动
  const r2 = await A.toggleWatchMark('v1', { line: LINES[2], session: 1000, srt: H1, lines: LINES, now: 1003 });
  const sh2 = await A.shiftWatchMark('v1', { fromUndo: r2.undo, toLine: LINES[1], session: 1000, srt: H1, lines: LINES, now: 1004 });
  assert.equal(sh2.action, 'already');
  assert.deepEqual(sh2.marks.map(m => m.id), ['4.00']);
});

await test('cancelling / removing a mark NEVER touches review cards', async () => {
  const card = { id: 'v1|1.00', deck: 'line', videoId: 'v1', text: LINES[0].text, start: 1, end: 3, reasons: ['saved'], saved: true, fsrs: { due: 1, stability: 1, state: 0 }, createdAt: 1 };
  fake.setRow(DB_REV, 'cards', card);
  const r = await A.toggleWatchMark('v1', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1001 });
  await A.removeWatchMark('v1', r.mark.id);
  assert.equal(row('watch_marks:v1'), undefined);
  assert.deepEqual(fake.row(DB_REV, 'cards', card.id), card, 'review card untouched');
});

await test('purgeWatchMarks deletes normal, broken, and newer rows alike', async () => {
  await A.toggleWatchMark('v1', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1001 });
  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:v2', v: 1, items: 'broken' });
  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:v3', v: 9, items: { x: 1 } });
  await A.purgeWatchMarks(['v1', 'v2', 'v3']);
  assert.equal(row('watch_marks:v1'), undefined);
  assert.equal(row('watch_marks:v2'), undefined);
  assert.equal(row('watch_marks:v3'), undefined);
});

await test('replaceWatchMark: moves mark to neighbor keeping session, refuses if target already marked, no-op if deleted', async () => {
  const r1 = await A.toggleWatchMark('v1', { line: LINES[1], session: 1000, srt: H1, lines: LINES, now: 1001 });
  await A.updateWatchMarkStatus('v1', r1.mark.id, { visitedAt: 1200, helped: true, understood: 'text', understoodAt: 1300 }, 1300);

  const mv = await A.replaceWatchMark('v1', { fromId: r1.mark.id, toLine: LINES[0], srt: H1, lines: LINES, now: 2000 });
  assert.equal(mv.action, 'replaced');
  assert.equal(mv.mark.id, '1.00');
  assert.equal(mv.mark.session, 1000, 'keeps original session');
  assert.equal(mv.mark.visitedAt, undefined, 'resets replay state');
  assert.equal(mv.mark.understood, undefined);
  assert.deepEqual(mv.marks.map(m => m.id), ['1.00']);

  // Target already marked → refuses without overwriting
  await A.toggleWatchMark('v1', { line: LINES[2], session: 1000, srt: H1, lines: LINES, now: 2100 });
  const dup = await A.replaceWatchMark('v1', { fromId: '1.00', toLine: LINES[2], srt: H1, lines: LINES, now: 2200 });
  assert.equal(dup.action, 'already');
  assert.deepEqual(dup.marks.map(m => m.id), ['1.00', '7.00']);

  // Late replace on deleted mark → returns null without resurrecting
  const missing = await A.replaceWatchMark('v1', { fromId: '99.00', toLine: LINES[1], srt: H1, lines: LINES, now: 2300 });
  assert.equal(missing, null);
});

await test('restore pending refuses every write and leaves store untouched', async () => {
  ls.set('linguaclip_restore_pending', '{"staged":"x","use":"staged"}');
  await assert.rejects(A.toggleWatchMark('v1', { line: LINES[0], session: 1000, srt: H1, lines: LINES }), e => e.code === 'restore');
  await assert.rejects(A.purgeWatchMarks(['v1']), e => e.code === 'restore');
  assert.equal(row('watch_marks:v1'), undefined);
});

await test('broken skeleton and v>1 are never treated as empty nor overwritten', async () => {
  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:vNew', v: 2, srt: 's', items: { future: true } });
  assert.equal((await A.loadWatchMarks('vNew')).status, 'newer');
  await assert.rejects(A.toggleWatchMark('vNew', { line: LINES[0], session: 1000, srt: H1, lines: LINES }), e => e.code === 'newer');
  assert.deepEqual(row('watch_marks:vNew'), { id: 'watch_marks:vNew', v: 2, srt: 's', items: { future: true } });

  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:vBad', v: 1, srt: 's', items: 'not-an-object' });
  assert.equal((await A.loadWatchMarks('vBad')).status, 'bad');
  await assert.rejects(A.toggleWatchMark('vBad', { line: LINES[0], session: 1000, srt: H1, lines: LINES }), e => e.code === 'bad');
  assert.equal(row('watch_marks:vBad').items, 'not-an-object');
});

await test('single broken item is hidden from UI / counts and preserved verbatim on write-back', async () => {
  const brokenEntry = { id: '99.00', weird: 'future-broken' }; // missing start/end/text
  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:v1', v: 1, srt: H1, items: { '99.00': brokenEntry } });
  const loaded1 = await A.loadWatchMarks('v1');
  assert.equal(loaded1.status, 'ok');
  assert.deepEqual(loaded1.marks, [], 'broken entry not shown');

  const added = await A.toggleWatchMark('v1', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1001 });
  assert.equal(added.marks.length, 1);
  assert.deepEqual(row('watch_marks:v1').items['99.00'], brokenEntry, 'broken entry preserved on write');

  // Remove the valid mark: broken entry still preserved, row stays
  await A.removeWatchMark('v1', added.mark.id);
  assert.deepEqual(row('watch_marks:v1').items['99.00'], brokenEntry, 'broken entry preserved after removing valid mark');
  assert.deepEqual((await A.loadWatchMarks('v1')).marks, []);
});

await test('cap of 500 marks per video refuses the 501st without dropping older marks', async () => {
  const items = {};
  for (let i = 0; i < 500; i++) {
    const id = (i + 1).toFixed(2);
    items[id] = { id, start: i + 1, end: i + 1.5, text: `line ${i}`, session: 1000, createdAt: 1000 + i, updatedAt: 1000 + i };
  }
  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:v1', v: 1, srt: H1, items });
  await assert.rejects(
    A.toggleWatchMark('v1', { line: { start: 600, end: 601, text: 'too many' }, session: 1000, srt: H1, lines: [{ start: 600, end: 601, text: 'too many' }] }),
    e => e.code === 'cap',
  );
  assert.equal(Object.keys(row('watch_marks:v1').items).length, 500);
});

await test('readAllUnvisitedMarkCounts reads all videos in one prefix scan and skips bad/newer rows', async () => {
  await A.toggleWatchMark('v1', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1001 });
  await A.toggleWatchMark('v1', { line: LINES[1], session: 1000, srt: H1, lines: LINES, now: 1002 });
  await A.updateWatchMarkStatus('v1', '1.00', { visitedAt: 1500 }, 1500);
  await A.toggleWatchMark('v2', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1003 });
  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:vBad', v: 1, items: 'oops' });
  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:vNew', v: 2, items: {} });
  fake.setRow(DB_REV, 'meta', { id: 'speaking_expr', v: 1, items: {} });

  const counts = await A.readAllUnvisitedMarkCounts();
  assert.deepEqual(counts, { v1: 1, v2: 1 });
});

await test('groupMarksBySession & truncateMarkText', async () => {
  const now = new Date(2026, 11, 15, 18, 0, 0).getTime();
  const curS = new Date(2026, 11, 15, 17, 30, 0).getTime();
  const earlierToday = new Date(2026, 11, 15, 9, 0, 0).getTime();
  const yesterday = new Date(2026, 11, 14, 20, 0, 0).getTime();
  const older = new Date(2026, 11, 12, 10, 0, 0).getTime();
  const mk = (id, start, session, extra = {}) => ({ id, start, end: start + 1, text: `t${id}`, session, createdAt: session, updatedAt: session, ...extra });
  const { groups, allUnvisited } = A.groupMarksBySession([
    mk('5.00', 5, older),
    mk('2.00', 2, curS),
    mk('1.00', 1, earlierToday, { visitedAt: earlierToday + 10 }),
    mk('3.00', 3, yesterday),
    mk('4.00', 4, curS),
  ], curS, now);
  assert.deepEqual(groups.map(g => g.kind), ['current', 'today', 'yesterday', 'date']);
  assert.deepEqual(groups[0].marks.map(m => m.id), ['2.00', '4.00']);
  assert.equal(groups[1].unvisitedCount, 0);
  assert.equal(groups[3].month, 12);
  assert.equal(groups[3].day, 12);
  assert.equal(allUnvisited.length, 4);
  assert.equal(A.truncateMarkText('a'.repeat(30), 24), `${'a'.repeat(24)}…`);
  assert.equal(A.truncateMarkText('short', 24), 'short');
});

// --- markReview preference default detection (docs/relisten.md「数据」) ---

await test('markReview pref: existing install (video or card older than since) locks 1 immediately and notifies', async () => {
  const M = await freshPrefMod();
  const T0 = 1_700_000_000_000;
  fake.setRow(DB_VID, 'videos', { id: 'old-vid', dateAdded: T0 - 10_000, subtitleText: '' });
  let notified = 0;
  const unsub = M.subscribeMarkReview(() => { notified++; });
  const on = await M.initMarkReviewDefault(T0);
  unsub();
  assert.equal(on, true);
  assert.equal(M.getMarkReview(), true);
  assert.equal(ls.get(M.MARK_REVIEW_SINCE_KEY), String(T0));
  assert.equal(ls.get(M.MARK_REVIEW_DEFAULT_KEY), '1');
  assert.ok(notified >= 1, 'notified settings subscribers');
});

await test('markReview pref: fresh install stays false unlocked until first mark locks 0', async () => {
  const M = await freshPrefMod();
  const T0 = 1_700_000_000_000;
  // Empty DB at startup
  const on0 = await M.initMarkReviewDefault(T0);
  assert.equal(on0, false);
  assert.equal(M.getMarkReview(), false);
  assert.equal(ls.get(M.MARK_REVIEW_DEFAULT_KEY), undefined, 'not locked yet before first mark');

  // New video imported AFTER since → still fresh install
  fake.setRow(DB_VID, 'videos', { id: 'new-vid', dateAdded: T0 + 5000, subtitleText: '' });
  assert.equal(await M.initMarkReviewDefault(T0 + 6000), false);
  assert.equal(ls.get(M.MARK_REVIEW_DEFAULT_KEY), undefined);

  // First mark → locks '0'
  const firstMarkOn = await M.resolveAndLockMarkReview(T0 + 7000);
  assert.equal(firstMarkOn, false);
  assert.equal(ls.get(M.MARK_REVIEW_DEFAULT_KEY), '0');

  // Even if an older video somehow shows up later, locked '0' does not flip
  fake.setRow(DB_VID, 'videos', { id: 'late-old', dateAdded: T0 - 5000, subtitleText: '' });
  assert.equal(await M.initMarkReviewDefault(T0 + 8000), false);
  assert.equal(M.getMarkReview(), false);
});

await test('markReview pref: fresh install receiving old data via backup/sync BEFORE first mark flips to legacy (1)', async () => {
  const M = await freshPrefMod();
  const T0 = 1_700_000_000_000;
  assert.equal(await M.initMarkReviewDefault(T0), false);
  assert.equal(ls.get(M.MARK_REVIEW_DEFAULT_KEY), undefined);

  // Sync brings in an old card before the user has ever marked a line
  fake.setRow(DB_REV, 'cards', { id: 'v1|1.00', deck: 'line', videoId: 'v1', createdAt: T0 - 60_000 });
  let notified = 0;
  const unsub = M.subscribeMarkReview(() => { notified++; });
  const afterSync = await M.refreshMarkReviewDefault(T0 + 1000);
  unsub();
  assert.equal(afterSync, true);
  assert.equal(M.getMarkReview(), true);
  assert.equal(ls.get(M.MARK_REVIEW_DEFAULT_KEY), '1');
  assert.ok(notified >= 1);
});

await test('markReview pref: unreadable DB falls back to legacy (true) and explicit config always wins', async () => {
  const M = await freshPrefMod();
  const T0 = 1_700_000_000_000;
  globalThis.indexedDB = {
    open() {
      const r = {};
      setTimeout(() => { r.error = new Error('boom'); r.onerror?.(); }, 0);
      return r;
    },
  };
  const on = await M.initMarkReviewDefault(T0);
  assert.equal(on, true);
  assert.equal(M.getMarkReview(), true);
  assert.equal(ls.get(M.MARK_REVIEW_DEFAULT_KEY), '1');

  // Explicit user toggle overrides default in both directions
  M.savePracticeConfig({ sectionLength: 4, markReview: false });
  assert.equal(M.getMarkReview(), false);
  M.savePracticeConfig({ sectionLength: 4, markReview: true });
  assert.equal(M.getMarkReview(), true);
});

console.log(`test-watch-marks: ${n} passed`);
