/**
 * 看剧标记重定位、同步搬迁与冲突保护（utils/watchMarks.ts、utils/watchMarksPure.ts、utils/watchMarksRelocate.ts）：
 * 改字幕重定位（pairs 优先、原文 ±10s 兜底、歧义 / 找不到标 lost、同句合并保好状态、写前自动重定位）、
 * 同步 move 合并与 same=false 重定位、syncWatchMarksBatch 串行收口、
 * lost 撞键退让 lost:<id> 不吞标记、坏条目同键挪到 bad:<id> 原样保留。
 * 从 test-watch-marks.mjs 按主题拆出，保证单文件 ≤ 500 行。
 * Run with: node test-watch-marks-relocate.mjs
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

const out = join(tmpdir(), `watch-marks-relocate-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/watchMarks.ts';",
      "export { srtHash } from './utils/syncClock.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'silent',
});
const A = await import(out);

const DB_REV = 'linguaclip_review';
const row = id => fake.row(DB_REV, 'meta', id);
const fresh = () => {
  fake = createTxIdb();
  globalThis.indexedDB = fake.indexedDB;
  A.resetWatchMarksForTest();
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

await test('reviseWatchMarks: pairs priority (typo edit), text ±10s fallback, ambiguous/missing → lost, collision merge keeps better state', async () => {
  const origLines = [
    { start: 1, end: 3, text: 'Typo line here.' },
    { start: 10, end: 12, text: 'Unique line.' },
    { start: 20, end: 22, text: 'Dup line.' },
    { start: 30, end: 32, text: 'Will vanish.' },
    { start: 40, end: 42, text: 'Merge A' },
    { start: 41, end: 43, text: 'Merge B' },
  ];
  const origSrt = makeSrt(origLines.map(l => [l.start, l.end, l.text]));
  const origHash = A.srtHash(origSrt);
  for (const l of origLines) {
    await A.toggleWatchMark('v1', { line: l, session: 1000, srt: origHash, lines: origLines, now: 1001 });
  }
  await A.updateWatchMarkStatus('v1', '40.00', { visitedAt: 1100, understood: 'text', understoodAt: 1200 }, 1200);
  await A.updateWatchMarkStatus('v1', '41.00', { visitedAt: 1050, understood: 'blind', understoodAt: 1300 }, 1300);

  const nextLines = [
    { start: 1.5, end: 3.5, text: 'Fixed typo line here.' },
    { start: 14, end: 16, text: 'Unique line.' },
    { start: 18, end: 19, text: 'Dup line.' },
    { start: 23, end: 24, text: 'Dup line.' },
    { start: 40.5, end: 43, text: 'Merged AB' },
  ];
  const nextSrt = makeSrt(nextLines.map(l => [l.start, l.end, l.text]));
  const pairs = [
    { fromStart: 1, toStart: 1.5, toEnd: 3.5, toText: 'Fixed typo line here.' },
    { fromStart: 40, toStart: 40.5, toEnd: 43, toText: 'Merged AB' },
    { fromStart: 41, toStart: 40.5, toEnd: 43, toText: 'Merged AB' },
  ];

  const changed = await A.reviseWatchMarks('v1', nextSrt, pairs, 5000);
  assert.equal(changed, true);
  const loaded = await A.loadWatchMarks('v1');
  const byId = Object.fromEntries(loaded.marks.map(m => [m.id, m]));

  assert.equal(byId['1.50'].text, 'Fixed typo line here.');
  assert.equal(byId['1.50'].lost, undefined);
  assert.equal(byId['14.00'].text, 'Unique line.');
  assert.equal(byId['14.00'].lost, undefined);
  assert.equal(byId['20.00'].lost, true, 'ambiguous match → lost');
  assert.equal(byId['20.00'].start, 20);
  assert.equal(byId['30.00'].lost, true, 'missing line → lost');
  assert.equal(byId['30.00'].text, 'Will vanish.');
  assert.equal(byId['40.50'].understood, 'blind', 'collision merge preserves better state');
  assert.equal(byId['40.50'].visitedAt, 1050);

  // Any write when srt differs first relocates the whole row in the same transaction
  const srt3Lines = [{ start: 15, end: 17, text: 'Unique line.' }, { start: 50, end: 52, text: 'Brand new.' }];
  const srt3 = makeSrt(srt3Lines.map(l => [l.start, l.end, l.text]));
  await A.toggleWatchMark('v1', { line: srt3Lines[1], session: 2000, srt: A.srtHash(srt3), lines: srt3Lines, now: 6000 });
  const afterWrite = await A.loadWatchMarks('v1');
  assert.ok(afterWrite.marks.some(m => m.id === '15.00' && m.text === 'Unique line.' && !m.lost));
  assert.ok(afterWrite.marks.some(m => m.id === '50.00' && m.text === 'Brand new.'));
});

await test('moveWatchMarks: merges into existing target row, relocates when same=false, and syncWatchMarksBatch runs serially', async () => {
  await A.toggleWatchMark('from1', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1001 });
  await A.updateWatchMarkStatus('from1', '1.00', { visitedAt: 1100, understood: 'blind', understoodAt: 1200 }, 1200);
  await A.toggleWatchMark('to1', { line: LINES[0], session: 1500, srt: H1, lines: LINES, now: 1501 });
  await A.toggleWatchMark('to1', { line: LINES[1], session: 1500, srt: H1, lines: LINES, now: 1502 });

  const shiftedSrt = makeSrt([[5, 7, LINES[0].text]]);
  await A.toggleWatchMark('from2', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1001 });
  await A.toggleWatchMark('gone1', { line: LINES[0], session: 1000, srt: H1, lines: LINES, now: 1001 });

  await A.syncWatchMarksBatch({
    gone: ['gone1'],
    moved: [
      { from: 'from1', to: 'to1', same: true },
      { from: 'from2', to: 'to2', same: false, subtitleText: shiftedSrt },
    ],
    revised: [],
  });

  assert.equal(row('watch_marks:gone1'), undefined);
  assert.equal(row('watch_marks:from1'), undefined);
  assert.equal(row('watch_marks:from2'), undefined);

  const to1 = (await A.loadWatchMarks('to1')).marks;
  assert.equal(to1.length, 2);
  assert.equal(to1.find(m => m.id === '1.00').understood, 'blind', 'merged target keeps better state');
  assert.equal(to1.find(m => m.id === '1.00').session, 1500, 'merged target keeps newer session');

  const to2 = (await A.loadWatchMarks('to2')).marks;
  assert.equal(to2.length, 1);
  assert.equal(to2[0].id, '5.00', 'same=false relocated to new start');
  assert.equal(to2[0].lost, undefined);
});

await test('reviseWatchMarks (text ±10s): deleted First → lost does not get swallowed when Second relocates to 10.00', async () => {
  const oldLines = [
    { start: 10, end: 12, text: 'First' },
    { start: 14, end: 16, text: 'Second' },
  ];
  const oldSrt = makeSrt(oldLines.map(l => [l.start, l.end, l.text]));
  const oldHash = A.srtHash(oldSrt);
  await A.toggleWatchMark('v1', { line: oldLines[0], session: 1000, srt: oldHash, lines: oldLines, now: 1001 });
  await A.updateWatchMarkStatus('v1', '10.00', { visitedAt: 1100, helped: true, understood: 'faded', understoodAt: 1200 }, 1200);
  await A.toggleWatchMark('v1', { line: oldLines[1], session: 1000, srt: oldHash, lines: oldLines, now: 1002 });

  const newSrt = makeSrt([[10, 12, 'Second']]);
  await A.reviseWatchMarks('v1', newSrt, undefined, 5000);

  const loaded = await A.loadWatchMarks('v1');
  assert.equal(loaded.marks.length, 2, 'both Second (active) and First (lost) must survive');
  const byId = Object.fromEntries(loaded.marks.map(m => [m.id, m]));
  assert.equal(byId['10.00'].text, 'Second');
  assert.equal(byId['10.00'].lost, undefined);
  assert.equal(byId['lost:10.00'].text, 'First');
  assert.equal(byId['lost:10.00'].start, 10);
  assert.equal(byId['lost:10.00'].end, 12);
  assert.equal(byId['lost:10.00'].lost, true);
  assert.equal(byId['lost:10.00'].visitedAt, 1100);
  assert.equal(byId['lost:10.00'].helped, true);
  assert.equal(byId['lost:10.00'].understood, 'faded');
  assert.equal(byId['lost:10.00'].understoodAt, 1200);
  assert.deepEqual(await A.readAllUnvisitedMarkCounts(), { v1: 1 });

  const lines3 = [{ start: 10, end: 12, text: 'Second' }, { start: 15, end: 17, text: 'Third' }];
  await A.toggleWatchMark('v1', { line: lines3[1], session: 2000, srt: A.srtHash(makeSrt(lines3.map(l => [l.start, l.end, l.text]))), lines: lines3, now: 6000 });
  await A.reviseWatchMarks('v1', makeSrt([[10, 12, 'Third']]), undefined, 7000);
  const loaded3 = await A.loadWatchMarks('v1');
  assert.equal(loaded3.marks.length, 3, 'First, Second (both lost), and Third (active) all survive');
  assert.ok(loaded3.marks.some(m => m.id === '10.00' && m.text === 'Third' && !m.lost));
  assert.ok(loaded3.marks.some(m => m.id === 'lost:10.00' && m.text === 'First' && m.lost));
  assert.ok(loaded3.marks.some(m => m.id === 'lost:10.00#2' && m.text === 'Second' && m.lost));
  assert.deepEqual(await A.readAllUnvisitedMarkCounts(), { v1: 2 }, 'unvisited count includes lost unvisited marks');
});

await test('reviseWatchMarks (pairs path): deleted First → lost survives when Second maps to 10.00 via pairs', async () => {
  const oldLines = [
    { start: 10, end: 12, text: 'First' },
    { start: 14, end: 16, text: 'Second' },
  ];
  const oldSrt = makeSrt(oldLines.map(l => [l.start, l.end, l.text]));
  const oldHash = A.srtHash(oldSrt);
  await A.toggleWatchMark('v1', { line: oldLines[0], session: 1000, srt: oldHash, lines: oldLines, now: 1001 });
  await A.updateWatchMarkStatus('v1', '10.00', { visitedAt: 1150, understood: 'text', understoodAt: 1250 }, 1250);
  await A.toggleWatchMark('v1', { line: oldLines[1], session: 1000, srt: oldHash, lines: oldLines, now: 1002 });

  const newSrt = makeSrt([[10, 12, 'Second edited']]);
  const pairs = [{ fromStart: 14, toStart: 10, toEnd: 12, toText: 'Second edited' }];
  await A.reviseWatchMarks('v1', newSrt, pairs, 5000);

  const loaded = await A.loadWatchMarks('v1');
  assert.equal(loaded.marks.length, 2);
  const byId = Object.fromEntries(loaded.marks.map(m => [m.id, m]));
  assert.equal(byId['10.00'].text, 'Second edited');
  assert.equal(byId['10.00'].lost, undefined);
  assert.equal(byId['lost:10.00'].text, 'First');
  assert.equal(byId['lost:10.00'].start, 10);
  assert.equal(byId['lost:10.00'].lost, true);
  assert.equal(byId['lost:10.00'].understood, 'text');
});

await test('moveWatchMarks: lost colliding with active in target row keeps both (both directions)', async () => {
  const lineFirst = { start: 10, end: 12, text: 'First' };
  const lineSecond = { start: 10, end: 12, text: 'Second' };
  const srtFirst = makeSrt([[10, 12, 'First']]);
  const srtSecond = makeSrt([[10, 12, 'Second']]);

  await A.toggleWatchMark('fromA', { line: lineFirst, session: 1000, srt: A.srtHash(srtFirst), lines: [lineFirst], now: 1001 });
  await A.updateWatchMarkStatus('fromA', '10.00', { visitedAt: 1050, understood: 'blind', understoodAt: 1100 }, 1100);
  await A.toggleWatchMark('toA', { line: lineSecond, session: 2000, srt: A.srtHash(srtSecond), lines: [lineSecond], now: 2001 });
  await A.moveWatchMarks('fromA', 'toA', false, srtSecond, 5000);

  const marksA = (await A.loadWatchMarks('toA')).marks;
  assert.equal(marksA.length, 2, 'active target and lost moved mark both kept');
  const byIdA = Object.fromEntries(marksA.map(m => [m.id, m]));
  assert.equal(byIdA['10.00'].text, 'Second');
  assert.equal(byIdA['10.00'].lost, undefined);
  assert.equal(byIdA['lost:10.00'].text, 'First');
  assert.equal(byIdA['lost:10.00'].lost, true);
  assert.equal(byIdA['lost:10.00'].understood, 'blind');

  fake.setRow(DB_REV, 'meta', {
    id: 'watch_marks:toB', v: 1, srt: A.srtHash(srtSecond),
    items: {
      '10.00': { id: '10.00', start: 10, end: 12, text: 'Old lost', session: 900, createdAt: 901, updatedAt: 902, lost: true, visitedAt: 950 },
    },
  });
  await A.toggleWatchMark('fromB', { line: lineSecond, session: 2000, srt: A.srtHash(srtSecond), lines: [lineSecond], now: 2001 });
  await A.moveWatchMarks('fromB', 'toB', true, undefined, 5000);

  const marksB = (await A.loadWatchMarks('toB')).marks;
  assert.equal(marksB.length, 2, 'active from-mark takes 10.00 and target lost moves to lost:10.00');
  const byIdB = Object.fromEntries(marksB.map(m => [m.id, m]));
  assert.equal(byIdB['10.00'].text, 'Second');
  assert.equal(byIdB['10.00'].lost, undefined);
  assert.equal(byIdB['lost:10.00'].text, 'Old lost');
  assert.equal(byIdB['lost:10.00'].lost, true);
  assert.equal(byIdB['lost:10.00'].visitedAt, 950);
});

await test('broken item on same key is preserved verbatim under bad:<id> across toggle (S), shift, replace, revise, and move', async () => {
  const line10 = { start: 10, end: 12, text: 'Ten' };
  const line14 = { start: 14, end: 16, text: 'Fourteen' };
  const lines = [line10, line14];
  const srt = makeSrt(lines.map(l => [l.start, l.end, l.text]));
  const hash = A.srtHash(srt);
  const bad1 = { id: '10.00', start: 10, text: 'missing end', extra: 'keep-me' };
  const bad2 = { id: '10.00', start: 10, text: 'second broken' };

  const pureToggle = A.applyToggleMark({ '10.00': bad1, 'bad:10.00': bad2 }, { line: line10, session: 1000, now: 1001 });
  assert.equal(pureToggle.action, 'added');
  assert.strictEqual(pureToggle.items['bad:10.00'], bad2, 'existing bad:10.00 untouched');
  assert.strictEqual(pureToggle.items['bad:10.00#2'], bad1, 'broken object moved by exact reference without mutation');

  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:vToggle', v: 1, srt: hash, items: { '10.00': bad1 } });
  const tRes = await A.toggleWatchMark('vToggle', { line: line10, session: 1000, srt: hash, lines, now: 1001 });
  assert.equal(tRes.action, 'added');
  assert.equal(tRes.marks.length, 1);
  assert.deepEqual(row('watch_marks:vToggle').items['bad:10.00'], bad1);
  assert.equal(row('watch_marks:vToggle').items['10.00'].text, 'Ten');
  assert.deepEqual(await A.readAllUnvisitedMarkCounts(), { vToggle: 1 }, 'broken entry not counted');

  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:vShift', v: 1, srt: hash, items: { '10.00': bad1 } });
  const added14 = await A.toggleWatchMark('vShift', { line: line14, session: 1000, srt: hash, lines, now: 1001 });
  const shRes = await A.shiftWatchMark('vShift', { fromUndo: added14.undo, toLine: line10, session: 1000, srt: hash, lines, now: 1002 });
  assert.equal(shRes.action, 'shifted');
  assert.deepEqual(shRes.marks.map(m => m.id), ['10.00']);
  assert.deepEqual(row('watch_marks:vShift').items['bad:10.00'], bad1);

  const pureAdd = A.applyAddMark({ '10.00': bad1 }, { line: line10, session: 1000, now: 1001 });
  assert.equal(pureAdd.action, 'added');
  assert.strictEqual(pureAdd.items['bad:10.00'], bad1);

  const pureReplace = A.applyReplaceMark(
    { '10.00': bad1, '14.00': { id: '14.00', start: 14, end: 16, text: 'Fourteen', session: 1000, createdAt: 1001, updatedAt: 1001 } },
    { fromId: '14.00', toLine: line10, now: 2000 },
  );
  assert.equal(pureReplace.action, 'replaced');
  assert.strictEqual(pureReplace.items['bad:10.00'], bad1, 'replaceWatchMark preserves broken item verbatim');

  fake.setRow(DB_REV, 'meta', {
    id: 'watch_marks:vRevise', v: 1, srt: hash,
    items: {
      '10.00': bad1,
      '14.00': { id: '14.00', start: 14, end: 16, text: 'Fourteen', session: 1000, createdAt: 1001, updatedAt: 1001 },
    },
  });
  const pureRel = A.relocateMarks({
    '10.00': bad1,
    '14.00': { id: '14.00', start: 14, end: 16, text: 'Fourteen', session: 1000, createdAt: 1001, updatedAt: 1001 },
  }, [{ start: 10, end: 12, text: 'Fourteen' }], undefined, 5000);
  assert.strictEqual(pureRel.items['bad:10.00'], bad1, 'relocateMarks keeps exact broken object reference');

  await A.reviseWatchMarks('vRevise', makeSrt([[10, 12, 'Fourteen']]), undefined, 5000);
  assert.equal((await A.loadWatchMarks('vRevise')).marks.length, 1);
  assert.equal(row('watch_marks:vRevise').items['10.00'].text, 'Fourteen');
  assert.deepEqual(row('watch_marks:vRevise').items['bad:10.00'], bad1);

  const pureMerge = A.mergeMarkItems(
    { '10.00': bad1 },
    { '10.00': { id: '10.00', start: 10, end: 12, text: 'Ten', session: 1000, createdAt: 1001, updatedAt: 1001 } },
    5000,
  );
  assert.strictEqual(pureMerge['bad:10.00'], bad1, 'mergeMarkItems keeps exact broken object reference');

  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:toBad', v: 1, srt: hash, items: { '10.00': bad1 } });
  await A.toggleWatchMark('fromGood', { line: line10, session: 1000, srt: hash, lines, now: 1001 });
  await A.moveWatchMarks('fromGood', 'toBad', true, undefined, 5000);
  assert.equal((await A.loadWatchMarks('toBad')).marks.length, 1);
  assert.equal(row('watch_marks:toBad').items['10.00'].text, 'Ten');
  assert.deepEqual(row('watch_marks:toBad').items['bad:10.00'], bad1);

  fake.setRow(DB_REV, 'meta', { id: 'watch_marks:fromBad', v: 1, srt: hash, items: { '10.00': bad1 } });
  await A.toggleWatchMark('toGood', { line: line10, session: 1000, srt: hash, lines, now: 1001 });
  await A.moveWatchMarks('fromBad', 'toGood', true, undefined, 5000);
  assert.equal((await A.loadWatchMarks('toGood')).marks.length, 1);
  assert.equal(row('watch_marks:toGood').items['10.00'].text, 'Ten');
  assert.deepEqual(row('watch_marks:toGood').items['bad:10.00'], bad1);
});

console.log(`test-watch-marks-relocate: ${n} passed`);
