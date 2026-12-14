/**
 * Regression checks for fix/import-pipeline:
 * - A4-3: empty transcription (`transcribe:empty`) copy + frontend `done` with 0 SRT lines fails safely without trashing original
 * - A4-10: initial start_import failure stores raw error string (re-translates on language switch)
 * - A11-05: source guard ensuring utils/importJob.ts, mobile/ankiDroidExport.ts, mobile/ankiDroidPicture.ts do not import invoke directly
 * Run with: node test-import-fix.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Minimal browser globals for storage.ts, i18n.ts, platform.ts
const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
};
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'Mozilla/5.0 (Macintosh)', language: 'zh-CN' },
  configurable: true,
});

const out = join(tmpdir(), `import-fix-test-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/importJob.ts';
      export { setLang, getLang, t } from './utils/i18n.ts';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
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
          export const fetch = globalThis.fetch;
        `,
      }));
      b.onResolve({ filter: /\/components\/Dialog$/ }, a => ({ path: a.path, namespace: 'dialog' }));
      b.onLoad({ filter: /.*/, namespace: 'dialog' }, () => ({
        contents: 'export const dialog = { alert: (...a) => globalThis.__alerts.push(a) };',
      }));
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
      b.onLoad({ filter: /.*/, namespace: 'fsa' }, () => ({
        contents: 'export const getAllVideosFromDB = async () => [...globalThis.__records.values()].map(r => structuredClone(r));',
      }));
      // Re-transcription has its own test (test-retranscribe.mjs, dev/e2e/checks/retranscribe.mjs).
      b.onResolve({ filter: /\.\/retranscribe$/ }, a => ({ path: a.path, namespace: 'redo' }));
      b.onLoad({ filter: /.*/, namespace: 'redo' }, () => ({ contents: 'export const finishRetranscribe = async () => null;' }));
      b.onResolve({ filter: /\.\/(breakdownPrep|keywordPrep|phrasePrep|clozePrep|jaSegments|syncAudio)$/ }, a => ({ path: a.path, namespace: 'prep' }));
      b.onLoad({ filter: /.*/, namespace: 'prep' }, () => ({
        contents: `
          export const prepareBreakdowns = async () => { globalThis.__preps.push('breakdown'); };
          export const keywordsOn = () => false;
          export const prepareKeywords = async () => { globalThis.__preps.push('keywords'); };
          export const phraseImportOn = () => false; // test-phrase-import.mjs checks this path
          export const preparePhrases = async () => { globalThis.__preps.push('phrases'); };
          export const linesOf = () => [];
          export const prepareCloze = async () => { globalThis.__preps.push('cloze'); };
          export const jaCheckOn = () => false;
          export const prepareSegments = async () => { globalThis.__preps.push('segments'); };
          export const maybeQueueAutoAudioSync = () => { globalThis.__preps.push('syncAudio'); };
        `,
      }));
    },
  }],
});

const calls = [];
const listeners = new Map();
let invokeHandler = async () => null;
globalThis.__records = new Map();
globalThis.__alerts = [];
globalThis.__preps = [];
globalThis.__invoke = async (cmd, args) => {
  calls.push({ cmd, args });
  return invokeHandler(cmd, args);
};
globalThis.__listen = async (ev, cb) => {
  const list = listeners.get(ev) ?? [];
  list.push(cb);
  listeners.set(ev, list);
  return () => {
    const cur = listeners.get(ev) ?? [];
    listeners.set(ev, cur.filter(x => x !== cb));
  };
};

const emit = (ev, payload) => {
  for (const cb of listeners.get(ev) ?? []) cb({ payload });
};
const flush = () => new Promise(r => setTimeout(r, 20));

const M = await import(out);
const unlisten = await M.startImportListener();

const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`FAIL: ${name}\n  ${err.message}`);
  }
}

// --- A4-3 (1): formatImportError('transcribe:empty') has dedicated zh/en copy ---
await check('A4-3 formatImportError(transcribe:empty) has dedicated localized message', async () => {
  M.setLang('zh');
  const zhMsg = M.formatImportError('transcribe:empty');
  assert.notEqual(zhMsg, M.t('import.failedTranscribe', { detail: 'empty' }), `zh fell through to failedTranscribe: ${zhMsg}`);
  assert.ok(zhMsg.length > 0 && !zhMsg.includes('empty'), `zh message should be human copy, got: ${zhMsg}`);

  M.setLang('en');
  const enMsg = M.formatImportError('transcribe:empty');
  assert.notEqual(enMsg, M.t('import.failedTranscribe', { detail: 'empty' }), `en fell through to failedTranscribe: ${enMsg}`);
  assert.ok(enMsg.length > 0 && !enMsg.includes('transcribe:empty'), `en message should be human copy, got: ${enMsg}`);
  assert.notEqual(zhMsg, enMsg, 'zh and en messages must differ');
});

// --- Cut-short audio (afconvert stops early; ffmpeg too) reads as human copy in both languages ---
await check('extract:audio cut short has localized copy with both lengths', async () => {
  const raw = 'extract:audio cut short (11.7s of 1057.9s)';
  M.setLang('zh');
  const zh = M.formatImportError(raw);
  assert.ok(!/cut short/.test(zh) && zh.includes('11.7') && zh.includes('1057.9'), `zh: ${zh}`);
  M.setLang('en');
  const en = M.formatImportError(raw);
  assert.ok(!en.includes('extract:') && en.includes('11.7') && en.includes('1057.9'), `en: ${en}`);
  assert.notEqual(zh, en);
});

// --- A4-3 (2): frontend done with 0 SRT lines keeps retryable importJob & does NOT trash original ---
await check('A4-3 done with empty subtitleText fails safely without trashing original', async () => {
  globalThis.__records.clear();
  globalThis.__preps.length = 0;
  calls.length = 0;
  invokeHandler = async () => null;

  const ok = await M.startLocalImport('/tmp/raw.mkv', 'en', { trashOriginal: true });
  assert.equal(ok, true);
  const startCall = calls.find(c => c.cmd === 'start_import');
  assert.ok(startCall, 'start_import should be invoked');
  const id = startCall.args.id;

  // Empty SRT
  emit('import-progress', {
    id,
    stage: 'done',
    percent: 100,
    videoPath: '/Users/test/Movies/LinguaClip/raw.mp4',
    subtitleText: '   \n\n',
  });
  await flush();

  const rec = globalThis.__records.get(id);
  assert.ok(rec, 'record should still exist');
  assert.ok(rec.importJob, 'importJob must be retained so the user can retry');
  assert.equal(rec.importJob.error, 'transcribe:empty', 'importJob.error must store raw transcribe:empty');
  assert.equal(calls.some(c => c.cmd === 'trash_file'), false, 'original video must NOT be trashed when 0 lines');
  assert.equal(globalThis.__preps.length, 0, 'background AI/sync prep must NOT run when 0 lines');
});

// --- A4-3 (3): frontend done with unparseable/reversed-timestamp SRT (0 parsed lines) also fails safely ---
await check('A4-3 done with invalid SRT (0 parsed cues) fails safely without trashing original', async () => {
  globalThis.__records.clear();
  calls.length = 0;
  invokeHandler = async () => null;

  await M.startLocalImport('/tmp/bad-srt.mkv', 'ja', { trashOriginal: true });
  const id = calls.find(c => c.cmd === 'start_import').args.id;

  emit('import-progress', {
    id,
    stage: 'done',
    percent: 100,
    videoPath: '/Users/test/Movies/LinguaClip/bad-srt.mp4',
    subtitleText: '1\n00:00:05,000 --> 00:00:01,000\nreversed time\n\n',
  });
  await flush();

  const rec = globalThis.__records.get(id);
  assert.ok(rec.importJob, 'importJob must stay present for retry');
  assert.equal(rec.importJob.error, 'transcribe:empty');
  assert.equal(calls.some(c => c.cmd === 'trash_file'), false, 'original video must NOT be trashed');
});

// --- A4-3 (4): positive control: done with valid SRT completes & trashes original ---
await check('A4-3 positive control: done with valid SRT completes and trashes original', async () => {
  globalThis.__records.clear();
  calls.length = 0;
  invokeHandler = async () => null;

  await M.startLocalImport('/tmp/good.mkv', 'en', { trashOriginal: true });
  const id = calls.find(c => c.cmd === 'start_import').args.id;

  emit('import-progress', {
    id,
    stage: 'done',
    percent: 100,
    videoPath: '/Users/test/Movies/LinguaClip/good.mp4',
    subtitleText: '1\n00:00:01,000 --> 00:00:03,000\nHello world.\n\n',
  });
  await flush();

  const rec = globalThis.__records.get(id);
  assert.equal(rec.importJob, undefined, 'completed import should clear importJob');
  assert.equal(rec.totalSubtitles, 1);
  assert.ok(calls.some(c => c.cmd === 'trash_file' && c.args.path === '/tmp/good.mkv'), 'original should be trashed on success');
});

// --- A4-10: first failure stores raw error string (not pre-translated) ---
await check('A4-10 initial start_import failure stores raw detail so language switch re-translates', async () => {
  globalThis.__records.clear();
  calls.length = 0;
  M.setLang('zh');
  invokeHandler = async cmd => {
    if (cmd === 'start_import') throw new Error('cloud:key');
    return null;
  };

  const ok = await M.startUrlImport('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'en', 1080);
  assert.equal(ok, false);
  const [rec] = [...globalThis.__records.values()];
  assert.ok(rec?.importJob, 'failed record must keep importJob');
  assert.equal(rec.importJob.error, 'cloud:key', `expected raw 'cloud:key', got: ${rec.importJob.error}`);

  // Switching UI language re-translates the stored raw error
  M.setLang('zh');
  const zhRendered = M.formatImportError(rec.importJob.error);
  M.setLang('en');
  const enRendered = M.formatImportError(rec.importJob.error);
  assert.notEqual(zhRendered, enRendered, 'rendered error must change when switching zh <-> en');

  // Verify youtube_pick_error still sends translated display copy to the pill (no i18n inside youtube_pill.js)
  const ytErr = calls.find(c => c.cmd === 'youtube_pick_error');
  assert.ok(ytErr, 'youtube_pick_error should be notified');
  assert.equal(ytErr.args.kind, 'dlError');
  assert.equal(ytErr.args.detail, zhRendered, 'YouTube pill detail must be translated for immediate display');
});

await check('A4-10 interrupted job marked at start stores a code, not a translated sentence', async () => {
  globalThis.__records.clear();
  M.setLang('zh');
  globalThis.__records.set('int-1', { id: 'int-1', displayName: 'x', importJob: { stage: 'transcribe', percent: 40, source: 'https://youtu.be/x' } });
  await M.markInterruptedJobs();
  const err = globalThis.__records.get('int-1').importJob.error;
  assert.equal(err, 'interrupted', `expected code 'interrupted', got: ${err}`);
  const zh = M.formatImportError(err);
  M.setLang('en');
  const en = M.formatImportError(err);
  assert.notEqual(zh, en, 'interrupted message must follow the UI language');
  assert.equal(en, M.t('import.errorInterrupted'));
});

// --- A11-05: platform wrapper parity + source guard (no direct invoke import) ---
await check('A11-05 importJob delegates Tauri commands via desktop wrapper with identical args', async () => {
  calls.length = 0;
  invokeHandler = async cmd => {
    if (cmd === 'import_tools') return { whisper: true, youtube: true };
    if (cmd === 'probe_import_sizes') return { 1080: 100, 720: 50, 480: 25 };
    return null;
  };
  await M.openYouTubeLogin();
  await M.cancelImport('job-1');
  const tools = await M.importTools();
  const sizes = await M.probeImportSizes('  https://youtu.be/dQw4w9WgXcQ  ');
  assert.deepEqual(tools, { whisper: true, youtube: true });
  assert.deepEqual(sizes, { 1080: 100, 720: 50, 480: 25 });
  assert.ok(calls.some(c => c.cmd === 'open_youtube_login'));
  assert.ok(calls.some(c => c.cmd === 'cancel_import' && c.args.id === 'job-1'));
  assert.ok(calls.some(c => c.cmd === 'import_tools' && typeof c.args.model === 'string'));
  assert.ok(calls.some(c => c.cmd === 'probe_import_sizes' && c.args.url === 'https://youtu.be/dQw4w9WgXcQ'));
});

await check('A11-05 source guard: importJob, ankiDroidExport, ankiDroidPicture never import invoke directly', async () => {
  const guarded = [
    'utils/importJob.ts',
    'mobile/ankiDroidExport.ts',
    'mobile/ankiDroidPicture.ts',
  ];
  const bad = [];
  for (const file of guarded) {
    const src = readFileSync(file, 'utf8');
    if (/\bimport\s*\{[^}]*\binvoke\b[^}]*\}/.test(src)
      || /@tauri-apps\/api\/core/.test(src)
      || /\bconst\s*\{\s*invoke\s*\}\s*=\s*await\s+import/.test(src)) {
      bad.push(file);
    }
  }
  assert.deepEqual(bad, [], `Direct invoke/@tauri-apps/api/core import forbidden in: ${bad.join(', ')}`);
});

unlisten();

if (failures.length > 0) {
  console.error(`\ntest-import-fix: ${failures.length} check(s) FAILED`);
  process.exit(1);
}
console.log('test-import-fix: all passed');
