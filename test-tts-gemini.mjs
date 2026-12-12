/**
 * Gemini 发音（docs/tts-providers.md 服务商表 + §3）：默认用快的 3.8 模型、旧 2.5 flash preview 配置自动迁移、
 * 超时单独文案、Gemini 超时不重试（避免重复计费）而 Fish 等照旧重试。
 * Run with: node test-tts-gemini.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `tts-gemini-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/tts/config';
      export * from './utils/tts/route';
      export { getTtsAdapter } from './utils/tts/registry';
      export { ttsErrorMessageKey } from './utils/tts/errorText';
      export { zh } from './utils/i18n.zh';
      export { en } from './utils/i18n.en';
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
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'httpstub' }));
      b.onLoad({ filter: /.*/, namespace: 'httpstub' }, () => ({ contents: 'export const fetch = () => { throw new Error("real http in test"); };' }));
      b.onResolve({ filter: /\/desktop$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const synthesizeSpeech = async () => null;
          export const ttsCustomSupported = () => true;
          export const ttsCacheGet = async () => null;
          export const ttsCachePut = async () => {};
        `,
      }));
    },
  }],
});

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
};
const M = await import(out);
const OLD = 'gemini-2.5-flash-preview-tts';

// 1. Default model is the fast 3.8 one; the slow 2.5 preview is no longer offered.
{
  const p = M.TTS_PRESETS.gemini;
  assert.equal(p.defaultModel, 'gemini-3.8-flash-tts');
  assert.deepEqual(p.modelOptions, ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']);
  assert.equal(M.getTtsAdapter('gemini').defaultModel, 'gemini-3.8-flash-tts', 'adapter default matches preset');
}

// 2. Saved config still on the old 2.5 flash preview migrates on read; other models stay as typed.
{
  const raw = (model, extra = {}) => JSON.stringify({ mode: 'custom', provider: 'gemini', apiKey: 'k', model, ...extra });
  assert.equal(M.parseTtsConfig(raw(OLD)).model, 'gemini-3.8-flash-tts', 'old default migrates');
  assert.equal(M.parseTtsConfig(raw(` ${OLD} `)).model, 'gemini-3.8-flash-tts', 'old default with spaces migrates');
  assert.equal(M.parseTtsConfig(raw('gemini-2.5-pro-preview-tts')).model, 'gemini-2.5-pro-preview-tts', 'hand-picked other model kept');
  assert.equal(M.parseTtsConfig(raw('my-custom-tts')).model, 'my-custom-tts');
  // Stored Gemini profile (user is on Fish now) migrates too, so switching back gets the fast model.
  const fishNow = M.parseTtsConfig(JSON.stringify({
    mode: 'custom', provider: 'fish', model: 's1',
    profiles: { gemini: { apiKey: 'g', model: OLD, voices: {} } },
  }));
  assert.equal(fishNow.model, 's1', 'other provider untouched');
  assert.equal(fishNow.profiles.gemini.model, 'gemini-3.8-flash-tts', 'stored Gemini profile migrates');
  // Same model string under a non-Gemini provider is not touched.
  assert.equal(M.parseTtsConfig(JSON.stringify({ mode: 'custom', provider: 'openai', model: OLD })).model, OLD);
}

// 3. Timeout has its own message, not shared with "network unreachable"; both languages have it.
{
  const kt = M.ttsErrorMessageKey('timeout');
  const kn = M.ttsErrorMessageKey('network');
  assert.ok(kt && kn && kt !== kn, 'timeout and network map to different texts');
  assert.ok(M.zh[kt] && M.en[kt], 'timeout text exists in zh and en');
  assert.match(M.zh[kt], /慢/, 'zh timeout text says the service is slow');
  assert.doesNotMatch(M.zh[kn], /超时/, 'zh network text no longer mentions timeout');
}

// 4. Gemini: one long attempt, a timeout is not retried (each aborted call may still be billed).
//    Fish: still 3 attempts on timeout.
async function hangRun(cfg, attemptTimeoutMs) {
  let http = 0;
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => cfg,
    fetcher: (_u, init) => { http++; return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))); },
    edgeSynthesize: async () => null,
    diskGet: async () => null,
    diskPut: async () => {},
    recordError: () => {},
    clearError: () => {},
    sleep: async () => {},
    attemptTimeoutMs,
  });
  const r = await router.synthesize('hola', 'es');
  return { r, http };
}
{
  assert.equal(M.getTtsAdapter('gemini').attemptTimeoutMs, 15000, 'Gemini gets a 15 s attempt');
  assert.equal(M.getTtsAdapter('fish').attemptTimeoutMs, undefined, 'Fish keeps the shared 7 s');
  const gem = { ...M.DEFAULT_TTS_CONFIG, mode: 'custom', provider: 'gemini', apiKey: 'k', model: 'gemini-3.8-flash-tts', voices: {} };
  const g = await hangRun(gem, 50);
  assert.equal(g.r.error?.code, 'timeout');
  assert.equal(g.http, 1, 'Gemini timeout: no second request');
  const fish = { ...M.DEFAULT_TTS_CONFIG, mode: 'custom', provider: 'fish', apiKey: 'k', voices: { es: 'v' } };
  const f = await hangRun(fish, 50);
  assert.equal(f.r.error?.code, 'timeout');
  assert.equal(f.http, 3, 'Fish timeout still retried up to 3 times');
  // Gemini still retries a plain network failure (nothing generated, nothing billed).
  let http = 0;
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => gem,
    fetcher: async () => { http++; throw new TypeError('error sending request'); },
    edgeSynthesize: async () => null, diskGet: async () => null, diskPut: async () => {},
    recordError: () => {}, clearError: () => {}, sleep: async () => {},
  });
  await router.synthesize('hola', 'es');
  assert.equal(http, 3, 'Gemini network error still retried');
  // Paid wait at the entry point covers Gemini's single long attempt.
  assert.ok(M.WAIT_MS_PAID >= 15000);
}

console.log('test-tts-gemini: all passed');
