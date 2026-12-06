/**
 * A6-5: clearing an AI sentence set must reject when the database write fails,
 * so the page keeps the set and shows its retry toast instead of "cleared".
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 };
globalThis.window = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout };
globalThis.indexedDB = { open() { const r = {}; queueMicrotask(() => { r.error = new Error('open failed'); r.onerror?.({ target: r }); }); return r; } };
const out = join(tmpdir(), `sd-clear-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { speakDrill } from './utils/speakDrill/index.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  plugins: [{ name: 't', setup(b) {
    b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 's' }));
    b.onLoad({ filter: /.*/, namespace: 's' }, () => ({ contents: 'const no=()=>Promise.resolve(null); export const invoke=no, convertFileSrc=p=>p, listen=async()=>()=>{}, fetch=no, open=no, save=no, readTextFile=no, exists=no, readFile=no, homeDir=no, join=no, getCurrentWebview=no, getCurrentWindow=no, openUrl=no, revealItemInDir=no, check=no, relaunch=no, getVersion=no; export class Channel{}' }));
  } }],
});
const { speakDrill } = await import(out);
const origErr = console.error; console.error = () => {};
await assert.rejects(() => speakDrill.clearSceneGroup('点餐'), 'clearSceneGroup must reject when the DB write fails');
console.error = origErr;
console.log('test-speak-drill-clear: OK');
