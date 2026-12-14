/**
 * 「我的表达」加入与编辑（utils/speakDrill/exprEdit.ts + exprModel.ts）：加入、同一表达只增来源（保留 id / 排期 / 历史）、
 * 同形异义分开、重音等区别符号保留、来源去重、撤销只撤本次新增、移出 / 不再推荐 / 恢复、彻底删除、
 * 改字幕后来源找唯一匹配或禁用；以及「还想再练」/ 收藏 / 词卡都不会把表达加进来（加入只有 saveExpr 一个入口）。
 * Run with: node test-speak-expr.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `speak-expr-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/speakDrill/exprEdit.ts'; export * from './utils/speakDrill/exprModel.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const E = await import(out);
let ids = 0;
const newId = () => `id-${++ids}`;
const src = (videoId, line, o = {}) => ({ videoId, srt: 'S1', line, at: 0, len: 9, start: line * 2, end: line * 2 + 1, text: `La verdad es que ${line}`, ...o });
const inp = (base, meaning, source, lang = 'es') => ({ lang, base, text: base, meaning, source });

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`  ok ${name}`); };

test('add a new one: random id, fresh schedule, its source', () => {
  const r = E.addExpr({}, inp('La verdad es que', 'honestly', src('v1', 3)), 100, newId);
  assert.ok(r.undo.created);
  const e = r.items[r.id];
  assert.equal(e.sources.length, 1);
  assert.equal(e.sched.stage, 0);
  assert.equal(e.key, E.exprKey('es', 'la verdad es que', 'Honestly'));
  assert.match(E.newUuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('the same expression again only adds a source; id, schedule and history kept; same place twice = nothing', () => {
  let r = E.addExpr({}, inp('la verdad es que', 'honestly', src('v1', 3)), 100, newId);
  const id = r.id;
  const items = { ...r.items, [id]: { ...r.items[id], sched: { stage: 2, dueAt: 999 } } };
  r = E.addExpr(items, inp('  La   verdad es que ', 'Honestly', src('v2', 4)), 200, newId);
  assert.equal(r.id, id);
  assert.deepEqual(r.items[id].sched, { stage: 2, dueAt: 999 });
  assert.equal(r.items[id].sources.length, 2);
  const again = E.addExpr(r.items, inp('la verdad es que', 'honestly', src('v2', 4)), 300, newId);
  assert.equal(again.undo, null);
  assert.equal(again.items, r.items);
});

test('same form, other meaning / other language / other accents: kept apart', () => {
  let items = E.addExpr({}, inp('qué tal', 'how are you', src('v1', 1)), 1, newId).items;
  items = E.addExpr(items, inp('qué tal', 'how about', src('v1', 2)), 2, newId).items;
  items = E.addExpr(items, inp('que tal', 'how are you', src('v1', 3)), 3, newId).items;
  items = E.addExpr(items, inp('qué tal', 'how are you', src('v1', 4), 'pt'), 4, newId).items;
  assert.equal(Object.keys(items).length, 4);
  assert.equal(E.normBase('  ¿Qué   tal? '), 'qué tal');
});

test('undo takes back only this add (new expression gone; a source added to an old one removed; moved-out restored)', () => {
  const a = E.addExpr({}, inp('da igual', 'never mind', src('v1', 1)), 1, newId);
  assert.deepEqual(E.undoAdd(a.items, {}, a.undo).items, {});
  const b = E.addExpr(a.items, inp('da igual', 'never mind', src('v2', 2)), 2, newId);
  const u = E.undoAdd(b.items, {}, b.undo);
  assert.deepEqual(u.items[a.id].sources.map(s => s.videoId), ['v1']);
  const outItems = E.setFlag(a.items, a.id, 'out', true, 5);
  const c = E.addExpr(outItems, inp('da igual', 'never mind', src('v1', 1)), 6, newId);
  assert.equal(c.items[a.id].out, undefined, 'adding it again brings it back');
  assert.equal(E.undoAdd(c.items, {}, c.undo).items[a.id].out, 5);
  const practised = E.undoAdd(a.items, { [a.id]: { entries: [{ r: 'r1' }] } }, a.undo);
  assert.ok(practised.items[a.id], 'practised since: only the source goes, the history stays');
  assert.equal(practised.items[a.id].sources.length, 0, 'practised since: this add\'s source is taken back');
  assert.equal(a.undo.source, E.sourceKey(src('v1', 1)), 'a new expression\'s undo knows its source');
  const seeded = { ...a.undo, seeded: 'r1' };
  const only = E.undoAdd(a.items, { [a.id]: { entries: [{ r: 'r1' }, { r: 'r1' }] } }, seeded);
  assert.deepEqual(only, { items: {}, logs: {} }, 'only the attempt saved with it (same round, a retry too): gone whole, log and all');
  const later = E.undoAdd(a.items, { [a.id]: { entries: [{ r: 'r1' }, { r: 'r2' }] } }, seeded);
  assert.equal(later.items[a.id].sources.length, 0, 'a later round: only this add\'s source goes');
  assert.equal(later.logs[a.id].entries.length, 2, 'and the history stays');
  assert.equal(E.undoAdd({}, {}, a.undo), null, 'deleted meanwhile: nothing comes back');
});

test('move out / restore, never recommend / allow again, delete for good (with its log)', () => {
  const a = E.addExpr({}, inp('o sea', 'I mean', src('v1', 1)), 1, newId);
  let items = E.setFlag(a.items, a.id, 'mute', true, 7);
  assert.equal(items[a.id].mute, 7);
  assert.equal(E.setFlag(items, a.id, 'mute', true, 8), null);
  items = E.setFlag(items, a.id, 'mute', false, 9);
  assert.equal(items[a.id].mute, undefined);
  items = E.setFlag(items, a.id, 'out', true, 10);
  items = E.setFlag(items, a.id, 'out', false, 11);
  assert.equal(items[a.id].out, undefined);
  const d = E.deleteExpr(items, { [a.id]: { entries: [] }, other: { entries: [] } }, a.id);
  assert.deepEqual(d.items, {});
  assert.deepEqual(Object.keys(d.logs), ['other']);
});

test('revised subtitles: the source is found again only when unique; ambiguous / gone → disabled', () => {
  const lines = [{ text: 'Hola.', start: 0, end: 1 }, { text: 'La verdad es que sí.', start: 3.4, end: 5 }, { text: 'Vale.', start: 6, end: 7 }];
  const s = { videoId: 'v1', srt: 'OLD', line: 0, at: 0, len: 16, start: 3, end: 5, text: 'La verdad es que sí.' };
  assert.deepEqual(E.resolveSource(s, { srt: 'NEW', lines }), { line: 1, at: 0 });
  const dup = [...lines, { text: 'La verdad es que sí.', start: 8, end: 9 }];
  assert.equal(E.resolveSource(s, { srt: 'NEW', lines: dup }), null, 'two candidates: never a guess');
  const edited = [{ text: 'La verdad es que no.', start: 3.2, end: 5 }];
  assert.deepEqual(E.resolveSource(s, { srt: 'NEW', lines: edited }), { line: 0, at: 0 });
  assert.equal(E.resolveSource(s, { srt: 'NEW', lines: [{ text: 'Otra cosa.', start: 3, end: 5 }] }), null);
  assert.equal(E.resolveSource({ ...s, srt: 'NEW', line: 1 }, { srt: 'NEW', lines }) !== null, true, 'same version: in place');
  const all = { items: { e: { id: 'e', sources: [s, { ...s, videoId: 'v2' }] } }, logs: {}, seen: { v1: { srt: 'OLD', media: 'm', at: 1 } } };
  const r = E.reviseVideo(all, 'v1', { srt: 'NEW', lines: dup });
  assert.equal(r.items.e.sources[0].off, true);
  assert.equal(r.items.e.sources[1].off, undefined, 'another material untouched');
  assert.deepEqual(r.seen, {});
});

test('the structure check: fine rows pass, broken / newer rows are named', () => {
  const a = E.addExpr({}, inp('o sea', 'I mean', src('v1', 1)), 1, newId);
  assert.equal(E.exprRowProblem({ id: 'speaking_expr', v: 1, items: a.items }, 'speaking_expr'), null);
  assert.equal(E.exprRowProblem({ id: 'speaking_expr', v: 2, items: {} }, 'speaking_expr'), 'newer');
  assert.match(E.exprRowProblem({ id: 'speaking_expr', v: 1, items: { x: { id: 'y' } } }, 'speaking_expr'), /items\.x/);
  assert.equal(E.exprCount([{ id: 'speaking_expr', v: 1, items: a.items }]), 1);
  assert.equal(E.exprCount([]), 0);
  assert.equal(E.exprCount([{ id: 'speaking_expr', v: 1, items: 3 }]), null);
});

test('only saveExpr adds: "want again", saving lines, word cards and Anki never call it', () => {
  const callers = ['hooks/useTurnSession.ts', 'utils/speakDrill/turnSession.ts', 'utils/review.ts', 'pro/usePhraseCards.ts', 'utils/anki.ts']
    .map(f => { try { return readFileSync(f, 'utf8'); } catch { return ''; } }).join('\n');
  assert.ok(!/saveExpr\(/.test(callers));
});

console.log(`test-speak-expr: ${n} passed`);
