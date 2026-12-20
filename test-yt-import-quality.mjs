/**
 * A playlist's 「导入」 quality (docs/youtube.md「播放清单」→ 导入时选画质, utils/importJob.ts):
 * - startYouTubeVideo(id, lang, 480) hands 480 to the import; left out = the Settings default;
 * - a video already importing is not started again (no second card), whatever quality was picked.
 * Tauri `invoke` and the records store are stubbed in memory. Run with: node test-yt-import-quality.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = {};
globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; }, key: () => null, length: 0 };
globalThis.window ??= globalThis;
globalThis.__calls = [];
globalThis.__records = new Map();

const out = join(tmpdir(), `yt-import-quality-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { startYouTubeVideo } from './utils/importJob.ts'; export { setYouTubeQuality } from './utils/youtube.ts';", resolveDir: '.', loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri' }, () => ({ contents: `
        const noop = async () => null;
        export const invoke = async (cmd, args) => { globalThis.__calls.push({ cmd, args }); return null; };
        export const convertFileSrc = p => p; export const listen = async () => () => {}; export const emit = noop;
        export const getCurrentWebview = () => ({}); export const getCurrentWindow = () => ({});
        export const homeDir = noop; export const join = async (...xs) => xs.join('/'); export const open = noop; export const save = noop;
        export const openUrl = noop; export const revealItemInDir = noop; export const exists = async () => false;
        export const readFile = noop; export const readTextFile = noop; export const remove = noop; export const check = noop;
        export const relaunch = noop; export const getVersion = async () => '0'; export const fetch = noop;
        export class Channel {}; export const WebviewWindow = class {};` }));
      b.onResolve({ filter: /\/fileSystemAccess$/ }, () => ({ path: 'fsa', namespace: 'fsa' }));
      b.onLoad({ filter: /.*/, namespace: 'fsa' }, () => ({ contents: `
        const R = globalThis.__records;
        export const subscribeVideos = () => () => {}; export const notifyVideosChanged = () => {};
        export const initDB = async () => null;
        export const saveVideoToDB = async r => { R.set(r.id, r); };
        export const saveVideosToDB = async rs => { rs.forEach(r => R.set(r.id, r)); };
        export const updateVideoInDB = async (id, f) => { const o = R.get(id); if (!o) return null; const n = f(o); if (n) R.set(id, n); return n; };
        export const getAllVideosFromDB = async () => [...R.values()];
        export const getVideoFromDB = async id => R.get(id) ?? null;
        export const replaceAllVideos = async rs => { R.clear(); rs.forEach(r => R.set(r.id, r)); };
        export const deleteVideoFromDB = async id => { R.delete(id); };` }));
    },
  }],
});
const M = await import(out);
const starts = () => globalThis.__calls.filter(c => c.cmd === 'start_import');
const reset = () => { globalThis.__calls.length = 0; globalThis.__records.clear(); };

// 1. Picked quality reaches the import.
reset();
assert.equal(await M.startYouTubeVideo('aaaaaaaaaaa', 'en', 480), true);
assert.equal(starts().length, 1);
assert.equal(starts()[0].args.quality, 480, 'the arrow\'s 480p is what gets downloaded');

// 2. Left out = the Settings default (and that default can be something other than 1080).
reset();
await M.startYouTubeVideo('bbbbbbbbbbb', 'en');
assert.equal(starts()[0].args.quality, 1080, 'default is 1080');
reset();
M.setYouTubeQuality(720);
await M.startYouTubeVideo('ccccccccccc', 'en');
assert.equal(starts()[0].args.quality, 720, 'left out = Settings default');

// 3. Already importing: no new start, even with another quality picked.
reset();
await M.startYouTubeVideo('ddddddddddd', 'en', 1080);
assert.equal(starts().length, 1);
assert.equal(await M.startYouTubeVideo('ddddddddddd', 'en', 480), true, 'in-flight import still counts as started');
assert.equal(starts().length, 1, 'no second import / card for the same video');
assert.equal(globalThis.__records.size, 1);

// 3b. Two clicks at once with different qualities: one card, one start, the first click's quality.
reset();
const [r1, r2] = await Promise.all([M.startYouTubeVideo('eeeeeeeeeee', 'en', 480), M.startYouTubeVideo('eeeeeeeeeee', 'en', 1080)]);
assert.equal(r1 && r2, true);
assert.equal(starts().length, 1, 'concurrent clicks start once');
assert.equal(starts()[0].args.quality, 480, 'first click decides the quality');
assert.equal(globalThis.__records.size, 1);

// 3c. A failed card retries itself with its own quality, not the one picked now.
reset();
globalThis.__records.set('failed1', { id: 'failed1', displayName: 'x', videoFileName: '', subtitleText: '', dateAdded: 1,
  importJob: { stage: 'download', source: 'https://www.youtube.com/watch?v=fffffffffff', error: 'boom', lang: 'en', quality: 720 } });
assert.equal(await M.startYouTubeVideo('fffffffffff', 'en', 480), true);
assert.equal(starts().length, 1);
assert.equal(starts()[0].args.id, 'failed1', 'retries the same card');
assert.equal(starts()[0].args.quality, 720, 'retry keeps the card\'s quality');
assert.equal(globalThis.__records.size, 1);

// 4. Bad id is refused before anything starts.
reset();
assert.equal(await M.startYouTubeVideo('bad', 'en', 480), false);
assert.equal(starts().length, 0);

console.log('yt import quality: all passed');
