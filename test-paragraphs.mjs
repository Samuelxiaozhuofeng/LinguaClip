/**
 * 读字幕「文章」排版的自然段切分（utils/paragraphs.ts，docs/reader.md）：只在句末标点后断段，
 * 遇 >2 秒停顿或满约 4 句才断；逗号 / 无标点一律接下一条；每条字幕原样保留、顺序不变。Run: node test-paragraphs.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `paragraphs-${process.pid}.mjs`);
await build({
  stdin: { contents: `export { buildParagraphs, endsSentence, sentenceCount } from './utils/paragraphs.ts';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
});
const M = await import(out);

let id = 0;
const L = (start, end, text) => ({ id: ++id, startTime: start, endTime: end, text });
const ids = paras => paras.map(p => p.map(l => l.id));

// Sentence ends
assert.equal(M.endsSentence('Eso es un error.'), true);
assert.equal(M.endsSentence('¿Qué pasa?'), true);
assert.equal(M.endsSentence('¡Vamos!'), true);
assert.equal(M.endsSentence('y luego…'), true);
assert.equal(M.endsSentence('"Hola."'), true, 'closing quote after the period still ends');
assert.equal(M.endsSentence('cuando hacen una predicción,'), false);
assert.equal(M.endsSentence('lo comparan con sus datos'), false);
assert.equal(M.endsSentence('今日はいい天気です。'), true, 'Japanese 。');
assert.equal(M.endsSentence('本当？'), true);
assert.equal(M.endsSentence('そして、'), false);
assert.equal(M.sentenceCount('Eso es un error. Cosa que no hacen.'), 2, 'two sentences in one line');
assert.equal(M.sentenceCount('3.5 millones'), 0, 'a decimal point is not a sentence end');

// Comma / no punctuation always runs on, even across a long pause
{
  const a = L(0, 2, 'Otra diferencia entre los modelos,'), b = L(6, 8, 'es que los modelos de supervisión'), c = L(8.2, 10, 'lo comparan con sus datos.');
  assert.deepEqual(ids(M.buildParagraphs([a, b, c])), [[a.id, b.id, c.id]]);
}
// A sentence end followed by a >2s pause closes the paragraph; ≤2s keeps it going
{
  const a = L(0, 2, 'Primera frase.'), b = L(3, 5, 'Segunda frase.'), c = L(7.5, 9, 'Tercera frase.'), d = L(9.5, 11, 'Cuarta,');
  assert.deepEqual(ids(M.buildParagraphs([a, b, c, d])), [[a.id, b.id], [c.id, d.id]]);
}
// About 4 sentences close the paragraph even without a pause (only after a sentence end)
{
  const ls = [L(0, 1, 'Uno.'), L(1, 2, 'Dos.'), L(2, 3, 'Tres, y'), L(3, 4, 'cuatro.'), L(4, 5, 'Cinco.'), L(5, 6, 'Seis.')];
  const p = M.buildParagraphs(ls);
  // Uno. Dos. Tres, y cuatro. Cinco. = 4 sentences → closes after Cinco.
  assert.deepEqual(ids(p), [[ls[0].id, ls[1].id, ls[2].id, ls[3].id, ls[4].id], [ls[5].id]]);
}
// A line holding two sentences counts as two
{
  const ls = [L(0, 1, 'Eso es un error. Cosa que no hacen.'), L(1, 2, 'Tres. Cuatro.'), L(2, 3, 'Cinco.')];
  assert.deepEqual(ids(M.buildParagraphs(ls)), [[ls[0].id, ls[1].id], [ls[2].id]]);
}
// Unpunctuated captions: never split before 12 lines; after that a long pause may close one
{
  const ls = Array.from({ length: 15 }, (_, i) => L(i * 3, i * 3 + 0.5, `palabra ${i}`)); // every gap 2.5s
  const p = M.buildParagraphs(ls);
  assert.equal(p[0].length, 12, 'first run-on paragraph holds 12 lines');
  assert.equal(p.flat().length, 15);
}
// Every line kept once, same order, same objects (the page locates lines by these)
{
  const ls = [L(0, 1, 'A.'), L(5, 6, 'b,'), L(6, 7, 'c.'), L(20, 21, 'D'), L(21, 22, 'e!')];
  const p = M.buildParagraphs(ls);
  assert.deepEqual(p.flat(), ls);
  assert.ok(p.flat().every((l, i) => l === ls[i]));
}
assert.deepEqual(M.buildParagraphs([]), []);
console.log('test-paragraphs ok');
