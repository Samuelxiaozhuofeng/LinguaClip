/**
 * Dual-stack SSE streaming tests: bundles real utils/aiStream.ts with BOTH the
 * PWA ReadableStream platform (mobile/platform/desktop.ts) and the Desktop/Android
 * Tauri Channel platform (utils/desktop.ts).
 * Run with: node test-ai-stream.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const store = { linguaclip_lang: 'zh' }; // Chinese UI at load: utils/i18n.ts reads it once
globalThis.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};
const setCfg = c => { store.linguaclip_ai_config = JSON.stringify(c); };
const resetUsage = () => { delete store.linguaclip_ai_usage; };
const enc = new TextEncoder();
const deltasOf = evs => evs.filter(e => e.type === 'delta').map(e => e.text).join('');

function mockAiClientPlugin(b) {
  b.onResolve({ filter: /^\.\/aiClient$/ }, a =>
    a.importer.endsWith(join('utils', 'aiStream.ts')) ? { path: 'mock-ai-client', namespace: 'mock-client' } : null);
  b.onLoad({ filter: /.*/, namespace: 'mock-client' }, () => ({
    resolveDir: process.cwd(),
    contents: `export { AiError, chatCompletionsUrl } from './utils/aiClient.ts'; export const chat = (o) => globalThis.__mockFallbackChat(o);`,
  }));
}

// Bundle 1: PWA stack (utils/aiStream.ts + real mobile/platform/desktop.ts)
const pwaOut = join(tmpdir(), `ai-stream-pwa-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { createSseParser, streamChat } from './utils/aiStream.ts';
      export { streamAiChat, abortAiChat } from './mobile/platform/desktop.ts';
      export { getTodayTokens, clearUsage } from './utils/aiUsage.ts';
      export { AiError } from './utils/aiClient.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: pwaOut,
  plugins: [{
    name: 'pwa-env',
    setup(b) {
      b.onResolve({ filter: /^\.\/desktop$/ }, a =>
        a.importer.endsWith(join('utils', 'aiStream.ts')) ? { path: resolve('mobile/platform/desktop.ts') } : null);
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'http' }));
      b.onLoad({ filter: /.*/, namespace: 'http' }, () => ({ contents: 'export const fetch = (...a) => globalThis.fetch(...a);' }));
      mockAiClientPlugin(b);
    },
  }],
});

// Bundle 2: Desktop Tauri Channel stack (utils/aiStream.ts + real utils/desktop.ts)
const tauriOut = join(tmpdir(), `ai-stream-tauri-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { streamChat } from './utils/aiStream.ts';
      export { streamAiChat, abortAiChat } from './utils/desktop.ts';
      export { getTodayTokens, clearUsage } from './utils/aiUsage.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: tauriOut,
  plugins: [{
    name: 'tauri-env',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, a => ({ path: a.path, namespace: 'tauri-core' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-core' }, () => ({
        contents: `export class Channel { constructor(cb) { this.onmessage = cb; } }
          export const invoke = (c, a) => globalThis.__mockInvoke(c, a); export const convertFileSrc = p => p;`,
      }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        contents: `const no = () => { throw new Error('unused'); };
          export const fetch = (...a) => globalThis.fetch(...a), open = no, save = no, readTextFile = no,
            exists = no, readFile = no, listen = no, homeDir = no, join = no, getCurrentWebview = no,
            getCurrentWindow = no, openUrl = no, revealItemInDir = no, check = no, relaunch = no, getVersion = no;`,
      }));
      mockAiClientPlugin(b);
    },
  }],
});

const PWA = await import(pwaOut);
const TAURI = await import(tauriOut);

function streamResponse(chunks, { status = 200, contentType = 'text/event-stream' } = {}) {
  let i = 0;
  return new Response(new ReadableStream({
    pull(ctrl) { i < chunks.length ? ctrl.enqueue(chunks[i++]) : ctrl.close(); },
  }), { status, headers: { 'Content-Type': contentType } });
}

// 1. Multi-byte UTF-8 split across 2-byte ReadableStream chunks & 1-byte Uint8Array parser feed
{
  const raw = enc.encode('data: {"choices":[{"delta":{"content":"你好、世界🚀日本語"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
  const chunks = [];
  for (let i = 0; i < raw.length; i += 2) chunks.push(raw.slice(i, i + 2));

  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o-mini', temperature: 0.5 });
  resetUsage();
  globalThis.fetch = async () => streamResponse(chunks);

  const deltas = [];
  const res = await PWA.streamChat({
    feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], onDelta: t => deltas.push(t),
  });
  assert.equal(res.content, '你好、世界🚀日本語');
  assert.equal(deltas.join(''), '你好、世界🚀日本語');
  assert.equal(res.usage.est, true);
  assert.ok(PWA.getTodayTokens() > 0);

  const evs = [];
  const p = PWA.createSseParser(ev => evs.push(ev));
  const raw2 = enc.encode('data: {"choices":[{"delta":{"content":"🌸中文"}}]}\n\ndata: [DONE]\n');
  for (let i = 0; i < raw2.length; i++) p.feed(raw2.slice(i, i + 1));
  p.finish();
  assert.equal(deltasOf(evs), '🌸中文');
}

// 2. Cross-chunk split SSE lines, \r\n, comments, multi-line data:, [DONE]
{
  const evs = [];
  const p = PWA.createSseParser(ev => evs.push(ev));
  for (const part of [
    ': keep-alive comment\r\n',
    'data: {"choices":[{"delta":', '{"content":"Hello"}}]}\r\n',
    'data: {"choices":[\n', 'data: {"delta":{"content":" world"}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n',
    'data: [DONE]\n', 'data: {"choices":[{"delta":{"content":"ignored"}}]}\n',
  ]) p.feed(part);
  p.finish();
  assert.equal(deltasOf(evs), 'Hello world');
  assert.deepEqual(evs.filter(e => e.type === 'usage').pop(), { type: 'usage', input: 12, output: 8 });
  assert.equal(evs.filter(e => e.type === 'done').length, 1);
}

// 3. Glued/back-to-back JSON objects (with braces & escaped quotes inside strings)
{
  const evs = [];
  const p = PWA.createSseParser(ev => evs.push(ev));
  p.feed('data: {"choices":[{"delta":{"content":"a}b\\"c\\\\"}}]}{"choices":[{"delta":{"content":"{ok}"}}]}\ndata: [DONE]\n');
  p.finish();
  assert.equal(deltasOf(evs), 'a}b"c\\{ok}');
  assert.equal(evs.at(-1)?.type, 'done');
}

// 4. Plain application/json gateway responses (OpenAI + trailing [DONE], Claude plain, Gemini array)
{
  setCfg({ baseUrl: 'https://proxy.example/v1', apiKey: 'sk-proxy', model: 'gpt-4o' });
  resetUsage();
  const plainJson = JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'Plain JSON reply' } }],
    usage: { prompt_tokens: 20, completion_tokens: 15 },
  }, null, 2) + '\ndata: [DONE]';
  globalThis.fetch = async () => streamResponse([enc.encode(plainJson)], { contentType: 'application/json' });
  const deltas = [];
  const res = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'explain' }], onDelta: t => deltas.push(t) });
  assert.equal(res.content, 'Plain JSON reply');
  assert.deepEqual(deltas, ['Plain JSON reply']);
  assert.deepEqual(res.usage, { input: 20, output: 15, est: false });
  assert.equal(PWA.getTodayTokens(), 35);

  const evC = [];
  const pC = PWA.createSseParser(ev => evC.push(ev));
  pC.feed('{"type":"message","content":[{"type":"text","text":"Plain Claude"}],"usage":{"input_tokens":3,"output_tokens":2}}');
  pC.finish();
  assert.equal(deltasOf(evC), 'Plain Claude');
  assert.deepEqual(evC.filter(e => e.type === 'usage').pop(), { type: 'usage', input: 3, output: 2 });

  const evG = [];
  const pG = PWA.createSseParser(ev => evG.push(ev));
  pG.feed('[{"candidates":[{"content":{"parts":[{"text":"A"}]}}]},{"candidates":[{"content":{"parts":[{"text":"B"}]}}]}]');
  pG.finish();
  assert.equal(deltasOf(evG), 'AB');
}

// 5. Claude & Gemini SSE frame formats (Anthropic omits stream_options & temperature)
{
  const claudeSse = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":42}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Cla"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ude!"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');
  let sentBody = null;
  setCfg({ provider: 'claude', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant', model: 'claude-sonnet' });
  resetUsage();
  globalThis.fetch = async (_u, init) => { sentBody = JSON.parse(init.body); return streamResponse([enc.encode(claudeSse)]); };
  const res = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(res.content, 'Claude!');
  assert.deepEqual(res.usage, { input: 42, output: 9, est: false });
  assert.equal('stream_options' in sentBody, false);
  assert.equal('temperature' in sentBody, false);
  assert.equal(sentBody.stream, true);

  const evs = [];
  const g = PWA.createSseParser(ev => evs.push(ev));
  g.feed('data: {"candidates":[{"content":{"parts":[{"text":"Gem"},{"text":"ini"}]}}]}\n\n'
    + 'data: {"candidates":[{"content":{"parts":[{"text":"!"}]}}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":6}}\n\n');
  g.finish();
  assert.equal(deltasOf(evs), 'Gemini!');
  assert.deepEqual(evs.filter(e => e.type === 'usage').pop(), { type: 'usage', input: 11, output: 6 });
}

// 6. Abort mid-stream (PWA & Tauri), pre-aborted signal, timeoutMs, duplicate requestId
{
  let fallbackCalls = 0;
  globalThis.__mockFallbackChat = async () => { fallbackCalls++; return { content: 'bad', model: 'm', usage: { input: 1, output: 1, est: true } }; };
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' });

  const ac = new AbortController();
  let streamCancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(ctrl) { ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"First"}}]}\n\n')); },
    cancel() { streamCancelled = true; },
  }), { status: 200 });
  const seen = [];
  await assert.rejects(
    () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'wait' }], signal: ac.signal, onDelta: t => { seen.push(t); ac.abort(); } }),
    err => err?.code === 'aborted',
  );
  assert.deepEqual(seen, ['First']);
  assert.equal(streamCancelled, true);
  assert.equal(fallbackCalls, 0);

  // Desktop Tauri Channel abort invokes ai_chat_abort
  const abortedIds = [];
  const tauriAc = new AbortController();
  globalThis.__mockInvoke = async (cmd, args) => {
    if (cmd === 'ai_chat_abort') { abortedIds.push(args.requestId); return; }
    if (cmd === 'ai_chat_stream') {
      args.onEvent.onmessage({ type: 'delta', text: 'Part1' });
      await new Promise(r => setTimeout(r, 25));
      args.onEvent.onmessage({ type: 'error', code: 'aborted', message: 'aborted' });
    }
  };
  await assert.rejects(
    () => TAURI.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], signal: tauriAc.signal, onDelta: () => tauriAc.abort() }),
    err => err?.code === 'aborted',
  );
  assert.equal(abortedIds.length, 1);

  // Pre-aborted signal never touches network
  let fetchCalled = false;
  globalThis.fetch = async () => { fetchCalled = true; return new Response(''); };
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'x' }], signal: preAborted.signal }), err => err?.code === 'aborted');
  assert.equal(fetchCalled, false);

  // timeoutMs aborts stalled stream
  globalThis.fetch = async () => new Response(new ReadableStream({ start() {} }), { status: 200 });
  await assert.rejects(() => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'slow' }], timeoutMs: 25 }), err => err?.code === 'timeout');

  // Duplicate requestId in PWA cancels previous stream
  const firstEvents = [];
  let firstCancelled = false;
  globalThis.fetch = async (_u, init) => new Response(new ReadableStream({
    start(ctrl) {
      if (init.body === 'second') {
        ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"2nd"}}]}\n\ndata: [DONE]\n'));
        ctrl.close();
      }
    },
    cancel() { firstCancelled = true; },
  }), { status: 200 });
  const p1 = PWA.streamAiChat({ requestId: 'dup-pwa', url: 'https://api.openai.com/v1/chat/completions', headers: {}, body: 'first' }, e => firstEvents.push(e));
  await new Promise(r => setTimeout(r, 10));
  const secondEvents = [];
  await PWA.streamAiChat({ requestId: 'dup-pwa', url: 'https://api.openai.com/v1/chat/completions', headers: {}, body: 'second' }, e => secondEvents.push(e));
  await p1;
  assert.equal(firstCancelled, true);
  assert.equal(firstEvents.at(-1)?.code, 'aborted');
  assert.equal(deltasOf(secondEvents), '2nd');
}

// 7. Silent fallback on pre-first-token 400/405/501 & parse failure (no usage double-count); NO fallback on 401 or post-first-token error
{
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' });
  for (const status of [400, 405, 501]) {
    resetUsage();
    let fallbackCount = 0;
    globalThis.__mockFallbackChat = async () => { fallbackCount++; return { content: `fallback-${status}`, model: 'gpt-4o', usage: { input: 5, output: 3, est: false } }; };
    globalThis.fetch = async () => new Response(`{"error":"unsupported ${status}"}`, { status });
    const deltas = [];
    const res = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'test' }], onDelta: t => deltas.push(t) });
    assert.equal(fallbackCount, 1);
    assert.equal(res.content, `fallback-${status}`);
    assert.deepEqual(deltas, [`fallback-${status}`]);
    assert.equal(PWA.getTodayTokens(), 0, 'streamChat must not double-record usage when delegating to chat()');
  }

  let parseFallbacks = 0;
  globalThis.__mockFallbackChat = async () => { parseFallbacks++; return { content: 'fallback-parse', model: 'gpt-4o', usage: { input: 4, output: 2, est: true } }; };
  globalThis.fetch = async () => streamResponse([enc.encode('<html>\n<body>Proxy error</body>\n</html>\n')], { contentType: 'text/html' });
  const pRes = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'test' }] });
  assert.equal(parseFallbacks, 1);
  assert.equal(pRes.content, 'fallback-parse');

  let authFallbacks = 0;
  globalThis.__mockFallbackChat = async () => { authFallbacks++; throw new Error('unexpected'); };
  globalThis.fetch = async () => new Response('Unauthorized', { status: 401 });
  await assert.rejects(() => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'test' }] }), err => err?.code === 'http' && err?.status === 401);
  assert.equal(authFallbacks, 0);

  let lateFallbacks = 0;
  globalThis.__mockFallbackChat = async () => { lateFallbacks++; return { content: 'dup', model: 'm', usage: { input: 1, output: 1, est: true } }; };
  globalThis.__mockInvoke = async (cmd, args) => {
    if (cmd === 'ai_chat_stream') {
      args.onEvent.onmessage({ type: 'delta', text: 'Already started' });
      args.onEvent.onmessage({ type: 'error', code: 'http_fallback', status: 400, message: 'late error' });
    }
  };
  const lateDeltas = [];
  await assert.rejects(
    () => TAURI.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'test' }], onDelta: t => lateDeltas.push(t) }),
    err => err?.code === 'http',
  );
  assert.deepEqual(lateDeltas, ['Already started']);
  assert.equal(lateFallbacks, 0);
}

// 8. Tauri Channel streaming, timeoutMs + late-delta suppression, abort during dynamic import, dedup & source guards
{
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o', dailyTokenCap: 10 });
  resetUsage();
  let capturedReq = null;
  globalThis.__mockInvoke = async (cmd, args) => {
    if (cmd === 'ai_chat_stream') {
      capturedReq = args;
      args.onEvent.onmessage({ type: 'delta', text: 'Tauri ' });
      args.onEvent.onmessage({ type: 'delta', text: 'stream!' });
      args.onEvent.onmessage({ type: 'usage', input: 8, output: 7 });
      args.onEvent.onmessage({ type: 'done' });
    }
  };
  const res = await TAURI.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(res.content, 'Tauri stream!');
  assert.deepEqual(res.usage, { input: 8, output: 7, est: false });
  assert.equal(capturedReq.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(JSON.parse(capturedReq.body).stream_options.include_usage, true);

  await assert.rejects(() => TAURI.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'bg' }], background: true }), err => err?.code === 'daily_cap');

  // Tauri timeoutMs aborts stalled command and suppresses late deltas arriving after timeout
  const tauriAbortIds = [];
  const timedOutDeltas = [];
  let releaseStall = null;
  globalThis.__mockInvoke = async (cmd, args) => {
    if (cmd === 'ai_chat_abort') { tauriAbortIds.push(args.requestId); releaseStall?.(); return; }
    if (cmd === 'ai_chat_stream') {
      await new Promise(r => { releaseStall = r; });
      args.onEvent.onmessage({ type: 'delta', text: 'too-late' });
      args.onEvent.onmessage({ type: 'error', code: 'aborted', message: 'aborted' });
    }
  };
  await assert.rejects(
    () => TAURI.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'slow' }], timeoutMs: 25, onDelta: t => timedOutDeltas.push(t) }),
    err => err?.code === 'timeout',
  );
  assert.equal(tauriAbortIds.length, 1, 'Tauri timeoutMs must call ai_chat_abort');
  assert.deepEqual(timedOutDeltas, [], 'late deltas after timeoutMs must be suppressed');

  // Signal aborted while streamAiChat awaits dynamic import('@tauri-apps/api/core'): invoke never called!
  let invokeCalledOnRace = false;
  globalThis.__mockInvoke = async (cmd) => { if (cmd === 'ai_chat_stream') invokeCalledOnRace = true; };
  const raceAc = new AbortController();
  const raceEvents = [];
  const raceP = TAURI.streamAiChat(
    { requestId: 'race-import', url: 'https://api.openai.com/v1/chat/completions', headers: {}, body: '{}', signal: raceAc.signal },
    e => raceEvents.push(e),
  );
  raceAc.abort(); // aborts synchronously before `await import('@tauri-apps/api/core')` resumes
  await raceP;
  assert.equal(invokeCalledOnRace, false, 'abort during dynamic import must skip ai_chat_stream invoke');
  assert.equal(raceEvents.at(-1)?.code, 'aborted');

  // choices[0] having both delta.content and message.content emits delta only (no duplication)
  const bothEvs = [];
  const bothP = PWA.createSseParser(e => bothEvs.push(e));
  bothP.feed('data: {"choices":[{"delta":{"content":"only-delta"},"message":{"content":"dup-msg"}}]}\ndata: [DONE]\n');
  bothP.finish();
  assert.equal(deltasOf(bothEvs), 'only-delta');

  // 9. Parity with aiClient.ts: non-finite temperature omitted, localized Chinese AiError messages when uiLang=zh
  {
    let capturedBody = null;
    setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o', temperature: Number.NaN });
    resetUsage();
    globalThis.fetch = async (_u, init) => {
      capturedBody = JSON.parse(init.body);
      return streamResponse([enc.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n')]);
    };
    await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], temperature: Number.POSITIVE_INFINITY });
    assert.equal('temperature' in capturedBody, false, 'non-finite temperature must be omitted');

    delete store.linguaclip_ai_config;
    await assert.rejects(
      () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
      err => err?.code === 'no_config' && /请先在设置中配置 AI 地址与密钥/.test(err.message),
    );
    setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o', dailyTokenCap: 1 });
    const d = new Date();
    const localDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    store.linguaclip_ai_usage = JSON.stringify({ [localDay]: { tutor: { input: 5, output: 5, calls: 1 } } });
    await assert.rejects(
      () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], background: true }),
      err => err?.code === 'daily_cap' && /已达到今日 AI 用量上限/.test(err.message),
    );
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(
      () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], signal: pre.signal }),
      err => err?.code === 'aborted' && /AI 请求已取消/.test(err.message),
    );
    globalThis.fetch = async () => new Response(new ReadableStream({ start() {} }), { status: 200 });
    await assert.rejects(
      () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 15 }),
      err => err?.code === 'timeout' && /超时/.test(err.message),
    );
    globalThis.fetch = async () => new Response('invalid_api_key', { status: 401 });
    await assert.rejects(
      () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
      err => err?.code === 'http' && err?.status === 401 && /认证失败/.test(err.message) && err.message.includes('invalid_api_key'),
    );
    globalThis.fetch = async () => streamResponse([enc.encode('data: [DONE]\n')]);
    await assert.rejects(
      () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] }),
      err => err?.code === 'empty' && /空内容/.test(err.message),
    );
  }

  const tauriImportRe = /(?:from|import\s*\()\s*['"]@tauri-apps\//;
  assert.ok(!tauriImportRe.test(readFileSync('utils/aiStream.ts', 'utf8')), 'aiStream.ts must not import @tauri-apps/*');
  assert.ok(!tauriImportRe.test(readFileSync('mobile/platform/desktop.ts', 'utf8')), 'mobile/platform/desktop.ts must not import @tauri-apps/*');
}

// 10. A2: streamChat never sends max_tokens to non-Anthropic; Anthropic sends 8192 via chatExtras
{
  let sentOpenai = null;
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-5-mini' });
  globalThis.fetch = async (_u, init) => {
    sentOpenai = JSON.parse(init.body);
    return streamResponse([enc.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n')]);
  };
  await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], maxTokens: 600 });
  assert.equal('max_tokens' in sentOpenai, false, 'streamChat omits max_tokens for OpenAI');

  let sentClaude = null;
  setCfg({ provider: 'claude', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant', model: 'claude-sonnet' });
  globalThis.fetch = async (_u, init) => {
    sentClaude = JSON.parse(init.body);
    return streamResponse([enc.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n')]);
  };
  await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], maxTokens: 600 });
  assert.equal(sentClaude.max_tokens, 8192, 'streamChat keeps Anthropic max_tokens: 8192');
}

// 11. A3: Corrupt SSE frame followed by [DONE] or EOF is never masked as success
{
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' });
  // 11a. Pre-first-token corrupt frame + [DONE] -> falls back once to non-streaming chat()
  let fbCalls = 0;
  globalThis.__mockFallbackChat = async () => {
    fbCalls++;
    return { content: 'fallback-after-bad-frame', model: 'gpt-4o', usage: { input: 2, output: 2, est: true } };
  };
  globalThis.fetch = async () => streamResponse([enc.encode('data: {corrupt-json\n\ndata: [DONE]\n')]);
  const r1 = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(fbCalls, 1, 'pre-first-token corrupt SSE + [DONE] must fall back to chat()');
  assert.equal(r1.content, 'fallback-after-bad-frame');

  // 11b. Post-first-token corrupt frame + [DONE] -> keeps partial delta, rejects as interrupted (no fallback)
  fbCalls = 0;
  globalThis.fetch = async () => streamResponse([
    enc.encode('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\ndata: {corrupt-json\n\ndata: [DONE]\n'),
  ]);
  const partial1 = [];
  await assert.rejects(
    () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], onDelta: t => partial1.push(t) }),
    err => err?.code === 'http',
    'post-first-token corrupt SSE + [DONE] must reject as interrupted',
  );
  assert.deepEqual(partial1, ['Partial']);
  assert.equal(fbCalls, 0);

  // 11c. Post-first-token corrupt frame + EOF -> keeps partial delta, rejects as interrupted (no fallback)
  globalThis.fetch = async () => streamResponse([
    enc.encode('data: {"choices":[{"delta":{"content":"Half"}}]}\n\ndata: {corrupt-eof\n'),
  ]);
  const partial2 = [];
  await assert.rejects(
    () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], onDelta: t => partial2.push(t) }),
    err => err?.code === 'http',
    'post-first-token corrupt SSE + EOF must reject as interrupted',
  );
  assert.deepEqual(partial2, ['Half']);
  assert.equal(fbCalls, 0);
}

// 12. A4: Default idle timeout armed when timeoutMs omitted, and renewed on incoming chunks
{
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' });
  // 12a. Slow steady chunks within idle window succeed even when total duration > timeoutMs
  globalThis.fetch = async () => new Response(new ReadableStream({
    async start(ctrl) {
      for (const word of ['A', 'B', 'C', 'D']) {
        await new Promise(r => setTimeout(r, 25));
        ctrl.enqueue(enc.encode(`data: {"choices":[{"delta":{"content":"${word}"}}]}\n\n`));
      }
      ctrl.enqueue(enc.encode('data: [DONE]\n'));
      ctrl.close();
    },
  }), { status: 200 });
  const steady = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'steady' }], timeoutMs: 55 });
  assert.equal(steady.content, 'ABCD', 'idle timeout renews on every incoming chunk');

  // 12b. Mid-stream stall after initial delta triggers timeout
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Start"}}]}\n\n'));
    },
  }), { status: 200 });
  const stalledDeltas = [];
  await assert.rejects(
    () => PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'stall' }], timeoutMs: 35, onDelta: t => stalledDeltas.push(t) }),
    err => err?.code === 'timeout',
  );
  assert.deepEqual(stalledDeltas, ['Start']);

  // 12c. Default idle timeout arms a timer when timeoutMs is omitted
  const origSetTimeout = globalThis.setTimeout;
  const armedDelays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    armedDelays.push(ms);
    return origSetTimeout(fn, ms, ...rest);
  };
  try {
    globalThis.fetch = async () => streamResponse([enc.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n')]);
    await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'default-timeout' }] });
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
  assert.ok(armedDelays.some(ms => ms >= 10_000), `streamChat must arm default idle timeout when timeoutMs omitted (saw: ${armedDelays})`);
}

// 13. Corrupt frame before the first token stops at once → one non-streaming fallback, even if text follows
{
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' });
  let fbCalls = 0;
  globalThis.__mockFallbackChat = async () => { fbCalls++; return { content: 'fb', model: 'gpt-4o', usage: { input: 1, output: 1, est: true } }; };
  globalThis.fetch = async () => streamResponse([enc.encode('data: {"choices":}\n\ndata: {"choices":[{"delta":{"content":"suffix"}}]}\n\ndata: [DONE]\n')]);
  const seen = [];
  const r = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }], onDelta: t => seen.push(t) });
  assert.equal(fbCalls, 1, 'corrupt frame before first token must fall back once');
  assert.deepEqual(seen, ['fb'], 'no stream text shown after a pre-token corrupt frame');
  assert.equal(r.content, 'fb');

  // Unknown SSE field lines and non-JSON heartbeats never flag a complete answer as interrupted.
  fbCalls = 0;
  globalThis.fetch = async () => streamResponse([enc.encode('x-trace-id: xyz\ndata: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: ping\n\ndata: {"choices":[{"delta":{"content":"!"}}]}\n\ndata: [DONE]\n')]);
  const ok = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(ok.content, 'Hi!');
  assert.equal(fbCalls, 0);

  // Only heartbeats / unknown frames and no text → still the non-streaming fallback.
  globalThis.fetch = async () => streamResponse([enc.encode('data: ping\n\ndata: {"object":"vendor.meta"}\n\ndata: [DONE]\n')]);
  const fb = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(fb.content, 'fb');
  assert.equal(fbCalls, 1);
}

// 14. Reasoning frames / SSE heartbeats with no visible text renew the idle timeout
{
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'deepseek-reasoner' });
  globalThis.fetch = async () => new Response(new ReadableStream({
    async start(ctrl) {
      for (let i = 0; i < 6; i++) {
        await new Promise(r => setTimeout(r, 15));
        ctrl.enqueue(enc.encode(i % 2 ? ': keep-alive\n\n' : 'data: {"choices":[{"delta":{"reasoning_content":"…"}}]}\n\n'));
      }
      ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Answer"}}]}\n\ndata: [DONE]\n'));
      ctrl.close();
    },
  }), { status: 200 });
  const r = await PWA.streamChat({ feature: 'tutor', messages: [{ role: 'user', content: 'think' }], timeoutMs: 50 });
  assert.equal(r.content, 'Answer', 'thinking longer than the idle window is not a timeout while bytes keep arriving');
}

console.log('test-ai-stream: all passed');
