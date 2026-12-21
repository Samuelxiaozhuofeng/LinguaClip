/**
 * 保留原声发到手机：同步阶段入口（docs/keep-audio.md §8）。真 utils/syncKeepAudio.ts，desktop 命令全换成记账桩：
 * 开关关着（桌面 / 安卓 / 手机网页版）或手机网页版开着时，早退探测与每轮阶段一个网盘请求、一个本机文件操作都不发；开着才列一次 keep/。
 * Run with: node test-keep-audio-sync-entry.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };
const DESK = '11111111-1111-4111-8111-111111111111';
const T = 'https://dav.example.invalid/dav|u|LinguaClip';

await test('同步阶段入口：开关关着（或手机网页版）时探测与阶段都一个网盘请求不发', async () => {
  const out2 = join(tmpdir(), `keep-audio-sync-phase-${process.pid}.mjs`);
  await build({
    stdin: { contents: "export * from './utils/syncKeepAudio.ts';", resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, format: 'esm', outfile: out2, logLevel: 'silent',
    plugins: [{ name: 'stub-desktop', setup(b) {
      b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'desk', namespace: 'stub' }));
      b.onResolve({ filter: /^@tauri-apps\// }, () => ({ path: 'tauri', namespace: 'stub' }));
      // 总闸（utils/keepToPhoneGate.ts）在这里打开，测的是「开关」这一层；总闸关着的情况见 test-keep-to-phone-gate.mjs。
      b.onResolve({ filter: /^\.\/keepToPhoneGate$/ }, () => ({ path: 'gate', namespace: 'stub' }));
      b.onLoad({ filter: /^gate$/, namespace: 'stub' }, () => ({ contents: 'export const KEEP_AUDIO_TO_PHONE_READY = true;', loader: 'js' }));
      b.onLoad({ filter: /^desk$/, namespace: 'stub' }, () => ({ contents: `
        const hit = name => (...a) => { globalThis.__keepCalls.push(name); return Promise.reject(new Error('sync:network:stub')); };
        export const syncWebdavList = hit('list'), syncWebdavGetGz = hit('get'), syncWebdavPutGz = hit('put'), syncWebdavDelete = hit('del');
        export const syncKeepUpload = hit('upload'), syncKeepDownload = hit('download'), syncClipNetworkOk = hit('net');
        export const keepAudioList = hit('klist'), keepAudioRemove = hit('kremove'), keptAudioPath = hit('kpath'), pathExists = hit('exists');
        export const backupKeptAudio = hit('bk'), keepAudioCancel = () => {};`, loader: 'js' }));
      b.onLoad({ filter: /^tauri$/, namespace: 'stub' }, () => ({ contents: 'export const invoke = async () => null; export const convertFileSrc = s => s;', loader: 'js' }));
    } }],
  });
  globalThis.__keepCalls = [];
  const P = await import(out2);
  const cfgOff = { enabled: true, keepAudioToPhone: false, wifiOnlyClips: false };
  const entries = [{ name: `${DESK}.json.gz`, etag: '"1"' }];
  for (const platform of ['mac', 'windows', 'android', 'pwa']) {
    assert.deepEqual(await P.checkPendingKeepWork(platform, cfgOff, T, DESK, entries, 1), { pending: false, entries: null });
    await P.syncKeepAudioPhase({ cfg: cfgOff, devId: DESK, platform, targetKey: T, peers: [], deviceEntries: entries, peersIncomplete: false, keepEntries: null, now: 1, isAuthErr: () => false, isStale: () => false });
  }
  assert.equal(P.keepSyncOn('pwa', { keepAudioToPhone: true }), false, '手机网页版开了也不跑');
  await P.syncKeepAudioPhase({ cfg: { keepAudioToPhone: true }, devId: DESK, platform: 'pwa', targetKey: T, peers: [], deviceEntries: entries, peersIncomplete: false, keepEntries: null, now: 1, isAuthErr: () => false, isStale: () => false });
  assert.deepEqual(globalThis.__keepCalls, [], '零请求、零本机文件操作');
  await P.checkPendingKeepWork('mac', { keepAudioToPhone: true }, T, DESK, entries, 1);
  assert.deepEqual(globalThis.__keepCalls, ['list'], '开着才列一次 keep/');
});

console.log(`test-keep-audio-sync-entry: ${n} passed`);
