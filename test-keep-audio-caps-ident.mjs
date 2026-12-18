/**
 * 原片身份核对的会话缓存与按行覆盖的句尾（utils/keepAudioCaps.ts、keepAudioCapsPure.ts、keepPhoneActions.ts，docs/keep-audio.md §5 / §8）：
 * 缓存键带此刻的大小 + mtime（同 dev/ino 原地改了内容要重新核对）；没有可靠身份（Windows 的 dev/ino 为空）每次都重新探测；
 * 标记 / 前后句 / 手机回听名单判断「这句有原声」都验句尾（同起点延长了不算）。
 * 内存 IndexedDB（dev/txIdb.mjs）+ 桌面接口替身。Run with: node test-keep-audio-caps-ident.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k),
  key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; },
};
globalThis.IDBKeyRange = { bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }) };
globalThis.indexedDB = createTxIdb().indexedDB;
// 替身文件系统：路径 → { size, mtime, head, dev, ino }（dev / ino 为 null = Windows）
const files = new Map();
globalThis.__desk = { files, probes: 0 };
const deskStub = `
  const D = globalThis.__desk;
  export const pathExists = async p => D.files.has(p);
  export const keepAudioIdent = async p => {
    D.probes++;
    const f = D.files.get(p);
    if (!f) throw new Error('missing:video');
    return { isFile: true, isSymlink: false, nlink: 1, ident: { size: f.size, mtimeMs: f.mtime, dev: f.dev, ino: f.ino, head: f.head } };
  };
  // 核对原片只该读身份；这台电脑没有 ffmpeg 时探测（要起 ffmpeg）会失败。
  export const keepAudioProbe = async p => {
    if (D.noFfmpeg) throw new Error('missing:ffmpeg');
    D.probes++;
    const f = D.files.get(p);
    if (!f) throw new Error('missing:video');
    return { isFile: true, isSymlink: false, nlink: 1, exact: f.dev !== null, ident: { size: f.size, mtimeMs: f.mtime, dev: f.dev, ino: f.ino, head: f.head }, dur: 60, start: 0, tracks: [] };
  };
  export const keepAudioWhere = async ps => ({ items: ps.map(p => { const f = D.files.get(p); return { path: p, canon: f ? p : null, dev: f?.dev ?? null, ino: f?.ino ?? null, nlink: f ? 1 : null, isFile: !!f, isSymlink: false, inOwn: true, size: f?.size ?? null, mtimeMs: f?.mtime ?? null }; }), free: 1 });
  export const keptAudioPath = async f => '/own/kept-audio/' + f;
  export const clipPath = async f => '/own/clips/' + f;
  export const cutClip = async () => { throw new Error('no'); };
  export const sweepClips = async () => {};
  export const backupKeptClips = async () => [];
  export const videoSrcFromPath = p => 'asset:' + p;
  const no = async () => { throw new Error('no'); };
  export const jaDictStatus = no, installJaDict = no, removeJaDict = no, readBinaryFile = no, onJaDictProgress = no;
`;
const out = join(tmpdir(), `keep-audio-caps-ident-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/keepAudioCaps.ts';",
      "export { writeKeepAudio } from './utils/keepAudioStore.ts';",
      "export { markReplayable } from './utils/keepPhoneActions.ts';",
    ].join('\n'),
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
  plugins: [{
    name: 'desk', setup(b) {
      b.onResolve({ filter: /^\.\/desktop$|^\.\.\/platform\/desktop$/ }, () => ({ path: 'desk', namespace: 'desk' }));
      b.onLoad({ filter: /.*/, namespace: 'desk' }, () => ({ contents: deskStub, loader: 'js' }));
    },
  }],
});
const K = await import(out);

const h = c => c.repeat(64);
const A = { file: `${h('a').slice(0, 32)}.m4a`, sha256: h('a'), bytes: 1200, from: 9.65, to: 24.5, cutKey: 'ka', verifiedAt: 5 };
const row = { id: 'keep_audio:v1', v: 1, videoId: 'v1', srt: 'srt1', media: { name: 'a.mp4', bytes: 9e8, mtimeMs: 1, head: h('e'), dur: 60, track: 0 },
  segs: [A], lines: [{ start: 10, end: 12, text: 'one', file: A.file, seg: 'ka', roles: ['mark'] }, { start: 18, end: 20, text: 'three', file: A.file, seg: 'ka', roles: ['ctx'] }],
  createdAt: 10, updatedAt: 10 };

let n = 0;
const test = async (name, fn) => {
  try { await fn(); n++; console.log(`ok - ${name}`); } catch (e) { if (!process.env.RED) throw e; console.log(`not ok - ${name}: ${String(e.message).split('\n')[0]}`); }
};
await K.writeKeepAudio(row, null);

await test('同 dev/ino 原地改了内容（大小 / mtime 变了）：不用旧的核对结果，重新核对 → swapped', async () => {
  K.clearKeepCapsCache();
  files.set('/m/a.mp4', { size: 9e8, mtime: 1, head: h('e'), dev: '1', ino: '7' });
  assert.equal(await K.originalCheck('v1', '/m/a.mp4'), 'ok');
  files.set('/m/a.mp4', { size: 8e8, mtime: 2, head: h('f'), dev: '1', ino: '7' });
  assert.equal(await K.originalCheck('v1', '/m/a.mp4'), 'swapped');
});

await test('没有可靠身份（Windows：dev / ino 为空）：每次都重新探测，同会话换了文件也看得出', async () => {
  K.clearKeepCapsCache();
  files.set('/w/a.mp4', { size: 9e8, mtime: 1, head: h('e'), dev: null, ino: null });
  const p0 = globalThis.__desk.probes;
  assert.equal(await K.originalCheck('v1', '/w/a.mp4'), 'ok');
  assert.equal(await K.originalCheck('v1', '/w/a.mp4'), 'ok');
  assert.equal(globalThis.__desk.probes - p0, 2, '不缓存');
  files.set('/w/a.mp4', { size: 9e8, mtime: 1, head: h('f'), dev: null, ino: null });
  assert.equal(await K.originalCheck('v1', '/w/a.mp4'), 'swapped');
});

await test('有可靠身份且没变：同会话照样缓存（不反复算哈希）', async () => {
  K.clearKeepCapsCache();
  files.set('/m/b.mp4', { size: 9e8, mtime: 1, head: h('e'), dev: '1', ino: '8' });
  const p0 = globalThis.__desk.probes;
  await K.originalCheck('v1', '/m/b.mp4'); await K.originalCheck('v1', '/m/b.mp4');
  assert.equal(globalThis.__desk.probes - p0, 1);
});

await test('这台电脑没有 ffmpeg（新电脑刚恢复备份）：原片在且没换 → ok，不误判成被换过', async () => {
  K.clearKeepCapsCache();
  globalThis.__desk.noFfmpeg = true;
  try {
    files.set('/m/c.mp4', { size: 9e8, mtime: 1, head: h('e'), dev: '1', ino: '9' });
    assert.equal(await K.originalCheck('v1', '/m/c.mp4'), 'ok');
    files.set('/m/d.mp4', { size: 9e8, mtime: 1, head: h('f'), dev: '1', ino: '10' });
    assert.equal(await K.originalCheck('v1', '/m/d.mp4'), 'swapped', '真换了照样看得出');
  } finally { globalThis.__desk.noFfmpeg = false; }
});

await test('标记能不能回听要验句尾：同起点同文字但句尾超过覆盖行 → 不能', () => {
  assert.equal(K.markCovered(row, { start: 10, end: 12, text: 'one' }), true);
  assert.equal(K.markCovered(row, { start: 10, end: 19, text: 'one' }), false);
  assert.equal(K.coveredLine(row, 10, 12.01, 'one')?.start, 10);
  assert.equal(K.coveredLine(row, 10, 15, 'one'), null, '前后句 / 读字幕判断同样验句尾');
});

await test('手机回听名单同样验句尾', () => {
  const item = { videoId: 'v1', lines: [{ start: 10, end: 12, text: 'one', file: A.file, idx: 0 }], segs: [] };
  assert.equal(K.markReplayable(item, { start: 10, end: 12, text: 'one' }), true);
  assert.equal(K.markReplayable(item, { start: 10, end: 20, text: 'one' }), false);
});

console.log(`\n${n} keep-audio caps ident tests passed`);
