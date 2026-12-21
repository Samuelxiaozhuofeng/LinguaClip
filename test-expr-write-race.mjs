/**
 * 「写一句」排期快照与跳过竞态（docs/expr-write.md「排期」）：
 * - 提前练在本轮开始（打开这道题）时判定并快照：到期前开始、到期后才收到批改 → 不升档；跨到期点改判 → 判定不变
 * - 「N 天后再练」预览与落库用同一套提前练规则（提前练与正常两种，预览天数 == 落库后的到期天数）
 * - 批改结果已返回但界面还没刷新时点「跳过」：单练不跳走（留在反馈上）；混排不写推后标记、排期只写一次
 * - 混排：结果已回、落库未完成时点「跳过」同样不生效；关窗口 / 刷新（pagehide）与退出同一判断（没出结果的推后）
 * - 混排完成页：批改中跳过（推后）的表达不算「练完」
 * 挂真 hook（React 替身）+ 内存 IndexedDB / localStorage，不碰真实数据。
 * Run with: node test-expr-write-race.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k), key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; } };
globalThis.window = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, dispatchEvent() {} };
globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };

let n = 0;
const failed = [];
async function test(name, fn) {
  try { await fn(); n++; console.log(`  ok ${name}`); } catch (e) { failed.push(name); console.error(`✗ ${name}\n`, e); }
}

const SHIM = `
  let states = [], refs = [], deps = [], cleanups = [], effects = [], s = 0, r = 0, e = 0;
  export function begin() { s = 0; r = 0; e = 0; }
  export function flush() { const p = effects; effects = []; p.forEach(({ i, fn }) => { if (cleanups[i]) cleanups[i](); cleanups[i] = fn() || null; }); }
  export function reset() { cleanups.forEach(c => c && c()); states = []; refs = []; deps = []; cleanups = []; effects = []; }
  export const useState = init => { const i = s++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
  export const useRef = init => { const i = r++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
  export const useEffect = (fn, d) => { const i = e++; const p = deps[i]; if (!p || !d || d.length !== p.length || d.some((x, k) => !Object.is(x, p[k]))) { deps[i] = d ? d.slice() : null; effects.push({ i, fn }); } };
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
  export const useMemo = (fn, d) => { const i = r++; if (!(i in refs) || !same(refs[i].d, d)) refs[i] = { current: fn(), d }; return refs[i].current; };
  export const useCallback = (fn, d) => useMemo(() => fn, d);
  export const useSyncExternalStore = (_s, g) => g();
  export default {};
`;
const STUBS = [
  [/(^|\/)aiConfig$/, 'export const aiRouter = () => (globalThis.__ai ? { model: "m" } : null);'],
  [/(^|\/)aiClient$/, 'export const chat = o => globalThis.__chat(o);'],
  [/utils\/i18n$/, 'export const getLang = () => "zh";'],
  [/utils\/storage$/, 'export const getUserLevel = () => "B1";'],
];
const out = join(tmpdir(), `expr-write-race-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './hooks/useExprWrite'; export * from './utils/speakDrill/exprStore'; export { forgetScenesForTest } from './utils/exprWrite/scene';
      export { previewWriteOutcome, judged, writeAttempt } from './utils/exprWrite/grade'; export * from './utils/speakDrill/exprSchedule';
      export { DAY_MS } from './utils/speakDrill/schedule'; export { deferCard, readDeferred } from './utils/reviewDefer';
      export { exprDeferKey, doneCountOf } from './utils/exprWrite/mixQueue'; export * from 'react';`,
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }));
      STUBS.forEach(([re], i) => b.onResolve({ filter: re }, () => ({ path: String(i), namespace: 'stub' })));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, a => ({ contents: a.path === 'react' ? SHIM : STUBS[+a.path][1], loader: 'ts' }));
    },
  }],
});
const H = await import(out);
const D = H.DAY_MS;
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await wait(2); };
const item = (o = {}) => ({ lang: 'es', base: 'sonar la alarma', text: 'sonó la alarma', meaning: '闹钟响', ...o });
const sceneJson = JSON.stringify({ situation: '你今早迟到了，同事问你怎么了。', partner: '¿Qué te pasó?', task: '告诉他你的闹钟响了。' });
const isGrade = o => /learner's answer/.test(o.messages[0].content);
const spoken = (roundId, exprId) => ({ ...H.writeAttempt(roundId, exprId), way: 'spoken', targetUse: 'used', evidence: 'user' });

async function fresh(exprs) {
  H.reset(); H.resetExprStoreForTest(); H.forgetScenesForTest(); ls.clear();
  globalThis.indexedDB = createTxIdb().indexedDB;
  const ids = [];
  for (const x of exprs) ids.push((await H.saveExpr(x, undefined, Date.now() - 4 * D)).id);
  await H.loadExpr();
  return ids;
}
// Practised once (on one's own, 3 days) so that it falls due `inMs` from now.
async function practisedDueIn(id, inMs) {
  await H.reportExprAttempt(id, { roundId: 'R0', attempt: spoken('R0', id) }, Date.now() + inMs - 3 * D);
  await H.loadExpr();
  return H.exprState().exprs[id].sched;
}
async function mountWrite(ids) {
  let w;
  const render = () => { H.begin(); w = H.useExprWrite(() => {}); H.flush(); return w; };
  render();
  w.start(ids.map(id => H.exprState().exprs[id])); render();
  return { render, get w() { return w; } };
}

// ---------- A. 提前练 judged when the round began ----------
await test('A: started 1 min before due, graded after due → no step up; flips across due keep the same verdict', async () => {
  globalThis.__ai = true;
  let release;
  globalThis.__chat = async o => {
    if (!isGrade(o)) return { content: sceneJson };
    await new Promise(r => { release = r; });
    return { content: '{"used":true,"ok":true,"points":[]}' };
  };
  const [id] = await fresh([item()]);
  const sched = await practisedDueIn(id, 120); // stands in for "1 minute before due"
  assert.equal(sched.stage, 1);
  const m = await mountWrite([id]);
  await until(() => !!m.render().item?.scene); let w = m.render();
  assert.ok(sched.dueAt > Date.now(), 'opened before it was due');
  w.setAnswer('Me sonó la alarma'); w = m.render(); w.submit(); m.render();
  await until(() => !!release);
  await until(() => Date.now() > sched.dueAt + 20);
  release();
  await until(() => H.exprState().logs[id]?.entries.length === 2);
  assert.deepEqual([H.exprState().exprs[id].sched.stage, H.exprState().exprs[id].sched.dueAt], [1, sched.dueAt], 'ahead of time: kept');
  w = m.render();
  assert.equal(w.item.phase, 'graded');
  w.flip(); w = m.render();
  await until(() => H.exprState().logs[id].entries.at(-1).use !== 'used');
  w.flip(); w = m.render();
  await until(() => H.exprState().logs[id].entries.at(-1).use === 'used');
  await wait(20);
  assert.deepEqual([H.exprState().exprs[id].sched.stage, H.exprState().exprs[id].sched.dueAt], [1, sched.dueAt], 're-rated after due: still ahead of time');
  assert.equal(H.exprState().logs[id].entries.length, 2, 'one line for the round');
});

await test('A: no snapshot (other callers) → judged at the time of the report, as before', () => {
  const T0 = 1_000_000_000_000;
  const e = { id: 'e1', key: 'k', lang: 'es', base: 'x', text: 'x', meaning: 'x', sources: [], addedAt: T0, sched: { stage: 1, dueAt: T0 + D } };
  const log = { entries: [{ r: 'R0', a: 'a0', l: 'a0', at: T0 - 2 * D, way: 'spoken', hint: 0, saw: false, trans: false, use: 'used', by: 'user', again: false, alone: true }] };
  const rep = (ahead, now) => H.applyReport(e, log, { roundId: 'R1', attempt: spoken('R1', 'e1'), ...(ahead === undefined ? {} : { ahead }) }, now);
  assert.equal(rep(undefined, T0).expr.sched.stage, 1, 'before due: ahead');
  assert.equal(rep(undefined, T0 + 2 * D).expr.sched.stage, 2, 'after due: steps up');
  assert.equal(rep(true, T0 + 2 * D).expr.sched.stage, 1, 'snapshot says ahead: kept');
  assert.equal(rep(false, T0).expr.sched.stage, 2, 'snapshot says due: steps up');
  assert.equal(H.aheadAt(log, 'R1', T0 + D, T0), true);
  assert.equal(H.aheadAt(log, 'R0', T0 + D, T0), false, 'this round\'s own line does not count as practised before');
  assert.equal(H.aheadAt(log, 'R1', T0 + D, T0 + D), false, 'due now: not ahead');
});

// ---------- B. the preview and the stored schedule agree ----------
await test('B: preview days == stored due days (ahead of time and normal; first answer and re-rate)', () => {
  const T0 = 1_000_000_000_000;
  const base = { stage: 1, dueAt: T0 + 2 * D };
  const e = { id: 'e1', key: 'k', lang: 'es', base: 'x', text: 'x', meaning: 'x', sources: [], addedAt: T0, sched: { ...base } };
  const log = { entries: [{ r: 'R0', a: 'a0', l: 'a0', at: T0 - D, way: 'typed', hint: 0, saw: false, trans: false, use: 'used', by: 'ai', again: false, alone: true }] };
  for (const [ahead, now] of [[true, T0], [false, T0 + 3 * D]]) {
    for (const used of [true, false]) {
      const a = H.judged(H.writeAttempt('R1', 'e1'), used, 'ai');
      const r = H.applyReport(e, log, { roundId: 'R1', attempt: a, write: true, ahead }, now);
      const stored = Math.max(1, Math.round((r.expr.sched.dueAt - now) / D));
      const pv = H.previewWriteOutcome(base, a, used, now, ahead);
      assert.equal(pv.days, stored, `ahead=${ahead} used=${used}: preview ${pv.days} vs stored ${stored}`);
      // the re-rate of the same round (from the round base, same verdict)
      const a2 = H.judged(a, !used, 'user');
      const r2 = H.applyReport(r.expr, r.log, { roundId: 'R1', attempt: a2, write: true, ahead }, now + 1000);
      const stored2 = Math.max(1, Math.round((r2.expr.sched.dueAt - now - 1000) / D));
      assert.equal(H.previewWriteOutcome(base, a2, !used, now + 1000, ahead).days, stored2, `re-rate ahead=${ahead}`);
    }
  }
  assert.equal(H.previewWriteOutcome(base, H.judged(H.writeAttempt('R1', 'e1'), true, 'ai'), true, T0, true).days, 2, 'ahead, written on one\'s own: unchanged (2 days left), not 7');
});

// ---------- C/F. a result that came back vs 跳过 ----------
function gradeGate() {
  let release;
  globalThis.__ai = true;
  globalThis.__chat = async o => {
    if (!isGrade(o)) return { content: sceneJson };
    await new Promise(r => { release = r; });
    return { content: '{"used":true,"ok":true,"points":[]}' };
  };
  return { go: () => release(), get asked() { return !!release; } };
}

await test('C: 写一句 alone — result back, screen not yet updated, 跳过 → stays on the feedback (no jump), one write', async () => {
  const g = gradeGate();
  const ids = await fresh([item(), item({ base: 'hacer cola', text: 'hacer cola', meaning: '排队' })]);
  const m = await mountWrite(ids);
  await until(() => !!m.render().item?.scene); let w = m.render();
  w.setAnswer('Me sonó la alarma'); w = m.render(); w.submit(); w = m.render();
  await until(() => g.asked);
  g.go();
  await until(() => !!H.exprState().logs[ids[0]]); // reported, but this closure still shows 'checking'
  assert.equal(w.item.phase, 'checking');
  w.skip();
  w = m.render();
  assert.equal(w.i, 0, 'not skipped away');
  assert.equal(w.cur.id, ids[0]);
  assert.equal(w.item.phase, 'graded', 'the feedback shows');
  await wait(20);
  assert.equal(H.exprState().logs[ids[0]].entries.length, 1, 'scheduled once');
});

async function mountItem() {
  let c;
  const render = () => { H.begin(); c = H.useExprItem({ onReportFail: () => {} }); H.flush(); return c; };
  render();
  return { render, get c() { return c; } };
}

await test('C/F: mixed review — result back then 跳过 → no 推后 mark, scheduled once; 跳过 while checking → 推后, nothing scheduled', async () => {
  const g = gradeGate();
  const [id] = await fresh([item()]);
  const m = await mountItem();
  m.c.open(H.exprState().exprs[id], 'RM'); m.render();
  await until(() => !!m.render().item?.scene); let c = m.render();
  c.setAnswer('Me sonó la alarma'); c = m.render(); c.submit(); c = m.render();
  await until(() => g.asked);
  g.go();
  await until(() => !!H.exprState().logs[id]);
  const defer = () => H.deferCard(H.exprDeferKey(id));
  assert.equal(H.skipItem(c, defer), false, 'the skip is refused');
  assert.equal(c.settled(), true, 'quit / unmount see it as done too');
  assert.equal(H.readDeferred()[H.exprDeferKey(id)], undefined, 'no 推后 mark');
  await wait(20);
  assert.equal(H.exprState().logs[id].entries.length, 1);
  assert.equal(m.render().item.phase, 'graded');

  // the other order: still checking → skipped (推后), the late result is dropped
  const g2 = gradeGate();
  const [id2] = await fresh([item({ base: 'hacer cola', text: 'hacer cola', meaning: '排队' })]);
  const m2 = await mountItem();
  m2.c.open(H.exprState().exprs[id2], 'RN'); m2.render();
  await until(() => !!m2.render().item?.scene); c = m2.render();
  c.setAnswer('Hice cola'); c = m2.render(); c.submit(); c = m2.render();
  await until(() => g2.asked);
  assert.equal(H.skipItem(c, () => H.deferCard(H.exprDeferKey(id2))), true);
  assert.equal(c.settled(), false);
  g2.go(); await wait(30);
  assert.ok(H.readDeferred()[H.exprDeferKey(id2)], '推后');
  assert.equal(H.exprState().logs[id2], undefined, 'nothing scheduled');
});

await test('C: mixed review — result back, store write still pending, 跳过 → refused, no 推后 mark, scheduled once', async () => {
  const g = gradeGate();
  const [id] = await fresh([item()]);
  const pending = [];
  let atWrite = null;
  let c;
  const render = () => { H.begin(); c = H.useExprItem({ onReportFail: () => {}, onWrite: p => {
    pending.push(p);
    // called as the write starts: nothing is stored yet; 跳过 from the screen still showing 'checking'
    atWrite = { stored: !!H.exprState().logs[id], skipped: H.skipItem(c, () => H.deferCard(H.exprDeferKey(id))), settled: c.settled() };
  } }); H.flush(); return c; };
  render();
  c.open(H.exprState().exprs[id], 'RW'); render();
  await until(() => !!render().item?.scene); render();
  c.setAnswer('Me sonó la alarma'); render(); c.submit(); render();
  await until(() => g.asked);
  g.go();
  await until(() => !!atWrite);
  assert.equal(atWrite.stored, false, 'the window: result back, write not done');
  assert.equal(atWrite.skipped, false, 'the skip is refused');
  assert.equal(atWrite.settled, true, 'quit / unmount / pagehide see it as done');
  await Promise.all(pending); await wait(20);
  assert.equal(H.readDeferred()[H.exprDeferKey(id)], undefined, 'no 推后 mark');
  assert.equal(H.exprState().logs[id].entries.length, 1, 'scheduled once');
  assert.equal(render().item.phase, 'graded');
});

await test('F: mixed review and 开口练 are wired to the same rules (skipItem / settled / doneCountOf / the round snapshot)', async () => {
  const { readFileSync } = await import('node:fs');
  const rs = readFileSync('components/ReviewSession.tsx', 'utf8');
  assert.match(rs, /if \(!skipItem\(exprCtrl, \(\) => \{ deferNow\(\); skipped\.current\.add\(curItem\.id\); \}\)\) return;/);
  assert.match(rs, /if \(!exprCtrl\.settled\(\)\) deferCard\(exprDeferKey\(curExpr\.id\)\)/);
  assert.match(rs, /committing\.current = \(\) => \{ if \(isExpr\) deferNow\(\); else if \(listenFace\) lc\.commit\(\); \};/, 'pagehide defers an ungraded expression like quit');
  assert.match(rs, /addEventListener\('pagehide', f\)/);
  assert.match(rs, /doneCount=\{doneCountOf\(queue, removed\.current, skipped\.current\)\}/);
  assert.match(readFileSync('hooks/useExprRound.tsx', 'utf8'), /ahead: ahead\.current\.get\(c\.exprId\)/);
});

// ---------- D. the round-over count ----------
await test('D: an expression skipped (推后) is not counted as done; removed ones neither', () => {
  const q = [{ kind: 'expr', id: 'expr:a' }, { kind: 'card', id: 'c1' }, { kind: 'card', id: 'c2' }];
  assert.equal(H.doneCountOf([{ kind: 'expr', id: 'expr:a' }], new Set(), new Set(['expr:a'])), 0, 'only one, skipped: 0 done');
  assert.equal(H.doneCountOf(q, new Set(['c2']), new Set(['expr:a'])), 1);
  assert.equal(H.doneCountOf(q, new Set(), new Set()), 3);
});

try { unlinkSync(out); } catch { /* gone */ }
if (failed.length) { console.error(`\n${failed.length} failed: ${failed.join(' | ')}`); process.exit(1); }
console.log(`\nexpr-write-race: ${n} passed`);
