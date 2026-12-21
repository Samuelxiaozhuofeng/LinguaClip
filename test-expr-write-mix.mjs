/**
 * 桌面「今天复习」表达混排与难度进阶自检（docs/expr-write.md）：
 * - mix 开关默认开、本机字段不同步、无 AI 老师时不混入且单练保留
 * - 混排队列：穿插顺序、每轮表达最多 5、语言筛选、只有表达也能开、跳过推后且打分后失效、0 表达保持原顺序
 * - 难度字段：缺省 0 封顶 3、不改 EXPR_DATA_V / FORMAT、绝对值幂等、双击防重、旧轮次迟到写入拒写、备份兼容
 * - 旧记录升级缓存：签名含 step + round、携带旧题 avoid、拒绝原题原样再出、已打字不换题、后台遵守额度
 * - 进阶与撤销：lo habitual 0 → 1 → 2 → 3 封顶、独立于 3/7/21 排期、模拟 3 天后命中预出新题、challengeMet / nextTip 独立判定
 * - 快捷键隔离：isExpr 时屏蔽所有卡片键（1-5 / Space / R / ⌘Enter / ⌘⌫），只保留 Esc
 * 内存 IndexedDB / localStorage，不碰真实数据与真密钥。
 * Run with: node test-expr-write-mix.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { readFileSync, unlinkSync } from 'node:fs';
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
let keyListeners = [];
globalThis.window = {
  addEventListener: (ev, fn) => { if (ev === 'keydown') keyListeners.push(fn); },
  removeEventListener: (ev, fn) => { if (ev === 'keydown') keyListeners = keyListeners.filter(x => x !== fn); },
  setTimeout, clearTimeout, dispatchEvent() {},
};
globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
globalThis.HTMLInputElement = class {};
globalThis.HTMLTextAreaElement = class {};

const out = join(tmpdir(), `expr-write-mix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/exprWrite/mixQueue.ts';
      export * from './utils/exprWrite/scene.ts';
      export * from './utils/exprWrite/grade.ts';
      export * from './utils/speakDrill/exprModel.ts';
      export * from './utils/speakDrill/exprEdit.ts';
      export * from './utils/speakDrill/exprStore.ts';
      export * from './utils/speakDrill/exprSchedule.ts';
      export { DAY_MS } from './utils/speakDrill/schedule.ts';
      export { getExprWrite, setExprWrite, getExprWriteMix, setExprWriteMix, exprWriteMixOn } from './utils/storage.ts';
      export { saveAIConfig, getAIConfig, subscribeAIConfig } from './utils/aiConfig.ts';
      export { checkBackup, FORMAT } from './utils/backup.ts';
      export { deferCard, readDeferred } from './utils/reviewDefer.ts';
      export { useReviewKeys } from './hooks/useReviewKeys.ts';
      export { useExprWrite, sceneInputOf } from './hooks/useExprWrite.ts';
      export * from 'react';
    `,
    resolveDir: process.cwd(), loader: 'tsx',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [
    {
      name: 'shims',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-shim' }));
        b.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({
          contents: `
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
          `,
          loader: 'js',
        }));
        b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, () => ({ path: 'http', namespace: 'http' }));
        b.onLoad({ filter: /.*/, namespace: 'http' }, () => ({ contents: 'export const fetch = (...a) => globalThis.fetch(...a);' }));
      },
    },
  ],
});
const M = await import(out);
const D = M.DAY_MS;
const T0 = 1_700_000_000_000;
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await wait(2); };

const setTeacher = (on) => {
  if (on) ls.set('linguaclip_ai_config', JSON.stringify({ apiKey: 'sk-test-fake', baseUrl: 'https://fake.example/v1', model: 'fake-model' }));
  else ls.delete('linguaclip_ai_config');
};
const mkCard = (id, deck = 'line', due = T0 - D) => ({
  id, deck, videoId: 'v1', videoName: 'V1', text: `line ${id}`, start: 1, end: 2,
  reasons: ['saved'], saved: true, fsrs: { due, stability: 1, state: 2 }, createdAt: T0 - 2 * D,
});
const mkExpr = (id, o = {}) => ({
  id, key: `es\u0000${id}\u0000m`, lang: 'es', base: 'lo habitual', text: 'lo habitual', meaning: '平常的情况',
  sources: [], addedAt: T0, sched: { stage: 0, dueAt: T0 + D }, ...o,
});

let n = 0;
const failed = [];
async function test(name, fn) {
  ls.clear();
  M.reset();
  M.resetExprStoreForTest();
  M.forgetScenesForTest();
  globalThis.indexedDB = createTxIdb().indexedDB;
  globalThis.fetch = async () => { throw new Error('unexpected real fetch'); };
  try { await fn(); n++; console.log(`  ok ${name}`); }
  catch (e) { failed.push(name); console.error(`✗ ${name}\n`, e); }
}

await test('mix switch defaults ON; off or missing AI teacher disables mixing; subscribeAIConfig notifies', () => {
  assert.equal(M.getExprWrite(), true);
  assert.equal(M.getExprWriteMix(), true);
  assert.equal(M.exprWriteMixOn(), true);
  assert.equal(M.exprMixActive(), false, 'no AI teacher yet → never mixes');
  let ticks = 0;
  const off = M.subscribeAIConfig(() => { ticks++; });
  M.saveAIConfig({ apiKey: 'sk-fake', baseUrl: 'https://fake.example/v1', model: 'm', temperature: 0.3, promptTemplate: '' });
  assert.equal(ticks, 1);
  assert.equal(M.exprMixActive(), true);
  M.setExprWriteMix(false);
  assert.equal(M.exprMixActive(), false, 'mix switch off → fallback to cards only');
  assert.equal(M.getExprWrite(), true, 'standalone 写一句 stays ON');
  M.setExprWriteMix(true);
  M.setExprWrite(false);
  assert.equal(M.exprMixActive(), false, 'parent switch off → disables mixing too');
  off();
});

await test('mixQueue: smooth interleaving, ≤5 expressions, language filter, expr-only round, deferred last, 0 expr preserves card order', () => {
  const lines = [mkCard('l1', 'line'), mkCard('l2', 'line'), mkCard('l3', 'line')];
  const words = [mkCard('w1', 'word'), mkCard('w2', 'word'), mkCard('w3', 'word')];
  const es1 = mkExpr('e1', { lang: 'es', addedAt: T0 + 10 });
  const es2 = mkExpr('e2', { lang: 'es', addedAt: T0 + 5 });
  assert.deepEqual(M.interleaveReview([...lines, ...words], [], {}).map(x => x.id), ['l1', 'l2', 'l3', 'w1', 'w2', 'w3']);
  assert.deepEqual(M.interleaveReview([], [es1, es2], {}).map(x => x.id), ['expr:e1', 'expr:e2'], 'only expressions works');
  const mixed = M.interleaveReview([...lines, ...words], [es1, es2], {});
  assert.deepEqual(
    mixed.map(x => (x.kind === 'expr' ? 'E' : x.card.deck === 'word' ? 'W' : 'L')),
    ['L', 'W', 'E', 'L', 'W', 'E', 'L', 'W'],
  );
  // Defer moves skipped card & skipped expr after non-deferred items.
  const def = { l1: T0 + 1, 'expr:e1': T0 + 2 };
  const withDef = M.interleaveReview([...lines, ...words], [es1, es2], def);
  assert.equal(withDef[withDef.length - 1].id, 'expr:e1');
  assert.equal(withDef[withDef.length - 2].id, 'l1');
  // Cap at 5 + language filter + muted / out / not-due excluded.
  const many = Array.from({ length: 8 }, (_, i) => mkExpr(`m${i}`, { lang: i === 7 ? 'ja' : 'es', addedAt: T0 + i }));
  many.push(mkExpr('muted', { lang: 'es', mute: T0 }), mkExpr('out', { lang: 'es', out: T0 }));
  many.push(mkExpr('later', { lang: 'es', sched: { stage: 1, dueAt: T0 + 3 * D } }));
  const logs = { later: { entries: [{ way: 'typed' }] } };
  assert.equal(M.exprDueAll(many, logs, T0, 'all', {}).length, 8);
  assert.equal(M.exprDueQueue(many, logs, T0, { lang: 'all', deferred: {} }).length, 5);
  assert.deepEqual(M.exprDueAll(many, logs, T0, 'ja', {}).map(e => e.id), ['m7']);
  assert.equal(M.exprDueAll(many, logs, T0, 'es', {}).length, 7);
});

await test('expr.level validation & backup compatibility (EXPR_DATA_V = 1, FORMAT = 1 unchanged)', () => {
  assert.equal(M.EXPR_DATA_V, 1);
  assert.equal(M.FORMAT, 1);
  const old = mkExpr('e1');
  assert.equal(M.exprLevel(old), 0);
  assert.equal(M.exprRowProblem({ id: 'speaking_expr', v: 1, items: { e1: old } }, 'speaking_expr'), null);
  assert.equal(M.exprRowProblem({ id: 'speaking_expr', v: 1, items: { e1: { ...old, level: 3 } } }, 'speaking_expr'), null);
  assert.match(M.exprRowProblem({ id: 'speaking_expr', v: 1, items: { e1: { ...old, level: 4 } } }, 'speaking_expr'), /items\.e1/);
  assert.match(M.exprRowProblem({ id: 'speaking_expr', v: 1, items: { e1: { ...old, level: -1 } } }, 'speaking_expr'), /items\.e1/);
  assert.match(M.exprRowProblem({ id: 'speaking_expr', v: 1, items: { e1: { ...old, level: '1' } } }, 'speaking_expr'), /items\.e1/);
  const manifest = { format: 1, app: '0.12.0', createdAt: T0, platform: 'mac', ownDir: '/x', videos: 0, cards: 0, hadLicense: false, files: false, clips: [] };
  assert.equal(M.checkBackup(manifest, { videos: [], cards: [], reviewMeta: [{ id: 'speaking_expr', v: 1, items: { e1: old } }], localStorage: {} }, '0.12.0'), null);
  assert.equal(M.checkBackup(manifest, { videos: [], cards: [], reviewMeta: [{ id: 'speaking_expr', v: 1, items: { e1: { ...old, level: 2 } } }], localStorage: {} }, '0.12.0'), null);
  assert.ok(M.checkBackup(manifest, { videos: [], cards: [], reviewMeta: [{ id: 'speaking_expr', v: 1, items: { e1: { ...old, level: 9 } } }], localStorage: {} }, '0.12.0'));
});

await test('setExprLevel: absolute idempotent, capped 0..3, double-click & stale-round guarded', async () => {
  const { id } = await M.saveExpr({ lang: 'es', base: 'lo habitual', text: 'lo habitual', meaning: '平常' }, undefined, T0);
  await M.reportExprAttempt(id, { roundId: 'R1', attempt: M.judged(M.writeAttempt('R1', id), true, 'ai'), topic: null, write: true }, T0);
  // Concurrent double-click both send absolute target 1 → ends at 1, never 2.
  await Promise.all([M.setExprLevel(id, 1, { roundId: 'R1', prevRoundId: null }), M.setExprLevel(id, 1, { roundId: 'R1', prevRoundId: null })]);
  await M.loadExpr();
  assert.equal(M.exprState().exprs[id].level, 1);
  // Newer round R2 runs; late undo from R1 tries to reset to 0 → ignored!
  await M.reportExprAttempt(id, { roundId: 'R2', attempt: M.judged(M.writeAttempt('R2', id), true, 'ai'), topic: null, write: true }, T0 + 3 * D);
  assert.equal(await M.setExprLevel(id, 0, { roundId: 'R1', prevRoundId: null }), null);
  await M.loadExpr();
  assert.equal(M.exprState().exprs[id].level, 1, 'stale round R1 did not clobber level');
  // Cap at 3.
  await M.setExprLevel(id, 9, { roundId: 'R2', prevRoundId: 'R1' });
  await M.loadExpr();
  assert.equal(M.exprState().exprs[id].level, 3);
  // Undo back to 0 clears the optional field.
  await M.setExprLevel(id, 0, { roundId: 'R2', prevRoundId: 'R1' });
  await M.loadExpr();
  assert.equal(M.exprState().exprs[id].level, undefined);
});

await test('old record cache upgrade: old 5-part scene misses, carried as avoid, verbatim repeat rejected, challenge leaks blocked', async () => {
  const inp0 = { id: 'e1', lang: 'es', base: 'lo habitual', text: 'lo habitual', meaning: '平常', level: 'B1', ui: 'zh', step: 0, round: 'R0' };
  // Old build stored 5-part sig without step / round.
  const oldSig = ['lo habitual', 'lo habitual', '平常', 'B1', 'zh'].join('\u0001');
  const dinner = { situation: '朋友第一次来西班牙，惊讶大家这么晚才吃晚饭。', partner: '¿Siempre cenáis tan tarde?', task: '告诉他，你觉得这很常见。', ai: true };
  ls.set(M.SCENE_KEY, JSON.stringify({ e1: { s: oldSig, at: 1, v: dinner } }));
  assert.equal(M.cachedScene(inp0), null, 'old cache must miss after upgrade');
  assert.deepEqual(M.previousScene('e1'), { situation: dinner.situation, partner: dinner.partner, task: dinner.task });
  let sawPrompt = '';
  const repeat = await M.ensureScene(inp0, { runChat: async o => { sawPrompt = o.messages[0].content; return { content: JSON.stringify(dinner) }; } });
  assert.match(sawPrompt, /previous prompt to avoid repeating/);
  assert.match(sawPrompt, /朋友第一次来西班牙/);
  assert.equal(repeat, null, 'verbatim repeat is rejected');
  assert.equal(JSON.parse(ls.get(M.SCENE_KEY)).e1.v.task, dinner.task, 'rejected repeat does not wipe previous scene');
  const fresh = { situation: '新同事发现大家周五都在家工作。', partner: '¿Todos trabajáis desde casa los viernes?', task: '告诉他周五这样很常见。' };
  const ok = await M.ensureScene(inp0, { runChat: async () => ({ content: JSON.stringify(fresh) }) });
  assert.equal(ok.task, fresh.task);
  assert.equal(M.cachedScene(inp0).task, fresh.task);
  // Step 1 challenge leaking the target expression voids the scene.
  assert.equal(M.parseScene(JSON.stringify({ situation: 's', task: 't', challenge: '用 antes de lo habitual 比较' }), inp0, { step: 1 }), null);
  const s1 = M.localScene({ ...inp0, step: 1 });
  assert.ok(s1.challenge && !M.leaks(s1.challenge, inp0));
});

await test('grade parses optional challengeMet & nextTip (dropping leaking nextTip), stays separate from used', () => {
  const g = M.parseGrade(JSON.stringify({
    used: true, usedNote: '用上了', ok: true, fixed: '', points: [],
    challengeMet: false, challengeNote: '没写出对比', nextTip: '试着把今天和平常作比较。',
  }), 'Creo que es lo habitual.', { target: { base: 'lo habitual', text: 'lo habitual' }, step: 1 });
  assert.equal(g.used, true);
  assert.equal(g.challengeMet, false);
  assert.equal(g.challengeNote, '没写出对比');
  assert.equal(g.nextTip, '试着把今天和平常作比较。');
  const leaky = M.parseGrade('{"used":true,"ok":true,"nextTip":"下次用 antes de lo habitual"}', 'x', { target: { base: 'lo habitual', text: 'lo habitual' }, step: 0 });
  assert.equal(leaky.nextTip, undefined, 'leaking nextTip dropped');
  // Legacy mock without challengeMet still passes.
  assert.equal(M.parseGrade('{"used":true,"ok":true,"points":[]}', 'x', { step: 1 }).used, true);
});

await test('full lo habitual progression: level up → background prefetch (respects daily cap) → undo restores level → simulate 3 days later', async () => {
  setTeacher(true);
  const calls = [];
  const scenes = {
    0: { situation: '朋友问晚饭时间。', partner: '¿Siempre cenáis tan tarde?', task: '告诉他这很常见。' },
    1: { situation: '你平常七点起床，今天六点就醒了。', partner: '¿Por qué estás ya aquí?', task: '告诉同事你今天比平常早起了一小时。', challenge: '把今天和平常作比较。' },
  };
  globalThis.fetch = async (_u, init) => {
    const body = JSON.parse(init.body);
    const prompt = body.messages[0].content;
    calls.push({ body, prompt });
    if (/learner's answer/.test(prompt)) {
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ used: true, usedNote: '用上了', ok: true, fixed: '', points: [], nextTip: '下次试着和昨天比一下。' }) } }] }), { status: 200 });
    }
    const sc = /Step 1/.test(prompt) ? scenes[1] : scenes[0];
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(sc) } }] }), { status: 200 });
  };
  const { id } = await M.saveExpr({ lang: 'es', base: 'lo habitual', text: 'lo habitual', meaning: '平常的情况' }, undefined, T0);
  await M.loadExpr();
  let w;
  const render = () => { M.begin(); w = M.useExprWrite(() => {}); M.flush(); return w; };
  render();
  w.start([M.exprState().exprs[id], { ...mkExpr('other', { base: 'por cierto', text: 'por cierto', meaning: '顺便说' }), id: 'other' }]);
  await until(() => !!render().item?.scene);
  assert.equal(calls.length, 1, 'only current item prefetched — never whole queue concurrently');
  w = render();
  w.setAnswer('Creo que es lo habitual.');
  render().submit();
  await until(() => render().item?.phase === 'graded');
  w = render();
  assert.equal(w.item.days, 3, 'schedule preview: 3 days');
  // Tick 下次加难度 → nothing written yet; 下一题 → advances, saves level 1, prefetches step 1 in background.
  w.toggleLevel(); w = render();
  assert.equal(w.item.levelPick, true);
  await wait(15);
  assert.equal(M.exprState().exprs[id].level, undefined, 'a tick alone writes nothing');
  w.next();
  render();
  await until(() => M.exprState().exprs[id].level === 1);
  await until(() => calls.some(c => /Step 1/.test(c.prompt)));
  assert.equal(M.exprState().exprs[id].sched.stage, 1, 'schedule stage 1 (3d) independent of challenge level');
  // Undo → restores level 0 AND returns to graded lo habitual.
  render().undoStep();
  await until(() => M.exprState().exprs[id].level === undefined);
  w = render();
  assert.equal(w.cur.id, id);
  assert.equal(w.item.phase, 'graded');
  // Undo comes back unticked (下一题 again must not raise it twice); flipping to not-used keeps it off and it cannot be ticked.
  assert.equal(w.item.levelPick, false, 'undo: back on the graded item with the tick off');
  w.flip();
  w = render();
  assert.equal(w.item.days, 1);
  assert.equal(w.item.levelPick, false, 'flip to not used: the tick resets');
  w.toggleLevel(); w = render();
  assert.equal(w.item.levelPick, false, 'not qualified: cannot tick');
  w.next();
  await wait(25);
  assert.equal(M.exprState().exprs[id].level, undefined, 'not used: 下一题 cannot advance level');
  // Now simulate advancing directly to level 1 and check 3 days later hits prefetched step 1 scene.
  M.setExprWriteMix(true);
  await M.setExprLevel(id, 1);
  await M.loadExpr();
  const eNow = M.exprState().exprs[id];
  const due3d = M.exprDueAll([eNow], M.exprState().logs, Date.now() + 3 * D, 'es', {});
  assert.equal(due3d.length, 1, 'due 3 days later');
  assert.equal(M.exprLevel(due3d[0]), 1);
  assert.equal(M.cachedScene(M.sceneInputOf(due3d[0]))?.task, scenes[1].task, '3 days later hits prefetched step 1 scene');
  // Daily cap stops background prefetch (while foreground still runs).
  const dNow = new Date();
  const dayKey = `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
  ls.set('linguaclip_ai_config', JSON.stringify({ apiKey: 'sk-test-fake', baseUrl: 'https://fake.example/v1', model: 'fake-model', dailyTokenCap: 1 }));
  ls.set('linguaclip_ai_usage', JSON.stringify({ [dayKey]: { teacher: { input: 5, output: 5, calls: 1, est: false } } }));
  const beforeCap = calls.length;
  const bgBlocked = await M.ensureScene({ id: 'cap-test', lang: 'es', base: 'a lo mejor', text: 'a lo mejor', meaning: '也许', ui: 'zh', step: 1, round: 'rX' }, { background: true });
  assert.equal(bgBlocked, null);
  assert.equal(calls.length, beforeCap, 'background prefetch obeys daily token cap');
});

await test('late scene never swaps once user started typing; skip sends no background AI', async () => {
  setTeacher(true);
  let releaseScene;
  const calls = [];
  globalThis.fetch = async (_u, init) => {
    const prompt = JSON.parse(init.body).messages[0].content;
    calls.push(prompt);
    await new Promise(r => { releaseScene = r; });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"situation":"late","task":"late task"}' } }] }), { status: 200 });
  };
  const { id } = await M.saveExpr({ lang: 'es', base: 'por cierto', text: 'por cierto', meaning: '顺便说' }, undefined, T0);
  await M.loadExpr();
  let w;
  const render = () => { M.begin(); w = M.useExprWrite(() => {}); M.flush(); return w; };
  render();
  w.start([M.exprState().exprs[id]]);
  await until(() => !!releaseScene);
  w = render();
  w.setAnswer('Por cierto, hola.');
  releaseScene();
  await wait(20);
  w = render();
  assert.equal(w.item.scene, null, 'scene not swapped after user already typed');
  assert.equal(w.item.answer, 'Por cierto, hola.');
  const beforeSkip = calls.length;
  w.skip();
  await wait(20);
  assert.equal(calls.length, beforeSkip, 'skip sends zero background AI requests');
  assert.equal(M.exprState().exprs[id].level, undefined);
});

await test('useReviewKeys: isExpr blocks every card shortcut while keeping Escape', () => {
  const fired = [];
  const bindings = {
    rootRef: { current: { contains: () => true } },
    blankEmptyRef: { current: true },
    quit: () => fired.push('quit'),
    done: false, defOpen: false, closeDef: () => fired.push('closeDef'),
    front0: true, grading: true, suggest: 3,
    grade: g => fired.push(`g${g}`),
    turn: () => fired.push('turn'),
    playCard: () => fired.push('play'),
    toggleLoop: () => fired.push('loop'),
    master: () => fired.push('master'),
    canMaster: true,
    fastPass: () => fired.push('fast'),
    remove: () => fired.push('remove'),
    canRemove: true,
    isWord: true,
    isExpr: true,
    playWord: () => fired.push('word'),
    maskId: 'v1',
  };
  M.reset(); M.begin(); M.useReviewKeys(bindings); M.flush();
  const send = (code, extra = {}) => {
    const ev = { code, key: code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 0, target: {}, preventDefault() {}, stopPropagation() {}, ...extra };
    keyListeners.forEach(fn => fn(ev));
  };
  for (const code of ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Space', 'KeyR', 'Enter']) send(code);
  send('Enter', { metaKey: true });
  send('Backspace', { metaKey: true });
  send('KeyL', { metaKey: true });
  assert.deepEqual(fired, [], 'no card shortcut fired during expression item');
  send('Escape');
  assert.deepEqual(fired, ['quit'], 'Escape still closes session');
});

await test('regression guards from browser verification (badge seq loop, null cardRec, langOf loop)', () => {
  const dueSrc = readFileSync('hooks/useDueSnapshot.ts', 'utf8');
  assert.match(dueSrc, /const refreshExprOnly = \(\) => \{\s*if \(!snap\) return;/, 'never restart refresh() while snap is null');
  const revSrc = readFileSync('components/ReviewSession.tsx', 'utf8');
  assert.match(revSrc, /card && cardRec\?\.id === card\.id \? cardRec\.rec : null/, 'guard undefined === undefined when cardRec is null');
  assert.match(revSrc, /langOfRef\.current/, 'read langOf via ref so ReviewPage re-renders never cancel the more-round effect');
  assert.doesNotMatch(revSrc, /\[done, queue, restored, deck, mixExpr, lang, langOf\]/);
});

try { unlinkSync(out); } catch { /* gone */ }
if (failed.length) { console.error(`\n${failed.length} failed: ${failed.join(' | ')}`); process.exit(1); }
console.log(`\nexpr-write-mix: ${n} passed`);
