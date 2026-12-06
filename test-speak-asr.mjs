/**
 * Checks speak-drill ASR backend logic (utils/speakAsr.ts + utils/desktopMedia.ts):
 * 1) Strict mode dispatch (local mode never uploads to cloud even with cloud keys set)
 * 2) Local model priority (turbo / small / base / none + canInstallBase) & Windows GPU passthrough
 * 3) Explicit opt-in cloud switch persisted in localStorage (`linguaclip_speak_drill_asr`)
 * 4) Single-flight drillTranscribe concurrency & real AbortSignal -> Rust `shadow_cancel` propagation
 * 5) `installBaseModel` progress events & AbortSignal -> `cancel_speak_base_model_install`
 * 6) Static architecture & packaging guards (Tauri IPC isolation, Info.plist, build scripts, browserMock)
 * Run with: node test-speak-asr.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};

const entry = join(tmpdir(), `speak-asr-entry-${process.pid}.ts`);
const out = join(tmpdir(), `speak-asr-bundle-${process.pid}.mjs`);
writeFileSync(entry, `
export * from '${process.cwd()}/utils/speakAsr';
export * from '${process.cwd()}/utils/desktopMedia';
export { saveTranscribeConfig } from '${process.cwd()}/utils/transcribeConfig';
`);

const tauriStubPlugin = {
  name: 'tauri-ipc-harness',
  setup(b) {
    b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: 'tauri-core', namespace: 'harness' }));
    b.onResolve({ filter: /^@tauri-apps\/api\/event$/ }, () => ({ path: 'tauri-event', namespace: 'harness' }));
    b.onLoad({ filter: /^tauri-core$/, namespace: 'harness' }, () => ({
      loader: 'js',
      contents: `
        export async function invoke(cmd, args) {
          return await globalThis.__HARNESS__.invoke(cmd, args);
        }
      `,
    }));
    b.onLoad({ filter: /^tauri-event$/, namespace: 'harness' }, () => ({
      loader: 'js',
      contents: `
        export async function listen(event, cb) {
          return globalThis.__HARNESS__.listen(event, cb);
        }
      `,
    }));
  },
};

await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [tauriStubPlugin],
});

const listeners = new Map();
const calls = [];
let mockHandler = async () => null;
globalThis.__HARNESS__ = {
  async invoke(cmd, args) {
    calls.push({ cmd, args });
    return await mockHandler(cmd, args);
  },
  listen(event, cb) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(cb);
    return () => { listeners.get(event)?.delete(cb); };
  },
};
const emitEvent = (event, payload) => {
  for (const cb of [...(listeners.get(event) ?? [])]) cb({ payload });
};

const M = await import(out);

const mkCfg = (o = {}) => ({
  mode: 'local',
  localModel: 'standard',
  gpu: false,
  gpuName: '',
  groqKey: '',
  bailianKey: '',
  customUrl: '',
  customKey: '',
  customModel: 'whisper-1',
  splitLong: true,
  ...o,
});

const mkLocal = (activeModel) => ({
  ready: !!activeModel,
  activeModel,
  baseInstalled: activeModel === 'base',
  binaryInstalled: !!activeModel,
  dir: '/tmp/whisper',
  bytes: activeModel ? 0 : 59_707_625,
});

// --- 1. Pure resolveDrillAsrPlan matrix ---
{
  // Local mode, nothing installed, no cloud key -> engine 'none', canInstallBase true
  const p0 = M.resolveDrillAsrPlan(mkCfg(), false, mkLocal(null), false);
  assert.deepEqual(p0.state, { engine: 'none', mode: 'local', canInstallBase: true, cloudConfigured: false });
  assert.equal(p0.request, null);

  // Local mode, nothing installed, Groq key present -> MUST NOT silently use cloud!
  const p1 = M.resolveDrillAsrPlan(mkCfg({ groqKey: 'gsk_valid_1234' }), false, mkLocal(null), false);
  assert.deepEqual(p1.state, { engine: 'none', mode: 'local', canInstallBase: true, cloudConfigured: true });
  assert.equal(p1.request, null);

  // Local mode, turbo installed, Groq key present -> stays local with turbo ('standard')
  const p2 = M.resolveDrillAsrPlan(mkCfg({ groqKey: 'gsk_valid_1234' }), false, mkLocal('turbo'), false);
  assert.deepEqual(p2.state, { engine: 'local', mode: 'local', localModel: 'turbo', canInstallBase: false, cloudConfigured: true });
  assert.equal(p2.request?.engine, 'local');
  assert.equal(p2.request?.model, 'standard');
  assert.equal(p2.request?.gpu, false);

  // Local mode, small installed -> model 'light'; base installed -> model 'base'
  const pSmall = M.resolveDrillAsrPlan(mkCfg({ localModel: 'light' }), false, mkLocal('small'), false);
  assert.equal(pSmall.state.localModel, 'small');
  assert.equal(pSmall.request?.model, 'light');

  const pBase = M.resolveDrillAsrPlan(mkCfg({ gpu: true, gpuName: 'NVIDIA RTX 4070' }), false, mkLocal('base'), true);
  assert.equal(pBase.state.localModel, 'base');
  assert.equal(pBase.request?.model, 'base');
  assert.equal(pBase.request?.gpu, true);
  assert.equal(pBase.request?.gpuName, 'NVIDIA RTX 4070');

  // macOS ignores cfg.gpu
  const pMac = M.resolveDrillAsrPlan(mkCfg({ gpu: true, gpuName: 'Apple' }), false, mkLocal('base'), false);
  assert.equal(pMac.request?.gpu, false);

  // Local mode + explicit opt-in cloud (useCloud = true) when NO local model -> uses configured Bailian
  const pOptIn = M.resolveDrillAsrPlan(mkCfg({ bailianKey: 'sk-bailian-123' }), true, mkLocal(null), false);
  assert.deepEqual(pOptIn.state, { engine: 'cloud', mode: 'local', canInstallBase: false, cloudConfigured: true });
  assert.equal(pOptIn.request?.engine, 'bailian');

  // Local mode + useCloud = true, but a local model IS installed -> automatically returns to local!
  const pOptInWithLocal = M.resolveDrillAsrPlan(mkCfg({ bailianKey: 'sk-bailian-123' }), true, mkLocal('base'), false);
  assert.deepEqual(pOptInWithLocal.state, { engine: 'local', mode: 'local', localModel: 'base', canInstallBase: false, cloudConfigured: true });
  assert.equal(pOptInWithLocal.request?.engine, 'local');
  assert.equal(pOptInWithLocal.request?.model, 'base');

  // Local mode + useCloud = true, but cloud key was later removed -> falls back cleanly to local / none
  const pOptInCleared = M.resolveDrillAsrPlan(mkCfg(), true, mkLocal('base'), false);
  assert.deepEqual(pOptInCleared.state, { engine: 'local', mode: 'local', localModel: 'base', canInstallBase: false, cloudConfigured: false });
  assert.equal(pOptInCleared.request?.engine, 'local');

  // Cloud mode fail-closed when selected provider key is missing (even if another provider has a key)
  const pCloudMissing = M.resolveDrillAsrPlan(mkCfg({ mode: 'cloud', groqKey: '', bailianKey: 'sk-bailian' }), false, mkLocal('turbo'), false);
  assert.deepEqual(pCloudMissing.state, { engine: 'none', mode: 'cloud', canInstallBase: false, cloudConfigured: false });
  assert.equal(pCloudMissing.request, null);

  // Cloud modes configured
  assert.equal(M.resolveDrillAsrPlan(mkCfg({ mode: 'cloud', groqKey: 'gsk_ok' }), false, null, false).request?.engine, 'groq');
  assert.equal(M.resolveDrillAsrPlan(mkCfg({ mode: 'bailian', bailianKey: 'sk-ok' }), false, null, false).request?.engine, 'bailian');
  const pCustom = M.resolveDrillAsrPlan(
    mkCfg({ mode: 'custom', customUrl: 'https://asr.example.com/v1', customKey: 'sk-c', customModel: 'w-1' }),
    false, null, false,
  );
  assert.equal(pCustom.request?.engine, 'custom');
  assert.equal(pCustom.request?.apiUrl, 'https://asr.example.com/v1');
  assert.equal(pCustom.request?.model, 'w-1');

  // Bad key (with space / non-ASCII) counts as unconfigured
  const pBadKey = M.resolveDrillAsrPlan(mkCfg({ mode: 'cloud', groqKey: 'gsk_bad key' }), false, null, false);
  assert.equal(pBadKey.state.engine, 'none');
  assert.equal(pBadKey.state.cloudConfigured, false);
}

// --- 2. setDrillUseCloud localStorage persistence ---
{
  store.clear();
  assert.equal(M.SPEAK_DRILL_ASR_KEY, 'linguaclip_speak_drill_asr');
  assert.equal(M.getDrillUseCloud(), false);
  M.speakAsr.setDrillUseCloud(true);
  assert.equal(M.getDrillUseCloud(), true);
  assert.equal(JSON.parse(store.get('linguaclip_speak_drill_asr')).useCloud, true);
  M.speakAsr.setDrillUseCloud(false);
  assert.equal(M.getDrillUseCloud(), false);
}

// --- 3. getDrillAsrState & drillTranscribe end-to-end + single-flight + Rust cancel ---
{
  store.clear();
  calls.length = 0;
  M.saveTranscribeConfig(mkCfg({ mode: 'local', localModel: 'standard', groqKey: 'gsk_secret_123' }));
  const wav = new Uint8Array(64);
  wav.set([0x52, 0x49, 0x46, 0x46], 0);

  // (a) Local mode with base installed stays local despite groqKey
  mockHandler = async (cmd, args) => {
    if (cmd === 'speak_base_model_status') return mkLocal('base');
    if (cmd === 'shadow_transcribe') return { text: '  hello from base  ', words: [] };
    return null;
  };
  const stLocal = await M.speakAsr.getDrillAsrState();
  assert.deepEqual(stLocal, { engine: 'local', mode: 'local', localModel: 'base', canInstallBase: false, cloudConfigured: true });
  const text1 = await M.speakAsr.drillTranscribe(wav, 'en');
  assert.equal(text1, 'hello from base');
  const lastTx = calls.filter(c => c.cmd === 'shadow_transcribe').at(-1);
  assert.equal(lastTx.args.engine, 'local');
  assert.equal(lastTx.args.model, 'base');
  assert.equal(lastTx.args.apiKey, null);

  // (b) Explicit opt-in to cloud via setDrillUseCloud(true) ONLY takes effect when no local model is ready;
  //     once a local model becomes ready, it automatically returns to local without user toggling!
  let localModelState = mkLocal(null);
  mockHandler = async (cmd, args) => {
    if (cmd === 'speak_base_model_status') return localModelState;
    if (cmd === 'shadow_transcribe') return { text: `ok:${args.engine}:${args.lang}`, words: [] };
    return null;
  };
  M.speakAsr.setDrillUseCloud(true);
  const stCloud = await M.speakAsr.getDrillAsrState();
  assert.deepEqual(stCloud, { engine: 'cloud', mode: 'local', canInstallBase: false, cloudConfigured: true });
  await M.speakAsr.drillTranscribe(wav, 'en');
  const cloudTx = calls.filter(c => c.cmd === 'shadow_transcribe').at(-1);
  assert.equal(cloudTx.args.engine, 'groq');
  assert.equal(cloudTx.args.apiKey, 'gsk_secret_123');

  // Now local model gets installed while useCloud is STILL true -> auto-returns to local!
  localModelState = mkLocal('base');
  const stAutoBack = await M.speakAsr.getDrillAsrState();
  assert.deepEqual(stAutoBack, { engine: 'local', mode: 'local', localModel: 'base', canInstallBase: false, cloudConfigured: true });
  await M.speakAsr.drillTranscribe(wav, 'en');
  const backLocalTx = calls.filter(c => c.cmd === 'shadow_transcribe').at(-1);
  assert.equal(backLocalTx.args.engine, 'local');
  assert.equal(backLocalTx.args.model, 'base');
  M.speakAsr.setDrillUseCloud(false);

  // (b2) Unsupported languages (e.g. 'other', 'it') map to 'auto' before invoking Rust shadow_transcribe
  await M.speakAsr.drillTranscribe(wav, 'other');
  assert.equal(calls.filter(c => c.cmd === 'shadow_transcribe').at(-1).args.lang, 'auto', "'other' maps to 'auto'");
  await M.speakAsr.drillTranscribe(wav, 'it');
  assert.equal(calls.filter(c => c.cmd === 'shadow_transcribe').at(-1).args.lang, 'auto', "unsupported 'it' maps to 'auto'");
  await M.speakAsr.drillTranscribe(wav, 'en-US');
  assert.equal(calls.filter(c => c.cmd === 'shadow_transcribe').at(-1).args.lang, 'en', "'en-US' normalizes to 'en'");
  for (const sup of ['en', 'es', 'ja', 'zh', 'fr', 'de', 'ko', 'no', 'auto']) {
    await M.speakAsr.drillTranscribe(wav, sup);
    assert.equal(calls.filter(c => c.cmd === 'shadow_transcribe').at(-1).args.lang, sup, `supported '${sup}' passes through`);
  }

  // (c) Single-flight concurrency: new drillTranscribe cancels previous job and invokes shadow_cancel in Rust
  calls.length = 0;
  let firstJobId = null;
  let resolveFirst = null;
  mockHandler = async (cmd, args) => {
    if (cmd === 'speak_base_model_status') return mkLocal('base');
    if (cmd === 'shadow_transcribe') {
      if (!firstJobId) {
        firstJobId = args.jobId;
        return await new Promise(r => { resolveFirst = r; });
      }
      return { text: 'second wins', words: [] };
    }
    return null;
  };
  const pFirst = M.speakAsr.drillTranscribe(wav, 'en');
  // Let first call reach shadow_transcribe
  await new Promise(r => setTimeout(r, 15));
  assert.ok(firstJobId, 'first job started');
  const pSecond = M.speakAsr.drillTranscribe(wav, 'en');
  await assert.rejects(() => pFirst, err => err?.name === 'AbortError');
  const secondText = await pSecond;
  assert.equal(secondText, 'second wins');
  const cancelCall = calls.find(c => c.cmd === 'shadow_cancel' && c.args.jobId === firstJobId);
  assert.ok(cancelCall, 'new drillTranscribe MUST send shadow_cancel with previous jobId to Rust');
  resolveFirst?.({ text: 'stale', words: [] });

  // (d) External AbortSignal propagates to shadow_cancel immediately
  calls.length = 0;
  let thirdJobId = null;
  mockHandler = async (cmd, args) => {
    if (cmd === 'speak_base_model_status') return mkLocal('base');
    if (cmd === 'shadow_transcribe') {
      thirdJobId = args.jobId;
      return await new Promise(() => {}); // hangs forever unless cancelled
    }
    return null;
  };
  const ac = new AbortController();
  const pThird = M.speakAsr.drillTranscribe(wav, 'ja', ac.signal);
  await new Promise(r => setTimeout(r, 15));
  assert.ok(thirdJobId, 'third job started');
  ac.abort();
  await assert.rejects(() => pThird, err => err?.name === 'AbortError');
  assert.ok(
    calls.some(c => c.cmd === 'shadow_cancel' && c.args.jobId === thirdJobId),
    'AbortSignal MUST send shadow_cancel with active jobId to Rust',
  );

  // (e) Pre-aborted signal rejects immediately without calling shadow_transcribe
  calls.length = 0;
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => M.speakAsr.drillTranscribe(wav, 'en', preAborted.signal), err => err?.name === 'AbortError');
  assert.equal(calls.length, 0, 'pre-aborted signal makes zero IPC calls');
}

// --- 4. installBaseModel progress & cancellation ---
{
  calls.length = 0;
  const pcts = [];
  mockHandler = async (cmd, args) => {
    if (cmd === 'install_speak_base_model') {
      emitEvent('speak-base-model-progress', 25);
      emitEvent('speak-base-model-progress', 75);
      return null;
    }
    return null;
  };
  await M.speakAsr.installBaseModel(p => pcts.push(p));
  assert.deepEqual(pcts, [25, 75, 100], 'installBaseModel forwards progress and finishes at 100');
  assert.equal(listeners.get('speak-base-model-progress')?.size ?? 0, 0, 'progress listener cleaned up');

  // Abort mid-download sends cancel_speak_base_model_install with jobId and ignores late progress
  calls.length = 0;
  const pcts2 = [];
  let installJobId = null;
  mockHandler = async (cmd, args) => {
    if (cmd === 'install_speak_base_model') {
      installJobId = args.jobId;
      emitEvent('speak-base-model-progress', 15);
      return await new Promise(() => {});
    }
    return null;
  };
  const ac = new AbortController();
  const pInst = M.speakAsr.installBaseModel(p => pcts2.push(p), ac.signal);
  await new Promise(r => setTimeout(r, 15));
  assert.ok(installJobId, 'install job started');
  ac.abort();
  await assert.rejects(() => pInst, err => err?.name === 'AbortError');
  emitEvent('speak-base-model-progress', 90); // late event after abort must be ignored
  assert.deepEqual(pcts2, [15]);
  assert.ok(
    calls.some(c => c.cmd === 'cancel_speak_base_model_install' && c.args.jobId === installJobId),
    'aborted installBaseModel MUST call cancel_speak_base_model_install with jobId',
  );
  assert.equal(listeners.get('speak-base-model-progress')?.size ?? 0, 0, 'progress listener cleaned up after abort');
}

// --- 5. Static architecture, Info.plist, build scripts & browserMock guards ---
{
  const speakAsrSrc = readFileSync('utils/speakAsr.ts', 'utf8');
  assert.ok(!/@tauri-apps/.test(speakAsrSrc), 'utils/speakAsr.ts must NEVER import @tauri-apps directly');

  const plistSrc = readFileSync('src-tauri/Info.plist', 'utf8');
  assert.ok(plistSrc.includes('跟读') && plistSrc.includes('开口练习'), 'Info.plist mentions both 跟读 and 开口练习');

  const macBuild = readFileSync('scripts/build-whisper-cli.sh', 'utf8');
  assert.ok(macBuild.includes('-DWHISPER_BUILD_SERVER=ON') && macBuild.includes('whisper-server'), 'build-whisper-cli.sh builds whisper-server');

  const winBuild = readFileSync('.github/workflows/whisper-vulkan.yml', 'utf8');
  assert.ok(winBuild.includes('-DWHISPER_BUILD_SERVER=ON') && winBuild.includes('whisper-server'), 'whisper-vulkan.yml builds whisper-server');

  const mockSrc = ['dev/browserMock.ts', ...readdirSync('dev/browserMock').filter(f => f.endsWith('.ts')).map(f => `dev/browserMock/${f}`)]
    .map(f => readFileSync(f, 'utf8')).join('\n');
  for (const cmd of ['speak_base_model_status', 'install_speak_base_model', 'cancel_speak_base_model_install', 'shadow_cancel', 'shadow_transcribe']) {
    assert.ok(mockSrc.includes(`case '${cmd}':`), `dev/browserMock.ts handles ${cmd}`);
  }
}

console.log('speak-asr ok');
