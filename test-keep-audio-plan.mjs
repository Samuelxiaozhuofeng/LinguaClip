/**
 * 保留原声覆盖计算（utils/keepAudioPlan.ts，docs/keep-audio.md §3）：12 句验收样例、余量与合并、MAX_SEG 切开、
 * 同一秒多句、乱序字幕、首尾无邻句、重叠字幕、零长度 / 坏时间行、lost / 找不到的标记、听辨选区装进文件、旧清单保留、体积估算。
 * Run with: node test-keep-audio-plan.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `keep-audio-plan-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/keepAudioPlan.ts'; export { parseSRT } from './utils/srtParser.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const { planKeepAudio, KEEP_CONST, parseSRT } = await import(out);

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

const L = (s, e, text) => ({ startTime: s, endTime: e, text });
const mark = (l, extra = {}) => ({ id: l.startTime.toFixed(2), start: l.startTime, end: l.endTime, text: l.text, session: 1, createdAt: 1, updatedAt: 1, ...extra });
const card = (l, deck = 'line', extra = {}) => ({ videoId: 'v', deck, start: l.startTime, end: l.endTime, text: l.text, ...extra });
const rowsOf = plan => plan.lines.map(l => l.row + 1);

// 12 句：每句 2 s，句间 3 s 空白（第 3 句两侧离覆盖行的余量都很远）。
const twelve = Array.from({ length: 12 }, (_, i) => L(i * 5, i * 5 + 2, `line ${i + 1}`));

test('12 句验收样例（§3.7）', () => {
  const t = twelve;
  const plan = planKeepAudio({
    videoId: 'v', dur: 60, mediaBytes: 500_000_000, lines: t,
    marks: [mark(t[0]), mark(t[4], { understood: 'blind', understoodAt: 2 }), mark(t[5]), mark(t[11])],
    cards: [
      card(t[8], 'word', { word: 'x' }),
      card(t[4], 'line', { focus: [{ id: 'f', at: [0, 2], text: 'li', from: 20.1, to: 20.6, kind: 'exact', createdAt: 1, updatedAt: 1, updatedBy: 'd' }] }),
      card(t[3], 'line', { videoId: 'other' }), // 别的视频的卡不算
    ],
  });
  assert.deepEqual(rowsOf(plan), [1, 2, 4, 5, 6, 7, 9, 11, 12]);
  for (const miss of [3, 8, 10]) assert.ok(!rowsOf(plan).includes(miss), `第 ${miss} 句不覆盖`);
  assert.equal(plan.stats.marks, 4, '回听 4 条');
  const role = r => plan.lines.find(l => l.row === r - 1).roles;
  assert.deepEqual(role(5), ['mark', 'ctx', 'card', 'focus'], '第 5 句：标记 + 第 6 句的前一句 + 句子卡 + 听辨');
  assert.deepEqual(role(6), ['mark', 'ctx'], '第 5 句的后一句是第 6 句');
  assert.deepEqual(role(7), ['ctx']);
  assert.deepEqual(role(9), ['word']);
  assert.deepEqual(role(11), ['ctx']);
  assert.deepEqual(role(12), ['mark'], '第 12 句没有后一句');
  assert.equal(plan.stats.understood, 1);
  assert.equal(plan.stats.markNoCard, 3, '1、6、12 没卡');
  assert.equal(plan.stats.edgeMarks, 2, '1 与 12 在首尾');
  assert.equal(plan.stats.cardOnly, 1, '只有第 9 句靠卡');
  assert.equal(plan.needCheck.length, 0);
  assert.equal(plan.blocked, false);
  // 第 3 句（10–12 s）不在任何文件里：两侧余量都没碰到它。
  for (const s of plan.segs) assert.ok(s.to <= 10 || s.from >= 12, `段 ${s.from}-${s.to} 不含第 3 句`);
  // 物理区间：1–2 句间隙 4.65-2.5 > 1 s 不并；5、6、7 句首尾相距 3 s - 0.85 = 2.15 > 1 不并 → 每句一段。
  assert.equal(plan.segs.length, 9);
  assert.deepEqual([plan.segs[0].from, plan.segs[0].to], [0, 2.5], '首句夹到 0');
  assert.deepEqual([plan.segs.at(-1).from, plan.segs.at(-1).to], [54.65, 57.5]);
  for (const l of plan.lines) {
    const s = plan.segs[l.seg];
    assert.ok(s.from <= l.start && l.end <= s.to, `第 ${l.row + 1} 句整句在自己的文件里`);
  }
  assert.ok(Math.abs(plan.estimate.seconds - 9 * 2.85 + 0.35) < 1e-6, String(plan.estimate.seconds));
  assert.equal(plan.estimate.newBytes, Math.round(plan.estimate.seconds * 12000));
  assert.equal(plan.estimate.saving, 500_000_000 - plan.estimate.newBytes);
  assert.equal(plan.estimate.skip, null);
});

test('间隙 ≤ 1 s 合并成一个文件，未覆盖的中间句不算覆盖', () => {
  const t = [L(0, 2, 'a'), L(2.4, 4, 'b'), L(4.3, 5.5, 'c'), L(5.6, 8, 'd'), L(30, 31, 'e')];
  const plan = planKeepAudio({ dur: 40, lines: t, marks: [mark(t[0])], cards: [card(t[3])] });
  assert.deepEqual(rowsOf(plan), [1, 2, 4], '第 3 句在文件里也不算覆盖');
  assert.deepEqual(plan.segs.map(s => [s.from, s.to]), [[0, 8.5]], '4.5 与 5.25 间隙 0.75 ≤ 1：并成一个');
  const apart = planKeepAudio({ dur: 40, lines: [...t.slice(0, 3), L(6.2, 8, 'd')], marks: [mark(t[0])], cards: [card(L(6.2, 8, 'd'))] });
  assert.equal(apart.segs.length, 2, '4.5 与 5.85 间隙 1.35 > 1：分两个');
});

test('MAX_SEG：长串相邻句切成多个文件，每句整句在一个文件里', () => {
  const t = Array.from({ length: 200 }, (_, i) => L(i * 3, i * 3 + 2.8, `s${i}`));
  const plan = planKeepAudio({ dur: 700, lines: t, marks: [], cards: t.map(l => card(l)) });
  assert.ok(plan.segs.length >= 2);
  assert.ok(plan.segs.every(s => s.to - s.from <= KEEP_CONST.MAX_SEG));
  assert.equal(plan.stats.splitByMax, plan.segs.length - 1);
  for (const l of plan.lines) { const s = plan.segs[l.seg]; assert.ok(s.from <= l.start && l.end <= s.to); }
  // 超过 MAX_SEG 的单句独占一个文件
  const long = planKeepAudio({ dur: 1000, lines: [L(10, 400, 'long')], marks: [], cards: [card(L(10, 400, 'long'))] });
  assert.equal(long.segs.length, 1);
  assert.ok(long.segs[0].to - long.segs[0].from > KEEP_CONST.MAX_SEG);
});

test('同一秒开始的多句：按文本找对行，前后句按原序号', () => {
  const srt = '1\n00:00:05,000 --> 00:00:07,000\nAlpha\n\n2\n00:00:10,000 --> 00:00:12,000\nBeta\n\n3\n00:00:10,000 --> 00:00:12,000\nGamma\n\n4\n00:00:15,000 --> 00:00:16,000\nDelta\n';
  const t = parseSRT(srt);
  const plan = planKeepAudio({ dur: 20, lines: t, marks: [mark(t[2])], cards: [] });
  assert.deepEqual(plan.lines.map(l => [l.text, l.roles.join()]), [['Beta', 'ctx'], ['Gamma', 'mark'], ['Delta', 'ctx']]);
  assert.equal(plan.stats.dupStart, 2);
});

test('乱序字幕先重排；首尾无邻句不越界', () => {
  const t = [L(20, 21, 'c'), L(0.1, 1, 'a'), L(10, 11, 'b')];
  const plan = planKeepAudio({ dur: 21.2, lines: t, marks: [mark(t[1]), mark(t[0])], cards: [] });
  assert.deepEqual(plan.lines.map(l => l.text), ['a', 'b', 'c']);
  assert.equal(plan.segs[0].from, 0, '句首余量夹到 0');
  assert.equal(plan.segs.at(-1).to, 21.2, '句尾余量夹到时长');
  assert.equal(plan.stats.edgeMarks, 2);
});

test('重叠字幕：计数并整句装进同一个文件', () => {
  const t = [L(0, 3, 'a'), L(2, 5, 'b'), L(20, 22, 'c')];
  const plan = planKeepAudio({ dur: 30, lines: t, marks: [mark(t[0])], cards: [] });
  assert.equal(plan.stats.overlapPairs, 1);
  assert.equal(plan.segs.length, 1);
  assert.equal(plan.lines[0].seg, plan.lines[1].seg);
});

test('零长度、坏时间行：坏行不参与，零长度照常覆盖', () => {
  const t = [L(1, 1, 'zero'), L(NaN, 3, 'nan'), L(5, 4, 'back'), L(-1, 2, 'neg'), L(50, 51, 'beyond'), L(6, 7, 'ok')];
  const plan = planKeepAudio({ dur: 40, lines: t, marks: [mark(t[0])], cards: [] });
  assert.equal(plan.stats.badLines, 4);
  assert.equal(plan.stats.zeroLen, 1);
  assert.deepEqual(plan.lines.map(l => l.text), ['zero', 'ok']);
  assert.deepEqual([plan.segs[0].from, plan.segs[0].to], [0.65, 1.5]);
});

test('lost / 找不到行的标记进需核实名单并阻止释放', () => {
  const t = twelve;
  const plan = planKeepAudio({
    dur: 60, lines: t,
    marks: [mark(t[0], { lost: true }), { ...mark(t[2]), text: 'edited text' }, { ...mark(t[4]), start: 20.05, id: '20.05' }, mark(t[6])],
    cards: [{ ...card(t[9]), text: 'nope' }],
  });
  assert.deepEqual(plan.needCheck.map(c => [c.kind, c.markId, c.text]), [['lost', '0.00', 'line 1'], ['missing', '10.00', 'edited text'], ['missing', '20.05', 'line 5']]);
  assert.equal(plan.blocked, true);
  assert.deepEqual(rowsOf(plan), [6, 7, 8]);
  assert.equal(plan.stats.unmatchedCards, 1);
  // ±0.02 内的起点算同一句
  const near = planKeepAudio({ dur: 60, lines: t, marks: [{ ...mark(t[4]), start: 20.015 }], cards: [] });
  assert.deepEqual(rowsOf(near), [4, 5, 6]);
});

test('听辨选区超出句子余量时文件也整段装下；lost 选区忽略', () => {
  const t = twelve;
  const f = (from, to, extra = {}) => ({ id: 'f' + from, at: [0, 1], text: 'l', from, to, kind: 'estimate', createdAt: 1, updatedAt: 1, updatedBy: 'd', ...extra });
  const plan = planKeepAudio({ dur: 60, lines: t, marks: [], cards: [card(t[4], 'line', { focus: [f(19.2, 22.9), f(0, 40, { lost: true })] })] });
  assert.deepEqual([plan.segs[0].from, plan.segs[0].to], [19.2, 22.9]);
  assert.deepEqual(plan.lines[0].roles, ['card', 'focus']);
});

test('旧清单覆盖行重建时保留（kept），对不上的计数', () => {
  const t = twelve;
  const plan = planKeepAudio({ dur: 60, lines: t, marks: [], cards: [], prevLines: [{ start: 15, end: 17, text: 'line 4' }, { start: 33, end: 34, text: 'gone' }] });
  assert.deepEqual(plan.lines.map(l => [l.row + 1, l.roles.join()]), [[4, 'kept']]);
  assert.equal(plan.stats.keptLost, 1);
  assert.deepEqual(plan.prevLost, [1]);
});

test('体积估算：复用段不计；没有覆盖 / 不省空间时跳过；坏时长直接报错', () => {
  const t = twelve;
  const base = { dur: 60, lines: t, marks: [mark(t[0])], cards: [] };
  const all = planKeepAudio(base);
  const reused = planKeepAudio({ ...base, isReused: s => s.from === 0 });
  assert.ok(reused.segs[0].reused && reused.estimate.newBytes < all.estimate.newBytes);
  assert.equal(planKeepAudio({ ...base, marks: [] }).estimate.skip, 'nothing');
  assert.equal(planKeepAudio({ ...base, mediaBytes: 1000 }).estimate.skip, 'noSaving');
  assert.equal(planKeepAudio(base).estimate.saving, null, '不给原片大小就不算节省');
  assert.throws(() => planKeepAudio({ ...base, dur: 0 }));
  assert.throws(() => planKeepAudio({ ...base, dur: NaN }));
});

console.log(`\n${n} keep-audio plan tests passed`);
