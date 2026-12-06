/**
 * Checks "this episode's keywords": the AI's references are checked against the lines
 * (English, Chinese, Japanese), broken answers throw, and the saved file must still fit
 * the subtitles. utils/keywordPrep.ts (docs/keywords.md). Run with: node test-keywords.mjs
 *
 * Bundles the real module (stubbing Tauri) instead of re-typing the logic.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `keywords-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export { findWord, parseKeywordResponse, parseKeywordCache, keywordPrompt } from './utils/keywordPrep.ts'; export { hashSrt } from './utils/aiDrills.ts';`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  define: { 'process.env.ROUTER9_BASE_URL': '""', 'process.env.ROUTER9_BASE_KEY': '""' },
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `const no = () => { throw new Error('tauri'); };
          export const fetch = globalThis.fetch, invoke = no, convertFileSrc = no, open = no, save = no, readTextFile = no,
            exists = no, readFile = no, listen = no, homeDir = no, join = no, getCurrentWebview = no, getCurrentWindow = no, openUrl = no, revealItemInDir = no,
            check = no, relaunch = no, getVersion = no;`,
      }));
    },
  }],
});
const { findWord, parseKeywordResponse, parseKeywordCache, keywordPrompt, hashSrt } = await import(out);

const lines = [
  { text: 'Running late again, she ran to the station.', startTime: 1, endTime: 4 },
  { text: '今日はとても忙しかったです。', startTime: 5, endTime: 7 },
  { text: '这个问题其实很复杂。', startTime: 8, endTime: 10 },
];
const ask = words => JSON.stringify({ summary: 'Two sentences.', words });

// Whole words only for Latin letters, any case; substrings for CJK.
assert.equal(findWord(lines[0].text, 'ran'), 24);
assert.equal(findWord(lines[0].text, 'running'), 0);
assert.equal(findWord(lines[0].text, 'run'), -1);
assert.equal(findWord(lines[1].text, '忙しかった'), 6);
assert.equal(findWord(lines[2].text, '复杂'), 7);

// 1. Words are checked against their own line; made-up words, wrong line numbers and repeats go.
{
  const res = parseKeywordResponse('```json\n' + ask([
    { line: 0, word: 'running late', meaning: '要迟到', note: '口语' },
    { line: 0, word: 'sprinted', meaning: '冲刺' },         // not in the line
    { line: 2, word: '忙しかった', meaning: 'busy' },      // wrong line
    { line: 9, word: 'station' },                           // out of range
    { line: 1.5, word: 'とても' },                          // not an integer
    { line: 1, word: '忙しかった', meaning: '很忙', note: '形容词过去式' },
    { line: 2, word: '复杂', meaning: '复杂' },
    { line: 0, word: 'Running Late' },                      // same word again
  ]) + '\n```', lines);
  assert.equal(res.summary, 'Two sentences.');
  assert.deepEqual(res.words.map(w => [w.line, w.word, w.at, w.start]), [[0, 'Running late', 0, 1], [1, '忙しかった', 6, 5], [2, '复杂', 7, 8]]);
  assert.equal(res.words[0].meaning, '要迟到');
  assert.equal(res.words[2].note, '');
}

// 2. Broken answers throw — never "no keywords".
assert.throws(() => parseKeywordResponse('not json', lines));
assert.throws(() => parseKeywordResponse(JSON.stringify({ words: [{ line: 0, word: 'ran' }] }), lines)); // no summary
assert.throws(() => parseKeywordResponse(ask([{ line: 0, word: 'flew' }]), lines)); // nothing left
assert.throws(() => parseKeywordResponse(JSON.stringify({ summary: 'x', words: 'ran' }), lines));

// 3. At most 15, long texts cut.
{
  const many = Array.from({ length: 30 }, (_, i) => ({ line: 0, word: ['Running', 'late', 'again', 'she', 'ran', 'to', 'the', 'station'][i % 8] + (i < 8 ? '' : 'x') }));
  const longText = 'a'.repeat(200);
  const res = parseKeywordResponse(JSON.stringify({ summary: longText + longText, words: [{ line: 0, word: 'ran', meaning: longText, note: longText }, ...many] }), lines);
  assert.ok(res.words.length <= 15);
  assert.equal(res.summary.length, 300);
  assert.equal(res.words[0].meaning.length, 40);
  assert.equal(res.words[0].note.length, 80);
}

// 4. The saved file must fit these subtitles.
{
  const srt = hashSrt(lines.map(l => l.text).join('\n'));
  const words = parseKeywordResponse(ask([{ line: 0, word: 'ran' }, { line: 2, word: '复杂' }]), lines).words;
  const file = { v: 1, srt, lang: 'zh', summary: 's', words };
  assert.equal(parseKeywordCache(JSON.stringify(file), lines).words.length, 2);
  assert.equal(parseKeywordCache(JSON.stringify({ ...file, srt: 'other' }), lines), null);
  assert.equal(parseKeywordCache(JSON.stringify({ ...file, v: 2 }), lines), null);
  assert.equal(parseKeywordCache('{broken', lines), null);
  assert.equal(parseKeywordCache(null, lines), null);
  const moved = { ...file, words: [{ ...words[0], at: 3 }, words[1]] }; // one no longer where it was
  assert.deepEqual(parseKeywordCache(JSON.stringify(moved), lines).words.map(w => w.word), ['复杂']);
  assert.equal(parseKeywordCache(JSON.stringify({ ...file, words: [{ ...words[0], start: 2 }] }), lines), null);
  // Wrong field types (a hand-edited or damaged file): that item goes; none left = no file.
  const bad = [{ ...words[0], meaning: { x: 1 } }, { ...words[0], note: null }, { ...words[0], line: '0' }, { ...words[0], at: 1.5 },
    { ...words[0], start: '1' }, { ...words[0], word: 7 }, null, 'ran', words[1]];
  assert.deepEqual(parseKeywordCache(JSON.stringify({ ...file, words: bad }), lines).words.map(w => w.word), ['复杂']);
  assert.equal(parseKeywordCache(JSON.stringify({ ...file, words: bad.slice(0, 8) }), lines), null);
  assert.equal(parseKeywordCache(JSON.stringify({ ...file, summary: { a: 1 } }), lines), null);
  assert.equal(parseKeywordCache(JSON.stringify({ ...file, words: [{ ...words[0], extra: '<b>' }] }), lines).words[0].extra, undefined);
}

// 5. The prompt numbers lines in subtitle order and asks for the interface language.
assert.match(keywordPrompt(lines, 'zh'), /\n0\tRunning late again/);
assert.match(keywordPrompt(lines, 'zh'), /简体中文/);
assert.match(keywordPrompt(lines, 'en'), /English/);

// 6. A7-4: In-flight prepareKeywords job tracks subtitle hash & target language; editing subtitles or switching lang starts a new job.
{
  const ls = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: k => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => { ls.set(k, String(v)); },
    removeItem: k => { ls.delete(k); },
  };
  ls.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123456', model: 'm' }));
  ls.set('linguaclip_lang', 'zh');
  globalThis.__kwCache = new Map();

  const jobOut = join(tmpdir(), `keywords-job-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export { prepareKeywords } from './utils/keywordPrep.ts'; export { setLang } from './utils/i18n.ts';`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: jobOut,
    logLevel: 'error',
    plugins: [{
      name: 'stub-kw-job',
      setup(b) {
        b.onResolve({ filter: /\/desktop$|^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            export const readCacheText = async (id, kind) => globalThis.__kwCache.get(id + '.' + kind) ?? null;
            export const writeCacheText = async (id, kind, text) => { globalThis.__kwCache.set(id + '.' + kind, text); };
            export const fetch = (...a) => globalThis.__kwFetch(...a);
            export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
            export const installJaDict = async () => {};
            export const removeJaDict = async () => {};
            export const readBinaryFile = async () => new Uint8Array();
            export const onJaDictProgress = async () => () => {};
          `,
        }));
      },
    }],
  });

  const KJ = await import(jobOut);
  try {
    const srtOld = '1\n00:00:01,000 --> 00:00:03,000\nShe ran to the station quickly.';
    const srtNew = '1\n00:00:01,000 --> 00:00:03,000\nThis ubiquitous concept matters today.';
    const resolvers = [];
    const prompts = [];
    globalThis.__kwFetch = (_u, init) => new Promise(resolve => {
      prompts.push(JSON.parse(init.body).messages[0].content);
      resolvers.push(payload => resolve({
        ok: true,
        text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
      }));
    });

    const k1 = KJ.prepareKeywords('kw-a7-4', srtOld);
    assert.equal(KJ.prepareKeywords('kw-a7-4', srtOld), k1, 'A7-4 keywords: identical subtitles & lang still reuse in-flight job');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(prompts.length, 1, 'A7-4 keywords: first job sent AI request');

    const k2 = KJ.prepareKeywords('kw-a7-4', srtNew);
    assert.notEqual(k2, k1, 'A7-4 keywords: edited subtitles must start a new in-flight job');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(prompts.length, 2, 'A7-4 keywords: second job sent AI request for edited subtitles');
    assert.ok(prompts[1].includes('ubiquitous'), 'A7-4 keywords: second request uses edited subtitles');

    resolvers[1]({ summary: 'New summary.', words: [{ line: 0, word: 'ubiquitous', meaning: '无处不在的', note: '' }] });
    const res2 = await k2;
    resolvers[0]({ summary: 'Old summary.', words: [{ line: 0, word: 'station', meaning: '车站', note: '' }] });
    const res1 = await k1;
    assert.equal(res1, null, 'A7-4 keywords: superseded old job returns null');
    assert.equal(res2?.words[0]?.word, 'ubiquitous');
    const saved = JSON.parse(globalThis.__kwCache.get('kw-a7-4.keywords'));
    assert.equal(saved.words[0].word, 'ubiquitous', 'A7-4 keywords: stale job did not overwrite cache');

    // Target UI language changed while in flight -> must NOT reuse old language job!
    resolvers.length = 0;
    prompts.length = 0;
    const kZh = KJ.prepareKeywords('kw-a7-4-lang', srtOld);
    await new Promise(r => setTimeout(r, 15));
    KJ.setLang('en');
    const kEn = KJ.prepareKeywords('kw-a7-4-lang', srtOld);
    assert.notEqual(kEn, kZh, 'A7-4 keywords: changing target language must not reuse in-flight job');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes('English'));
    resolvers[1]({ summary: 'English summary.', words: [{ line: 0, word: 'station', meaning: 'stop', note: '' }] });
    resolvers[0]({ summary: '中文摘要。', words: [{ line: 0, word: 'station', meaning: '车站', note: '' }] });
    const resEn = await kEn;
    await kZh;
    assert.equal(resEn?.lang, 'en');

    // Same text, only the times changed while in flight -> new job; result and file carry the new times.
    resolvers.length = 0;
    prompts.length = 0;
    const srtEarly = '1\n00:00:01,000 --> 00:00:03,000\nWe met at the station yesterday.';
    const srtLate = '1\n00:00:08,000 --> 00:00:10,000\nWe met at the station yesterday.';
    const kEarly = KJ.prepareKeywords('kw-a7-4-time', srtEarly);
    await new Promise(r => setTimeout(r, 15));
    const kLate = KJ.prepareKeywords('kw-a7-4-time', srtLate);
    assert.notEqual(kLate, kEarly, 'A7-4 keywords: re-timed subtitles must start a new in-flight job');
    await new Promise(r => setTimeout(r, 15));
    resolvers[1]({ summary: 'S.', words: [{ line: 0, word: 'station', meaning: 'stop', note: '' }] });
    resolvers[0]({ summary: 'S.', words: [{ line: 0, word: 'station', meaning: 'stop', note: '' }] });
    const resLate = await kLate;
    assert.equal(await kEarly, null);
    assert.equal(resLate?.words[0]?.start, 8, 'A7-4 keywords: re-timed job returns the new start');
    assert.equal(JSON.parse(globalThis.__kwCache.get('kw-a7-4-time.keywords')).words[0].start, 8, 'A7-4 keywords: written file has the new start');
  } finally {
    globalThis.localStorage = prevLS;
  }
}

console.log('keywords ok');
