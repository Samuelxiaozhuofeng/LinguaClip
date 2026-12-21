/**
 * 保留原声发到手机：手机网页版（PWA）这一侧（docs/keep-audio.md §8）。
 * PWA 用 mobile/platform/desktop.ts 换掉 utils/desktop.ts、http 插件换成 mobile/platform/http.ts（同 vite.mobile.config.ts），打包时任何 @tauri-apps 引用直接失败；
 * 开关开着也不跑、原声下载 / 上传 / 删本地一律拒绝（从不发删除）、新清单 / 操作文件里的未知字段被忽略。
 * Run with: node mobile/test-keep-audio-pwa.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = p => resolve(process.cwd(), p);
const SWAP = { [here('utils/desktop.ts')]: here('mobile/platform/desktop.ts') };
const out = join(tmpdir(), `keep-audio-pwa-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export { keepSyncOn, syncKeepAudioPhase, checkPendingKeepWork } from './utils/syncKeepAudio.ts';",
      "export * as Keep from './mobile/platform/desktopKeep.ts';",
      "export { parseKeepManifest, parseKeepOps } from './utils/keepSyncCodec.ts';",
      "export { getSyncConfig } from './utils/syncConfig.ts';",
    ].join('\n'),
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
  plugins: [{ name: 'pwa-platform', setup(b) {
    // 总闸（utils/keepToPhoneGate.ts）在这里打开：测的是「PWA 自己拒跑」这一层，不能被总闸短路。
    b.onResolve({ filter: /keepToPhoneGate$/ }, () => ({ path: 'gate', namespace: 'stub' }));
    b.onLoad({ filter: /^gate$/, namespace: 'stub' }, () => ({ contents: 'export const KEEP_AUDIO_TO_PHONE_READY = true;', loader: 'js' }));
    b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, () => ({ path: here('mobile/platform/http.ts') }));
    b.onResolve({ filter: /^@pro$/ }, () => ({ path: here('pro/index.ts') }));
    b.onResolve({ filter: /^@tauri-apps\// }, a => ({ errors: [{ text: `PWA 不能用 Tauri：${a.path}（${a.importer}）` }] }));
    b.onResolve({ filter: /desktop$/ }, async a => {
      if (a.pluginData === 'swap') return null;
      const r = await b.resolve(a.path, { resolveDir: a.resolveDir, kind: a.kind, pluginData: 'swap' });
      return SWAP[r.path] ? { path: SWAP[r.path] } : null;
    });
  } }],
});
const M = await import(out);
let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };
const DESK = '11111111-1111-4111-8111-111111111111';

await test('PWA：开关开着也不跑，检查与同步阶段零调用', async () => {
  assert.equal(M.keepSyncOn('pwa', { keepAudioToPhone: true, enabled: true }), false);
  assert.deepEqual(await M.checkPendingKeepWork('pwa', { keepAudioToPhone: true, enabled: true }, 't', DESK, [], 1), { pending: false, entries: null });
  await M.syncKeepAudioPhase({ cfg: { keepAudioToPhone: true, enabled: true }, devId: DESK, platform: 'pwa', targetKey: 't', peers: [], deviceEntries: [], peersIncomplete: false, keepEntries: null, now: 1, isAuthErr: () => false, isStale: () => false });
});

await test('PWA 平台层：原声上传 / 下载 / 删本地 / 路径一律拒绝，从不删任何东西', async () => {
  for (const [name, call] of [
    ['syncKeepUpload', () => M.Keep.syncKeepUpload({}, 'keep/a/b.m4a', 'b.m4a')],
    ['syncKeepDownload', () => M.Keep.syncKeepDownload({}, 'keep/a/b.m4a', 'b.m4a', 'x')],
    ['keepAudioRemove', () => M.Keep.keepAudioRemove(['0123456789abcdef0123456789abcdef.m4a'])],
    ['keptAudioPath', () => M.Keep.keptAudioPath('0123456789abcdef0123456789abcdef.m4a')],
  ]) await assert.rejects(Promise.resolve().then(call), `${name} 应拒绝`);
});

await test('未知字段：清单与操作文件里多出来的字段被忽略，版本不对整份不认', () => {
  const seg = { file: '0123456789abcdef0123456789abcdef.m4a', sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', bytes: 10, from: 0, to: 2, future: 1 };
  const item = { videoId: 'v1', title: 'T', srt: 'h', dur: 60, marks: [], lines: [{ start: 0.5, end: 1.5, text: 'hi', file: seg.file, extra: true }], segs: [seg], shiny: 'x' };
  const m = M.parseKeepManifest(JSON.stringify({ v: 1, devId: DESK, at: 5, opsApplied: {}, gone: [], items: [item], newThing: [1, 2] }));
  assert.ok(m, '能读');
  assert.equal('newThing' in m, false);
  assert.equal('shiny' in m.items[0], false);
  assert.equal(M.parseKeepManifest(JSON.stringify({ v: 2, devId: DESK, at: 5, opsApplied: {}, gone: [], items: [] })), null);
  const ops = M.parseKeepOps(JSON.stringify({ v: 1, devId: DESK, at: 3, ops: [], got: {}, have: [], later: true }));
  assert.ok(ops && ops.skipped === 0);
});

await test('旧配置（没有这个字段）在手机上读出来开关是关的', () => {
  globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
  assert.equal(M.getSyncConfig().keepAudioToPhone ?? false, false);
});

console.log(`test-keep-audio-pwa: ${n} passed`);
