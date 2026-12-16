/**
 * Checks the mark-replay dictation's whole-line Japanese judge (utils/jaWholeJudge.ts, docs/relisten.md 2b).
 * Run with: node test-ja-whole-judge.mjs
 *
 * Bundles the real modules; readings come from the real kuromoji dictionary in node_modules
 * (the Tauri side is stubbed as in test-japanese.mjs). The pure diff is also checked with a
 * reading passed in by hand, and with none (dictionary not loaded = text only).
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `ja-whole-judge-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/jaWholeJudge.ts'; export { loadJa, readingOf, jaReady } from './utils/japanese.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-desktop',
    setup(b) {
      b.onResolve({ filter: /\/desktop$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `import { readFileSync } from 'node:fs';
          export const jaDictStatus = async () => ({ installed: true, dir: 'node_modules/kuromoji/dict', bytes: 0 });
          export const readBinaryFile = async p => new Uint8Array(readFileSync(p));
          export const installJaDict = async () => {}; export const removeJaDict = async () => {};
          export const onJaDictProgress = async () => () => {};`,
        resolveDir: process.cwd(),
      }));
    },
  }],
});
const J = await import(out);
const line = (parts) => parts.map(p => (p.kind === 'ok' ? p.ch : p.kind === 'miss' ? `[${p.ch}]` : `(${p.ch})`)).join('');

// 1. Text only (dictionary not loaded): spaces, punctuation, width and katakana don't count.
assert.equal(J.jaNorm('今日は、いい 天気ですね！'), '今日はいい天気ですね');
assert.equal(J.jaNorm('ｶﾀｶﾅ　テスト。'), 'かたかなてすと');
let r = J.judgeJaWhole('今日はいい天気ですね', '今日は、いい天気ですね。');
assert.equal(r.correct, true);
assert.equal(r.base, 'text');
assert.ok(r.parts.every(p => p.kind === 'ok'));
assert.equal(J.judgeJaWhole(' 今日は いい天気ですね ！', '今日は、いい天気ですね。').correct, true);
assert.equal(J.judgeJaWhole('コーヒーを飲む', 'こーひーを飲む').correct, true, 'katakana and hiragana are one');
// Kana for kanji is wrong without a reading to compare with.
assert.equal(J.judgeJaWhole('きょうはいいてんきですね', '今日はいい天気ですね').correct, false);

// 2. Empty (or only punctuation / spaces): not judged.
r = J.judgeJaWhole('  、。 ', '今日はいい天気ですね');
assert.equal(r.empty, true);
assert.equal(r.correct, false);
assert.equal(J.judgeJaWhole('', 'はい').empty, true);

// 3. A wrong character: the diff marks what was missed and what was extra (LCS).
r = J.judgeJaWhole('今日はいい天気でした', '今日はいい天気ですね');
assert.equal(r.correct, false);
assert.equal(r.parts.filter(p => p.kind === 'ok').map(p => p.ch).join(''), '今日はいい天気で');
assert.deepEqual(r.parts.filter(p => p.kind === 'miss').map(p => p.ch), ['す', 'ね']);
assert.deepEqual(r.parts.filter(p => p.kind === 'extra').map(p => p.ch), ['し', 'た']);
// A dropped particle: one miss, nothing extra.
r = J.judgeJaWhole('お茶飲む', 'お茶を飲む');
assert.equal(line(r.parts), 'お茶[を]飲む');
assert.equal(line(J.charDiff('', 'はい')), '[は][い]');
assert.equal(line(J.charDiff('はい', '')), '(は)(い)');

// 4. A reading passed in by hand: kana for the whole line counts; the diff is drawn against the
//    side the learner was closer to.
const fake = s => ({ '今日はいい天気ですね。': 'きょうはいいてんきですね', '今日はいい天気ですね': 'きょうはいいてんきですね', 'きょうはいいてんきですね': 'きょうはいいてんきですね' })[s];
r = J.judgeJaWhole('きょうはいいてんきですね', '今日はいい天気ですね。', fake);
assert.equal(r.correct, true);
assert.ok(r.parts.every(p => p.kind === 'ok'));
assert.equal(r.parts.map(p => p.ch).join(''), '今日はいい天気ですね', 'a right answer shows the line as written');
r = J.judgeJaWhole('きょうはいいてんきでした', '今日はいい天気ですね。', s => fake(s) ?? undefined);
assert.equal(r.correct, false);
assert.equal(r.base, 'reading');
assert.equal(r.parts.filter(p => p.kind === 'ok').map(p => p.ch).join(''), 'きょうはいいてんきで');
// No reading for the line (returns undefined): text only.
assert.equal(J.judgeJaWhole('きょうはいいてんきですね', '今日はいい天気ですね', () => undefined).correct, false);

// 5. The real dictionary: kana, kanji, mixed writing all right; a wrong word is not.
assert.equal(await J.loadJa(), true);
assert.equal(J.jaReady(), true);
const target = '昨日、友達と映画を見ました。';
for (const typed of ['昨日友達と映画を見ました', 'きのうともだちとえいがをみました', '昨日ともだちと映画をみました', 'キノウ トモダチト エイガヲ ミマシタ']) {
  assert.equal(J.judgeJaWhole(typed, target, J.readingOf).correct, true, typed);
}
r = J.judgeJaWhole('きのうともだちとえいがをみます', target, J.readingOf);
assert.equal(r.correct, false);
assert.equal(r.base, 'reading');
assert.ok(r.parts.some(p => p.kind === 'miss') && r.parts.some(p => p.kind === 'extra'));
r = J.judgeJaWhole('昨日友達と映画を見ます', target, J.readingOf);
assert.equal(r.correct, false);
assert.equal(r.base, 'text');

console.log('ja-whole-judge: all checks passed');
