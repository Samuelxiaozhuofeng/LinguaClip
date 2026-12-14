/**
 * Verifies A1: dailyTokenCap blocks background prefetch jobs, while user-initiated
 * calls (reader translation, urgent levelPrep, urgent keywordPrep, urgent cloze, reader-page phrases) still proceed.
 * Run with: node test-ai-prep-cap.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};

const out = join(tmpdir(), `ai-prep-cap-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { prepareTrans } from './pro/transPrep.ts';
      export { prepareLevels } from './utils/levelPrep.ts';
      export { prepareKeywords } from './utils/keywordPrep.ts';
      export { generateCloze } from './utils/aiDrills.ts';
      export { preparePhrases } from './utils/phrasePrep.ts';
      export { clearUsage, recordUsage } from './utils/aiUsage.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-env',
    setup(b) {
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const readCacheText = async () => null;
          export const writeCacheText = async () => {};
          export const removeCacheText = async () => {};
          export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
          export const installJaDict = async () => {};
          export const removeJaDict = async () => {};
          export const readBinaryFile = async () => new Uint8Array();
          export const onJaDictProgress = async () => () => {};
          export const fetch = (...a) => globalThis.__fetch(...a);
        `,
      }));
    },
  }],
});

const M = await import(out);

const okJson = (content) =>
  new Response(JSON.stringify({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200 });

const exceedDailyCap = () => {
  store.set('linguaclip_ai_config', JSON.stringify({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-cap',
    model: 'gpt-4o-mini',
    dailyTokenCap: 100,
  }));
  M.clearUsage();
  M.recordUsage('lookup', { input: 80, output: 40, est: false });
};

// 1. Reader translation (pro/transPrep.ts): user-triggered, must NOT be blocked by dailyTokenCap.
{
  exceedDailyCap();
  let calls = 0;
  globalThis.__fetch = async () => {
    calls++;
    return okJson(JSON.stringify({ lines: ['你好', '世界'] }));
  };
  const res = await M.prepareTrans('rec-trans-cap', ['Hello', 'World'], 'zh');
  assert.equal(calls, 1, 'prepareTrans must call AI even when over dailyTokenCap');
  assert.deepEqual(res, ['你好', '世界']);
}

// 2. Level prep (utils/levelPrep.ts): background prefetch blocked; urgent=true proceeds.
{
  exceedDailyCap();
  let calls = 0;
  globalThis.__fetch = async () => {
    calls++;
    return okJson(JSON.stringify({ lines: ['B1', 'A2'] }));
  };
  const lines = [
    { text: 'Hello there friend.', startTime: 0, endTime: 2 },
    { text: 'Good morning.', startTime: 2, endTime: 4 },
  ];
  const bg = await M.prepareLevels('rec-lvl-bg', lines, false);
  assert.equal(calls, 0, 'background prepareLevels (urgent=false) stays blocked over dailyTokenCap');
  assert.deepEqual(bg, [null, null]);

  const urgent = await M.prepareLevels('rec-lvl-urgent', lines, true);
  assert.equal(calls, 1, 'urgent prepareLevels (urgent=true) must proceed over dailyTokenCap');
  assert.deepEqual(urgent, ['B1', 'A2']);
}

// 3. Keyword prep (utils/keywordPrep.ts): background prefetch blocked; urgent=true proceeds.
{
  exceedDailyCap();
  let calls = 0;
  globalThis.__fetch = async () => {
    calls++;
    return okJson(JSON.stringify({
      summary: 'A short summary.',
      words: [{ line: 0, word: 'resilient', meaning: '有韧性的', note: '形容词' }],
    }));
  };
  const srt = '1\n00:00:00,000 --> 00:00:03,000\nShe remained resilient all day.\n';
  const bg = await M.prepareKeywords('rec-kw-bg', srt, false);
  assert.equal(calls, 0, 'background prepareKeywords (urgent=false) stays blocked over dailyTokenCap');
  assert.equal(bg, null);

  const urgent = await M.prepareKeywords('rec-kw-urgent', srt, true);
  assert.equal(calls, 1, 'urgent prepareKeywords (urgent=true) must proceed over dailyTokenCap');
  assert.equal(urgent?.words[0]?.word, 'resilient');
}

// 4. Cloze (utils/aiDrills.ts): import-time prefetch blocked; opening cloze practice (urgent) proceeds.
{
  exceedDailyCap();
  let calls = 0;
  globalThis.__fetch = async () => {
    calls++;
    return okJson(JSON.stringify({ lines: [[1]] }));
  };
  const texts = ['She remained resilient all day long.'];
  const bg = await M.generateCloze(texts);
  assert.equal(calls, 0, 'background cloze stays blocked over dailyTokenCap');
  assert.deepEqual(bg, [null]);

  const urgent = await M.generateCloze(texts, undefined, () => true);
  assert.equal(calls, 1, 'urgent cloze (user opened cloze practice) must proceed over dailyTokenCap');
  assert.ok(Array.isArray(urgent[0]), 'urgent cloze returns picks');
}

// 5. Episode phrases (utils/phrasePrep.ts): only ever asked when the user opens the reader page → proceeds over the cap.
{
  exceedDailyCap();
  let calls = 0;
  globalThis.__fetch = async () => {
    calls++;
    return okJson(JSON.stringify({ items: [{ line: 0, text: 'picked it up', base: 'pick up', meaning: '买了', note: '口语' }] }));
  };
  const srt = '1\n00:00:00,000 --> 00:00:03,000\nShe picked it up on the way home.\n';
  const got = await M.preparePhrases('rec-phr', srt);
  assert.ok(calls >= 1, 'opening the reader page (phrases) must proceed over dailyTokenCap');
  assert.equal(got?.items[0]?.base, 'pick up');
}

console.log('test-ai-prep-cap: all passed');
