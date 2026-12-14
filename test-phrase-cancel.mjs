/**
 * "This episode's phrases", stopping (docs/phrases.md「每批就存、额度与授权」「数据与核对」): a paid background
 * job never outlives what allowed it — today's cap after a restart, the interface language / speaking
 * practice it was asked in, the subtitles it was asked for, and switching it off during a 429 wait.
 * Bundles the real modules with a stubbed disk and a fake AI (no real AI, no real data). Run with: node test-phrase-cancel.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  key: i => [...ls.keys()][i] ?? null,
  get length() { return ls.size; },
  clear: () => ls.clear(),
};
const disk = new Map(); // "<id>.<kind>" → text
globalThis.__disk = disk;
globalThis.__failWrite = new Set(); // kinds whose writes throw
const writes = [];
globalThis.__writes = writes;

const out = join(tmpdir(), `phrase-cancel-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/phrasePrep.ts';
      export { setLang } from './utils/i18n.ts';
      export { recordUsage, clearUsage } from './utils/aiUsage.ts';
      export { setSpeakDrill } from './utils/storage.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  define: { 'process.env.ROUTER9_BASE_URL': '""', 'process.env.ROUTER9_BASE_KEY': '""' },
  plugins: [{
    name: 'stub-disk',
    setup(b) {
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        loader: 'js',
        contents: `
          const no = () => { throw new Error('tauri'); };
          export const readCacheText = async (id, kind) => globalThis.__disk.get(id + '.' + kind) ?? null;
          export const writeCacheText = async (id, kind, text) => {
            if (globalThis.__writeDelay) await new Promise(r => setTimeout(r, globalThis.__writeDelay));
            if (globalThis.__failWrite.has(kind)) throw new Error('disk full');
            globalThis.__writes.push({ id, kind });
            globalThis.__disk.set(id + '.' + kind, text);
          };
          export const removeCacheText = async (id, kind) => { globalThis.__disk.delete(id + '.' + kind); };
          export const fetch = (...a) => globalThis.__fetch(...a);
          export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
          export const installJaDict = async () => {};
          export const removeJaDict = async () => {};
          export const readBinaryFile = async () => new Uint8Array();
          export const onJaDictProgress = async () => () => {};
          export const invoke = no, convertFileSrc = no, open = no, save = no, readTextFile = no, exists = async () => false,
            readFile = no, listen = async () => () => {}, homeDir = no, join = no, getCurrentWebview = no, getCurrentWindow = no,
            openUrl = no, revealItemInDir = no, check = no, relaunch = no, getVersion = no;
        `,
      }));
    },
  }],
});
const M = await import(out);
console.error = () => {}; // the failures below are on purpose; their logs are noise here
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

// ---- A fake AI: 'hold' waits for the test, '429' asks to come back in a second ----
let fetches = 0;
const prompts = [];
let behave = () => 'ok';
const held = [];
const reply = content => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) });
globalThis.__fetch = async (_url, init) => {
  fetches++;
  const prompt = JSON.parse(init.body).messages.at(-1).content;
  if (!prompt.includes('值得学习者注意的词组')) throw new Error('not a phrase request');
  prompts.push(prompt);
  const first = Number(prompt.match(/^(\d+)\t/m)[1]);
  const body = () => reply(JSON.stringify({ items: [{ line: first, text: 'picked it up', base: 'pick up', meaning: '买', note: '' }], turns: [] }));
  const how = behave(first, prompt);
  if (how === '429') return { ok: false, status: 429, headers: { get: k => (k.toLowerCase() === 'retry-after' ? '1' : null) }, text: async () => 'slow down' };
  if (how === 'hold') return new Promise(res => held.push(() => res(body())));
  return body();
};
const aiConfig = extra => ls.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123456', model: 'm', autoPhrases: true, ...extra }));
const reset = () => { ls.clear(); disk.clear(); writes.length = 0; prompts.length = 0; held.length = 0; fetches = 0; behave = () => 'ok'; M.clearUsage(); M.setLang('zh'); };
const ONE_SLOT = { limits: { cloze: 1 } };
const drain = async () => { for (let i = 0; i < 5; i++) { held.splice(0).forEach(go => go()); await tick(20); } };

// 120 lines × 10 words = 3 batches of 400 words.
const ts = x => `00:${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')},000`;
const SRT = Array.from({ length: 120 }, (_, i) => `${i + 1}\n${ts(i * 2)} --> ${ts(i * 2 + 1)}\nL${i} I picked it up on the way home now`).join('\n\n');
const fileOf = (id, kind) => { const t = disk.get(`${id}.${kind}`); return t ? JSON.parse(t) : null; };

// ---- C01: today's background cap still holds after a restart ----
{
  reset(); aiConfig({ ...ONE_SLOT, dailyTokenCap: 100 }); M.setPhraseImport('import');
  behave = () => 'hold';
  const job = M.preparePhrases('c01', SRT, { background: true });
  await tick(20);
  M.recordUsage('lookup', { input: 80, output: 40, est: false }); // today's cap is used up
  held.splice(0).forEach(go => go());
  await job;
  assert.equal(M.phraseJobState('c01').status, 'limited');
  assert.equal(fileOf('c01', 'phrasework').batches.length, 1);
  // Restart: same disk, same settings, same usage today; nothing in memory.
  const R = await import(`${out}?restart`);
  behave = () => 'ok';
  const n = fetches;
  assert.equal(await R.openPhraseJob('c01', SRT), null);
  await tick(30);
  assert.equal(fetches, n, 'C01 opening the reader after a restart sends nothing over the cap');
  assert.equal(R.phraseJobState('c01')?.status, 'limited', 'C01 shows "used up today · find them now"');
  const now = await R.preparePhrases('c01', SRT, { urgent: true }); // "find them now": the user's own
  assert.equal(fetches, n + 2, 'C01 "find them now" asks only the two missing batches');
  assert.equal(now.items.length, 3);
  // "In the reader" (no after-import mark): opening is the user's own, as before.
  reset(); aiConfig({ dailyTokenCap: 100 });
  M.recordUsage('lookup', { input: 80, output: 40, est: false });
  const R2 = await import(`${out}?restart2`);
  assert.equal((await R2.openPhraseJob('c01r', SRT)).items.length, 3, 'C01 reader mode: opening finds them, cap or not');
  assert.equal(fetches, 3);
}

// ---- C02: interface language / speaking practice switched mid-way, nobody reopening ----
for (const [what, flip, undo] of [
  ['language', () => M.setLang('en'), () => M.setLang('zh')],
  ['speaking practice', () => M.setSpeakDrill(false), () => M.setSpeakDrill(true)],
]) {
  reset(); aiConfig(ONE_SLOT); M.setPhraseImport('import');
  behave = () => 'hold';
  const job = M.preparePhrases('c02', SRT, { background: true });
  await tick(20);
  assert.equal(fetches, 1);
  flip();
  await drain(); // the first answer comes back; were later batches sent, they are answered too
  assert.equal(fetches, 1, `C02 ${what} switched: no more batches asked the old way`);
  assert.equal(fileOf('c02', 'phrasework'), null, `C02 ${what} switched: the old answer is not saved`);
  assert.equal(fileOf('c02', 'phrases'), null, `C02 ${what} switched: no complete file in the old setting`);
  assert.equal(await job, null);
  assert.equal(M.phraseJobState('c02').status, 'cancelled');
  undo();
}

// ---- C03: subtitles edited / re-transcribed: that episode's job stops (the record stays usable) ----
{
  reset(); aiConfig(ONE_SLOT);
  disk.set('c03b.phrasework', 'keep'); // another record's progress: untouched
  behave = () => 'hold';
  const job = M.preparePhrases('c03', SRT, { background: true });
  await tick(20);
  M.cancelPhraseJob('c03');
  M.cancelPhraseJob('c03none'); // no job there: nothing happens
  await drain();
  assert.equal(fetches, 1, 'C03 no more batches for the old subtitles');
  assert.equal(writes.length, 0, 'C03 nothing written for the old subtitles');
  assert.equal(await job, null);
  assert.equal(M.phraseJobState('c03').status, 'cancelled');
  assert.equal(disk.get('c03b.phrasework'), 'keep');
  behave = () => 'ok';
  assert.equal((await M.preparePhrases('c03', SRT.replace('L0 I', 'L0 We'))).items.length, 3, 'C03 not blocked like a deleted record');
}

// ---- C04: switched off while waiting out a 429: the retry is never sent ----
for (const [id, stop] of [
  ['c04off', () => { aiConfig({ autoPhrases: false }); M.setPhraseImport('off'); }],
  ['c04del', () => M.forgetPhrases('c04del')],
  ['c04edit', () => M.cancelPhraseJob('c04edit')],
]) {
  reset(); aiConfig(ONE_SLOT); M.setPhraseImport('import');
  behave = () => '429';
  const job = M.preparePhrases(id, SRT, { background: true });
  await tick(50);
  assert.equal(fetches, 1);
  await stop();
  await tick(1300);
  assert.equal(fetches, 1, `C04 ${id} during the 429 wait: nothing sent again`);
  assert.equal(await job, null);
}

// ---- C05: language / speaking practice switched while waiting out a 429: the retry is never sent ----
for (const [what, flip, undo] of [
  ['language', () => M.setLang('en'), () => M.setLang('zh')],
  ['speaking practice', () => M.setSpeakDrill(false), () => M.setSpeakDrill(true)],
]) {
  reset(); aiConfig(ONE_SLOT); M.setPhraseImport('import');
  behave = () => '429';
  const job = M.preparePhrases('c05', SRT, { background: true });
  await tick(50);
  assert.equal(fetches, 1);
  flip();
  await tick(1300);
  assert.equal(fetches, 1, `C05 ${what} switched during the 429 wait: nothing sent again`);
  assert.equal(await job, null);
  assert.equal(writes.length, 0);
  undo();
}

// ---- C06: "used up today" is not stuck: switched to "in the reader", or the cap raised / a new day ----
{
  reset(); aiConfig({ dailyTokenCap: 100 }); M.setPhraseImport('import');
  M.recordUsage('lookup', { input: 80, output: 40, est: false });
  behave = () => 'ok';
  assert.equal(await M.openPhraseJob('c06', SRT), null);
  assert.equal(M.phraseJobState('c06').status, 'limited');
  assert.equal(await M.openPhraseJob('c06', SRT), null, 'C06 still over the cap: still limited');
  assert.equal(fetches, 0);
  aiConfig({ dailyTokenCap: 1000 }); // raised (or a new day): opening finds them again
  assert.equal((await M.openPhraseJob('c06', SRT)).items.length, 3, 'C06 cap raised: opening the reader finds them');
  reset(); aiConfig({ dailyTokenCap: 100 }); M.setPhraseImport('import');
  M.recordUsage('lookup', { input: 80, output: 40, est: false });
  assert.equal(await M.openPhraseJob('c06b', SRT), null);
  M.setPhraseImport('reader'); // back to "in the reader": the user's own, as before
  assert.equal((await M.openPhraseJob('c06b', SRT)).items.length, 3, 'C06 switched to "in the reader": opening finds them');
}

console.log('phrase-cancel: all checks passed');
