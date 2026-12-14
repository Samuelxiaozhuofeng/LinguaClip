/**
 * 「我的表达」存储（utils/speakDrill/exprStore.ts）：两个独立连接并发写不丢、删除与迟到写交错不复活、
 * 事务中途失败整体回滚、读坏 / 版本更新不覆写、读失败与空集合分开、上限、空集合删行、恢复期间拒写、
 * 删素材清来源与引用而表达保留，以及旧的开口练四行、卡片一概不动。内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。
 * Run with: node test-speak-expr-store.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k), key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; } };
let fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const bundle = async tag => {
  const out = join(tmpdir(), `speak-expr-store-${tag}-${process.pid}.mjs`);
  await build({
    stdin: { contents: "export * from './utils/speakDrill/exprStore.ts'; export * from './utils/speakDrill/exprModel.ts';", resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
  });
  return import(out);
};
const A = await bundle('a');
const B = await bundle('b'); // a second window: its own module, its own connection, the same data

const DB = 'linguaclip_review';
const row = id => fake.row(DB, 'meta', id);
const fresh = () => { fake = createTxIdb(); globalThis.indexedDB = fake.indexedDB; A.resetExprStoreForTest(); B.resetExprStoreForTest(); ls.clear(); };
const src = (videoId, line, extra = {}) => ({ videoId, srt: 'S1', line, at: 0, len: 9, start: line * 2, end: line * 2 + 1.5, text: `La verdad es que sí ${line}`, ...extra });
const inp = (base, meaning = 'honestly', source) => ({ lang: 'es', base, text: base, meaning, source });
const attempt = (roundId, attemptId, o = {}) => ({ roundId, occurrenceId: 'x', attemptId, way: 'spoken', hintLevel: 0, sawTranslation: false, sawExample: false, sawTarget: false, targetUse: 'used', evidence: 'user', again: false, ...o });

let n = 0;
const test = async (name, fn) => { fresh(); await fn(); n++; console.log(`  ok ${name}`); };

await test('empty store reads as ok + empty (no rows written)', async () => {
  const s = await A.loadExpr();
  assert.equal(s.status, 'ok');
  assert.deepEqual(s.exprs, {});
  assert.equal(row('speaking_expr'), undefined);
});

await test('add → row with internal version; same expression again only adds a source (same id)', async () => {
  const r1 = await A.saveExpr(inp('la verdad es que', 'honestly', src('v1', 3)));
  const r2 = await A.saveExpr(inp('La verdad es que', 'honestly', src('v2', 5)));
  assert.equal(r1.id, r2.id);
  const rw = row('speaking_expr');
  assert.equal(rw.v, 1);
  assert.equal(Object.keys(rw.items).length, 1);
  assert.equal(rw.items[r1.id].sources.length, 2);
  assert.match(r1.id, /^[0-9a-f-]{36}$/);
});

await test('two independent connections writing at once lose nothing', async () => {
  await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? A : B).saveExpr(inp(`expr ${i}`, 'm', src(`v${i}`, i)))));
  assert.equal(Object.keys(row('speaking_expr').items).length, 12);
  const id = Object.keys(row('speaking_expr').items)[0];
  await Promise.all([A.reportExprAttempt(id, { roundId: 'r-a', attempt: attempt('r-a', 'a1') }), B.reportExprAttempt(id, { roundId: 'r-b', attempt: attempt('r-b', 'b1') })]);
  assert.deepEqual(row('speaking_expr_log').items[id].entries.map(e => e.r).sort(), ['r-a', 'r-b']);
});

await test('delete then a late report / undo: nothing comes back', async () => {
  const { id, undo } = await A.saveExpr(inp('da igual', 'never mind', src('v1', 1)));
  await A.reportExprAttempt(id, { roundId: 'r1', attempt: attempt('r1', 'a1') });
  const late = B.reportExprAttempt(id, { roundId: 'r2', attempt: attempt('r2', 'a2') });
  await A.deleteExprForGood(id);
  await late; // ordered before the delete (same db queue) or after: either way no ghost afterwards
  assert.equal(await A.reportExprAttempt(id, { roundId: 'r3', attempt: attempt('r3', 'a3') }), null);
  assert.equal(await A.undoSaveExpr(undo), null);
  assert.equal(row('speaking_expr'), undefined, 'empty collection → no row');
  assert.equal(row('speaking_expr_log'), undefined);
});

await test('a failure halfway through a change rolls the whole change back', async () => {
  const { id } = await A.saveExpr(inp('a lo mejor', 'maybe', src('v1', 1)));
  const before = { e: row('speaking_expr'), l: row('speaking_expr_log') };
  fake.hooks.beforePut = (store, val) => { if (val.id === 'speaking_expr_log') throw new Error('disk full'); };
  await assert.rejects(A.saveExpr(inp('a lo mejor', 'maybe', src('v2', 2)), { roundId: 'r1', attempt: attempt('r1', 'a1') }), e => e.code === 'idb');
  fake.hooks.beforePut = null;
  assert.deepEqual(row('speaking_expr'), before.e, 'expression row untouched');
  assert.deepEqual(row('speaking_expr_log'), before.l);
  assert.equal(row('speaking_expr').items[id].sources.length, 1);
});

await test('a broken / newer row is never read as empty nor overwritten', async () => {
  fake.setRow(DB, 'meta', { id: 'speaking_expr', v: 2, items: { future: { anything: true } } });
  const s = await A.loadExpr();
  assert.ok(s.bad.includes('speaking_expr'));
  await assert.rejects(A.saveExpr(inp('vale', 'ok', src('v1', 1))), e => e.code === 'newer');
  assert.deepEqual(row('speaking_expr'), { id: 'speaking_expr', v: 2, items: { future: { anything: true } } });
  fake.setRow(DB, 'meta', { id: 'speaking_expr', v: 1, items: 'oops' });
  await assert.rejects(A.saveExpr(inp('vale', 'ok')), e => e.code === 'bad');
  assert.equal(row('speaking_expr').items, 'oops');
  fake.setRow(DB, 'meta', { id: 'speaking_expr_seen', v: 1, items: { v1: { srt: 1 } } });
  await assert.rejects(A.writeSeen([{ videoId: 'v1', id: { srt: 'S', media: 'M' }, kinds: ['sound'], span: [0, 1] }]), e => e.code === 'bad');
});

await test('a database that cannot be opened is an error, not an empty list', async () => {
  globalThis.indexedDB = { open() { const r = {}; setTimeout(() => { r.error = new Error('boom'); r.onerror?.(); }, 0); return r; } };
  A.resetExprStoreForTest();
  const s = await A.loadExpr();
  assert.equal(s.status, 'error');
});

await test('caps: 5 sources (undo brings the dropped one back), 10 log lines, 256 spans per kind', async () => {
  let last;
  for (let i = 0; i < 6; i++) last = await A.saveExpr(inp('por cierto', 'by the way', src(`v${i}`, i, { addedAt: 1000 + i })));
  const id = last.id;
  assert.deepEqual(row('speaking_expr').items[id].sources.map(s => s.videoId), ['v1', 'v2', 'v3', 'v4', 'v5']);
  await A.undoSaveExpr(last.undo);
  assert.deepEqual(row('speaking_expr').items[id].sources.map(s => s.videoId).sort(), ['v0', 'v1', 'v2', 'v3', 'v4']);
  for (let i = 0; i < 12; i++) await A.reportExprAttempt(id, { roundId: `r${i}`, attempt: attempt(`r${i}`, `a${i}`) });
  assert.equal(row('speaking_expr_log').items[id].entries.length, 10);
  assert.equal(row('speaking_expr_log').items[id].entries[0].r, 'r2');
  const adds = Array.from({ length: 300 }, (_, i) => ({ videoId: 'v1', id: { srt: 'S', media: 'M' }, kinds: ['sound'], span: [i * 10, i * 10 + 1] }));
  for (let i = 0; i < 300; i += 50) await A.writeSeen(adds.slice(i, i + 50), 1000 + i);
  const spans = row('speaking_expr_seen').items.v1.sound;
  assert.equal(spans.length, 256);
  assert.ok(!spans.some(s => s[0] < 400), 'the oldest went first');
});

await test('restore pending: every write refused, nothing written', async () => {
  ls.set('linguaclip_restore_pending', '{"staged":"x","use":"staged"}');
  await assert.rejects(A.saveExpr(inp('vale', 'ok', src('v1', 1))), e => e.code === 'restore');
  await assert.rejects(A.writeSeen([{ videoId: 'v1', id: { srt: 'S', media: 'M' }, kinds: ['text'], span: [0, 1] }]), e => e.code === 'restore');
  assert.equal(row('speaking_expr'), undefined);
});

await test('deleting a material clears its sources, exposure and log references; the expression stays; old rows and cards untouched', async () => {
  const old = {
    sched: { id: 'speaking_sched', entries: { 'v1|3.00': { box: 2, dueAt: 5, lastAt: 1 } } },
    ex: { id: 'speaking_excluded', keys: { 'v1|4.00': 1 } },
    ai: { id: 'speaking_ai', items: [{ id: 'q', lang: 'es', text: 't', zh: 'z', aiGroup: 'g', createdAt: 1 }] },
    notes: { id: 'speaking_notes', notes: { 'v1|3.00': [{ verdict: 'natural', note: 'n', phrase: '', phraseZh: '', at: 1 }] } },
  };
  Object.values(old).forEach(r => fake.setRow(DB, 'meta', r));
  const card = { id: 'v1|3.00', deck: 'line', videoId: 'v1', text: 't', start: 3, end: 4, saved: true, clip: { kind: 'video', file: 'c.mp4', from: 3 }, fsrs: { due: 1, stability: 1, state: 2 }, ankiAt: 9 };
  fake.setRow(DB, 'cards', card);
  const a = await A.saveExpr(inp('o sea', 'I mean', src('v1', 1)));
  const b = await A.saveExpr(inp('ya ves', 'you see', src('v1', 2)));
  await A.saveExpr(inp('ya ves', 'you see', src('v2', 2)));
  await A.reportExprAttempt(b.id, { roundId: 'r1', attempt: attempt('r1', 'a1'), topic: { videoId: 'v1', line: 0 } });
  await A.writeSeen([{ videoId: 'v1', id: { srt: 'S1', media: 'M' }, kinds: ['sound'], span: [0, 5] }, { videoId: 'v2', id: { srt: 'S1', media: 'M' }, kinds: ['sound'], span: [0, 5] }]);
  await A.purgeExprVideos(['v1']);
  const items = row('speaking_expr').items;
  assert.equal(items[a.id].sources.length, 0);
  assert.equal(items[a.id].lost, true, '原声不可用');
  assert.deepEqual(items[b.id].sources.map(s => s.videoId), ['v2']);
  assert.equal(items[b.id].lost, undefined);
  assert.equal(row('speaking_expr_log').items[b.id].entries[0].topic, undefined);
  assert.deepEqual(Object.keys(row('speaking_expr_seen').items), ['v2']);
  for (const r of Object.values(old)) assert.deepEqual(row(r.id), r);
  assert.deepEqual(fake.row(DB, 'cards', card.id), card);
});

await test('a re-keyed podcast moves its sources only when the subtitles are the same', async () => {
  const a = await A.saveExpr(inp('o sea', 'I mean', src('old', 1)));
  await A.moveExprVideo('old', 'new', true);
  assert.deepEqual(row('speaking_expr').items[a.id].sources.map(s => s.videoId), ['new']);
  const b = await A.saveExpr(inp('ya ves', 'you see', src('old2', 1)));
  await A.moveExprVideo('old2', 'new2', false);
  assert.deepEqual(row('speaking_expr').items[b.id].sources, []);
});

await test('revised subtitles: old exposure void, sources found again or disabled', async () => {
  const srt1 = '1\n00:00:01,000 --> 00:00:02,000\n¿Te gustan?\n\n2\n00:00:03,000 --> 00:00:04,000\nLa verdad es que sí.\n';
  const lines = [{ text: '¿Te gustan?', start: 1, end: 2 }, { text: 'La verdad es que sí.', start: 3, end: 4 }];
  const s = { videoId: 'v1', srt: 'OLD', line: 1, at: 0, len: 15, start: 3, end: 4, text: lines[1].text };
  const a = await A.saveExpr(inp('la verdad es que', 'honestly', s));
  await A.writeSeen([{ videoId: 'v1', id: { srt: 'OLD', media: 'M' }, kinds: ['sound'], span: [0, 5] }]);
  await A.reviseExprVideo('v1', srt1);
  const got = row('speaking_expr').items[a.id].sources[0];
  assert.equal(got.line, 1);
  assert.notEqual(got.srt, 'OLD');
  assert.equal(got.off, undefined);
  assert.equal(row('speaking_expr_seen'), undefined, 'the old version\'s exposure is gone');
});

await test('undo right after 「加入我的表达」(attempt saved with it): expression, source, schedule and log all gone', async () => {
  const r = await A.saveExpr(inp('da igual', 'never mind', src('v1', 1)), { roundId: 'R1', attempt: attempt('R1', 'a1') });
  assert.ok(row('speaking_expr_log').items[r.id].entries.length === 1);
  assert.equal(r.undo.seeded, 'R1');
  assert.equal(await A.undoSaveExpr(r.undo), true);
  assert.equal(row('speaking_expr'), undefined, 'no expression left (empty collection = no row)');
  assert.equal(row('speaking_expr_log'), undefined, 'no log left');
});

await test('undo after a card add then one round of practice: the source goes, the history stays', async () => {
  const r = await A.saveExpr(inp('o sea', 'I mean', src('v1', 2)));
  await A.reportExprAttempt(r.id, { roundId: 'R9', attempt: attempt('R9', 'b1') });
  await A.undoSaveExpr(r.undo);
  const e = row('speaking_expr').items[r.id];
  assert.ok(e, 'practised since: the expression stays');
  assert.equal(e.sources.length, 0, 'this add\'s source is taken back');
  assert.equal(row('speaking_expr_log').items[r.id].entries.length, 1);
});

await test('undo of a new add while another window added a second source meanwhile: only this add\'s source goes', async () => {
  const r1 = await A.saveExpr(inp('da igual', 'never mind', src('v1', 1)));
  await B.saveExpr(inp('da igual', 'never mind', src('v2', 4)));
  await A.undoSaveExpr(r1.undo);
  const e = row('speaking_expr')?.items[r1.id];
  assert.ok(e, 'the expression stays (another window gave it a source)');
  assert.deepEqual(e.sources.map(x => x.videoId), ['v2']);
});

await test('「加入我的表达」on one moved out, then undo: out again, schedule and history exactly as before', async () => {
  const r = await A.saveExpr(inp('o sea', 'I mean', src('v1', 2)));
  await A.reportExprAttempt(r.id, { roundId: 'R1', attempt: attempt('R1', 'a1') });
  await A.setExprFlag(r.id, 'out', true);
  const before = row('speaking_expr').items[r.id], beforeLog = row('speaking_expr_log').items[r.id];
  const again = await A.saveExpr(inp('o sea', 'I mean', src('v1', 2)), { roundId: 'R2', attempt: attempt('R2', 'a2') });
  assert.equal(again.id, r.id);
  assert.equal(row('speaking_expr_log').items[r.id].entries.length, 2, 'the attempt landed with the add');
  await A.undoSaveExpr(again.undo);
  const e = row('speaking_expr').items[r.id];
  assert.equal(e.out, before.out, 'moved out again');
  assert.deepEqual(e.sched, before.sched, 'schedule as before');
  assert.deepEqual(row('speaking_expr_log').items[r.id], beforeLog, 'history as before');
});

await test('revised subtitles of a material practised on but holding no source: its log line numbers are dropped', async () => {
  const srt2 = '1\n00:00:01,000 --> 00:00:02,000\n¿Te gustan?\n';
  const r = await A.saveExpr(inp('la verdad es que', 'honestly', src('vA', 1)));
  await A.reportExprAttempt(r.id, { roundId: 'R1', attempt: attempt('R1', 'a1'), topic: { videoId: 'vB', line: 0 } });
  assert.ok(row('speaking_expr_log').items[r.id].entries[0].topic, 'the topic was written');
  await A.reviseExprVideo('vB', srt2);
  assert.equal(row('speaking_expr_log').items[r.id].entries[0].topic, undefined, 'old line numbers of vB gone');
});

await test('harness check: a naive read-then-write in two transactions DOES lose a write here', async () => {
  const open = () => new Promise(r => { const q = fake.indexedDB.open(DB); q.onupgradeneeded = () => q.result.createObjectStore('meta'); q.onsuccess = () => r(q.result); });
  const naive = async (db, k) => {
    const t1 = db.transaction('meta', 'readonly'); const g = t1.objectStore('meta').get('speaking_expr');
    await new Promise(r => { t1.oncomplete = r; });
    const items = { ...(g.result?.items ?? {}), [k]: 1 };
    const t2 = db.transaction('meta', 'readwrite'); t2.objectStore('meta').put({ id: 'speaking_expr', v: 1, items });
    await new Promise(r => { t2.oncomplete = r; });
  };
  const [d1, d2] = await Promise.all([open(), open()]);
  await Promise.all([naive(d1, 'a'), naive(d2, 'b')]);
  assert.equal(Object.keys(row('speaking_expr').items).length, 1, 'the store\'s single-transaction writes are what keeps both');
});

await test('harness check: like a real browser, a put after an await inside a callback throws (the transaction is no longer active)', async () => {
  const db = await new Promise(r => { const q = fake.indexedDB.open(DB); q.onupgradeneeded = e => e.target.result.createObjectStore('meta'); q.onsuccess = e => r(e.target.result); });
  const tx = db.transaction('meta', 'readwrite');
  const st = tx.objectStore('meta');
  let late = null, inside = null;
  st.get('x').onsuccess = async () => {
    try { st.put({ id: 'y', v: 1 }); inside = 'ok'; } catch (e) { inside = e.name; }
    await Promise.resolve();
    try { st.put({ id: 'x', v: 1 }); late = 'ok'; } catch (e) { late = e.name; }
  };
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onabort = rej; });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(inside, 'ok', 'inside the callback\'s own synchronous run: fine');
  assert.equal(late, 'TransactionInactiveError');
  assert.equal(row('x'), undefined);
  assert.deepEqual(row('y'), { id: 'y', v: 1 });
  const t2 = db.transaction('meta', 'readwrite');
  await Promise.resolve();
  assert.throws(() => t2.objectStore('meta').put({ id: 'z', v: 1 }), /TransactionInactiveError/, 'after an await from creation: inactive too');
});

console.log(`test-speak-expr-store: ${n} passed`);
