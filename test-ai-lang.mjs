/**
 * AI error messages follow the UI language (A9-1 / A9-2): bundles real utils/aiClient.ts,
 * utils/aiStream.ts (PWA ReadableStream platform) and utils/i18n.ts in one bundle, so the
 * language they read is the same in-memory state the UI switch writes.
 * Run with: node test-ai-lang.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const store = {};
let failLangWrite = false;
globalThis.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => {
    if (failLangWrite && k === 'linguaclip_lang') throw new DOMException('quota', 'QuotaExceededError');
    store[k] = String(v);
  },
  removeItem: k => { delete store[k]; },
};
// System language zh-CN, nothing stored: the UI starts in Chinese.
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true });
const setCfg = c => { store.linguaclip_ai_config = JSON.stringify(c); };
const clearCfg = () => { delete store.linguaclip_ai_config; };
const clearUsage = () => { delete store.linguaclip_ai_usage; };
const enc = new TextEncoder();
const hasCjk = s => /[一-鿿]/.test(s);
const okJson = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
function streamResponse(chunks, { status = 200, contentType = 'text/event-stream' } = {}) {
  let i = 0;
  return new Response(new ReadableStream({
    pull(ctrl) { i < chunks.length ? ctrl.enqueue(chunks[i++]) : ctrl.close(); },
  }), { status, headers: { 'Content-Type': contentType } });
}

const out = join(tmpdir(), `ai-lang-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { chat, AiError } from './utils/aiClient.ts';
      export { createSseParser, streamChat } from './utils/aiStream.ts';
      export { setLang, getLang } from './utils/i18n.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out,
  plugins: [{
    name: 'pwa-env',
    setup(b) {
      b.onResolve({ filter: /^\.\/desktop$/ }, a =>
        a.importer.endsWith(join('utils', 'aiStream.ts')) ? { path: resolve('mobile/platform/desktop.ts') } : null);
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'http' }));
      b.onLoad({ filter: /.*/, namespace: 'http' }, () => ({ contents: 'export const fetch = (...a) => globalThis.fetch(...a);' }));
    },
  }],
});
const M = await import(out);
const { chat, AiError, setLang, getLang } = M;

// --- 1. Switching the UI language works in memory even when saving it fails; AI errors must follow it ---
{
  assert.equal(getLang(), 'zh');
  failLangWrite = true;
  setLang('en');
  failLangWrite = false;
  assert.equal(getLang(), 'en');
  clearCfg();
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'no_config' && !hasCjk(err.message),
    'chat() error must be English after switching UI to English (storage write failed)',
  );
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
    err => err?.code === 'no_config' && !hasCjk(err.message),
    'streamChat() error must be English after switching UI to English (storage write failed)',
  );
  setLang('zh');
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'no_config' && hasCjk(err.message),
    'chat() error is Chinese when the UI is Chinese',
  );
  // An explicit uiLang still wins over the UI state.
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], uiLang: 'en' }),
    err => err instanceof AiError && err.code === 'no_config' && !hasCjk(err.message),
  );
}

// --- 2. A9-1 (moved from test-ai-client.mjs): English UI language produces localized English AiError messages (zero CJK, provider detail preserved) ---
{
    setLang('en');
  clearUsage();
  clearCfg();

  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'no_config' && err.kind === 'no_config' && !hasCjk(err.message),
  );

  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o', dailyTokenCap: 10 });
  globalThis.fetch = async () => okJson({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  await chat({ feature: 'cloze', messages: [{ role: 'user', content: 'fill' }], background: true });
  await assert.rejects(
    chat({ feature: 'cloze', messages: [{ role: 'user', content: 'blocked' }], background: true }),
    err => err instanceof AiError && err.code === 'daily_cap' && err.kind === 'daily_cap' && !hasCjk(err.message),
  );

  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o' });
  const preEn = new AbortController();
  preEn.abort();
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], signal: preEn.signal }),
    err => err instanceof AiError && err.code === 'aborted' && err.kind === 'aborted' && !hasCjk(err.message),
  );

  globalThis.fetch = (_url, init) => new Promise((_res, rej) => {
    init.signal.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
  });
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 25 }),
    err => err instanceof AiError && err.code === 'timeout' && err.kind === 'timeout' && !hasCjk(err.message),
  );

  globalThis.fetch = async () => { throw new Error('ECONNRESET'); };
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'network' && err.kind === 'network' && err.message.includes('ECONNRESET') && !hasCjk(err.message),
  );

  for (const [status, detail] of [[401, 'invalid_api_key'], [404, 'model_not_found'], [429, 'rate_limit_exceeded'], [500, 'upstream_down']]) {
    globalThis.fetch = async () => new Response(detail, { status });
    await assert.rejects(
      chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
      err => err instanceof AiError && err.code === 'http' && err.kind === 'http' && err.status === status && err.message.includes(detail) && !hasCjk(err.message),
    );
  }

  globalThis.fetch = async () => okJson({ choices: [{ message: { content: '   ' } }] });
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'empty' && err.kind === 'empty' && !hasCjk(err.message),
  );

  globalThis.fetch = async () => new Response('<html>bad gateway</html>', { status: 200 });
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'empty' && err.kind === 'bad_json' && !hasCjk(err.message),
  );
}


// 3. A9-1 / A9-2 (moved from test-ai-stream.mjs): English UI language localized streamChat & SSE parser errors (zero CJK, provider detail preserved, partial delta kept)
{
    setLang('en');

  delete store.linguaclip_ai_config;
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
    err => err?.code === 'no_config' && err?.kind === 'no_config' && !hasCjk(err.message),
  );

  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o', dailyTokenCap: 1 });
  const d = new Date();
  const localDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  store.linguaclip_ai_usage = JSON.stringify({ [localDay]: { tutor: { input: 5, output: 5, calls: 1 } } });
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], background: true }),
    err => err?.code === 'daily_cap' && err?.kind === 'daily_cap' && !hasCjk(err.message),
  );

  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' });
  const preEn = new AbortController();
  preEn.abort();
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], signal: preEn.signal }),
    err => err?.code === 'aborted' && err?.kind === 'aborted' && !hasCjk(err.message),
  );

  globalThis.fetch = async () => new Response(new ReadableStream({ start() {} }), { status: 200 });
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 15 }),
    err => err?.code === 'timeout' && err?.kind === 'timeout' && !hasCjk(err.message),
  );

  globalThis.fetch = async () => new Response('invalid_api_key', { status: 401 });
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
    err => err?.code === 'http' && err?.kind === 'http' && err?.status === 401 && err.message.includes('invalid_api_key') && !hasCjk(err.message),
  );

  globalThis.fetch = async () => streamResponse([enc.encode('data: {"error":{"message":"provider_overloaded"}}\n\n')]);
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
    err => err?.code === 'http' && err?.kind === 'http' && err.message.includes('provider_overloaded') && !hasCjk(err.message),
  );

  globalThis.fetch = async () => { throw new Error('ECONNRESET'); };
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
    err => err?.code === 'network' && err?.kind === 'network' && err.message.includes('ECONNRESET') && !hasCjk(err.message),
  );

  globalThis.fetch = async () => streamResponse([enc.encode('data: [DONE]\n')]);
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
    err => err?.code === 'empty' && err?.kind === 'empty' && !hasCjk(err.message),
  );

  // Post-first-token corruption keeps already received delta and throws English stream_interrupted AiError
  globalThis.fetch = async () => streamResponse([
    enc.encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\ndata: {corrupt-json\n\ndata: [DONE]\n'),
  ]);
  const enPartial = [];
  await assert.rejects(
    () => M.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], onDelta: t => enPartial.push(t) }),
    err => err?.code === 'http' && err?.kind === 'stream_interrupted' && !hasCjk(err.message),
  );
  assert.deepEqual(enPartial, ['Partial']);

  // Direct createSseParser error events in English contain no CJK
  const badEvs = [];
  const pBad = M.createSseParser(e => badEvs.push(e));
  pBad.feed('data: {bad\n\n');
  pBad.finish();
  assert.equal(badEvs.at(-1)?.type, 'error');
  assert.ok(!hasCjk(badEvs.at(-1)?.message), `expected English SSE parse error, got: ${badEvs.at(-1)?.message}`);

  const midEvs = [];
  const pMid = M.createSseParser(e => midEvs.push(e));
  pMid.feed('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: {bad\n\n');
  pMid.finish();
  assert.equal(midEvs.at(-1)?.type, 'error');
  assert.ok(!hasCjk(midEvs.at(-1)?.message), `expected English SSE interrupted error, got: ${midEvs.at(-1)?.message}`);
}

console.log('test-ai-lang: all passed');
