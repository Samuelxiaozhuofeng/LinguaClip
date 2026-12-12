/**
 * 设置里「拉取声音列表」按钮（docs/tts-providers.md 设置一节 + 服务商表）：
 * Gemini 真去 models 接口拉 TTS 模型（顺带验 Key），声音给内置预置名；Key 错报「Key 不对」且声音照样给；
 * Fish 等其他服务商的拉取不变。
 * Run with: node test-tts-lists.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `tts-lists-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/tts/config';
      export * from './utils/tts/route';
      export * from './utils/tts/fetchLists';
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

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
const M = await import(out);

const MODELS_JSON = {
  models: [
    { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.8-flash-tts', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.8-flash-lite-tts', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-pro-preview-tts', supportedGenerationMethods: ['generateContent', 'countTokens'] },
    { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
  ],
};
const gem = { ...M.DEFAULT_TTS_CONFIG, mode: 'custom', provider: 'gemini', apiKey: 'gem-key', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-3.8-flash-tts', voices: {} };

function routerWith(answer) {
  const reqs = [];
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => gem,
    fetcher: async (url, init) => { reqs.push({ url: String(url), init }); return answer(String(url)); },
  });
  return { router, reqs };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// 1. Gemini: the button really asks Google (key check) and returns TTS models + the 30 built-in voices.
{
  const { router, reqs } = routerWith(() => json(MODELS_JSON));
  assert.equal(M.providerListsModels('gemini'), true);
  assert.equal(M.providerListsModels('fish'), false);
  const r = await M.fetchTtsLists(gem, router);
  assert.equal(reqs.length, 1, 'one request to the models endpoint');
  assert.match(reqs[0].url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\?/);
  assert.equal(reqs[0].init.headers['x-goog-api-key'], 'gem-key');
  assert.ok(!reqs[0].url.includes('gem-key'), 'key not in URL');
  assert.deepEqual(r.models, ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-pro-preview-tts'], 'only TTS models, preset order first; retired 2.5 flash preview left out (config migrates it away)');
  assert.equal(r.error, null);
  for (const l of M.TTS_LANGS) assert.equal(r.voices[l].length, 30, `built-in voices for ${l}`);
  assert.ok(r.voices.en.some(v => v.id === 'Kore'));
}

// 2. Gemini bad key: Google answers 400 API_KEY_INVALID → reported as a key problem; voices still offered.
{
  // Google's real answer for a bad key (reason sits past the first 160 characters).
  const { router } = routerWith(() => new Response(JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] } }, null, 2), { status: 400 }));
  const r = await M.fetchTtsLists(gem, router);
  assert.equal(r.error?.code, 'auth', '400 on models list = bad key');
  assert.ok(!String(r.error?.message).includes('gem-key'));
  assert.equal(r.models, null);
  assert.equal(r.voices.en.length, 30, 'voices still listed');
}

// 2b. Other 400s are not a key problem: classified by status like everywhere else.
{
  const { router } = routerWith(() => json({ error: { code: 400, message: 'Invalid page size.', status: 'INVALID_ARGUMENT' } }, 400));
  const r = await M.fetchTtsLists(gem, router);
  assert.equal(r.error?.code, 'server', 'a 400 that is not API_KEY_INVALID is not reported as a bad key');
}

// 2c. 200 whose body is not a models list (HTML from a proxy, cut-off JSON, no models array) → bad_response, not "0 models".
for (const body of ['<html><body>Sign in</body></html>', '{"models": [{"name": "models/gemini-3.8-fl', '{}']) {
  const { router } = routerWith(() => new Response(body, { status: 200 }));
  const r = await M.fetchTtsLists(gem, router);
  assert.equal(r.error?.code, 'bad_response', `unreadable models answer: ${body.slice(0, 20)}`);
  assert.equal(r.models, null);
}

// 2d. A 401 whose body never finishes fails at once (only a 400's body is read).
{
  const stalled = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"error":')); } }), { status: 401 });
  const { router } = routerWith(stalled);
  const t0 = Date.now();
  const r = await M.fetchTtsLists(gem, router);
  assert.equal(r.error?.code, 'auth');
  assert.ok(Date.now() - t0 < 1000, `401 with a stalled body must not wait (${Date.now() - t0} ms)`);
}

// 3. Gemini network failure → network error surfaced (not swallowed).
{
  const { router } = routerWith(() => { throw new TypeError('error sending request'); });
  const r = await M.fetchTtsLists(gem, router);
  assert.equal(r.error?.code, 'network');
}

// 4. Fish: unchanged — per-language voice lists, no model request.
{
  const fish = { ...M.DEFAULT_TTS_CONFIG, mode: 'custom', provider: 'fish', apiKey: 'fk', baseUrl: 'https://api.fish.audio', voices: {} };
  const reqs = [];
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => fish,
    fetcher: async (url) => { reqs.push(String(url)); return json({ items: [{ _id: 'v1', title: 'Voice One', languages: ['en', 'es'] }], total: 1 }); },
  });
  const r = await M.fetchTtsLists(fish, router);
  assert.equal(r.error, null);
  assert.equal(r.models, null, 'Fish has no model list');
  assert.ok(reqs.length >= 1 && reqs.every(u => u.startsWith('https://api.fish.audio')), 'Fish asks its own API');
  assert.ok(Object.keys(r.voices).length === M.TTS_LANGS.length);
  // Fish failure keeps old behaviour: error out, nothing replaced.
  const bad = M.createTtsRouter({ supported: () => true, getConfig: () => fish, fetcher: async () => json({}, 401) });
  const rb = await M.fetchTtsLists(fish, bad);
  assert.equal(rb.error?.code, 'auth');
  assert.equal(rb.voices, null);
}

console.log('test-tts-lists: all passed');
