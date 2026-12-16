/**
 * Checks utils/wordTimesJa.ts + utils/wordAlign.ts (docs/relisten.md 2c): Japanese word times matched by reading when the
 * letters do not line up (ひま ↔ 暇), the line read as written; only one run wholly within the line ±0.25 s counts.
 * Run with: node test-word-times-ja.mjs
 *
 * Bundles the real modules; the Tauri side is stubbed to read kuromoji's dictionary out of node_modules.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `word-times-ja-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/wordTimesJa.ts'; export * from './utils/listenSpan.ts'; export * from './utils/wordAudio.ts'; export * from './utils/textTokenizer.ts'; export { loadJa } from './utils/japanese.ts'; export { spokenVsWritten } from './utils/markBreakdownPure.ts';", resolveDir: process.cwd(), loader: 'ts' },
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
          export const onJaDictProgress = async () => () => {};
          export const readCacheText = async () => null; export const clipPath = async f => f;
          export const cutClip = async () => ({ file: '', image: null });`,
        resolveDir: process.cwd(),
      }));
    },
  }],
});
const M = await import(out);
const { listenWindow, locateWord, jaSpans, jaRetry, tokenizeText, TokenType } = M;
const units = text => tokenizeText(text).filter(t => t.type === TokenType.WORD).map(t => t.value);
const W = (...xs) => xs.map(([w, from, to]) => ({ w, from, to }));
const line = { start: 0, end: 2 };
const all = u => ({ from: 0, to: u.length - 1 });

const himaWords = W(['今日', 0, 400], ['は', 400, 600], ['ひま', 600, 1000], ['です', 1000, 1400]);
const himaText = '今日は暇です';

// 1. Dictionary not loaded: no reading match — the same as before 2c (mismatch, locateWord not exact).
assert.equal(jaSpans(himaText, [himaText], [{ w: 'x', from: 0, to: 1 }], 2), null);
assert.equal(listenWindow(line, [himaText], all([himaText]), himaWords, jaRetry(himaText)).kind, 'mismatch');
assert.equal(locateWord({ text: himaText, startTime: 0, endTime: 2 }, '暇', himaWords).exact, false);

assert.equal(await M.loadJa(), true);

// 2. ひま (whisper) ↔ 暇 (subtitles): by reading = exact, the unit lands on whisper's ひま.
{
  const u = units(himaText);
  assert.equal(listenWindow(line, u, all(u), himaWords).kind, 'mismatch', 'letters alone still fail');
  const i = u.findIndex(x => x.includes('暇'));
  const win = listenWindow(line, u, { from: i, to: i }, himaWords, jaRetry(himaText));
  assert.equal(win.kind, 'exact');
  assert.ok(win.from >= 0.4 && win.from <= 0.6, `暇 starts at ~0.6 s, got ${win.from}`);
  const spot = locateWord({ text: himaText, startTime: 0, endTime: 2 }, '暇', himaWords);
  assert.equal(spot.exact, true, 'word sound: 暇 = whisper ひま, both ends whisper word ends');
  assert.ok(spot.from > 0.45 && spot.to < 1.2, JSON.stringify(spot));
}
// The other way round: subtitles in kana, whisper in kanji.
{
  const text = '今日はひまです';
  const u = units(text);
  assert.equal(listenWindow(line, u, all(u), W(['今日', 0, 400], ['は', 400, 600], ['暇', 600, 1000], ['です', 1000, 1400]), jaRetry(text)).kind, 'exact');
}

// 3. Kanji ↔ kana mixed both ways (私 ↔ わたし, がくせい ↔ 学生).
{
  const text = 'わたしは学生です';
  const u = units(text);
  const w = W(['私', 0, 300], ['は', 300, 500], ['がくせい', 500, 1100], ['です', 1100, 1500]);
  assert.equal(listenWindow(line, u, all(u), w).kind, 'mismatch');
  assert.equal(listenWindow(line, u, all(u), w, jaRetry(text)).kind, 'exact');
}

// 4. One whisper word across two subtitle units: matched; an edge inside it gets the mid-word room.
{
  const text = '今日はいい天気ですね';
  const u = units(text);
  const w = W(['きょうはいい', 0, 800], ['天気', 800, 1300], ['ですね', 1300, 1800]);
  const spans = jaSpans(text, u, w.map(x => ({ w: x.w, from: x.from / 2000, to: x.to / 2000 })), 2);
  assert.ok(spans && spans.length === u.length, `units ${JSON.stringify(u)}`);
  const win = listenWindow(line, u, { from: 0, to: 0 }, w, jaRetry(text));
  assert.equal(win.kind, 'exact');
  assert.ok(Math.abs(spans[0][1] - 800 * 4 / 6 / 2000) < 1e-6, `今日は ends 4/6 into きょうはいい, got ${spans[0][1]}`);
  // 0 .. 0.533 s + lead / tail + mid-word room, pushed back in at the line start
  assert.ok(Math.abs(win.to - win.from - (0.533 + 0.08 + 0.12 + 0.2)) < 0.01, JSON.stringify(win));
}

// 5. Readings differ too (あした vs 今日): still an honest guess.
{
  const u = units(himaText);
  const w = W(['あした', 0, 400], ['は', 400, 600], ['ひま', 600, 1000], ['です', 1000, 1400]);
  assert.equal(listenWindow(line, u, all(u), w, jaRetry(himaText)).kind, 'mismatch');
  assert.equal(locateWord({ text: himaText, startTime: 0, endTime: 2 }, '暇', w).exact, false);
}

// 6. Western lines never take the reading path, even with the dictionary loaded.
{
  const u = ['I', 'wanna', 'go'];
  const w = W(['I', 0, 200], ['want', 200, 500], ['to', 500, 700], ['go', 700, 1000]);
  assert.equal(jaSpans('I wanna go', u, w, 2), null);
  assert.deepEqual(listenWindow(line, u, all(u), w, jaRetry('I wanna go')), listenWindow(line, u, all(u), w));
}

// 7. By reading, a run counts only when it lies wholly within the line ±0.25 s, and is the only such run.
// (Kana subtitles matched by letters keep the old rule — nearest start — on purpose: docs/relisten.md 已知局限.)
{
  const ln = { start: 10, end: 11 };
  const text = '箸です';
  const u = units(text);
  // A homophone in the line before (はしです at 9.65–9.98 s) must not stand in for this line's own (10.40 s on).
  const prevAndOwn = W(['はし', 9650, 9800], ['です', 9800, 9980], ['はし', 10400, 10700], ['です', 10700, 10950]);
  const win = listenWindow(ln, u, all(u), prevAndOwn, jaRetry(text));
  assert.equal(win.kind, 'exact');
  assert.ok(win.from > 10.3, `own run starts at 10.40 s, got ${win.from}`);
  const spot = locateWord({ text, startTime: 10, endTime: 11 }, '箸', prevAndOwn);
  assert.equal(spot.exact, true);
  assert.ok(spot.from > 10.3 && spot.from < 10.4, `word sound from ${spot.from}`);
  // Only the line before says it (this line says かわです) — also when it runs on into the line (to 10.12 s):
  // an honest guess, and 字幕写的是… shows.
  for (const end of [9980, 10120]) {
    const prevOnly = W(['はし', 9650, 9800], ['です', 9800, end], ['かわ', 10400, 10700], ['です', 10700, 10950]);
    assert.equal(listenWindow(ln, u, all(u), prevOnly, jaRetry(text)).kind, 'mismatch', `prev to ${end}`);
    assert.equal(locateWord({ text, startTime: 10, endTime: 11 }, '箸', prevOnly).exact, false, `prev to ${end}`);
    assert.deepEqual(M.spokenVsWritten(text, 10, 11, prevOnly), { written: text, spoken: 'かわです' }, `prev to ${end}`);
  }
  // Inside the slack on both sides = the line's own (whisper drift); a hair past it = a guess.
  assert.equal(listenWindow(ln, u, all(u), W(['はし', 9760, 10300], ['です', 10300, 11240]), jaRetry(text)).kind, 'exact');
  assert.equal(listenWindow(ln, u, all(u), W(['はし', 9740, 10300], ['です', 10300, 11000]), jaRetry(text)).kind, 'mismatch');
  assert.equal(listenWindow(ln, u, all(u), W(['はし', 10000, 10300], ['です', 10300, 11260]), jaRetry(text)).kind, 'mismatch');
  // Two runs both inside the line: cannot tell which = a guess.
  assert.equal(listenWindow(ln, u, all(u), W(['はし', 10000, 10200], ['です', 10200, 10450], ['はし', 10500, 10700], ['です', 10700, 10950]), jaRetry(text)).kind, 'mismatch');
}

// 8. A lookup that cuts the line keeps the whole line's reading: 日本 | 人です is にっぽん | じんです, not ひとです.
{
  const text = '日本人です';
  const w = W(['にっぽん', 0, 500], ['じん', 500, 800], ['です', 800, 1200]);
  const spot = locateWord({ text, startTime: 0, endTime: 2 }, '日本', w);
  assert.equal(spot.exact, true, JSON.stringify(spot));
  assert.ok(spot.to > 0.55 && spot.to < 0.7, JSON.stringify(spot));
  // A cut that cannot be placed in the reading (日 | 本 | 人です): still a guess.
  assert.equal(locateWord({ text, startTime: 0, endTime: 2 }, '本', w).exact, false);
  // Kana / okurigana cuts map exactly: 食べ | ました.
  const t2 = '食べました';
  const w2 = W(['たべ', 0, 500], ['ました', 500, 1200]);
  assert.equal(locateWord({ text: t2, startTime: 0, endTime: 2 }, '食べ', w2).exact, true);
}

// 9. A long line that matches nothing: comes back (no runaway), as an honest guess; same answer twice (cached).
{
  const text = 'あいうえお'.repeat(60) + '。';
  const u = units(text);
  const w = Array.from({ length: 300 }, (_, i) => ({ w: 'あいうえ', from: i * 6, to: i * 6 + 6 }));
  const a = listenWindow({ start: 0, end: 2 }, u, all(u), w, jaRetry(text));
  assert.equal(a.kind, 'mismatch');
  assert.deepEqual(listenWindow({ start: 0, end: 2 }, u, all(u), w, jaRetry(text)), a);
}

// 10. Evidence that disagrees about a cut = a guess: 借物 (かりもの) read alone is か|りもの from the left, かり|もの from the right.
{
  const text = '借物です';
  for (const w of [W(['かりもの', 0, 800], ['です', 800, 1200]), W(['か', 0, 200], ['りもの', 200, 800], ['です', 800, 1200])]) {
    const said = w.map(x => x.w).join('|');
    assert.equal(locateWord({ text, startTime: 0, endTime: 2 }, '物', w).exact, false, said);
    assert.equal(locateWord({ text, startTime: 0, endTime: 2 }, '借', w).exact, false, said);
  }
  assert.equal(locateWord({ text, startTime: 0, endTime: 2 }, '借物', W(['かりもの', 0, 800], ['です', 800, 1200])).exact, true, 'no cut inside: still exact');
}

// 11. The line is read as written, punctuation and spaces included: 日本、人です is にっぽん、ひとです — not にっぽん|じん|です.
{
  const text = '日本、人です';
  const w = W(['にっぽん', 0, 500], ['じん', 500, 800], ['です', 800, 1200]);
  const u = units(text);
  for (let i = 0; i < u.length; i++) assert.equal(listenWindow(line, u, { from: i, to: i }, w, jaRetry(text)).kind, 'mismatch', `strip unit ${u[i]}`);
  assert.equal(listenWindow(line, u, all(u), w, jaRetry(text)).kind, 'mismatch', 'whole line');
  for (const word of ['日本', '人', 'です']) assert.equal(locateWord({ text, startTime: 0, endTime: 2 }, word, w).exact, false, word);
  assert.notEqual(M.spokenVsWritten(text, 0, 2, w), null, '字幕写的是… shows');
  // What it does say (にっぽん ひと です) lines up, through the strip and the word sound alike.
  const said = W(['にっぽん', 0, 500], ['ひと', 500, 800], ['です', 800, 1200]);
  assert.equal(listenWindow(line, u, all(u), said, jaRetry(text)).kind, 'exact');
  assert.equal(locateWord({ text, startTime: 0, endTime: 2 }, '人', said).exact, true);
  // A space reads the same way: 日本 人です.
  assert.equal(locateWord({ text: '日本 人です', startTime: 0, endTime: 2 }, '人', w).exact, false);
}

// 12. The cache tells timed words apart even when their text holds control characters: joined with \u0003 / \u0004,
// あ(0–1) + い(0–1) and the single word 'あ\u00030\u00031\u0004い'(0–1) made the same key.
{
  const text = 'あい';
  const two = [{ w: 'あ', from: 0, to: 1 }, { w: 'い', from: 0, to: 1 }];
  const one = [{ w: 'あ\u00030\u00031\u0004い', from: 0, to: 1 }];
  const e1 = [], e2 = [];
  assert.notEqual(jaSpans(text, ['あ', 'い'], two, 2, e1), null);
  assert.deepEqual(e1, [true, true]);
  assert.equal(jaSpans(text, ['あ', 'い'], one, 2, e2), null, 'its reading has the digits: no match, not the cached one');
  assert.deepEqual(e2, []);
}

console.log('word-times-ja: all checks passed');
