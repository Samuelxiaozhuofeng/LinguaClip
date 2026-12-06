/**
 * Checks the unified AI client (utils/aiClient.ts), usage ledger (utils/aiUsage.ts),
 * and enforces the source guard that no code outside utils/aiClient.ts builds
 * chat/completions requests directly.
 * Run with: node test-ai-client.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

// --- 1. Source guard: zero chat/completions outside utils/aiClient.ts ---
const SCAN_DIRS = ['utils', 'components', 'hooks', 'pro', 'mobile'];
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const ALLOWED_PATH = 'utils/aiClient.ts';

function collectCodeFiles(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = relative(process.cwd(), full).replace(/\\/g, '/');
    if (entry.name === 'node_modules' || entry.name === 'docs' || /test/i.test(rel)) continue;
    if (entry.isDirectory()) collectCodeFiles(full, out);
    else if (entry.isFile() && CODE_EXT.test(entry.name)) out.push({ full, rel });
  }
  return out;
}

const offenders = [];
for (const dir of SCAN_DIRS) {
  let exists = false;
  try { exists = statSync(dir).isDirectory(); } catch { exists = false; }
  if (!exists) continue;
  for (const { full, rel } of collectCodeFiles(dir)) {
    if (rel === ALLOWED_PATH) continue;
    const lines = readFileSync(full, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (line.includes('chat/completions')) offenders.push(`${rel}:${idx + 1}`);
    });
  }
}
assert.deepEqual(
  offenders,
  [],
  `Found direct chat/completions calls outside ${ALLOWED_PATH}:\n  ${offenders.join('\n  ')}`,
);

// --- 2. Bundle real utils/aiClient.ts + utils/aiUsage.ts + utils/aiConfig.ts ---
const store = { linguaclip_lang: 'zh' }; // Chinese UI at load: utils/i18n.ts reads it once
globalThis.localStorage = {
  getItem: k => store[k] ?? null,
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};
const setCfg = c => { store.linguaclip_ai_config = JSON.stringify(c); };
const clearCfg = () => { delete store.linguaclip_ai_config; };

const out = join(tmpdir(), `ai-client-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/aiClient.ts';
      export * from './utils/aiUsage.ts';
      export * from './utils/aiConfig.ts';
      export { getWordDefinition } from './utils/ai.ts';
      export { resegment } from './utils/resegment.ts';
      export { t } from './utils/i18n.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  plugins: [{
    name: 'stub-tauri-http',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const fetch = (...a) => globalThis.fetch(...a);',
      }));
    },
  }],
});

const M = await import(out);
const { chat, AiError, getTodayTokens, getMonthUsage, clearUsage, USAGE_STORAGE_KEY, getWordDefinition, resegment, t } = M;

const okJson = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });

// --- 3. Missing / invalid config -> AiError('no_config'), zero fetch calls ---
{
  let calls = 0;
  globalThis.fetch = async () => { calls++; return okJson({}); };
  clearCfg();
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'no_config' && /配置/.test(err.message),
  );
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'bad key with space', model: 'gpt-4o' });
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'no_config',
  );
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-valid', model: '' });
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'no_config',
  );
  assert.equal(calls, 0, 'missing config must never call fetch');
}

// --- 4. Happy path: OpenAI payload, headers, real usage recording ---
{
  clearUsage();
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init });
    return okJson({
      model: 'gpt-4o-2024',
      choices: [{ message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 120, completion_tokens: 30 },
    });
  };
  setCfg({ baseUrl: 'https://api.openai.com/v1/', apiKey: 'sk-o', model: 'gpt-4o' });
  const res = await chat({
    feature: 'lookup',
    messages: [
      { role: 'system', content: 'you are concise' },
      { role: 'user', content: 'define run' },
    ],
    temperature: 0.4,
    maxTokens: 256,
    json: true,
  });
  assert.equal(res.content, '{"ok":true}');
  assert.equal(res.model, 'gpt-4o-2024');
  assert.deepEqual(res.usage, { input: 120, output: 30, est: false });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer sk-o');
  assert.equal(seen[0].init.headers['Content-Type'], 'application/json');
  assert.equal('anthropic-version' in seen[0].init.headers, false);
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.model, 'gpt-4o');
  assert.equal(body.messages.length, 2);
  assert.equal(body.temperature, 0.4);
  assert.equal('max_tokens' in body, false, 'non-Anthropic never sends max_tokens even if maxTokens passed');
  assert.deepEqual(body.response_format, { type: 'json_object' });

  assert.equal(getTodayTokens(), 150);
  const month = getMonthUsage();
  assert.equal(month.total, 150);
  assert.equal(month.calls, 1);
  assert.equal(month.est, false);
  assert.deepEqual(month.byFeature.lookup, { input: 120, output: 30, calls: 1 });

  // OpenAI without optional fields & reasoning model drops temperature.
  seen.length = 0;
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-5-mini' });
  await chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], temperature: 0.5 });
  const body2 = JSON.parse(seen[0].init.body);
  assert.equal('temperature' in body2, false, 'reasoning model omits temperature');
  assert.equal('max_tokens' in body2, false, 'OpenAI omits max_tokens when not passed');
  assert.equal('response_format' in body2, false, 'omits response_format when json is falsy');
}

// --- 5. Claude payload, headers, input_tokens/output_tokens, glued [DONE] ---
{
  clearUsage();
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init });
    const raw = JSON.stringify({
      choices: [{ message: { content: 'bonjour' } }],
      usage: { input_tokens: 45, output_tokens: 15 },
    }) + '\ndata: [DONE]\n';
    return new Response(raw, { status: 200 });
  };
  setCfg({
    provider: 'claude',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant',
    model: 'claude-main',
    tiers: { tutor: 'claude-tutor' },
  });
  const res = await chat({
    feature: 'breakdown',
    messages: [{ role: 'user', content: 'explain' }],
    temperature: 0.7,
  });
  assert.equal(res.content, 'bonjour');
  assert.equal(res.model, 'claude-tutor');
  assert.deepEqual(res.usage, { input: 45, output: 15, est: false });
  assert.equal(seen[0].init.headers['anthropic-version'], '2023-06-01');
  assert.equal(seen[0].init.headers['anthropic-dangerous-direct-browser-access'], 'true');
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.model, 'claude-tutor');
  assert.equal(body.max_tokens, 8192);
  assert.equal('temperature' in body, false);

  // Anthropic keeps its fixed chatExtras max_tokens: 8192 convention.
  seen.length = 0;
  await chat({ feature: 'breakdown', messages: [{ role: 'user', content: 'short' }], maxTokens: 512 });
  assert.equal(JSON.parse(seen[0].init.body).max_tokens, 8192);

  // Gemini also never receives max_tokens.
  seen.length = 0;
  setCfg({ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIza-test', model: 'gemini-2.5-pro' });
  await chat({ feature: 'story', messages: [{ role: 'user', content: 'short' }], maxTokens: 900 });
  assert.equal('max_tokens' in JSON.parse(seen[0].init.body), false, 'Gemini never receives max_tokens');
}

// --- 6. Estimated usage fallback + 60-day ledger pruning ---
{
  clearUsage();
  const now = new Date();
  const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const oldDate = new Date(now);
  oldDate.setDate(oldDate.getDate() - 90);
  const recentDate = new Date(now);
  recentDate.setDate(recentDate.getDate() - 5);
  const oldKey = fmt(oldDate);
  const recentKey = fmt(recentDate);
  store[USAGE_STORAGE_KEY] = JSON.stringify({
    [oldKey]: { lookup: { input: 500, output: 500, calls: 2, est: false } },
    [recentKey]: { lookup: { input: 20, output: 10, calls: 1, est: false } },
  });

  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o' });
  globalThis.fetch = async () => okJson({ choices: [{ message: { content: '12345678' } }] });
  const res = await chat({ feature: 'story', messages: [{ role: 'user', content: 'abcdefghijkl' }] });
  assert.deepEqual(res.usage, { input: 3, output: 2, est: true });

  const saved = JSON.parse(store[USAGE_STORAGE_KEY]);
  assert.equal(oldKey in saved, false, 'entries older than 60 days are pruned');
  assert.equal(recentKey in saved, true, 'recent entries within 60 days are kept');
  assert.equal(saved[fmt(now)].story.est, true);
  assert.equal(saved[fmt(now)].story.input, 3);
  assert.equal(saved[fmt(now)].story.output, 2);
}

// --- 7. dailyTokenCap blocks background calls but allows manual calls ---
{
  clearUsage();
  let calls = 0;
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o', dailyTokenCap: 100 });
  globalThis.fetch = async () => {
    calls++;
    return okJson({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 60, completion_tokens: 40 },
    });
  };
  // First call consumes 100 tokens -> reaches daily cap.
  await chat({ feature: 'cloze', messages: [{ role: 'user', content: 'a' }], background: true });
  assert.equal(calls, 1);
  assert.equal(getTodayTokens(), 100);

  // Background call now blocked without touching fetch.
  await assert.rejects(
    chat({ feature: 'cloze', messages: [{ role: 'user', content: 'b' }], background: true }),
    err => err instanceof AiError && err.code === 'daily_cap' && /上限/.test(err.message),
  );
  assert.equal(calls, 1, 'blocked background call must not invoke fetch');

  // Manual (non-background) call still proceeds!
  const manual = await chat({ feature: 'lookup', messages: [{ role: 'user', content: 'c' }] });
  assert.equal(manual.content, 'ok');
  assert.equal(calls, 2, 'manual call proceeds even over daily cap');
}

// --- 8. 429/5xx backoff retry, Retry-After, non-retryable 4xx, missing headers ---
{
  clearUsage();
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o' });
  let attempt = 0;
  const timestamps = [];
  globalThis.fetch = async () => {
    timestamps.push(Date.now());
    attempt++;
    if (attempt === 1) return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0.03' } });
    if (attempt === 2) return { ok: false, status: 503, text: async () => 'upstream busy' }; // mock without headers
    return okJson({ choices: [{ message: { content: 'recovered' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  };
  const res = await chat({ feature: 'translate', messages: [{ role: 'user', content: 'hi' }], background: true, retries: 2 });
  assert.equal(res.content, 'recovered');
  assert.equal(attempt, 3);
  assert.ok(timestamps[1] - timestamps[0] >= 20, 'respected Retry-After header');
  assert.equal(getMonthUsage().calls, 1, 'usage recorded only once on eventual success');

  // retries: 0 does not retry 500.
  attempt = 0;
  globalThis.fetch = async () => { attempt++; return new Response('server boom', { status: 500 }); };
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'http' && err.status === 500 && /500/.test(err.message),
  );
  assert.equal(attempt, 1);

  // Non-retryable 401/404 never retries even with retries: 2, carries Chinese msg + provider detail.
  attempt = 0;
  globalThis.fetch = async () => { attempt++; return new Response('invalid_api_key', { status: 401 }); };
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], retries: 2 }),
    err => err instanceof AiError && err.code === 'http' && err.status === 401 && /认证/.test(err.message) && err.message.includes('invalid_api_key'),
  );
  assert.equal(attempt, 1);

  attempt = 0;
  globalThis.fetch = async () => { attempt++; return new Response('model not found', { status: 404 }); };
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], retries: 2 }),
    err => err instanceof AiError && err.code === 'http' && err.status === 404 && /不存在/.test(err.message),
  );
  assert.equal(attempt, 1);

  // Exhausting 429 retries surfaces AiError('http', ..., 429).
  attempt = 0;
  globalThis.fetch = async () => { attempt++; return new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }); };
  await assert.rejects(
    chat({ feature: 'cloze', messages: [{ role: 'user', content: 'hi' }], retries: 1 }),
    err => err instanceof AiError && err.code === 'http' && err.status === 429 && /频繁|额度/.test(err.message),
  );
  assert.equal(attempt, 2);
}

// --- 9. External AbortSignal cancellation (pre-aborted, in-flight, during backoff) ---
{
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o' });
  let calls = 0;
  globalThis.fetch = async () => { calls++; return okJson({ choices: [{ message: { content: 'ok' } }] }); };

  const pre = new AbortController();
  pre.abort();
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], signal: pre.signal }),
    err => err instanceof AiError && err.code === 'aborted' && /取消/.test(err.message),
  );
  assert.equal(calls, 0);

  // In-flight abort.
  const inflight = new AbortController();
  let capturedSignal = null;
  globalThis.fetch = (_url, init) => new Promise((_res, rej) => {
    capturedSignal = init.signal;
    init.signal.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
  });
  const p = chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], signal: inflight.signal });
  setTimeout(() => inflight.abort(), 20);
  await assert.rejects(p, err => err instanceof AiError && err.code === 'aborted');
  assert.equal(capturedSignal.aborted, true);

  // Abort during 10s Retry-After backoff stops immediately with only 1 attempt.
  const duringBackoff = new AbortController();
  calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('wait', { status: 429, headers: { 'Retry-After': '10' } }); };
  const t0 = Date.now();
  const p2 = chat({ feature: 'cloze', messages: [{ role: 'user', content: 'hi' }], retries: 2, signal: duringBackoff.signal });
  setTimeout(() => duringBackoff.abort(), 25);
  await assert.rejects(p2, err => err instanceof AiError && err.code === 'aborted');
  assert.equal(calls, 1, 'abort during backoff must not issue retry');
  assert.ok(Date.now() - t0 < 500, 'abort during backoff resolves immediately');
}

// --- 10. Timeout, network error, empty/malformed response ---
{
  clearUsage();
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o' });

  // Timeout.
  let timedOutSignal = null;
  globalThis.fetch = (_url, init) => new Promise((_res, rej) => {
    timedOutSignal = init.signal;
    init.signal.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
  });
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 35 }),
    err => err instanceof AiError && err.code === 'timeout' && /超时/.test(err.message),
  );
  assert.equal(timedOutSignal.aborted, true);

  // Network error.
  globalThis.fetch = async () => { throw new Error('ECONNRESET'); };
  await assert.rejects(
    chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
    err => err instanceof AiError && err.code === 'network' && err.message.includes('ECONNRESET'),
  );

  // Empty choices / blank content / invalid JSON.
  for (const makeRes of [
    () => okJson({ choices: [] }),
    () => okJson({ choices: [{ message: { content: '   ' } }] }),
    () => new Response('<html>bad gateway</html>', { status: 200 }),
  ]) {
    globalThis.fetch = async () => makeRes();
    await assert.rejects(
      chat({ feature: 'lookup', messages: [{ role: 'user', content: 'hi' }] }),
      err => err instanceof AiError && err.code === 'empty',
    );
  }
  assert.equal(getTodayTokens(), 0, 'failed/empty calls must not record usage');
}

// --- 11. Concurrent calls accumulate usage cleanly ---
{
  clearUsage();
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o' });
  globalThis.fetch = async () => {
    await new Promise(r => setTimeout(r, 10));
    return okJson({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  };
  await Promise.all([
    chat({ feature: 'cloze', messages: [{ role: 'user', content: '1' }] }),
    chat({ feature: 'cloze', messages: [{ role: 'user', content: '2' }] }),
    chat({ feature: 'cloze', messages: [{ role: 'user', content: '3' }] }),
  ]);
  const m = getMonthUsage();
  assert.equal(m.calls, 3);
  assert.equal(m.input, 30);
  assert.equal(m.output, 15);
}

// --- 12. Real migrated callers & HTTP-date Retry-After ---
{
  // HTTP-date Retry-After in the past resolves immediately without waiting.
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o' });
  let n = 0;
  globalThis.fetch = async () => {
    n++;
    if (n === 1) return new Response('retry', { status: 429, headers: { 'Retry-After': 'Thu, 01 Jan 1970 00:00:00 GMT' } });
    return okJson({ choices: [{ message: { content: 'date-ok' } }] });
  };
  const r = await chat({ feature: 'cloze', messages: [{ role: 'user', content: 'hi' }], retries: 1 });
  assert.equal(r.content, 'date-ok');
  assert.equal(n, 2);

  // Negative numeric Retry-After returns null and falls back to backoff (not Date.parse("-5")).
  n = 0;
  globalThis.fetch = async () => (++n === 1
    ? new Response('retry', { status: 429, headers: { 'Retry-After': '-5' } })
    : okJson({ choices: [{ message: { content: 'neg-ok' } }] }));
  const tNeg = Date.now();
  assert.equal((await chat({ feature: 'cloze', messages: [{ role: 'user', content: 'hi' }], retries: 1 })).content, 'neg-ok');
  assert.ok(Date.now() - tNeg >= 200, 'negative Retry-After falls back to backoff');

  // utils/ai.ts maps AiError('no_config') to exact t('ai.noKeyError').
  clearCfg();
  const realErr = console.error;
  console.error = () => {};
  await assert.rejects(
    getWordDefinition('run', 'I run fast.'),
    err => err instanceof Error && err.message === t('ai.noKeyError'),
  );

  // utils/resegment.ts respects dailyTokenCap (0 fetch calls, falls back to rule-cut SRT).
  clearUsage();
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o', dailyTokenCap: 50 });
  globalThis.fetch = async () => okJson({ choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 30, completion_tokens: 30 } });
  await chat({ feature: 'lookup', messages: [{ role: 'user', content: 'fill cap' }] });
  let segCalls = 0;
  globalThis.fetch = async () => { segCalls++; return okJson({ choices: [{ message: { content: '{"starts":[0]}' } }] }); };
  const sampleWords = [
    { w: 'Hello', from: 0, to: 300 },
    { w: 'world.', from: 300, to: 600 },
    { w: 'Next', from: 700, to: 900 },
    { w: 'line.', from: 900, to: 1200 },
  ];
  const srt = await resegment(sampleWords);
  assert.equal(segCalls, 0, 'resegment blocked by dailyTokenCap makes 0 fetch calls');
  assert.match(srt, /Hello world\./);
  assert.match(srt, /Next line\./);

  // utils/resegment.ts retries parse error once and does not double-retry HTTP 500.
  clearUsage();
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o' });
  segCalls = 0;
  globalThis.fetch = async () => {
    segCalls++;
    if (segCalls === 1) return okJson({ choices: [{ message: { content: 'not valid starts' } }] });
    return okJson({ choices: [{ message: { content: '{"starts":[0,2]}' } }] });
  };
  const srt2 = await resegment(sampleWords);
  assert.equal(segCalls, 2, 'parse error retried once');
  assert.match(srt2, /1\n[\s\S]*Hello world\.\n\n2\n[\s\S]*Next line\./);

  segCalls = 0;
  globalThis.fetch = async () => { segCalls++; return new Response('err', { status: 500 }); };
  const srt3 = await resegment(sampleWords);
  assert.equal(segCalls, 2, 'resegment does not double-retry 5xx');
  assert.match(srt3, /Hello world\./);
  console.error = realErr;
}

console.log('test-ai-client: all passed');
