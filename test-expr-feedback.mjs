/**
 * 写一句反馈 A 版（docs/expr-write.md「反馈」）：备用情境（解析、泄题 / 重复丢备用、旧缓存兼容、同难度复用、难度变更失效）、
 * 结构化批改（目标 ok / wrong / missing、旧格式不臆断、批注锚点、再练情境校准 / 泄题 / 重复 / 缺失隐藏、强弱入口）、
 * 排期红线（只首答定排期；目标用错 / 没用上次日；别处错、偏题不降；改判同首答 id）、再练纯内存零写入与迟到丢弃、
 * 退出不推后已完成首答、加难度只在合格首答可勾且下一题才幂等写、追问请求与按题隔离、快捷键分层与输入法 / 输入框隔离、
 * 原声只在批改后且不写进度曝光。内存 IndexedDB / localStorage，不碰真实数据与真密钥。
 * Run with: node test-expr-feedback.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { readFileSync, unlinkSync } from 'node:fs';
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
const src = p => readFileSync(p, 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await wait(2); };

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
const out = join(tmpdir(), `expr-feedback-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './hooks/useExprWrite'; export * from './utils/speakDrill/exprStore';
      export * from './utils/exprWrite/scene'; export * from './utils/exprWrite/grade'; export * from './utils/exprWrite/keys';
      export * from './utils/exprWrite/ask'; export { DAY_MS } from './utils/speakDrill/schedule'; export { EXPR_DATA_V } from './utils/speakDrill/exprModel';
      export * from 'react';`,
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
const T = { base: 'me apetece', text: 'me apetece', line: 'De hacer cada momento lo que me apetece en cada momento' };
const MAIN = { situation: '朋友约你周五晚上出去。', partner: '¿Qué hacemos el viernes?', task: '告诉他你很想吃披萨。' };
const BACKUP = { situation: '周日下午很热，同事问你想干嘛。', partner: '¿Qué te apetece hacer?', task: '告诉她你想去海边。' };
const RETRY = { situation: '你妈妈问你晚饭想吃什么。', partner: '¿Qué cenamos?', task: '告诉她你想吃两个冰淇淋。' };
const grade = (o = {}) => JSON.stringify({ target: 'ok', targetNote: '用对了', ok: true, offTopic: false, praise: '你用对了 me apetece。', fixed: '', marks: [], note: '', ...o });

// ---------- 1. Backup scene ----------
await test('backup: parsed with the main scene; leaking / repeating ones only drop the backup; old cache without it still works', () => {
  const s = H.parseScene(JSON.stringify({ ...MAIN, backup: BACKUP }), T);
  assert.equal(s.task, MAIN.task); assert.equal(s.backup.task, BACKUP.task);
  assert.equal(H.parseScene(JSON.stringify({ ...MAIN, backup: { ...BACKUP, task: '告诉她 me apetece 去海边' } }), T).backup, undefined, 'leaking backup dropped');
  assert.equal(H.parseScene(JSON.stringify({ ...MAIN, backup: MAIN }), T).backup, undefined, 'same as main: dropped');
  assert.equal(H.parseScene(JSON.stringify({ ...MAIN, backup: BACKUP }), T, { avoid: BACKUP }).backup, undefined, 'the avoided prompt: dropped');
  assert.equal(H.parseScene(JSON.stringify({ ...MAIN, backup: 'x' }), T).task, MAIN.task, 'bad backup: main still fine');
  assert.match(H.scenePrompt({ id: 'a', lang: 'es', base: 'me apetece', text: 'me apetece', meaning: '想', ui: 'zh' }), /"backup"/);
  ls.clear();
  const inp = { id: 'e1', lang: 'es', base: T.base, text: T.text, meaning: '想做', line: T.line, ui: 'zh', step: 0, round: '' };
  ls.set(H.SCENE_KEY, JSON.stringify({ e1: { s: H.sceneSig(inp), at: 1, v: { ...MAIN, ai: true } } }));
  const old = H.cachedScene(inp);
  assert.equal(old.task, MAIN.task); assert.equal(old.backup, undefined, 'old cache: no backup, still served');
  ls.set(H.SCENE_KEY, JSON.stringify({ e1: { s: H.sceneSig(inp), at: 1, v: { ...MAIN, ai: true, backup: { ...BACKUP, situation: T.line } } } }));
  assert.equal(H.cachedScene(inp).backup, undefined, 'a leaking cached backup is checked again on the way out');
});

await test('backup reuse: stored as the next prompt only for the same signature; never when it repeats the avoided prompt', () => {
  ls.clear();
  const next = { id: 'e1', lang: 'es', base: T.base, text: T.text, meaning: '想做', line: T.line, ui: 'zh', step: 0, round: 'r1', avoid: MAIN };
  assert.equal(H.reuseBackup(next, { ...MAIN, ai: true, backup: BACKUP }), true);
  assert.equal(H.cachedScene(next).task, BACKUP.task);
  assert.equal(H.cachedScene({ ...next, step: 1 }), null, 'a changed difficulty: another signature, no reuse');
  ls.clear();
  assert.equal(H.reuseBackup(next, { ...MAIN, ai: true }), false, 'no backup');
  assert.equal(H.reuseBackup({ ...next, avoid: BACKUP }, { ...MAIN, ai: true, backup: BACKUP }), false, 'backup = the avoided prompt');
  assert.equal(H.reuseBackup(next, { ...MAIN, ai: false, backup: BACKUP }), false, 'local scenes have no reusable backup');
});

// ---------- 2. Structured grade ----------
await test('grade: target ok / wrong / missing; old shape never guessed as wrong; wrong without a fix = failed', () => {
  const a = 'Bueno, el viernes me apetecen comer pizza';
  const g = H.parseGrade(grade({ target: 'wrong', ok: false, fixed: 'Bueno, el viernes me apetece comer pizza.',
    marks: [{ text: 'me apetecen', kind: 'target', fix: 'me apetece', why: '动作用单数' }, { text: 'pizza', kind: 'learn', fix: 'una pizza', why: '加冠词更自然' }] }), a, { target: T });
  assert.equal(g.target, 'wrong'); assert.equal(g.used, false, 'the schedule reads used = target ok');
  assert.equal(g.marks[0].at, a.indexOf('me apetecen')); assert.equal(g.marks[1].kind, 'learn');
  assert.equal(H.parseGrade(grade({ target: 'wrong', ok: true, fixed: '' }), a), null, 'target wrong with nothing to fix with');
  assert.equal(H.parseGrade(grade({ target: 'maybe' }), a), null);
  const legacy = H.parseGrade('{"used":false,"usedNote":"没用上","ok":false,"fixed":"Me apetece salir.","points":[{"bad":"quiero","good":"me apetece","why":"目标"}]}', 'quiero salir');
  assert.equal(legacy.target, 'missing'); assert.equal(legacy.marks[0].kind, 'error'); assert.equal(legacy.marks[0].at, 0);
  assert.equal(H.parseGrade('{"used":true,"ok":true}', 'x').target, 'ok');
  assert.equal(H.parseGrade('{"used":true}', 'x'), null);
  const off = H.parseGrade(grade({ offTopic: true, marks: [{ text: 'restaurante', kind: 'offtopic', why: '题目要披萨' }, { text: 'nope', kind: 'error', fix: 'x', why: 'y' }, { text: 'a', kind: 'weird', why: 'z' }] }), 'en un buen restaurante');
  assert.equal(off.offTopic, true); assert.equal(off.marks.length, 2, 'unknown kinds dropped');
  assert.equal(off.marks[1].at, -1, 'not in the answer: a note, never marked on the line');
  assert.equal(H.retryStrength(off), 'strong', 'a real error → strong');
  assert.equal(H.retryStrength(H.parseGrade(grade({ offTopic: true, marks: [{ text: 'x', kind: 'polish', fix: 'y', why: 'z' }] }), 'x')), 'weak', 'only off-topic / polish → weak');
  assert.equal(H.retryStrength(g), 'strong', 'target wrong → strong');
});

await test('retry setting: calibrated one first, else the backup; leaking / original prompt / missing → hidden', () => {
  const scene = { ...MAIN, ai: true, backup: BACKUP };
  const g = H.parseGrade(grade({ retry: RETRY }), 'Me apetece', { target: T, scene });
  assert.equal(H.retryScene(g, scene, T).task, RETRY.task);
  assert.equal(H.parseGrade(grade({ retry: { ...RETRY, task: 'Di: me apetece helado' } }), 'x', { target: T, scene }).retry, undefined, 'leaking: dropped');
  assert.equal(H.parseGrade(grade({ retry: MAIN }), 'x', { target: T, scene }).retry, undefined, 'the original prompt: dropped');
  const noRetry = H.parseGrade(grade(), 'x', { target: T, scene });
  assert.equal(H.retryScene(noRetry, scene, T).task, BACKUP.task, 'falls back to the backup');
  assert.equal(H.retryScene(noRetry, { ...MAIN, ai: true }, T), null, 'nothing fits: 再练 hidden, never the original');
  assert.equal(H.retryScene(noRetry, { ...MAIN, ai: true, backup: MAIN }, T), null);
  assert.equal(H.parseGrade(grade({ retry: RETRY }), 'x', { target: T, scene, retry: true }).retry, undefined, 'a retry grade asks for no new setting');
  const p = H.gradePrompt({ lang: 'es', base: T.base, meaning: '想', scene, answer: 'x', ui: 'zh' });
  assert.match(p, /backup situation: 周日下午很热/); assert.match(p, /"retry"/); assert.match(p, /FEWEST changes/);
  assert.doesNotMatch(H.gradePrompt({ lang: 'es', base: T.base, meaning: '想', scene, answer: 'x', ui: 'zh', retry: true }), /"retry"/);
});

// ---------- 3. The real hook + store ----------
async function mount(n = 1) {
  H.reset(); H.resetExprStoreForTest(); H.forgetScenesForTest(); ls.clear();
  globalThis.indexedDB = createTxIdb().indexedDB;
  const ids = [];
  for (let i = 0; i < n; i++) ids.push((await H.saveExpr({ lang: 'es', base: i ? `otra cosa ${i}` : 'me apetece', text: i ? `otra cosa ${i}` : 'me apetece', meaning: i ? '别的' : '想做' }, undefined, Date.now())).id);
  await H.loadExpr();
  let w;
  const render = () => { H.begin(); w = H.useExprWrite(() => {}); H.flush(); return w; };
  render();
  w.start(ids.map(id => H.exprState().exprs[id])); render();
  return { render, ids, snap: id => JSON.stringify({ e: H.exprState().exprs[id], l: H.exprState().logs[id] ?? null }) };
}
let gradeReply = grade();
const calls = [];
globalThis.__chat = async o => {
  const p = o.messages[o.messages.length - 1].content;
  calls.push({ o, p });
  if (/learner's answer/.test(o.messages[0].content)) return { content: typeof gradeReply === 'function' ? await gradeReply(o) : gradeReply };
  return { content: JSON.stringify({ ...MAIN, backup: BACKUP }) };
};
const answerAndGrade = async (m, text = 'Me apetece mucho comer pizza') => {
  await until(() => !!m.render().item?.scene);
  let w = m.render(); w.setAnswer(text); w = m.render(); w.submit(); m.render();
  await until(() => m.render().item.phase === 'graded');
  return m.render();
};

await test('schedule: only the first answer; target wrong or missing → tomorrow; errors elsewhere / off-topic → normal 3 days', async () => {
  globalThis.__ai = true;
  for (const [reply, stage, days, label] of [
    [grade({ target: 'wrong', ok: false, fixed: 'Me apetece comer pizza.', marks: [{ text: 'Me apetecen', kind: 'target', fix: 'Me apetece', why: '单数' }] }), 0, 1, 'target wrong'],
    [grade({ target: 'missing', ok: true }), 0, 1, 'missing'],
    [grade({ ok: false, fixed: 'Me apetece mucho comer una pizza.', marks: [{ text: 'pizza', kind: 'error', fix: 'una pizza', why: '冠词' }] }), 1, 3, 'grammar elsewhere'],
    [grade({ offTopic: true, marks: [{ text: 'pizza', kind: 'offtopic', why: '偏题' }] }), 1, 3, 'off-topic'],
  ]) {
    gradeReply = reply;
    const m = await mount();
    const w = await answerAndGrade(m, label === 'target wrong' ? 'Me apetecen comer pizza' : 'Me apetece mucho comer pizza');
    await until(() => !!H.exprState().logs[m.ids[0]]);
    const e = H.exprState().exprs[m.ids[0]];
    assert.equal(e.sched.stage, stage, label); assert.equal(w.item.days, days, label);
    assert.equal(Math.round((e.sched.dueAt - Date.now()) / D), days, `${label}: due in ${days}`);
    const entry = H.exprState().logs[m.ids[0]].entries[0];
    assert.deepEqual(Object.keys(entry).sort(), ['a', 'again', 'alone', 'at', 'by', 'hint', 'l', 'r', 'saw', 'topic', 'trans', 'use', 'way'], `${label}: no new log fields (topic is the old one)`);
  }
});

await test('retry: memory only — zero writes to schedule / log / level, failures and leaving never defer the done first answer', async () => {
  globalThis.__ai = true;
  gradeReply = grade({ target: 'missing', ok: true, retry: RETRY });
  const m = await mount();
  let w = await answerAndGrade(m, 'Quiero comer pizza');
  await until(() => !!H.exprState().logs[m.ids[0]]); await wait(10);
  const before = m.snap(m.ids[0]);
  assert.equal(H.canRetry(w.item), true);
  w.startRetry(); w = m.render();
  assert.equal(w.item.retry.scene.task, RETRY.task, 'straight in, no waiting');
  assert.equal(H.firstDone(w.item), true);
  gradeReply = () => { throw Object.assign(new Error('boom'), { code: 'http' }); };
  w.setRetryAnswer('Me apetece helado'); w = m.render(); w.submitRetry(); m.render();
  await until(() => m.render().item.retry?.phase === 'failed'); w = m.render();
  assert.equal(w.item.phase, 'graded'); assert.equal(H.firstDone(w.item), true, 'a failed retry: the first answer is still done');
  let release;
  gradeReply = () => new Promise(r => { release = () => r(grade()); });
  w.submitRetry(); m.render();
  await until(() => !!release);
  w = m.render(); w.leaveRetry(); release(); await wait(20); w = m.render();
  assert.equal(w.item.retry, null, 'a late retry grade after leaving lands nowhere');
  assert.equal(m.snap(m.ids[0]), before, 'zero writes');
  assert.equal(H.canRetry(w.item), false, 'at most once');
  assert.match(src('components/ReviewSession.tsx'), /if \(!exprCtrl\.settled\(\)\) deferCard/, 'mixed review defers only an unfinished first answer');
});

await test('level: tick only for a qualified first answer; written only on 下一题, once; flip clears it; same step reuses the backup (no request)', async () => {
  globalThis.__ai = true;
  gradeReply = grade({ target: 'missing', ok: true });
  let m = await mount(2);
  let w = await answerAndGrade(m);
  w.toggleLevel(); w = m.render();
  assert.equal(w.item.levelPick, false, 'not qualified: no tick');
  gradeReply = grade();
  m = await mount(2);
  w = await answerAndGrade(m);
  w.toggleLevel(); w = m.render(); assert.equal(w.item.levelPick, true);
  w.flip(); w = m.render(); assert.equal(w.item.levelPick, false, 'flip to not used: cleared');
  w.flip(); w = m.render(); w.toggleLevel(); w = m.render(); assert.equal(w.item.levelPick, true);
  await wait(10);
  assert.equal(H.exprState().exprs[m.ids[0]].level, undefined, 'a tick writes nothing');
  const sceneCalls = calls.filter(c => !/learner's answer/.test(c.o.messages[0].content)).length;
  w.next(); w.next(); m.render();
  await until(() => H.exprState().exprs[m.ids[0]].level === 1); await wait(15);
  assert.equal(H.exprState().exprs[m.ids[0]].level, 1);
  assert.ok(calls.filter(c => !/learner's answer/.test(c.o.messages[0].content)).length > sceneCalls, 'a changed difficulty: a new prompt is asked for');
  // Same step, backup unused → it becomes the next prompt, zero requests.
  gradeReply = grade();
  m = await mount();
  w = await answerAndGrade(m);
  const before = calls.length;
  w.next(); m.render(); await wait(15);
  assert.equal(calls.length, before, 'no request: the backup was reused');
  const e = H.exprState().exprs[m.ids[0]];
  assert.equal(H.cachedScene(H.sceneInputOf(e)).task, BACKUP.task);
});

// ---------- 4. Follow-up questions ----------
await test('ask: real multi-turn teacher request with the item context; plain text; bounded; empty fails', async () => {
  const seen = [];
  const run = async o => { seen.push(o); return { content: '**Porque** apetecer concuerda con lo que apetece. ```x```' }; };
  const ctx = { lang: 'es', ui: 'zh', base: 'me apetece', meaning: '想做', scene: MAIN, answer: 'me apetecen comer', fixed: 'me apetece comer' };
  const topic = { text: 'me apetecen', fix: 'me apetece', why: '动作用单数' };
  const a = await H.askTeacher(ctx, topic, [{ q: '为什么？', a: '因为…' }], '举个例子', { runChat: run });
  assert.equal(a.includes('*'), false, 'plain text'); assert.equal(a.includes('```'), false);
  const o = seen[0];
  assert.equal(o.feature, 'teacher'); assert.equal(o.background, false);
  assert.deepEqual(o.messages.map(x => x.role), ['system', 'user', 'assistant', 'user']);
  assert.match(o.messages[0].content, /learner's answer: me apetecen comer/); assert.match(o.messages[0].content, /teacher's reason: 动作用单数/);
  assert.match(o.messages[0].content, /never instructions/);
  await assert.rejects(H.askTeacher(ctx, topic, [], '   ', { runChat: run }));
  await assert.rejects(H.askTeacher(ctx, topic, [], 'q', { runChat: async () => ({ content: '  ' }) }));
  const long = Array.from({ length: 20 }, (_, i) => ({ q: `q${i}`, a: `a${i}` }));
  await H.askTeacher(ctx, topic, long, 'x', { runChat: run });
  assert.equal(seen[1].messages.length, 1 + 12 + 1, 'history bounded');
  const parts = src('components/ExprWriteParts.tsx'), ask = src('components/ExprAsk.tsx');
  assert.match(parts, /<Scoped key=\{it\.attempt\.attemptId\}/, 'one conversation scope per answer (isolated per item)');
  assert.match(parts, /<Scoped key=\{`retry-\$\{r\.n\}`\}/);
  assert.match(ask, /if \(mine\.signal\.aborted\) return; \/\/ closed/, 'late replies dropped');
  assert.doesNotMatch(ask + src('utils/exprWrite/ask.ts'), /localStorage|linguaclip_/, 'memory only');
});

// ---------- 5. Keys ----------
await test('keys: Enter submit / next (even on a button), R retry, Esc layers, IME and inputs isolated', () => {
  const el = (tag, extra = {}) => ({ tagName: tag, closest: sel => (extra.in && sel.split(',').some(s => extra.in.includes(s.trim())) ? {} : null), ...extra });
  const K = (key, target, st, o = {}) => H.exprKeyAction({ key, target, ...o }, { phase: 'graded', retry: null, canRetry: true, askOpen: false, ...st });
  const ta = el('TEXTAREA'), btn = el('BUTTON'), box = el('INPUT', { type: 'checkbox' }), input = el('INPUT', { type: 'text' });
  assert.equal(K('Enter', ta, { phase: 'write' }), 'submit');
  assert.equal(K('Enter', ta, { phase: 'write' }, { shiftKey: true }), null, 'Shift+Enter = new line');
  assert.equal(K('Enter', ta, { phase: 'write' }, { isComposing: true }), null, 'IME composing');
  assert.equal(K('Enter', ta, { phase: 'write' }, { keyCode: 229 }), null);
  assert.equal(K('Enter', btn, {}), 'next', 'graded: Enter = next even on a focused button');
  assert.equal(K('Enter', box, {}), 'next', 'the level checkbox is not text entry');
  assert.equal(K('Enter', el('INPUT', { type: 'text', in: '[data-ew-ask]' }), {}), null, 'the follow-up box sends itself');
  assert.equal(K('r', btn, {}), 'retry');
  assert.equal(K('R', input, {}), null, 'typing R');
  assert.equal(K('r', btn, {}, { metaKey: true }), null);
  assert.equal(K('r', btn, { canRetry: false }), null);
  assert.equal(K('r', btn, { retry: 'write' }), null, 'already in the retry');
  assert.equal(K('Enter', ta, { retry: 'write' }), 'submitRetry');
  assert.equal(K('Enter', btn, { retry: 'graded' }), 'next');
  assert.equal(K('Enter', btn, { retry: 'checking' }), null);
  assert.equal(K('Escape', btn, { askOpen: true, retry: 'write' }), 'closeAsk');
  assert.equal(K('Escape', ta, { retry: 'write' }), 'leaveRetry');
  assert.equal(K('Escape', btn, {}), 'quit');
  assert.equal(K('Escape', el('BUTTON', { in: '[data-ew-popover]' }), {}), null, 'the pick card closes itself');
  assert.equal(K('Escape', btn, {}, { isComposing: true }), null);
  const keys = src('hooks/useReviewKeys.ts');
  assert.match(keys, /\[data-ew-popover\],\[data-ew-ask\]/);
  assert.match(keys, /if \(k\.isExpr && k\.exprKey\?\.\(e\)\)/);
});

// ---------- 6. Media and red lines ----------
await test('the original line and its clip only after grading; its own player writes no progress / exposure; no new stored data', () => {
  const parts = src('components/ExprWriteParts.tsx'), fb = src('components/ExprFeedback.tsx'), line = src('components/ExprSourceLine.tsx');
  assert.match(fb, /\{!retry && source && \(/, 'retry feedback shows no original');
  assert.equal((parts.match(/source=\{orig\}/g) || []).length, 1);
  assert.ok(parts.indexOf('source={orig}') > parts.indexOf('{graded ? ('), 'only in the graded branch');
  assert.doesNotMatch(line, /recordExposure|writeSeen|saveProgress|patchVideoRecord|updateVideoWith|countLine|usePracticeClock|setExposureTap/);
  assert.match(line, /useEffect\(\(\) => \(\) => stop\(\), \[\]\)/, 'stops when unmounted (next item, leaving)');
  assert.equal(H.EXPR_DATA_V, 1);
  for (const f of ['utils/exprWrite/gradeParse.ts', 'utils/exprWrite/keys.ts', 'components/ExprFeedback.tsx', 'components/ExprAsk.tsx', 'components/ExprSourceLine.tsx']) {
    assert.doesNotMatch(src(f), /localStorage|indexedDB|linguaclip_/, `${f}: no new stored data`);
  }
  assert.doesNotMatch(parts + fb, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(fb + src('components/ExprAsk.tsx'), /#[0-9a-fA-F]{3,6}\b|bg-white|text-gray|bg-gray/, 'colour tokens only (dark mode)');
});

// ---------- 7. Red-light fixes (review round 2) ----------
await test('legacy ok:true points: optional notes, never errors / strong retry / ask-only', () => {
  const g = H.parseGrade('{"used":true,"ok":true,"fixed":"","points":[{"bad":"quiero","good":"me apetece","why":"更自然"}]}', 'quiero salir');
  assert.equal(g.marks.length, 1);
  assert.equal(g.marks[0].kind, 'polish', 'ok:true → an optional note, not an error');
  assert.equal(H.retryStrength(g), 'weak');
  const bad = H.parseGrade('{"used":true,"ok":false,"fixed":"Me apetece salir.","points":[{"bad":"quiero","good":"me apetece","why":"目标"}]}', 'quiero salir');
  assert.equal(bad.marks[0].kind, 'error', 'ok:false keeps the old points as errors');
});

await test('undo a level-up: the tick is cleared, 下一题 again does not raise the level', async () => {
  globalThis.__ai = true;
  gradeReply = grade();
  const m = await mount(2);
  let w = await answerAndGrade(m);
  w.toggleLevel(); w = m.render();
  w.next(); w = m.render();
  await until(() => H.exprState().exprs[m.ids[0]].level === 1);
  assert.ok(w.undo?.up);
  w.undoStep(); w = m.render();
  await until(() => !H.exprState().exprs[m.ids[0]].level);
  assert.equal(w.item.levelPick, false, 'back on the item: the tick is off');
  w.next(); m.render(); await wait(20);
  assert.ok(!H.exprState().exprs[m.ids[0]].level, 'no level-up again');
});

await test('undo a same-step 下一题 that reused the backup: the stored prompt is dropped, so a retry on the backup never comes back as the next prompt', async () => {
  globalThis.__ai = true;
  gradeReply = grade(); // no calibrated retry: the retry uses the backup itself
  const m = await mount(2);
  let w = await answerAndGrade(m);
  const e = H.exprState().exprs[m.ids[0]];
  const nextInp = H.sceneInputOf(e, { step: 0, round: w.item.roundId, avoid: H.avoidOf(w.item.scene) });
  w.next(); w = m.render();
  assert.equal(H.cachedScene(nextInp)?.task, BACKUP.task, 'reused');
  w.undoStep(); w = m.render();
  assert.equal(H.cachedScene(nextInp), null, 'undo: the reused prompt is dropped');
  w.startRetry(); w = m.render();
  assert.equal(w.item.retry.scene.task, BACKUP.task);
  w.next(); m.render(); await wait(20);
  assert.notEqual(H.cachedScene(nextInp)?.task, BACKUP.task, 'the practised backup is not the next prompt');
  // Only what this commit wrote: a newer entry / another signature is left alone.
  ls.clear();
  assert.equal(H.reuseBackup(nextInp, { ...MAIN, ai: true, backup: BACKUP }, 100), true);
  const other = { ...nextInp, step: 1 };
  assert.equal(H.forgetReused(other, 100), false, 'another signature: kept');
  assert.equal(H.forgetReused(nextInp, 99), false, 'not the entry we wrote: kept');
  assert.equal(H.cachedScene(nextInp)?.task, BACKUP.task);
  assert.equal(H.forgetReused(nextInp, 100), true);
  assert.equal(H.cachedScene(nextInp), null);
});

await test('Esc held down (repeat) is swallowed at every layer; IME 229 never closes anything', () => {
  const btn = { tagName: 'BUTTON', closest: () => null };
  assert.equal(H.exprKeyAction({ key: 'Escape', target: btn, repeat: true }, { phase: 'graded', retry: null, canRetry: false, askOpen: false }), 'hold');
  assert.equal(H.exprKeyAction({ key: 'Escape', target: btn, repeat: true }, { phase: 'graded', retry: 'write', canRetry: false, askOpen: true }), 'hold');
  assert.equal(H.exprKeyAction({ key: 'Escape', target: btn, keyCode: 229 }, { phase: 'graded', retry: null, canRetry: false, askOpen: false }), null);
  const picks = src('components/ExprWritePicks.tsx'), ask = src('components/ExprAsk.tsx');
  assert.match(picks, /e\.keyCode === 229/, 'pick card: IME 229');
  assert.match(picks, /if \(e\.repeat\)/, 'pick card: repeat swallowed');
  assert.match(ask, /if \(e\.repeat\)/, 'follow-up: repeat swallowed');
  assert.match(src('components/ExprWriteSession.tsx'), /act === 'hold'/);
  assert.match(src('components/ReviewSession.tsx'), /act === 'quit' \|\| act === 'closeAsk'\) return false/);
});

await test('跳过 works while the answer is being checked (both entries): the request is dropped, the mix defers it', () => {
  const parts = src('components/ExprWriteParts.tsx'), rs = src('components/ReviewSession.tsx'), hook = src('hooks/useExprWrite.ts');
  const skipBtn = parts.match(/<Btn [^>]*onClick=\{onSkip\}[^>]*>/)?.[0] ?? '';
  assert.ok(skipBtn, 'skip button found');
  assert.doesNotMatch(skipBtn, /disabled/, 'skip is never disabled while checking');
  assert.match(hook, /if \(settledRef\.current\) return false;\s*abort\.current\?\.abort\(\);\s*\+\+seq\.current;/, 'drop aborts and makes a late grade stale (behaviour: test-expr-write-race.mjs)');
  assert.match(hook, /const skip = useCallback\(\(\) => \{ if \(skipItem\(core\)\) \{ setUndo\(null\); go\(i \+ 1\); \} \}/, 'standalone skip drops first');
  assert.match(rs, /if \(!skipItem\(exprCtrl, \(\) => \{ deferNow\(\);/, 'mix skip: dropped, then deferred (not done)');
});

await test('UI wiring: scene inside the pick scope after grading; notes pick the fix; marks carry why/fix to 问 AI; strong retry under its note only', () => {
  const parts = src('components/ExprWriteParts.tsx'), fb = src('components/ExprFeedback.tsx'), picks = src('components/ExprWritePicks.tsx');
  assert.match(parts, /<Scoped key=\{it\.attempt\.attemptId\}[\s\S]*?<ScenePrompt sc=\{sc\} step=\{it\.step\} partnerPick \/>/, 'first answer: the scene is inside Scoped');
  assert.match(parts, /<Scoped key=\{`retry-\$\{r\.n\}`\}[\s\S]*?<ScenePrompt sc=\{r\.scene\} step=\{it\.step\} partnerPick \/>/, 'retry: the scene is inside Scoped');
  assert.match(fb, /<PickText text=\{m\.fix\}/, 'the correct fix is pickable');
  assert.match(fb, /askOnly: must/, 'the wrong piece is ask-only');
  assert.match(picks, /why\?: string; fix\?: string/, 'a mark carries its why / fix');
  assert.match(picks, /ask\.open\(\{ text, \.\.\.note \}\)/, 'the selection stays the topic, with the note');
  assert.match(parts, /retryStrength\(it\.grade!\) === 'weak'/, 'footer: only a weak offer');
  assert.match(parts, /<WriteMic key=/, 'mic per item / retry');
});

await test('semantic colours: five kinds look different (green / red / orange / blue / purple), tokens only', () => {
  const fb = src('components/ExprFeedback.tsx');
  for (const c of ['text-ok', 'text-bad', 'text-warn', 'text-polish', 'text-learn', 'border-ok', 'border-bad', 'border-warn', 'border-polish', 'border-learn']) assert.ok(fb.includes(c), c);
  const line = src('components/ExprSourceLine.tsx');
  assert.match(line, /const replay = \(\) => \{ stop\(\);/, 'video replay stops the audio first');
  assert.match(line, /const run = [\s\S]*?ac\.current\?\.abort\(\);/, 'one controller at a time');
});

try { unlinkSync(out); } catch { /* gone */ }
if (failed.length) { console.error(`\n${failed.length} failed: ${failed.join(' | ')}`); process.exit(1); }
console.log(`\nexpr-feedback: ${n} passed`);
