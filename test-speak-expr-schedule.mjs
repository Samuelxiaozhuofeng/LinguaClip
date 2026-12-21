/**
 * 「我的表达」排期纯函数（utils/speakDrill/exprSchedule.ts）：次日 / 3 / 7 / 21 封顶、独立开口的判定、
 * 同一轮重录 / 改评替换不重复升档、迟到的旧一轮不再动排期、「还想再练」只是次日、推荐顺序（新加入的先、到期的、
 * 不再推荐 / 移出的不出、每轮最多 3、点名的不限且按点名顺序）。
 * Run with: node test-speak-expr-schedule.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `speak-expr-schedule-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/speakDrill/exprSchedule.ts'; export { DAY_MS } from './utils/speakDrill/schedule.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const S = await import(out);
const D = S.DAY_MS;
const T0 = 1_000_000_000_000;

const expr = (o = {}) => ({ id: 'e1', key: 'k', lang: 'es', base: 'la verdad es que', text: 'la verdad es que', meaning: 'honestly', sources: [], addedAt: T0, sched: S.newSched(T0), ...o });
const att = (roundId, attemptId, o = {}) => ({ roundId, occurrenceId: 'o', attemptId, way: 'spoken', hintLevel: 0, sawTranslation: false, sawExample: false, sawTarget: false, targetUse: 'used', evidence: 'user', again: false, ...o });
const run = (e, log, roundId, attemptId, o, now) => S.applyReport(e, log, { roundId, attempt: att(roundId, attemptId, o) }, now);

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`  ok ${name}`); };

test('added, not practised: due tomorrow but fresh (picked first right away)', () => {
  const e = expr();
  assert.equal(e.sched.dueAt, T0 + D);
  assert.deepEqual(S.pickAuto([e], {}, T0).map(x => x.id), ['e1']);
});

test('on one\'s own: 3 → 7 → 21 days, capped at 21', () => {
  let e = expr(), log;
  const days = [];
  for (let i = 0; i < 5; i++) {
    const now = T0 + i * 30 * D;
    ({ expr: e, log } = run(e, log, `r${i}`, `a${i}`, {}, now));
    days.push((e.sched.dueAt - now) / D);
  }
  assert.deepEqual(days, [3, 7, 21, 21, 21]);
  assert.equal(log.alone, 5);
  assert.equal(log.firstAlone, T0);
});

test('not on one\'s own: typed / hint / saw the target / recogniser only / skipped / alternative never promote', () => {
  const cases = [
    [{ way: 'typed' }, 'none'], [{ hintLevel: 1 }, 'soon'], [{ sawTarget: true }, 'soon'], [{ sawExample: true }, 'soon'],
    [{ evidence: 'asr' }, 'none'], [{ way: 'skipped', targetUse: 'unknown', evidence: null }, 'none'],
    [{ targetUse: 'alternative' }, 'none'], [{ targetUse: 'unknown', evidence: null }, 'none'],
  ];
  for (const [o, want] of cases) {
    const base = expr({ sched: { stage: 2, dueAt: T0 + 5 * D } });
    const r = run(base, undefined, 'r1', 'a1', o, T0);
    assert.equal(r.log.entries[0].alone, false, JSON.stringify(o));
    assert.equal(r.expr.sched.stage, 2, `no promotion, no demotion: ${JSON.stringify(o)}`);
    assert.equal(r.expr.sched.dueAt, want === 'soon' ? T0 + D : T0 + 5 * D, JSON.stringify(o));
  }
});

test('"want to practise again" = tomorrow, never a demotion and never an addition', () => {
  const r = run(expr({ sched: { stage: 3, dueAt: T0 + 20 * D } }), undefined, 'r1', 'a1', { again: true, targetUse: 'unknown', evidence: null }, T0);
  assert.equal(r.expr.sched.stage, 3);
  assert.equal(r.expr.sched.dueAt, T0 + D);
});

test('the same round again (re-record / re-rate) replaces its result: no double promotion', () => {
  let e = expr(), log;
  ({ expr: e, log } = run(e, log, 'r1', 'a1', {}, T0));
  assert.equal(e.sched.stage, 1);
  ({ expr: e, log } = run(e, log, 'r1', 'a2', { sawExample: true }, T0 + 1000)); // a retry: never counts on its own, never revokes
  assert.equal(e.sched.stage, 1);
  assert.equal(log.entries.length, 1);
  assert.equal(log.alone, 1);
  assert.equal(S.applyReport(e, log, { roundId: 'r1', attempt: att('r1', 'a2', { sawExample: true }) }, T0 + 1000), null, 'the same report twice changes nothing');
  ({ expr: e, log } = run(e, log, 'r1', 'a1', { targetUse: 'alternative' }, T0 + 2000)); // the first attempt re-rated
  assert.equal(e.sched.stage, 0, 're-rated from the round\'s base, not stacked');
  assert.equal(log.alone ?? 0, 0);
  ({ expr: e, log } = run(e, log, 'r1', 'a1', {}, T0 + 3000));
  assert.equal(e.sched.stage, 1);
  assert.equal(log.alone, 1);
});

test('a late report from an older round only fixes its log line', () => {
  let e = expr(), log;
  ({ expr: e, log } = run(e, log, 'r1', 'a1', { way: 'typed' }, T0));
  ({ expr: e, log } = run(e, log, 'r2', 'b1', {}, T0 + D));
  const sched = e.sched;
  ({ expr: e, log } = run(e, log, 'r1', 'a1', {}, T0 + D + 5)); // r1 re-rated late
  assert.deepEqual(e.sched, sched);
  assert.equal(log.entries.find(x => x.r === 'r1').alone, true);
});

test('moved out: the log keeps the round, the schedule stays put', () => {
  const e = expr({ out: T0, sched: { stage: 1, dueAt: T0 + 3 * D } });
  const r = run(e, undefined, 'r1', 'a1', {}, T0);
  assert.deepEqual(r.expr.sched, e.sched);
  assert.equal(r.log.entries.length, 1);
});

test('automatic pick: fresh first, then most overdue; muted / moved out / not due left out; at most 3', () => {
  const mk = (id, o) => expr({ id, ...o });
  const all = [
    mk('due-late', { addedAt: T0 - 9 * D, sched: { stage: 1, dueAt: T0 - D } }),
    mk('due-early', { addedAt: T0 - 9 * D, sched: { stage: 1, dueAt: T0 - 5 * D } }),
    mk('fresh', { addedAt: T0 - 2 * D }),
    mk('not-due', { sched: { stage: 2, dueAt: T0 + D } }),
    mk('muted', { mute: T0, sched: { stage: 0, dueAt: 0 } }),
    mk('out', { out: T0, sched: { stage: 0, dueAt: 0 } }),
    mk('due-3', { sched: { stage: 0, dueAt: T0 - 2 * D } }),
  ];
  const logs = Object.fromEntries(all.filter(e => e.id !== 'fresh').map(e => [e.id, { entries: [{ r: 'x' }] }]));
  assert.deepEqual(S.pickAuto(all, logs, T0).map(e => e.id), ['fresh', 'due-early', 'due-3']);
  assert.deepEqual(S.roundOrder(all, logs, T0, ['not-due', 'muted', 'fresh', 'due-late', 'out']).map(e => e.id), ['not-due', 'muted', 'fresh', 'due-late', 'out'], 'named: all of them, in order');
  assert.deepEqual(S.pickAuto(all.filter(e => e.id === 'not-due'), logs, T0), [], 'nothing due: nothing owed');
});

test('a skip is not practice: a new one skipped stays new (still in the next round); several new: the latest added first', () => {
  const older = expr({ id: 'older', addedAt: T0 - 3 * D }), newer = expr({ id: 'newer', addedAt: T0 - D });
  const skipped = { entries: [{ r: 'r1', way: 'skipped' }] };
  assert.equal(S.isFresh(skipped), true, 'skipped only: still new');
  assert.equal(S.isFresh({ entries: [{ r: 'r1', way: 'typed' }] }), false, 'typed: practised');
  assert.deepEqual(S.pickAuto([older, newer], { older: skipped }, T0).map(e => e.id), ['newer', 'older']);
});

test('ahead of time (随便练练 / named, practised before, not yet due): never raised nor pushed later; getting it wrong still counts', () => {
  let e = expr(), log;
  ({ expr: e, log } = run(e, log, 'r0', 'a0', {}, T0)); // the first time (fresh): 3 days as before
  assert.equal(e.sched.stage, 1);
  const due = e.sched.dueAt;
  for (let i = 1; i <= 3; i++) { // the same day, a new round each minute, written on one's own each time
    const r = run(e, log, `r${i}`, `a${i}`, {}, T0 + i * 60_000);
    ({ expr: e, log } = r);
    assert.equal(e.sched.stage, 1, `round ${i}: no step up`);
    assert.equal(e.sched.dueAt, due, `round ${i}: due date not pushed`);
  }
  assert.equal(log.entries.length, 4, 'still logged');
  assert.equal(log.alone, 4, 'logged as on one\'s own');
  // early and wrong: back tomorrow (shorter) — that one does count
  const now = T0 + D / 2;
  ({ expr: e, log } = run(e, log, 'r9', 'a9', { again: true, targetUse: 'alternative' }, now));
  assert.equal(e.sched.dueAt, now + D);
  // a re-rate of that early round to right: back to the round base, not up
  ({ expr: e, log } = run(e, log, 'r9', 'a9', {}, now + 1000));
  assert.deepEqual([e.sched.stage, e.sched.dueAt], [1, due], 're-rated: from the round base, never up');
  // early, "soon" but the due date is nearer than tomorrow: not pushed later
  let e2 = expr({ sched: { stage: 2, dueAt: T0 + 3600_000 } });
  const r2 = run(e2, { entries: [{ r: 'old', way: 'typed' }] }, 'q1', 'b1', { hintLevel: 2 }, T0);
  assert.equal(r2.expr.sched.dueAt, T0 + 3600_000);
  // once due: steps up as before
  const r3 = run(e, log, 'r10', 'a10', {}, due + 1);
  assert.equal(r3.expr.sched.stage, 2);
  assert.equal(r3.expr.sched.dueAt, due + 1 + 7 * D);
});

console.log(`test-speak-expr-schedule: ${n} passed`);
