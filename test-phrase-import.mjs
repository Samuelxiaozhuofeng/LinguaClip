/**
 * Phrases right after import (docs/phrases.md「导入后自动」): only when this machine itself chose
 * "after import" does a finished import start a background phrase job — never for a default
 * install, an old user's "in the reader", a copied mark, or AI-generated material — and that job is
 * under the daily cap. Drives the real import listener (utils/importJob.ts) with a stubbed shell and
 * a fake AI (no real AI, no real data). Run with: node test-phrase-import.mjs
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
  clear: () => { ls.clear(); },
};
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (Macintosh)', language: 'zh-CN' }, configurable: true });

const out = join(tmpdir(), `phrase-import-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/importJob.ts';
      export { phraseJobState, PHRASE_IMPORT_KEY } from './utils/phrasePrep.ts';
      export { getSyncDeviceId } from './utils/syncConfig.ts';
      export { recordUsage, clearUsage } from './utils/aiUsage.ts';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  define: { 'process.env.ROUTER9_BASE_URL': '""', 'process.env.ROUTER9_BASE_KEY': '""' },
  plugins: [{
    name: 'stub-import-env',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri' }, () => ({
        contents: `
          export const invoke = (cmd, args) => globalThis.__invoke(cmd, args);
          export const listen = (ev, cb) => globalThis.__listen(ev, cb);
          export const convertFileSrc = p => p;
          export const homeDir = async () => '/Users/test';
          export const join = async (...xs) => xs.join('/');
          export const getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} });
          export const getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: async () => {} });
          export const open = async () => null;
          export const save = async () => null;
          export const openUrl = async () => {};
          export const revealItemInDir = async () => {};
          export const exists = async () => false;
          export const readFile = async () => new Uint8Array();
          export const readTextFile = async () => '';
          export const check = async () => null;
          export const relaunch = async () => {};
          export const getVersion = async () => '0.13.0';
          export const fetch = (...a) => globalThis.__fetch(...a);
        `,
      }));
      b.onResolve({ filter: /\/components\/Dialog$/ }, a => ({ path: a.path, namespace: 'dialog' }));
      b.onLoad({ filter: /.*/, namespace: 'dialog' }, () => ({ contents: 'export const dialog = { alert: () => {} };' }));
      b.onResolve({ filter: /\.\/videoStorage$/ }, a => ({ path: a.path, namespace: 'vs' }));
      b.onLoad({ filter: /.*/, namespace: 'vs' }, () => ({
        contents: `
          export const updateVideoRecord = async rec => { globalThis.__records.set(rec.id, structuredClone(rec)); };
          export const getVideoRecord = async id => { const r = globalThis.__records.get(id); return r ? structuredClone(r) : null; };
          export const getAllVideoRecords = async () => [...globalThis.__records.values()].map(r => structuredClone(r));
          export const updateVideoWith = async (id, fn) => {
            const cur = globalThis.__records.get(id);
            if (!cur) return null;
            const next = fn(structuredClone(cur));
            if (!next) return null;
            globalThis.__records.set(id, structuredClone(next));
            return structuredClone(next);
          };
        `,
      }));
      b.onResolve({ filter: /\.\/fileSystemAccess$/ }, a => ({ path: a.path, namespace: 'fsa' }));
      b.onLoad({ filter: /.*/, namespace: 'fsa' }, () => ({ contents: 'export const getAllVideosFromDB = async () => [...globalThis.__records.values()];' }));
      b.onResolve({ filter: /\.\/retranscribe$/ }, a => ({ path: a.path, namespace: 'redo' }));
      b.onLoad({ filter: /.*/, namespace: 'redo' }, () => ({ contents: 'export const finishRetranscribe = async () => null;' }));
      // The other AI prep jobs are not what this checks (their own tests): quiet stand-ins.
      b.onResolve({ filter: /\.\/(breakdownPrep|clozePrep|jaSegments|syncAudio)$/ }, a => ({ path: a.path, namespace: 'prep' }));
      b.onLoad({ filter: /.*/, namespace: 'prep' }, () => ({
        contents: `
          export const prepareBreakdowns = async () => {};
          export const linesOf = () => [];
          export const prepareCloze = async () => {};
          export const jaCheckOn = () => false;
          export const prepareSegments = async () => {};
          export const maybeQueueAutoAudioSync = () => {};
        `,
      }));
    },
  }],
});

const calls = [];
const listeners = new Map();
globalThis.__records = new Map();
globalThis.__invoke = async (cmd, args) => { calls.push({ cmd, args }); return null; };
globalThis.__listen = async (ev, cb) => { listeners.set(ev, [...(listeners.get(ev) ?? []), cb]); return () => {}; };
const phraseAsks = [];
globalThis.__fetch = async (_url, init) => {
  const prompt = JSON.parse(init.body).messages.at(-1).content;
  if (prompt.includes('值得学习者注意的词组')) phraseAsks.push(prompt);
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '{"items":[],"turns":[]}' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) };
};
const emit = (ev, payload) => { for (const cb of listeners.get(ev) ?? []) cb({ payload }); };
const flush = () => new Promise(r => setTimeout(r, 40));

const M = await import(out);
await M.startImportListener();

const SRT = '1\n00:00:01,000 --> 00:00:03,000\nI picked it up on the way.\n\n2\n00:00:04,000 --> 00:00:06,000\nWe need to figure it out.\n\n';
const ai = extra => ls.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123456', model: 'm', ...extra }));
async function importOne(name, patch = {}) {
  calls.length = 0;
  await M.startLocalImport(`/tmp/${name}.mkv`, 'en');
  const id = calls.find(c => c.cmd === 'start_import').args.id;
  if (Object.keys(patch).length) globalThis.__records.set(id, { ...globalThis.__records.get(id), ...patch });
  emit('import-progress', { id, stage: 'done', percent: 100, videoPath: `/Users/test/Movies/LinguaClip/${name}.mp4`, subtitleText: SRT });
  await flush();
  assert.equal(globalThis.__records.get(id).importJob, undefined, `${name}: import finished`);
  return id;
}

// Default install: phrases off.
ls.clear(); ai();
await importOne('default');
assert.equal(phraseAsks.length, 0, 'A01 default install: no phrase request at import');

// An old user who had "find phrases in the reader" on: still only in the reader.
ls.clear(); ai({ autoPhrases: true });
await importOne('old-user');
assert.equal(phraseAsks.length, 0, 'A01 old autoPhrases=true: no phrase request at import');

// A mark copied from another machine (e.g. an old backup edited by hand): not this machine's yes.
ls.clear(); ai({ autoPhrases: true }); ls.set(M.PHRASE_IMPORT_KEY, '11111111-2222-4333-8444-555555555555');
await importOne('copied-mark');
assert.equal(phraseAsks.length, 0, "A01 another machine's mark: no phrase request at import");

// This machine chose "after import": one background job; it finds the file's single batch.
ls.clear(); ai({ autoPhrases: true }); ls.set(M.PHRASE_IMPORT_KEY, M.getSyncDeviceId());
const id = await importOne('authorized');
assert.equal(phraseAsks.length, 1, 'authorized: the episode is tidied right after import');
assert.ok(calls.some(c => c.cmd === 'write_cache' && c.args.id === id && c.args.kind === 'phrases'), 'its complete file is written');

// AI-generated material is never sent.
phraseAsks.length = 0;
await importOne('generated', { generated: true });
assert.equal(phraseAsks.length, 0, 'generated material: no phrase request');

// Over today's cap: the import job is a background one — nothing is sent, the state says why.
phraseAsks.length = 0;
ai({ autoPhrases: true, dailyTokenCap: 100 });
M.clearUsage();
M.recordUsage('lookup', { input: 80, output: 40, est: false });
const capped = await importOne('capped');
assert.equal(phraseAsks.length, 0, 'over the daily cap: the import job asks nothing');
assert.equal(M.phraseJobState(capped).status, 'limited');

console.log('phrase-import: all checks passed');
