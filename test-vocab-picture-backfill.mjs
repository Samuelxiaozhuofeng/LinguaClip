/**
 * 个人词汇脑看图词回填的纯函数（utils/vocabPictureBackfill.ts）：
 * 带冠词的图片词按裸词入账（der Tisch → tisch，不被当成两个词）；增量回填不降级，
 * 也不推翻用户在建卡之后的操作（比如之后又查了这个词）。
 * Run with: node test-vocab-picture-backfill.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const out = join(tmpdir(), `vocab-picture-backfill-${process.pid}.mjs`);
await build({
  stdin: {
    contents: "export * from './utils/vocabPictureBackfill.ts';",
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
});
const M = await import(out);

const card = (over) => ({
  id: 'c1', deck: 'word', videoId: 'img-de-0000', word: 'der Tisch', text: 'Der Tisch ist groß.',
  createdAt: 1000, fsrs: { stability: 1 }, ...over,
});

// 1. 冠词不进词条：只入账裸词。
const byLang = M.collectPictureVocabEntries([card({})], 'dev');
assert.deepEqual(Object.keys(byLang.de ?? {}).length, 1);
assert.ok(!Object.keys(byLang.de).some(k => k.includes(' ')), `lemma must not contain the article: ${Object.keys(byLang.de)}`);

// 2. 用户在建卡之后又有操作（时间更晚）→ 不被回填盖掉；更早的低等级记录照常升级。
const lemma = Object.keys(byLang.de)[0];
const cand = byLang.de[lemma]; // [rank 2, ts 1000, ...]
const later = { bases: {}, deltas: { de: { entries: { [lemma]: [1, 5000, 'dev', 0, 0, ''] } } } };
assert.deepEqual(M.mergePictureBackfillIntoDeltas(later, byLang), {});
const earlier = { bases: {}, deltas: { de: { entries: { [lemma]: [1, 500, 'dev', 0, 0, ''] } } } };
const up = M.mergePictureBackfillIntoDeltas(earlier, byLang);
assert.equal(up.de[lemma][0], cand[0]);

// 3. 已是更高等级 → 不降级。
const known = { bases: {}, deltas: { de: { entries: { [lemma]: [3, 10, 'dev', 0, 0, ''] } } } };
assert.deepEqual(M.mergePictureBackfillIntoDeltas(known, byLang), {});

console.log('PASS: test-vocab-picture-backfill');
