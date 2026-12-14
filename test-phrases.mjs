/**
 * Checks the reader's "this episode's phrases": batches split on whole lines, the AI's
 * references are checked against their line and batch, broken answers throw, and the saved
 * file must still fit the subtitles. utils/phrasePrep.ts (docs/phrases.md). Run with: node test-phrases.mjs
 *
 * Bundles the real module (stubbing Tauri) instead of re-typing the logic.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `phrases-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export { phraseBatches, parsePhraseResponse, parsePhraseCache, phrasePrompt } from './utils/phrasePrep.ts'; export { hashSrt } from './utils/aiDrills.ts';`,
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
const { phraseBatches, parsePhraseResponse, parsePhraseCache, phrasePrompt, hashSrt } = await import(out);

const lines = [
  { text: "We'll speak no more of it and let's crack on with the show.", startTime: 99, endTime: 102 },
  { text: 'I picked it up on the way.', startTime: 104, endTime: 106 },
  { text: '他终于把这件事搞定了。', startTime: 107, endTime: 109 },
  { text: 'Pick it up!', startTime: 110, endTime: 111 },
];
const ask = items => JSON.stringify({ items });

// Batches: whole lines, about n words each, covering every line once.
{
  assert.deepEqual(phraseBatches(lines, 1000), [[0, 4]]);
  // 13 words; 7 + 6 (11 CJK chars); then a 3-word tail: under a quarter of 13 joins the batch before, of 8 it stays.
  assert.deepEqual(phraseBatches(lines, 13), [[0, 1], [1, 4]]);
  assert.deepEqual(phraseBatches(lines, 8), [[0, 1], [1, 3], [3, 4]]);
  const many = Array.from({ length: 30 }, (_, i) => ({ text: 'one two three four five', startTime: i, endTime: i + 1 }));
  const bs = phraseBatches(many, 50);
  assert.equal(bs.length, 3);
  assert.equal(bs[0][0], 0);
  assert.equal(bs.at(-1)[1], 30);
  bs.slice(1).forEach((x, i) => assert.equal(x[0], bs[i][1]));
  assert.deepEqual(phraseBatches([], 50), []);
}

// Items are checked against their own line and batch; split phrases come as the whole stretch.
{
  const res = parsePhraseResponse('```json\n' + ask([
    { line: 0, text: 'crack on with', base: 'crack on with', meaning: '继续', note: '英式口语' },
    { line: 1, text: 'PICKED IT UP', base: 'pick up', meaning: '买到' },
    { line: 1, text: 'picked up', base: 'pick up' },          // not as written: dropped
    { line: 2, text: '搞定', base: '搞定', meaning: 'sort out' },
    { line: 3, text: 'Pick it up', base: 'pick up' },         // outside this batch
    { line: 0, text: 'crack on with', base: 'x' },             // same place twice
    { line: 0.5, text: 'show' },
    { line: 0, text: '' },
    { line: 0, text: 'x'.repeat(61) },
  ]) + '\n```', lines, 0, 3);
  assert.deepEqual(res.map(p => [p.line, p.text, p.at, p.base]), [
    [0, 'crack on with', 36, 'crack on with'],
    [1, 'picked it up', 2, 'pick up'],
    [2, '搞定', 7, '搞定'],
  ]);
  assert.equal(res[0].start, 99);
  assert.equal(res[0].note, '英式口语');
  // No base: the text itself; long words cut.
  const [one] = parsePhraseResponse(ask([{ line: 3, text: 'pick it up', meaning: 'm'.repeat(90), note: 'n'.repeat(200) }]), lines, 3, 4);
  assert.equal(one.base, 'Pick it up');
  assert.equal(one.meaning.length, 40);
  assert.equal(one.note.length, 80);
  // None at all is an answer, not an error.
  assert.deepEqual(parsePhraseResponse('{"items":[]}', lines, 0, 4), []);
  assert.deepEqual(parsePhraseResponse(ask([{ line: 0, text: 'nowhere here' }]), lines, 0, 4), []);
  // Broken answers throw (retried, then the job fails and nothing is saved).
  assert.throws(() => parsePhraseResponse('sorry, no', lines, 0, 4));
  assert.throws(() => parsePhraseResponse('{"items": "none"}', lines, 0, 4));
  assert.throws(() => parsePhraseResponse('{"items": [', lines, 0, 4));
}

// The same stretch twice in one line: each item takes the next place; a third has none left.
{
  const two = [{ text: 'Pick it up, then pick it up again.', startTime: 0, endTime: 2 }];
  const res = parsePhraseResponse(ask([{ line: 0, text: 'pick it up' }, { line: 0, text: 'pick it up' }, { line: 0, text: 'pick it up' }]), two, 0, 1);
  assert.deepEqual(res.map(p => [p.at, p.text]), [[0, 'Pick it up'], [17, 'pick it up']]);
}

// The saved file: only while the subtitles are the same, item by item still in place.
{
  const items = parsePhraseResponse(ask([{ line: 1, text: 'picked it up', base: 'pick up', meaning: '买到', note: '' }, { line: 0, text: 'crack on with' }]), lines, 0, 4);
  const srt = hashSrt(lines.map(l => l.text).join('\n'));
  const file = { v: 1, srt, lang: 'zh', items };
  assert.equal(parsePhraseCache(JSON.stringify(file), lines).items.length, 2);
  assert.deepEqual(parsePhraseCache(JSON.stringify({ ...file, items: [] }), lines).items, []);
  assert.equal(parsePhraseCache(JSON.stringify({ ...file, srt: 'other' }), lines), null);
  assert.equal(parsePhraseCache(JSON.stringify({ ...file, v: 2 }), lines), null);
  assert.equal(parsePhraseCache('{broken', lines), null);
  assert.equal(parsePhraseCache(null, lines), null);
  const moved = [{ ...items[0], at: 3 }, { ...items[1], start: 1 }, { ...items[0], meaning: 5 }, null, items[0]];
  assert.equal(parsePhraseCache(JSON.stringify({ ...file, items: moved }), lines).items.length, 1);
  // Same text, every time shifted (e.g. an audio lesson re-timed): not a valid "no phrases".
  const shifted = lines.map(l => ({ ...l, startTime: l.startTime + 7 }));
  assert.equal(parsePhraseCache(JSON.stringify(file), shifted), null, 'A7-4 phrases: saved file whose items all lost their time must be rebuilt');
}

// The prompt numbers lines globally and holds only this batch.
{
  const p = phrasePrompt(lines, 1, 3, 'zh');
  assert.ok(p.includes('1\tI picked it up on the way.'));
  assert.ok(p.includes('2\t他终于把这件事搞定了。'));
  assert.ok(!p.includes('crack on with the show'));
  assert.ok(p.includes('简体中文'));
  assert.ok(phrasePrompt(lines, 0, 1, 'en').includes('English'));
}

// A7-4: In-flight preparePhrases job tracks subtitle hash & target language; editing subtitles or switching lang starts a new job.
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
  globalThis.__phCache = new Map();
  globalThis.__phWrites = [];

  const jobOut = join(tmpdir(), `phrases-job-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export { preparePhrases } from './utils/phrasePrep.ts'; export { setLang } from './utils/i18n.ts';`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: jobOut,
    logLevel: 'error',
    plugins: [{
      name: 'stub-ph-job',
      setup(b) {
        b.onResolve({ filter: /\/desktop$|^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            export const readCacheText = async (id, kind) => globalThis.__phCache.get(id + '.' + kind) ?? null;
            export const writeCacheText = async (id, kind, text) => {
              globalThis.__phWrites.push({ id, kind, text });
              globalThis.__phCache.set(id + '.' + kind, text);
            };
            export const removeCacheText = async (id, kind) => { globalThis.__phCache.delete(id + '.' + kind); };
            export const fetch = (...a) => globalThis.__phFetch(...a);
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

  const PJ = await import(jobOut);
  try {
    const srtOld = '1\n00:00:01,000 --> 00:00:03,000\nI picked it up on the way.';
    const srtNew = '1\n00:00:01,000 --> 00:00:03,000\nWe need to figure it out soon.';
    const resolvers = [];
    const prompts = [];
    globalThis.__phFetch = (_u, init) => new Promise(resolve => {
      const prompt = JSON.parse(init.body).messages[0].content;
      prompts.push(prompt);
      resolvers.push(items => resolve({
        ok: true,
        text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }),
      }));
    });

    const p1 = PJ.preparePhrases('ep-a7-4', srtOld);
    assert.equal(PJ.preparePhrases('ep-a7-4', srtOld), p1, 'A7-4 phrases: identical subtitles & lang still reuse in-flight job');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(prompts.length, 1, 'A7-4 phrases: first job sent AI request');

    // Subtitle edited while p1 is still in flight -> must NOT reuse p1!
    const p2 = PJ.preparePhrases('ep-a7-4', srtNew);
    assert.notEqual(p2, p1, 'A7-4 phrases: edited subtitles must start a new in-flight job');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(prompts.length, 2, 'A7-4 phrases: second job sent AI request for new subtitles');
    assert.ok(prompts[1].includes('figure it out'), 'A7-4 phrases: second request uses edited subtitles');

    // Finish new job first, then let stale old job resolve late -> cache must keep NEW result!
    resolvers[1]([{ line: 0, text: 'figure it out', base: 'figure out', meaning: '弄明白', note: '' }]);
    const res2 = await p2;
    resolvers[0]([{ line: 0, text: 'picked it up', base: 'pick up', meaning: '顺路买了', note: '' }]);
    const res1 = await p1;
    assert.equal(res1, null, 'A7-4 phrases: superseded old job returns null');
    assert.equal(res2?.items[0]?.base, 'figure out', 'A7-4 phrases: new job returns phrases for edited subtitles');
    const saved = JSON.parse(globalThis.__phCache.get('ep-a7-4.phrases'));
    assert.equal(saved.items[0].base, 'figure out', 'A7-4 phrases: stale job did not overwrite cache');

    // Target UI language changed while in flight -> must NOT reuse old language job!
    resolvers.length = 0;
    prompts.length = 0;
    const pZh = PJ.preparePhrases('ep-a7-4-lang', srtOld);
    await new Promise(r => setTimeout(r, 15));
    PJ.setLang('en');
    const pEn = PJ.preparePhrases('ep-a7-4-lang', srtOld);
    assert.notEqual(pEn, pZh, 'A7-4 phrases: changing target language must not reuse in-flight job');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes('English'));
    resolvers[1]([{ line: 0, text: 'picked it up', base: 'pick up', meaning: 'buy', note: '' }]);
    resolvers[0]([{ line: 0, text: 'picked it up', base: 'pick up', meaning: '买', note: '' }]);
    const resEn = await pEn;
    await pZh;
    assert.equal(resEn?.lang, 'en');

    // Same text, only the times changed while in flight -> new job; result and file carry the new times.
    resolvers.length = 0;
    prompts.length = 0;
    const srtEarly = '1\n00:00:01,000 --> 00:00:03,000\nI picked it up on the way.';
    const srtLate = '1\n00:00:08,000 --> 00:00:10,000\nI picked it up on the way.';
    const pEarly = PJ.preparePhrases('ep-a7-4-time', srtEarly);
    await new Promise(r => setTimeout(r, 15));
    const pLate = PJ.preparePhrases('ep-a7-4-time', srtLate);
    assert.notEqual(pLate, pEarly, 'A7-4 phrases: re-timed subtitles must start a new in-flight job');
    await new Promise(r => setTimeout(r, 15));
    resolvers[1]([{ line: 0, text: 'picked it up', base: 'pick up', meaning: 'buy', note: '' }]);
    resolvers[0]([{ line: 0, text: 'picked it up', base: 'pick up', meaning: 'buy', note: '' }]);
    const resLate = await pLate;
    assert.equal(await pEarly, null);
    assert.equal(resLate?.items[0]?.start, 8, 'A7-4 phrases: re-timed job returns the new start');
    assert.equal(JSON.parse(globalThis.__phCache.get('ep-a7-4-time.phrases')).items[0].start, 8, 'A7-4 phrases: written file has the new start');
  } finally {
    globalThis.localStorage = prevLS;
  }
}

console.log('phrases: all checks passed');
