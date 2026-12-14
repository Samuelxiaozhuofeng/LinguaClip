/**
 * 「我的表达」长期防剧透（utils/speakDrill/exprSeen.ts、exprRound.ts、exprSeenRec.ts）：从中途跳入看不到前面的问题、
 * 空洞不填、盲听 / 纯音频不给画面、只读过文字只给文字、改字幕 / 换媒体文件旧曝光作废、提问截在原答前、
 * 回放严格落在曝光内（B 的 0.15 秒放宽不算数）、开关关掉不记、练习浮层自己的播放不写曝光。
 * Run with: node test-speak-expr-exposure.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k), key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; } };
const fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const out = join(tmpdir(), `speak-expr-exposure-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './utils/speakDrill/exprSeen.ts'; export * from './utils/speakDrill/exprRound.ts';
      export * from './utils/speakDrill/exprSeenRec.ts'; export { recordExposure } from './utils/exposure.ts';
      export { loadExpr, exprState } from './utils/speakDrill/exprStore.ts';
      export { myExprOn, getMyExpr, setMyExpr } from './utils/storage.ts';`,
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const X = await import(out);

const lines = [
  { text: 'Hola, ¿qué tal estás?', start: 0, end: 2 },
  { text: 'Bien.', start: 2.5, end: 3.5 },
  { text: '¿Te gustan los panes a ti?', start: 26, end: 28.5 },
  { text: 'La verdad es que sí, me encantan.', start: 29, end: 32 },
  { text: 'Vale.', start: 100, end: 101 },
  { text: '¿Y qué haces aquí?', start: 340, end: 342 },
  { text: 'La verdad es que trabajo aquí.', start: 342.5, end: 345 },
];
const ID = { srt: 'S1', media: 'M1' };
const mat = (o = {}) => new Map([['v1', { id: 'v1', srt: 'S1', media: 'M1', lines, src: 'asset://v1.mp4', video: true, ...o }]]);
const src = line => ({ videoId: 'v1', srt: 'S1', line, at: 0, len: 16, start: lines[line].start, end: lines[line].end, text: lines[line].text });
const expr = { id: 'e1', key: 'k', lang: 'es', base: 'la verdad es que', text: 'la verdad es que', meaning: 'honestly', sources: [src(3), src(6)], addedAt: 1, sched: { stage: 0, dueAt: 0 } };
const seenFrom = entry => (videoId, id, kinds) => X.seenSpans(videoId === 'v1' ? entry : undefined, id, kinds);
const entry = (spans, kinds = ['sound', 'picture'], id = ID) => spans.reduce((e, s, i) => X.addSeen(e, id, kinds, s, i + 1), undefined);

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`  ok ${name}`); };

await test('spans: merged only when touching, holes kept, oldest go past the cap', () => {
  assert.deepEqual(X.mergeSeen([[0, 5, 1]], [5, 8], 2), [[0, 8, 2]]);
  assert.deepEqual(X.mergeSeen([[0, 5, 1]], [6, 8], 2), [[0, 5, 1], [6, 8, 2]]);
  const many = Array.from({ length: 5 }, (_, i) => [i * 10, i * 10 + 1, i]);
  assert.deepEqual(X.mergeSeen(many, [100, 101], 99, 3).map(s => s[0]), [30, 40, 100]);
});

await test('another subtitle version or another media file: the old exposure counts for nothing', () => {
  const e = entry([[0, 50]]);
  assert.equal(X.seenSpans(e, ID, ['sound']).length, 1);
  assert.deepEqual(X.seenSpans(e, { srt: 'S2', media: 'M1' }, ['sound']), []);
  assert.deepEqual(X.seenSpans(e, { srt: 'S1', media: 'M2' }, ['sound']), []);
  const re = X.addSeen(e, { srt: 'S2', media: 'M1' }, ['sound'], [60, 70], 9);
  assert.deepEqual(re.sound.map(s => [s[0], s[1]]), [[60, 70]], 'a new version starts over');
});

await test('jumped in at 05:40: the 00:26 question is never used, the one seen is', () => {
  const it = X.exprItem(expr, mat(), seenFrom(entry([[339, 346]])));
  assert.equal(it.mode, 'reply');
  assert.deepEqual(it.question, [5]);
  assert.ok(it.clip && it.clip.start === 340);
  assert.equal(it.ctx.picture, true);
});

await test('a hole in what was seen is not filled', () => {
  const it = X.exprItem({ ...expr, sources: [src(3)] }, mat(), seenFrom(entry([[25, 27], [27.6, 33]])));
  assert.notDeepEqual(it.question, [2]);
  assert.equal(it.clip, null);
});

await test('the question stops before the reply starts (0.12 s), and nothing past what was seen plays', () => {
  const it = X.exprItem({ ...expr, sources: [src(3)] }, mat(), seenFrom(entry([[25, 33]])));
  assert.deepEqual(it.question, [2]);
  assert.ok(it.clip.stop <= 28.5 && it.clip.stop <= 29 - 0.12 + 1e-9);
  assert.equal(it.originalSeen, true);
});

await test('strict: an edge B would forgive (0.05 s late start) falls back to text — no sound', () => {
  const it = X.exprItem({ ...expr, sources: [src(3)] }, mat(), seenFrom(entry([[26.05, 33]])));
  assert.equal(it.clip, null);
  assert.equal(it.ctx.src === null || !it.clip, true);
});

await test('strict = the raw seen span holds the whole stretch (nothing shaved): first line from 0 s, a reader line, a 0.45 s question', () => {
  // Watched from 0 s: the opening question at 0..2 gets its sound AND its picture.
  const open = [{ text: '¿Qué haces aquí, amigo?', start: 0, end: 2 }, { text: 'La verdad es que nada.', start: 2.3, end: 4 }];
  const oSrc = { videoId: 'v1', srt: 'S1', line: 1, at: 0, len: 16, start: 2.3, end: 4, text: open[1].text };
  const first = X.exprItem({ ...expr, sources: [oSrc] }, mat({ lines: open }), seenFrom(entry([[0, 100]])));
  assert.equal(first.mode, 'reply');
  assert.deepEqual(first.clip, { start: 0, stop: 2 });
  assert.equal(first.ctx.picture, true, 'the first line played from 0 s shows its picture');
  assert.equal(first.ctx.slack, 0, 'checked again before playing with the same strict rule');
  // The reader's small player played 10.9..13.2 around the line 11..13: the detail's replay is offered.
  const rl = [{ text: 'Hola.', start: 5, end: 6 }, { text: 'La verdad es que sí.', start: 11, end: 13 }];
  const m = mat({ lines: rl }).get('v1');
  const rSrc = { videoId: 'v1', srt: 'S1', line: 1, at: 0, len: 16, start: 11, end: 13, text: rl[1].text };
  assert.deepEqual(X.placeOf(rSrc, m, [[10.9, 13.2]]).clip, { start: 11, stop: 13 });
  assert.equal(X.placeOf(rSrc, m, [[11.02, 13.2]]).clip, null, 'a hair late: no replay');
  assert.equal(X.placeOf(rSrc, m, [[10.9, 12.98]]).clip, null, 'a hair short: no replay');
  // A 0.45 s question read in the reader (text only): still a reply item.
  const sq = [{ text: '¿Y tú qué?', start: 10, end: 10.45 }, { text: 'La verdad es que bien.', start: 10.6, end: 12 }];
  const qSrc = { videoId: 'v1', srt: 'S1', line: 1, at: 0, len: 16, start: 10.6, end: 12, text: sq[1].text };
  const short = X.exprItem({ ...expr, sources: [qSrc] }, mat({ lines: sq }), seenFrom(entry([[10, 10.45], [10.6, 12]], ['text'])));
  assert.equal(short.mode, 'reply', 'a short question seen in full is used');
  assert.deepEqual(short.question, [0]);
  assert.equal(X.strictCovers([[10, 10.45]], 10, 10.45), true);
  assert.equal(X.strictCovers([[10.01, 10.45]], 10, 10.45), false, 'not played to the edge: refused');
});

await test('strict: the picture is refused when it stopped a hair before the question ended', () => {
  const it = X.exprItem({ ...expr, sources: [src(3)] }, mat(), (v, id, kinds) => (kinds.includes('picture') && kinds.length === 1
    ? X.seenSpans(entry([[26, 28.45]], ['picture']), id, kinds) : X.seenSpans(entry([[25, 33]], ['sound']), id, kinds)));
  assert.ok(it.clip, 'the sound was heard in full');
  assert.equal(it.ctx.picture, false, 'the picture was not: no picture');
});

await test('blind listen / audio: sound but never the picture', () => {
  assert.deepEqual(X.kindsFor('listen', true, 'av'), ['sound']);
  assert.deepEqual(X.kindsFor('reader', true, 'av'), ['sound']);
  assert.deepEqual(X.kindsFor('watch', false, 'av'), ['sound']);
  assert.deepEqual(X.kindsFor('watch', true, 'av'), ['sound', 'picture']);
  const it = X.exprItem({ ...expr, sources: [src(3)] }, mat(), seenFrom(entry([[25, 33]], ['sound'])));
  assert.ok(it.clip);
  assert.equal(it.ctx.picture, false);
});

await test('only read as text: the question is shown, nothing plays', () => {
  assert.deepEqual(X.kindsFor('reader', true, 'text'), ['text']);
  const it = X.exprItem({ ...expr, sources: [src(3)] }, mat(), seenFrom(entry([[25, 33]], ['text'])));
  assert.deepEqual(it.question, [2]);
  assert.equal(it.clip, null);
  assert.equal(it.originalSeen, false);
  assert.equal(it.ctx.src, null);
});

await test('changed subtitles: old exposure void; the source found again in the new version', () => {
  const moved = [{ text: 'Intro.', start: 0, end: 1 }, ...lines];
  const it = X.exprItem({ ...expr, sources: [src(3)] }, mat({ srt: 'S2', lines: moved }), seenFrom(entry([[0, 400]])));
  assert.equal(it.target.line, 4, 'found at its new place');
  assert.equal(it.clip, null, 'the old version\'s exposure no longer counts');
  assert.equal(it.ctx.src, null);
});

await test('another media file: nothing plays', () => {
  const it = X.exprItem({ ...expr, sources: [src(3)] }, mat({ media: 'M9' }), seenFrom(entry([[0, 400]])));
  assert.equal(it.clip, null);
});

await test('no usable source (material deleted): a text-only item', () => {
  const it = X.exprItem(expr, new Map(), seenFrom(undefined));
  assert.equal(it.mode, 'situation');
  assert.equal(it.ctx.src, null);
  assert.equal(it.target.text, 'la verdad es que');
});

await test('recorder: on → the session\'s stretches are written (watch video = sound + picture); off → nothing', async () => {
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: true, myExpr: true }));
  const unbind = X.bindLongSeen('sess-1', { videoId: 'v1', id: ID, where: 'watch', video: true });
  X.recordExposure('sess-1', [10, 20]);
  X.recordExposure('sess-1', [20, 25]);
  X.recordExposure('sess-1', [30, 31], 'text');
  await X.flushSeen();
  let row = fake.row('linguaclip_review', 'meta', 'speaking_expr_seen');
  assert.deepEqual(row.items.v1.sound.map(s => [s[0], s[1]]), [[10, 25]]);
  assert.deepEqual(row.items.v1.picture.map(s => [s[0], s[1]]), [[10, 25]]);
  assert.deepEqual(row.items.v1.text.map(s => [s[0], s[1]]), [[30, 31]]);
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: true, myExpr: false }));
  X.recordExposure('sess-1', [50, 60]);
  await X.flushSeen();
  row = fake.row('linguaclip_review', 'meta', 'speaking_expr_seen');
  assert.ok(!row.items.v1.sound.some(s => s[0] >= 50), 'switched off: not recorded');
  unbind();
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: true, myExpr: true }));
  X.recordExposure('sess-1', [70, 80]);
  await X.flushSeen();
  assert.ok(!fake.row('linguaclip_review', 'meta', 'speaking_expr_seen').items.v1.sound.some(s => s[0] >= 70), 'unbound: not recorded');
});

await test('flushSeen waits for a write already on its way (unbind flushes, then a round flushes again)', async () => {
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: true, myExpr: true }));
  await X.loadExpr();
  const unbind = X.bindLongSeen('sess-fl', { videoId: 'vf', id: ID, where: 'watch', video: true });
  X.recordExposure('sess-fl', [0, 30]);
  unbind(); // starts the write
  await X.flushSeen(); // the round's own flush: nothing new pending, but the write above must have landed
  assert.ok(X.exprState().seen.vf, 'the exposure is in the store when the flush resolves');
  assert.deepEqual(fake.row('linguaclip_review', 'meta', 'speaking_expr_seen').items.vf.sound.map(s => [s[0], s[1]]), [[0, 30]]);
});

await test('the practice overlay\'s own playback never records exposure / progress', () => {
  for (const f of ['components/TurnDrill.tsx', 'hooks/useTurnMedia.ts', 'hooks/useExprRound.tsx', 'components/MyExprDetail.tsx']) {
    const s = readFileSync(f, 'utf8');
    assert.ok(!/useExposure|recordExposure|saveProgress|patchVideoRecord/.test(s), f);
  }
});

await test('switch: needs 开口练 + 轮到你说 + 我的表达 all on; off by default; turning it on touches no other setting', () => {
  ls.delete('linguaclip_practice_config');
  assert.equal(X.myExprOn(), false, 'off by default');
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: true }));
  assert.equal(X.myExprOn(), false, 'not switched on itself');
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: false, myExpr: true, saveClips: true }));
  assert.equal(X.myExprOn(), false, '轮到你说 off → off');
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: false, turnDrill: true, myExpr: true }));
  assert.equal(X.myExprOn(), false, '开口练 off → off');
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: true, saveClips: true, clipKind: 'audio' }));
  X.setMyExpr(true);
  assert.deepEqual(JSON.parse(ls.get('linguaclip_practice_config')), { speakDrill: true, turnDrill: true, saveClips: true, clipKind: 'audio', myExpr: true });
  assert.equal(X.myExprOn(), true);
  X.setMyExpr(false);
  assert.equal(X.getMyExpr(), false);
});

await test('switched off: watching writes nothing at all, and every entry point is gated', async () => {
  const before = JSON.stringify([...fake.data.entries()].map(([k, v]) => [k, [...v.entries()].map(([s, m]) => [s, [...m.entries()]])]));
  ls.set('linguaclip_practice_config', JSON.stringify({ speakDrill: true, turnDrill: true, myExpr: false }));
  const unbind = X.bindLongSeen('sess-off', { videoId: 'v9', id: ID, where: 'watch', video: true });
  X.recordExposure('sess-off', [1, 50]);
  await X.flushSeen();
  unbind();
  const after = JSON.stringify([...fake.data.entries()].map(([k, v]) => [k, [...v.entries()].map(([s, m]) => [s, [...m.entries()]])]));
  assert.equal(after, before, 'not a single write');
  const host = readFileSync('hooks/useExprHost.tsx', 'utf8');
  assert.match(host, /onAttempt: on \? onAttempt : undefined, slot: on \? slot : undefined/, 'no reports / no add button in the check screen when off');
  assert.match(host, /const inp = on && tg \?/, 'no 「我也想这样说」 when off');
  assert.match(host, /if \(!on \|\| !key \|\| !id\) return undefined;/, 'no exposure recorder when off');
  assert.match(readFileSync('components/MyExprSlot.tsx', 'utf8'), /return on \?/, 'no home block when off');
});

await test('no saved lines, no AI set up (no phrase cache): an expression still makes a real reply item', () => {
  const it = X.exprItem(expr, mat({ turns: undefined }), seenFrom(entry([[0, 400]])));
  assert.equal(it.mode, 'reply');
  assert.ok(it.question.length > 0 && it.clip, 'a question with sound');
  assert.equal(it.target.text.toLowerCase(), 'la verdad es que', 'the target is the expression as said in the source');
});

console.log(`test-speak-expr-exposure: ${n} passed`);
