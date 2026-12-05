/**
 * Checks Track B TTS providers, router, caching, fallback, wordVoice integration,
 * speech.ts loadClip routing, and cross-platform backup exclusion (docs/tts-providers.md §6).
 * Run with: node test-tts.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `tts-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/tts/types';
      export * from './utils/tts/common';
      export * from './utils/tts/config';
      export * from './utils/tts/registry';
      export * from './utils/tts/route';
      export { createRoutedVoices } from './utils/wordVoice';
      export { loadClip } from './utils/speech';
      export { SECRET_KEYS, DEVICE_ONLY, planLocalStorage } from './utils/backup';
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
      b.onLoad({ filter: /.*/, namespace: 'httpstub' }, () => ({ contents: 'export const fetch = (...a) => globalThis.__httpFetch(...a);' }));
      b.onResolve({ filter: /\/(desktop|videoStorage|deckLang|dictVoice)$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /desktop$/, namespace: 'stub' }, () => ({
        contents: `
          export const synthesizeSpeech = (...a) => globalThis.__edgeTts(...a);
          export const ttsCustomSupported = () => globalThis.__desktopSupported ?? true;
          export const ttsCacheGet = (...a) => globalThis.__diskGet ? globalThis.__diskGet(...a) : Promise.resolve(null);
          export const ttsCachePut = (...a) => globalThis.__diskPut ? globalThis.__diskPut(...a) : Promise.resolve();
        `,
      }));
      b.onLoad({ filter: /dictVoice$/, namespace: 'stub' }, () => ({ contents: 'export const dictVoice = async () => "none";' }));
      b.onLoad({ filter: /deckLang$/, namespace: 'stub' }, () => ({ contents: "export const videoLang = () => 'en';" }));
      b.onLoad({ filter: /videoStorage$/, namespace: 'stub' }, () => ({ contents: 'export const getVideoRecord = async () => null; export const updateVideoWith = async () => null;' }));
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
const bytesOf = (...vals) => new Uint8Array(vals).buffer;
const hexOf = (...vals) => vals.map(v => v.toString(16).padStart(2, '0')).join('');
const b64Of = (...vals) => Buffer.from(vals).toString('base64');
const later = (ms, fn) => new Promise(r => setTimeout(() => r(typeof fn === 'function' ? fn() : fn), ms));
const headerOf = (headers, name) => {
  if (!headers) return undefined;
  const want = name.toLowerCase();
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === want) return String(v);
  }
  return undefined;
};

// =========================================================================
// 1. URL allowlist & LAN http rejection + secret redaction
// =========================================================================
assert.equal(M.checkTtsUrl('https://api.fish.audio/v1/tts').ok, true);
assert.equal(M.checkTtsUrl('http://127.0.0.1:8880/v1/audio/speech').ok, true);
assert.equal(M.checkTtsUrl('http://localhost:8000/v1/audio/speech').ok, true);
assert.equal(M.checkTtsUrl('http://my-mac.tail123.ts.net:8880/v1/audio/speech').ok, true);
assert.deepEqual(M.checkTtsUrl('http://192.168.1.50:8880/v1/audio/speech'), { ok: false, code: 'lan_http' });
assert.deepEqual(M.checkTtsUrl('http://10.0.0.5:8080/v1'), { ok: false, code: 'lan_http' });
assert.deepEqual(M.checkTtsUrl('ftp://example.com/a'), { ok: false, code: 'invalid_url' });

assert.equal(
  M.redactSecret('failed at https://x?key=sk-secret-999 with sk-secret-999', 'sk-secret-999'),
  'failed at https://x?key=[REDACTED] with [REDACTED]',
);

// =========================================================================
// 2. All 10 adapters: request URL/headers/body & response decoding
// =========================================================================
const baseCfg = (over = {}) => ({
  apiKey: 'secret-key-123',
  baseUrl: '',
  region: 'eastus',
  appId: 'app-007',
  cluster: 'volcano_tts',
  model: '',
  ...over,
});

// 2.1 Edge
{
  const edgeCalls = [];
  const res = await M.getTtsAdapter('edge').synthesize('hello', 'en', '', 1, {
    config: baseCfg(),
    edgeSynthesize: async (text, voice) => { edgeCalls.push([text, voice]); return bytesOf(1, 2, 3); },
  });
  assert.deepEqual(edgeCalls, [['hello', 'en-US-JennyNeural']]);
  assert.equal(res.mime, 'audio/mpeg');
  assert.equal(res.ext, 'mp3');
  assert.deepEqual([...new Uint8Array(res.bytes)], [1, 2, 3]);
}

// 2.2 OpenAI-compatible (also verifies WAV content-type propagation & LAN rejection)
{
  const reqs = [];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), {
      status: 200,
      headers: { 'content-type': 'audio/wav' },
    });
  };
  const res = await M.getTtsAdapter('openai').synthesize('coffee', 'en', 'nova', 1.25, {
    config: baseCfg({ baseUrl: 'http://127.0.0.1:8880/v1', model: 'kokoro-v1' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'http://127.0.0.1:8880/v1/audio/speech');
  assert.equal(headerOf(reqs[0].init.headers, 'authorization'), 'Bearer secret-key-123');
  assert.deepEqual(JSON.parse(reqs[0].init.body), {
    model: 'kokoro-v1', input: 'coffee', voice: 'nova', response_format: 'mp3', speed: 1.25,
  });
  assert.equal(res.mime, 'audio/wav');
  assert.equal(res.ext, 'wav');

  await assert.rejects(
    () => M.getTtsAdapter('openai').synthesize('hi', 'en', 'alloy', 1, {
      config: baseCfg({ baseUrl: 'http://192.168.1.9:8880/v1' }),
      fetcher,
    }),
    err => err instanceof M.TtsError && err.code === 'lan_http',
  );
}

// 2.3 ElevenLabs (synthesize + listVoices)
{
  const reqs = [];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    if (init.method === 'GET') {
      return new Response(JSON.stringify({ voices: [{ voice_id: 'v1', name: 'Rachel' }] }), { status: 200 });
    }
    return new Response(new Uint8Array([9, 8, 7]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  const res = await M.getTtsAdapter('elevenlabs').synthesize('bonjour', 'fr', 'v1', 1.1, {
    config: baseCfg({ model: 'eleven_flash_v2_5' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/v1');
  assert.equal(headerOf(reqs[0].init.headers, 'xi-api-key'), 'secret-key-123');
  assert.deepEqual(JSON.parse(reqs[0].init.body), {
    text: 'bonjour', model_id: 'eleven_flash_v2_5', voice_settings: { speed: 1.1 },
  });
  assert.deepEqual([...new Uint8Array(res.bytes)], [9, 8, 7]);
  const voices = await M.getTtsAdapter('elevenlabs').listVoices('fr', { config: baseCfg(), fetcher });
  assert.equal(reqs[1].url, 'https://api.elevenlabs.io/v1/voices');
  assert.equal(voices[0].id, 'v1');
}

// 2.4 Fish Audio (synthesize + listVoices)
{
  const reqs = [];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    if (init.method === 'GET') {
      return new Response(JSON.stringify({ items: [{ _id: 'ref-ja', title: 'Japanese Speaker' }] }), { status: 200 });
    }
    return new Response(new Uint8Array([4, 5, 6]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  const res = await M.getTtsAdapter('fish').synthesize('猫', 'ja', 'ref-ja', 0.9, {
    config: baseCfg({ model: 's1' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'https://api.fish.audio/v1/tts');
  assert.equal(headerOf(reqs[0].init.headers, 'authorization'), 'Bearer secret-key-123');
  assert.equal(headerOf(reqs[0].init.headers, 'model'), 's1');
  assert.deepEqual(JSON.parse(reqs[0].init.body), {
    text: '猫', reference_id: 'ref-ja', format: 'mp3', prosody: { speed: 0.9 },
  });
  assert.equal(res.ext, 'mp3');
  const voices = await M.getTtsAdapter('fish').listVoices('ja', { config: baseCfg(), fetcher });
  assert.ok(reqs[1].url.includes('https://api.fish.audio/model?language=ja'));
  assert.equal(voices[0].id, 'ref-ja');
}

// 2.5 Azure Speech (3 required headers + XML escaping in SSML + listVoices)
{
  const reqs = [];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    if (init.method === 'GET') {
      return new Response(JSON.stringify([
        { ShortName: 'en-US-JennyNeural', LocalName: 'Jenny', Locale: 'en-US' },
        { ShortName: 'ja-JP-NanamiNeural', LocalName: 'Nanami', Locale: 'ja-JP' },
      ]), { status: 200 });
    }
    return new Response(new Uint8Array([11, 22]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  const res = await M.getTtsAdapter('azure').synthesize(`Tom & <Jerry> "hi" 'ok'`, 'en', 'en-US-JennyNeural', 1.2, {
    config: baseCfg({ region: 'eastasia' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1');
  assert.equal(headerOf(reqs[0].init.headers, 'Ocp-Apim-Subscription-Key'), 'secret-key-123');
  assert.equal(headerOf(reqs[0].init.headers, 'Content-Type'), 'application/ssml+xml');
  assert.equal(headerOf(reqs[0].init.headers, 'X-Microsoft-OutputFormat'), 'audio-24khz-48kbitrate-mono-mp3');
  assert.ok(reqs[0].init.body.includes('Tom &amp; &lt;Jerry&gt; &quot;hi&quot; &apos;ok&apos;'), 'SSML must XML-escape text');
  assert.ok(reqs[0].init.body.includes("rate='+20%'"), 'SSML rate reflects speed');
  assert.deepEqual([...new Uint8Array(res.bytes)], [11, 22]);
  const voices = await M.getTtsAdapter('azure').listVoices('ja', { config: baseCfg({ region: 'eastasia' }), fetcher });
  assert.equal(reqs[1].url, 'https://eastasia.tts.speech.microsoft.com/cognitiveservices/voices/list');
  assert.deepEqual(voices.map(v => v.id), ['ja-JP-NanamiNeural']);
}

// 2.6 MiniMax (hex decoding + listVoices)
{
  const reqs = [];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    if (url.endsWith('/v1/get_voice')) {
      return new Response(JSON.stringify({ system_voice: [{ voice_id: 'mm1', voice_name: 'Host' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ base_resp: { status_code: 0 }, data: { audio: hexOf(0xde, 0xad, 0xbe, 0xef) } }), { status: 200 });
  };
  const res = await M.getTtsAdapter('minimax').synthesize('hello', 'en', 'mm1', 1, {
    config: baseCfg({ baseUrl: 'https://api.minimax.io', model: 'speech-02-hd' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'https://api.minimax.io/v1/t2a_v2');
  assert.equal(headerOf(reqs[0].init.headers, 'authorization'), 'Bearer secret-key-123');
  assert.deepEqual(JSON.parse(reqs[0].init.body), {
    model: 'speech-02-hd',
    text: 'hello',
    voice_setting: { voice_id: 'mm1', speed: 1 },
    audio_setting: { format: 'mp3' },
  });
  assert.deepEqual([...new Uint8Array(res.bytes)], [0xde, 0xad, 0xbe, 0xef]);
  const voices = await M.getTtsAdapter('minimax').listVoices('en', { config: baseCfg({ baseUrl: 'https://api.minimax.io' }), fetcher });
  assert.equal(voices[0].id, 'mm1');
}

// 2.7 Volcengine (semicolon Bearer;{token} + base64 decoding)
{
  const reqs = [];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    return new Response(JSON.stringify({ code: 3000, data: b64Of(0xaa, 0xbb, 0xcc) }), { status: 200 });
  };
  const res = await M.getTtsAdapter('volc').synthesize('你好', 'zh', 'BV700_streaming', 1.1, {
    config: baseCfg({ appId: 'app-99', cluster: 'volcano_tts' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'https://openspeech.bytedance.com/api/v1/tts');
  assert.equal(headerOf(reqs[0].init.headers, 'authorization'), 'Bearer;secret-key-123');
  const body = JSON.parse(reqs[0].init.body);
  assert.equal(body.app.appid, 'app-99');
  assert.equal(body.app.cluster, 'volcano_tts');
  assert.equal(body.audio.voice_type, 'BV700_streaming');
  assert.equal(body.audio.speed_ratio, 1.1);
  assert.deepEqual([...new Uint8Array(res.bytes)], [0xaa, 0xbb, 0xcc]);
}

// 2.8 Google Gemini TTS (raw 24kHz 16-bit PCM -> 44-byte WAV header)
{
  const reqs = [];
  const pcmPayload = [1, 0, 2, 0, 3, 0, 4, 0];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    return new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: b64Of(...pcmPayload) } }],
        },
      }],
    }), { status: 200 });
  };
  const res = await M.getTtsAdapter('gemini').synthesize('hola', 'es', 'Puck', 1, {
    config: baseCfg({ model: 'gemini-2.5-flash-preview-tts' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent');
  assert.equal(headerOf(reqs[0].init.headers, 'x-goog-api-key'), 'secret-key-123');
  const body = JSON.parse(reqs[0].init.body);
  assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
  assert.equal(res.mime, 'audio/wav');
  assert.equal(res.ext, 'wav');
  assert.equal(res.bytes.byteLength, 44 + pcmPayload.length);
  const view = new DataView(res.bytes);
  assert.equal(String.fromCharCode(...new Uint8Array(res.bytes, 0, 4)), 'RIFF');
  assert.equal(view.getUint32(4, true), 36 + pcmPayload.length);
  assert.equal(String.fromCharCode(...new Uint8Array(res.bytes, 8, 4)), 'WAVE');
  assert.equal(view.getUint16(20, true), 1, 'PCM format');
  assert.equal(view.getUint16(22, true), 1, 'mono');
  assert.equal(view.getUint32(24, true), 24000, '24 kHz');
  assert.equal(view.getUint16(34, true), 16, '16-bit');
  assert.equal(String.fromCharCode(...new Uint8Array(res.bytes, 36, 4)), 'data');
  assert.equal(view.getUint32(40, true), pcmPayload.length);
  assert.deepEqual([...new Uint8Array(res.bytes, 44)], pcmPayload);
  const prebuilt = await M.getTtsAdapter('gemini').listVoices('en', { config: baseCfg(), fetcher });
  assert.ok(prebuilt.some(v => v.id === 'Kore'));
}

// 2.9 Google Cloud TTS (?key= + base64 audioContent + key never leaked on error)
{
  const reqs = [];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    if (init.method === 'GET') {
      return new Response(JSON.stringify({ voices: [{ name: 'es-ES-Neural2-A', ssmlGender: 'FEMALE' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ audioContent: b64Of(5, 6, 7, 8) }), { status: 200 });
  };
  const res = await M.getTtsAdapter('google').synthesize('hola', 'es', 'es-ES-Neural2-A', 0.95, {
    config: baseCfg({ apiKey: 'AIza-secret-xyz' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'https://texttospeech.googleapis.com/v1/text:synthesize?key=AIza-secret-xyz');
  assert.deepEqual(JSON.parse(reqs[0].init.body), {
    input: { text: 'hola' },
    voice: { languageCode: 'es-ES', name: 'es-ES-Neural2-A' },
    audioConfig: { audioEncoding: 'MP3', speakingRate: 0.95 },
  });
  assert.deepEqual([...new Uint8Array(res.bytes)], [5, 6, 7, 8]);
  const voices = await M.getTtsAdapter('google').listVoices('es', { config: baseCfg({ apiKey: 'AIza-secret-xyz' }), fetcher });
  assert.equal(voices[0].id, 'es-ES-Neural2-A');

  // Key must never appear in thrown error message.
  await assert.rejects(
    () => M.getTtsAdapter('google').synthesize('hola', 'es', '', 1, {
      config: baseCfg({ apiKey: 'AIza-secret-xyz' }),
      fetcher: async (u) => new Response(`denied for ${u}`, { status: 403 }),
    }),
    err => err instanceof M.TtsError && err.code === 'auth' && !err.message.includes('AIza-secret-xyz'),
  );
}

// 2.10 Cartesia (X-API-Key + Cartesia-Version + listVoices)
{
  const reqs = [];
  const fetcher = async (url, init) => {
    reqs.push({ url, init });
    if (init.method === 'GET') {
      return new Response(JSON.stringify([{ id: 'c-voice-1', name: 'Calm', language: 'de' }]), { status: 200 });
    }
    return new Response(new Uint8Array([3, 3, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  const res = await M.getTtsAdapter('cartesia').synthesize('Hallo', 'de', 'c-voice-1', 1, {
    config: baseCfg({ model: 'sonic-2' }),
    fetcher,
  });
  assert.equal(reqs[0].url, 'https://api.cartesia.ai/tts/bytes');
  assert.equal(headerOf(reqs[0].init.headers, 'X-API-Key'), 'secret-key-123');
  assert.ok(headerOf(reqs[0].init.headers, 'Cartesia-Version'));
  const body = JSON.parse(reqs[0].init.body);
  assert.equal(body.model_id, 'sonic-2');
  assert.equal(body.transcript, 'Hallo');
  assert.deepEqual(body.voice, { mode: 'id', id: 'c-voice-1' });
  assert.equal(body.output_format.container, 'mp3');
  assert.deepEqual([...new Uint8Array(res.bytes)], [3, 3, 3]);
  const voices = await M.getTtsAdapter('cartesia').listVoices('de', { config: baseCfg(), fetcher });
  assert.equal(voices[0].id, 'c-voice-1');
}

// =========================================================================
// 3. Cache key includes address/region/model/voice/lang/speed/NFC text
// =========================================================================
{
  const k1 = M.buildCacheKeyString({
    provider: 'openai', endpoint: 'https://a.example/v1', model: 'tts-1', voice: 'alloy', lang: 'en', speed: 1, text: '  café  ',
  });
  const k2 = M.buildCacheKeyString({
    provider: 'openai', endpoint: 'https://a.example/v1', model: 'tts-1', voice: 'alloy', lang: 'en', speed: 1, text: 'cafe\u0301',
  });
  const kDiffUrl = M.buildCacheKeyString({
    provider: 'openai', endpoint: 'https://b.example/v1', model: 'tts-1', voice: 'alloy', lang: 'en', speed: 1, text: 'café',
  });
  const kDiffVoice = M.buildCacheKeyString({
    provider: 'openai', endpoint: 'https://a.example/v1', model: 'tts-1', voice: 'nova', lang: 'en', speed: 1, text: 'café',
  });
  assert.equal(k1, k2, 'trimmed NFC-equivalent text produces same cache key');
  assert.notEqual(k1, kDiffUrl, 'different base URL produces different cache key');
  assert.notEqual(k1, kDiffVoice, 'different voice produces different cache key');
}

// =========================================================================
// 4. Dictionary-first serial routing, 1s head-start, 3x dedup, voice switch
// =========================================================================
{
  let paidCalls = 0;
  const pick = M.createRoutedVoices(
    async () => bytesOf(1, 1),
    async () => { paidCalls++; return { bytes: bytesOf(2, 2), mime: 'audio/mpeg', ext: 'mp3' }; },
    { isPaid: () => true, dictHeadStartMs: 80, configSig: () => 'v1' },
  );
  const got = await pick('apple', 'en', 3500);
  assert.deepEqual([...new Uint8Array(got.bytes)], [1, 1], 'dictionary hit wins immediately');
  await later(120);
  assert.equal(paidCalls, 0, 'dictionary hit must trigger 0 paid calls');
}

{
  // Dictionary does not answer within head-start (1s in prod, 60ms here) -> paid fires once;
  // clicking 3 times concurrently triggers only 1 paid call via router in-flight dedup.
  let httpCalls = 0;
  let curCfg = {
    ...M.DEFAULT_TTS_CONFIG,
    mode: 'custom',
    provider: 'openai',
    apiKey: 'k1',
    baseUrl: 'https://tts.example/v1',
    model: 'tts-1',
    voices: { en: 'alloy' },
  };
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => curCfg,
    fetcher: async () => {
      httpCalls++;
      await later(40);
      return new Response(new Uint8Array([7, 7]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    },
    edgeSynthesize: async () => bytesOf(9),
    diskGet: async () => null,
    diskPut: async () => {},
    recordError: () => {},
    clearError: () => {},
  });

  const pick = M.createRoutedVoices(
    () => later(200, 'none'),
    async (w, l) => {
      const r = await router.synthesize(w, l);
      return r.audio ?? 'error';
    },
    { isPaid: () => true, dictHeadStartMs: 60, configSig: () => M.ttsConfigSignature(curCfg) },
  );

  // 3 concurrent taps on the same word while dict is slow -> 1 paid request total!
  const [a, b, c] = await Promise.all([
    pick('slowword', 'en', 400),
    pick('slowword', 'en', 400),
    pick('slowword', 'en', 400),
  ]);
  assert.equal(httpCalls, 1, '3 concurrent clicks trigger only 1 paid HTTP request');
  assert.deepEqual([...new Uint8Array(a.bytes)], [7, 7]);
  assert.deepEqual([...new Uint8Array(b.bytes)], [7, 7]);
  assert.deepEqual([...new Uint8Array(c.bytes)], [7, 7]);

  // Same runtime run: switch voice -> outer cache does NOT cache TTS, so new voice triggers a new request!
  curCfg = { ...curCfg, voices: { en: 'nova' } };
  const afterSwitch = await pick('slowword', 'en', 400);
  assert.equal(httpCalls, 2, 'switching voice in same run triggers a new paid request');
  assert.deepEqual([...new Uint8Array(afterSwitch.bytes)], [7, 7]);
}

// =========================================================================
// 5. 401 fallback to Edge does NOT pollute custom cache; fixing Key clears cooldown
// =========================================================================
{
  let apiStatus = 401;
  let paidAttempts = 0;
  let edgeAttempts = 0;
  let lastErr = null;
  const disk = new Map();
  let curCfg = {
    ...M.DEFAULT_TTS_CONFIG,
    mode: 'custom',
    provider: 'fish',
    apiKey: 'bad-key',
    baseUrl: 'https://api.fish.audio',
    model: 's1',
    voices: { en: 'voice-a' },
  };
  let edgeDown = false;
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => curCfg,
    fetcher: async () => {
      paidAttempts++;
      if (apiStatus !== 200) return new Response('Unauthorized', { status: apiStatus });
      return new Response(new Uint8Array([55, 66]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    },
    edgeSynthesize: async () => {
      edgeAttempts++;
      return edgeDown ? null : bytesOf(11, 22);
    },
    diskGet: async k => disk.get(k) ?? null,
    diskPut: async (k, ext, b64) => { disk.set(k, { ext, b64 }); },
    recordError: (code, message) => { lastErr = { code, message }; },
    clearError: () => { lastErr = null; },
  });

  // First call: 401 -> falls back to Edge, records lastError, does NOT pollute custom disk cache!
  const r1 = await router.synthesize('garden', 'en');
  assert.equal(r1.source, 'edge');
  assert.deepEqual([...new Uint8Array(r1.audio.bytes)], [11, 22]);
  assert.equal(lastErr?.code, 'auth');
  assert.equal(disk.size, 0, 'Edge fallback must not write into paid disk cache');

  // Second call while still broken -> Edge fallback wasn't cached under paid key, so paid is attempted again.
  await router.synthesize('garden', 'en');
  assert.equal(paidAttempts, 2, 'Edge fallback did not pollute paid cache');

  // Now simulate offline (both dict & TTS error) -> triggers 1-minute cooldown;
  // then fix API key -> cooldown clears immediately and next call uses paid TTS!
  edgeDown = true;
  let nowMs = 10_000;
  const pick = M.createRoutedVoices(
    async () => 'error',
    async (w, l) => {
      const r = await router.synthesize(w, l);
      return r.audio ?? 'error';
    },
    { now: () => nowMs, isPaid: () => true, dictHeadStartMs: 20, configSig: () => M.ttsConfigSignature(curCfg) },
  );
  assert.equal(await pick('offline-word', 'en', 300), null);
  await later(20);
  const attemptsBeforeCooldown = paidAttempts;
  nowMs += 10_000; // still inside 60s cooldown
  assert.equal(await pick('offline-word', 'en', 300), null);
  assert.equal(paidAttempts, attemptsBeforeCooldown, 'cooldown blocks retries before settings change');

  // Fix API key -> cooldown resets immediately, paid succeeds and clears lastError!
  apiStatus = 200;
  curCfg = { ...curCfg, apiKey: 'good-key' };
  const fixed = await pick('offline-word', 'en', 300);
  assert.ok(fixed, 'fixing key clears cooldown immediately');
  assert.deepEqual([...new Uint8Array(fixed.bytes)], [55, 66]);
  assert.equal(lastErr, null, 'successful paid call clears lastError');
  assert.equal(disk.size, 1, 'successful paid call writes to disk cache');
}

// =========================================================================
// 6. 300 / 301 character boundary
// =========================================================================
{
  let calls = 0;
  const router = M.createTtsRouter({
    supported: () => true,
    getConfig: () => ({ ...M.DEFAULT_TTS_CONFIG, mode: 'custom', provider: 'openai', baseUrl: 'https://tts.example/v1', apiKey: 'k' }),
    fetcher: async () => { calls++; return new Response(new Uint8Array([1, 2]), { status: 200 }); },
    edgeSynthesize: async () => { calls++; return bytesOf(3, 4); },
    diskGet: async () => null,
    diskPut: async () => {},
  });
  const ok300 = await router.synthesize('a'.repeat(300), 'en');
  assert.equal(ok300.source, 'custom');
  assert.equal(calls, 1);

  const over301 = await router.synthesize('a'.repeat(301), 'en');
  assert.equal(over301.audio, null);
  assert.equal(over301.reason, 'too_long');
  assert.equal(calls, 1, '301 chars must trigger 0 paid or Edge requests');
}

// =========================================================================
// 7. Mobile platform never invokes custom TTS router
// =========================================================================
{
  let paidCalls = 0;
  let edgeCalls = 0;
  const mobileRouter = M.createTtsRouter({
    supported: () => false,
    getConfig: () => ({ ...M.DEFAULT_TTS_CONFIG, mode: 'custom', provider: 'fish', apiKey: 'k' }),
    fetcher: async () => { paidCalls++; return new Response(new Uint8Array([9]), { status: 200 }); },
    edgeSynthesize: async () => { edgeCalls++; return bytesOf(5, 6); },
  });
  const r = await mobileRouter.synthesize('hello', 'en');
  assert.equal(r.source, 'edge');
  assert.equal(paidCalls, 0, 'mobile platform never calls paid TTS');
  assert.equal(edgeCalls, 1);
  assert.equal(M.wordVoiceWaitMs({ ...M.DEFAULT_TTS_CONFIG, mode: 'custom' }, false), 2000);
  assert.equal(M.wordVoiceWaitMs({ ...M.DEFAULT_TTS_CONFIG, mode: 'custom' }, true), 3500);
}

// =========================================================================
// 8. speech.ts loadClip: voiceOverride stays on Edge; no override uses custom TTS + mime
// =========================================================================
{
  let edgeSeen = [];
  let httpSeen = [];
  globalThis.__desktopSupported = true;
  globalThis.__edgeTts = async (text, voice) => { edgeSeen.push([text, voice]); return bytesOf(1, 2); };
  globalThis.__httpFetch = async (url) => {
    httpSeen.push(url);
    return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), {
      status: 200,
      headers: { 'content-type': 'audio/wav' },
    });
  };
  M.saveTtsConfig({
    ...M.DEFAULT_TTS_CONFIG,
    mode: 'custom',
    provider: 'openai',
    apiKey: 'k-speech',
    baseUrl: 'https://speech.example/v1',
    model: 'tts-1',
    voices: {},
  });
  const origCreate = URL.createObjectURL;
  const blobTypes = [];
  URL.createObjectURL = (blob) => { blobTypes.push(blob.type); return `blob:mock-${blobTypes.length}`; };
  try {
    // Explicit Edge voiceOverride (StoryStudioModal) MUST stay on Edge!
    const cEdge = await M.loadClip('Hello story', 'en', 'en-US-GuyNeural');
    assert.ok(cEdge.url);
    assert.deepEqual(edgeSeen, [['Hello story', 'en-US-GuyNeural']]);
    assert.equal(httpSeen.length, 0);
    assert.equal(blobTypes[0], 'audio/mpeg');

    // No voiceOverride -> uses custom TTS & preserves audio/wav MIME!
    const cCustom = await M.loadClip('Hello clip', 'en');
    assert.ok(cCustom.url);
    assert.equal(httpSeen.length, 1);
    assert.equal(blobTypes[1], 'audio/wav');
  } finally {
    URL.createObjectURL = origCreate;
  }
}

// =========================================================================
// 9. Backup: linguaclip_tts_config in SECRET_KEYS + DEVICE_ONLY; skipped on desktop→Android restore
// =========================================================================
{
  assert.ok(M.SECRET_KEYS.includes('linguaclip_tts_config'), 'linguaclip_tts_config must be in SECRET_KEYS');
  assert.ok(M.DEVICE_ONLY.includes('linguaclip_tts_config'), 'linguaclip_tts_config must be in DEVICE_ONLY');

  const desktopBackup = {
    linguaclip_lang: 'zh',
    linguaclip_tts_config: JSON.stringify({ mode: 'custom', provider: 'fish', apiKey: 'sk-desktop-secret' }),
  };
  // Cross-platform restore onto an empty Android phone must NOT import linguaclip_tts_config!
  const androidPlan = M.planLocalStorage({}, desktopBackup, { crossPlatform: true, target: 'android' });
  const androidSet = Object.fromEntries(androidPlan.set);
  assert.equal('linguaclip_tts_config' in androidSet, false, 'desktop→Android restore must skip linguaclip_tts_config');
  assert.equal(androidSet.linguaclip_lang, 'zh');

  // Same-platform restore on desktop: keeps existing local config, takes backup's only when local has none.
  const desktopExisting = M.planLocalStorage(
    { linguaclip_tts_config: '{"mode":"edge"}' },
    desktopBackup,
  );
  assert.equal('linguaclip_tts_config' in Object.fromEntries(desktopExisting.set), false);
  const desktopFresh = M.planLocalStorage({}, desktopBackup);
  assert.equal('linguaclip_tts_config' in Object.fromEntries(desktopFresh.set), true);
}

// =========================================================================
// 3b. Gemini does not support speed: hides speed UI, fixes cache speed=1
// =========================================================================
{
  assert.equal(M.TTS_PRESETS.gemini.supportsSpeed, false, 'gemini preset marks supportsSpeed: false');
  assert.equal(M.getTtsAdapter('gemini').supportsSpeed, false, 'gemini adapter marks supportsSpeed: false');

  let geminiCalls = 0;
  let geminiCfg = {
    ...M.DEFAULT_TTS_CONFIG,
    mode: 'custom',
    provider: 'gemini',
    apiKey: 'AIza-gemini-test',
    model: 'gemini-2.5-flash-preview-tts',
    voices: { en: 'Kore' },
    speed: 1.0,
  };
  const pcm = b64Of(1, 0, 2, 0);
  const geminiRouter = M.createTtsRouter({
    supported: () => true,
    getConfig: () => geminiCfg,
    fetcher: async () => {
      geminiCalls++;
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm } }] } }],
      }), { status: 200 });
    },
    edgeSynthesize: async () => bytesOf(9),
    diskGet: async () => null,
    diskPut: async () => {},
    recordError: () => {},
    clearError: () => {},
  });

  const g1 = await geminiRouter.synthesize('kettle', 'en');
  assert.equal(g1.source, 'custom');
  assert.equal(geminiCalls, 1);

  const sig1 = M.ttsConfigSignature(geminiCfg);
  geminiCfg = { ...geminiCfg, speed: 1.75 };
  const sig2 = M.ttsConfigSignature(geminiCfg);
  assert.equal(sig1, sig2, 'changing speed on gemini does not change config signature');

  const g2 = await geminiRouter.synthesize('kettle', 'en');
  assert.equal(g2.source, 'custom');
  assert.equal(geminiCalls, 1, 'changing speed on gemini must hit cache and not re-bill');

  // By contrast, providers that support speed (e.g. openai) still include speed in cache key.
  let openaiCalls = 0;
  let openaiCfg = {
    ...M.DEFAULT_TTS_CONFIG,
    mode: 'custom',
    provider: 'openai',
    apiKey: 'sk-oai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'tts-1',
    voices: { en: 'alloy' },
    speed: 1.0,
  };
  const openaiRouter = M.createTtsRouter({
    supported: () => true,
    getConfig: () => openaiCfg,
    fetcher: async () => {
      openaiCalls++;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    },
    edgeSynthesize: async () => bytesOf(9),
    diskGet: async () => null,
    diskPut: async () => {},
    recordError: () => {},
    clearError: () => {},
  });
  await openaiRouter.synthesize('kettle', 'en');
  openaiCfg = { ...openaiCfg, speed: 1.5 };
  await openaiRouter.synthesize('kettle', 'en');
  assert.equal(openaiCalls, 2, 'providers supporting speed still vary cache key by speed');
}

// Prewarm (docs/picture.md「找出物品后提前准备发音」): slow dictionary hit → 0 paid; no recording → 1 paid
// and resolves only after it settles; a prewarm failure never sets the foreground cooldown.
{
  let paidCalls = 0;
  let dictMode = 'slowHit';
  let paidFail = false;
  const pick = M.createRoutedVoices(
    async (w) => {
      if (dictMode === 'slowHit') { await later(150); return bytesOf(1, 1); }
      if (dictMode === 'error') return 'error';
      return w === 'cached' ? bytesOf(5) : 'none';
    },
    async () => { paidCalls++; await later(30); if (paidFail) return 'error'; return { bytes: bytesOf(2, 2), mime: 'audio/mpeg', ext: 'mp3' }; },
    { isPaid: () => true, dictHeadStartMs: 60, configSig: () => 'v1' },
  );
  assert.equal(await pick.prewarm('apple', 'en'), true);
  assert.equal(paidCalls, 0, 'prewarm waits for a slow dictionary instead of paying after the head start');
  dictMode = 'none';
  assert.equal(await pick.prewarm('pear', 'en'), true);
  assert.equal(paidCalls, 1, 'no recording → exactly one paid request, awaited');
  await pick.prewarm('cached', 'en');
  dictMode = 'error'; paidFail = true;
  assert.equal(await pick.prewarm('broken', 'en'), false);
  dictMode = 'none';
  const after = await pick('cached', 'en', 500);
  assert.ok(after, 'a failed prewarm must not put foreground playback into the offline cooldown');
}

console.log('test-tts: all checks passed');
