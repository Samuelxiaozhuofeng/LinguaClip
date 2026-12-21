/**
 * 「原声发到手机」代码级总闸（utils/keepToPhoneGate.ts，docs/keep-audio.md §8）：总闸关着时，
 * 即使本机配置里存过 keepAudioToPhone: true（开发期打开过），电脑 / 安卓的同步早退探测与每轮阶段也
 * 一个网盘请求（列 / 读 / 写 / 删 / 上传 / 下载）、一次本机原声文件操作、一次标记写入都不发；设置搜索里也搜不到这一项。
 * Run with: node test-keep-to-phone-gate.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };
const DESK = '11111111-1111-4111-8111-111111111111';
const PHONE = '22222222-2222-4222-8222-222222222222';
const T = 'https://dav.example.invalid/dav|u|LinguaClip';

const out = join(tmpdir(), `keep-to-phone-gate-${process.pid}.mjs`);
await build({
  stdin: {
    contents: "export * from './utils/syncKeepAudio.ts'; export { searchSettings, SETTINGS_INDEX } from './components/settingsIndex.ts'; export { encodePairCode, decodePairCode } from './utils/syncConfig.ts';",
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
  plugins: [{ name: 'record', setup(b) {
    b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'desk', namespace: 'stub' }));
    b.onResolve({ filter: /^\.\/watchMarks$/ }, () => ({ path: 'marks', namespace: 'stub' }));
    b.onResolve({ filter: /^@tauri-apps\// }, () => ({ path: 'tauri', namespace: 'stub' }));
    const rec = `const hit = name => (...a) => { globalThis.__calls.push(name); return Promise.resolve([]); };`;
    b.onLoad({ filter: /^desk$/, namespace: 'stub' }, () => ({ contents: `${rec}
      export const syncWebdavList = hit('list'), syncWebdavGetGz = hit('get'), syncWebdavPutGz = hit('put'), syncWebdavDelete = hit('del');
      export const syncKeepUpload = hit('upload'), syncKeepDownload = hit('download'), syncClipNetworkOk = hit('net');
      export const keepAudioList = hit('klist'), keepAudioRemove = hit('kremove'), keptAudioPath = hit('kpath'), pathExists = hit('exists');
      export const backupKeptAudio = hit('bk'), keepAudioCancel = () => {};`, loader: 'js' }));
    b.onLoad({ filter: /^marks$/, namespace: 'stub' }, () => ({ contents: `${rec}
      export const editWatchMarksVersioned = hit('markWrite'), loadWatchMarks = (...a) => { globalThis.__calls.push('markRead'); return Promise.resolve({ status: 'none', marks: [] }); };`, loader: 'js' }));
    b.onLoad({ filter: /^tauri$/, namespace: 'stub' }, () => ({ contents: 'export const invoke = async () => null; export const convertFileSrc = s => s;', loader: 'js' }));
  } }],
});
globalThis.__calls = [];
const P = await import(out);

await test('配置里 toPhone=true 但总闸关：电脑 / 安卓探测与每轮阶段零上传、零删除、零标记写入', async () => {
  // 开发期打开过：本机配置存着 true，网盘上还有对端清单与手机回传文件。
  const cfgOn = { enabled: true, keepAudioToPhone: true, wifiOnlyClips: false };
  const entries = [{ name: `${DESK}.json.gz`, etag: '"1"' }, { name: `${PHONE}.json.gz`, etag: '"2"' }];
  for (const platform of ['mac', 'windows', 'android']) {
    for (const manual of [false, true]) {
      const chk = await P.checkPendingKeepWork(platform, cfgOn, T, platform === 'android' ? PHONE : DESK, entries, 1);
      assert.deepEqual(chk, { pending: false, entries: null }, `${platform}: 不算待办、不列 keep/`);
      await P.syncKeepAudioPhase({
        cfg: cfgOn, devId: platform === 'android' ? PHONE : DESK, platform, targetKey: T, peers: [], deviceEntries: entries,
        peersIncomplete: false, keepEntries: null, now: 1, manual, isAuthErr: () => false, isStale: () => false,
      });
    }
  }
  assert.deepEqual(globalThis.__calls, [], '零网盘请求、零本机原声文件操作、零标记读写');
  for (const platform of ['mac', 'windows', 'android']) assert.equal(P.keepSyncOn(platform, cfgOn), false, `${platform}: 总闸关着 = 当作关`);
});

await test('总闸关：设置搜索搜不到「把保留的原声发到手机」', async () => {
  const ctx = { mac: true, windows: false, localTranscribe: true };
  assert.equal(P.searchSettings('保留原声 手机', ctx).some(i => i.id === 's-keep-to-phone'), false);
  assert.equal(P.searchSettings('kept audio offline', ctx).some(i => i.id === 's-keep-to-phone'), false);
});

await test('总闸关：配对码不带也不认「原声发到手机」（开发期存过 true 的电脑不把它带给新手机）', async () => {
  const base = { preset: 'custom', url: 'https://dav.example.invalid/dav/', username: 'u', password: 'p', rootDir: 'LinguaClip', syncClips: true, wifiOnlyClips: false };
  const code = P.encodePairCode({ ...base, keepAudioToPhone: true });
  const json = JSON.parse(Buffer.from(code.slice('linguaclip-sync://v1/'.length).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
  assert.equal(json.o, undefined, '编码不带 o');
  const withO = 'linguaclip-sync://v1/' + Buffer.from(JSON.stringify({ ...json, o: 1 })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const dec = P.decodePairCode(withO);
  assert.ok(dec, '带 o:1 的码照样能解（其余配置正常）');
  assert.equal(dec.keepAudioToPhone, undefined, '解码不认 o');
});

console.log(`test-keep-to-phone-gate: ${n} passed`);
