/**
 * Thinking level (docs/ai-providers.md「思考档位」): whitelist → reasoning_effort, per-tier level,
 * chat() and streamChat() send the same field, "provider default" leaves the body untouched,
 * a 400 resends once without the field, provider switch / pairing code keep the levels.
 * Run with: node test-ai-thinking.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const store = { linguaclip_lang: 'zh' };
globalThis.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};
const setCfg = c => { store.linguaclip_ai_config = JSON.stringify(c); };

const out = join(tmpdir(), `ai-thinking-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/aiThinking.ts';
      export { chat, AiError } from './utils/aiClient.ts';
      export { streamChat } from './utils/aiStream.ts';
      export { aiRouter, switchProvider } from './utils/aiConfig.ts';
      export { encodePairBundle, decodePairBundle } from './utils/pairBundle.ts';
      export { recordUsage, clearUsage } from './utils/aiUsage.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
  plugins: [{
    name: 'env',
    setup(b) {
      // PWA streaming platform (plain fetch), real chat() as the fallback.
      b.onResolve({ filter: /^\.\/desktop$/ }, a =>
        a.importer.endsWith(join('utils', 'aiStream.ts')) ? { path: resolve('mobile/platform/desktop.ts') } : null);
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'http' }));
      b.onLoad({ filter: /.*/, namespace: 'http' }, () => ({ contents: 'export const fetch = (...a) => globalThis.fetch(...a);' }));
    },
  }],
});
const M = await import(out);
const { reasoningEffortFor: eff, thinkingFor, chat, streamChat, AiError } = M;

// --- 1. Whitelist mapping ---
const OAI = 'https://api.openai.com/v1';
const GEM = 'https://generativelanguage.googleapis.com/v1beta/openai';
const ANT = 'https://api.anthropic.com/v1';
const all3 = (model, base = OAI) => ['low', 'medium', 'high'].map(l => eff(model, base, l) ?? null);
const FULL = ['low', 'medium', 'high'], LH = ['low', 'high', 'high'], NONE = [null, null, null];
for (const [model, want, base] of [
  ['gemini-3.1-flash-lite', FULL, GEM],
  ['models/gemini-3.5-flash', FULL, GEM],
  ['cpa/gemini-3.1-flash-lite', FULL],
  ['Gemini-4-Hydrogen', FULL, GEM],
  ['gemini-flash-latest', FULL, GEM],
  ['gemini-2.5-flash', NONE, GEM],
  ['gemini-3-pro-image-preview', NONE, GEM],
  ['gemini-3.1-flash-tts', NONE, GEM],
  ['gemini-3.1-flash-live', NONE, GEM],
  ['gemini-robotics-er-1.5-preview', NONE, GEM],
  ['gemini-embedding-001', NONE, GEM],
  ['gemma-4-31b-it', NONE, GEM],
  ['gpt-5-mini', FULL],
  ['gpt-6', FULL],
  ['openrouter/openai/gpt-5.1', FULL],
  ['gpt-oss-120b', FULL],
  ['gpt-5-chat-latest', NONE],
  ['gpt-5-search-api', NONE],
  ['gpt-4.1', NONE], ['gpt-4o', NONE], ['o3', NONE], ['o4-mini', NONE],
  ['gpt-image-1', NONE], ['gpt-realtime', NONE], ['gpt-audio', NONE],
  ['grok-4.3', FULL], ['grok-4', NONE], ['grok-3', NONE],
  ['deepseek-v4-pro', LH], ['deepseek-flash', LH], ['deepseek-chat', NONE],
  ['MiniMax-M3', FULL], ['minimax-m4-pro', FULL], ['m3.1-flash', FULL], ['minimax-m2', NONE],
  ['qwen4-max', FULL], ['qwen3.8-plus', FULL], ['qwen3.6-flash', FULL], ['qwen3-max', NONE],
  ['kimi-k3', LH], ['kimi-k2', NONE],
  ['glm-5.2', LH], ['glm-5.4-air', LH], ['glm-6', LH], ['glm-5.1', NONE], ['glm-4.6', NONE],
  ['doubao-seed-2-0-pro', FULL], ['doubao-seed-1-6', NONE],
  ['claude-sonnet-5-5', NONE],
  ['some-random-model', NONE],
  // Look-alikes: a family name must end at the id end or a tag separator (- _ . : @), and old Gemini stays out even as -latest.
  ['gemini-2.5-flash-latest', NONE, GEM], ['gemini-1.5-pro-latest', NONE, GEM],
  ['gpt-oss-audio', NONE], ['deepseek-flashback', NONE], ['qwen3.6-flashlight', NONE],
  ['gpt-50', NONE], ['kimi-k30', NONE], ['doubao-seed-20', NONE], ['glm-5.2x', NONE], ['glm-6.2x', NONE], ['glm-5.2.1', LH], ['glm-5.2.preview', LH], ['glm-6.0.1', LH], ['cpa/glm-5.2.1', LH], ['models/glm-6.0.1', LH],
  // Non-chat variants are excluded inside every family.
  ['gpt-5-audio', NONE], ['gpt-6-realtime', NONE], ['gemini-3.1-embedding', NONE, GEM],
  ['gemini-4-nano-banana', NONE, GEM], ['gemini-3.1-flash-image', NONE, GEM], ['gemini-3.1-flash-tts', NONE, GEM],
  ['deepseek-v4-chat', NONE], ['qwen4-search', NONE],
  // Positives that must not regress (incl. tag separators after the family name).
  ['gemini-3.1-flash-lite', FULL, GEM], ['gemini-4-hydrogen', FULL, GEM], ['gemini-flash-latest', FULL, GEM],
  ['gemini-3.1-flash@001', FULL, GEM], ['gpt-6.3-astra', FULL], ['gpt-5', FULL], ['gpt-oss-120b', FULL],
  ['deepseek-flash', LH], ['deepseek-flash-0915', LH], ['deepseek-flash:free', LH], ['deepseek-v4-pro', LH],
  ['qwen3.6-flash', FULL], ['qwen3.6-flash-2026-01-01', FULL], ['qwen4:32b', FULL], ['qwen4-max', FULL],
  ['kimi-k3.1-pro', LH], ['glm-5.4', LH], ['doubao-seed-2-2', FULL], ['minimax-m4', FULL],
]) assert.deepEqual(all3(model, base), want, model);
// Claude's address never gets the field, whatever the model is called.
assert.deepEqual(all3('gemini-3.1-flash', ANT), NONE);
assert.deepEqual(all3('gpt-5', ANT), NONE);
// Judged on the URL host: subdomains and ports count, look-alike hosts and paths do not.
assert.deepEqual(all3('gpt-5', 'https://api.anthropic.com:443/v1'), NONE);
assert.deepEqual(all3('gpt-5', 'https://gateway.anthropic.com/v1'), NONE);
assert.deepEqual(all3('gpt-5', 'HTTPS://API.ANTHROPIC.COM/v1'), NONE);
assert.deepEqual(all3('gpt-5', 'https://api.anthropic.com.evil.io/v1'), FULL);
assert.deepEqual(all3('gpt-5', 'https://proxy.example/api.anthropic.com/v1'), FULL);
assert.deepEqual(all3('gpt-5', 'not a url'), FULL);
assert.equal(eff('gpt-5', OAI, 'default'), undefined);

// --- 2. Level follows the tier; unset / junk = low ---
assert.equal(thinkingFor('lookup', {}), 'low');
assert.equal(thinkingFor('breakdown', { thinking: { tutor: 'high' } }), 'high');
assert.equal(thinkingFor('breakdown', { thinking: { fast: 'high' } }), 'low');
assert.equal(thinkingFor('segment', { thinking: { batch: 'default' } }), 'default');
assert.equal(thinkingFor('lookup', { thinking: { fast: 'max' } }), 'low', 'unknown value falls back to low');
// Settings: changing the third tier keeps the two already set.
assert.deepEqual(M.withThinkingLevel({ fast: 'high', tutor: 'default' }, 'batch', 'medium'), { fast: 'high', tutor: 'default', batch: 'medium' });
assert.deepEqual(M.withThinkingLevel(undefined, 'tutor', 'low'), { tutor: 'low' });
{
  // A feature with its own model still follows its tier's level.
  setCfg({ baseUrl: GEM, apiKey: 'k', model: 'gemini-3.1-flash-lite', featureModels: { segment: 'gemini-4-hydrogen' }, thinking: { batch: 'medium', fast: 'high' } });
  const r = M.aiRouter('segment');
  assert.equal(r.model, 'gemini-4-hydrogen');
  assert.equal(r.extra.reasoning_effort, 'medium');
  assert.equal(M.aiRouter('lookup').extra.reasoning_effort, 'high');
  assert.equal(M.aiRouter('tutor').extra.reasoning_effort, 'high', 'tier features (fast) follow fast');
}

// --- 3. chat() and streamChat() send the same field; "default" leaves the body as before ---
const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status });
const okChat = () => okJson({ choices: [{ message: { content: 'ok' } }] });
const sse = text => new Response(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"${text}"}}]}\n\ndata: [DONE]\n\n`), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
const msgs = [{ role: 'user', content: 'hi' }];
{
  setCfg({ baseUrl: GEM, apiKey: 'k', model: 'gemini-3.1-flash-lite' });
  const bodies = [];
  globalThis.fetch = async (url, init) => { bodies.push(init.body); return /stream/.test(init.body) ? sse('ok') : okChat(); };
  await chat({ feature: 'lookup', messages: msgs });
  await streamChat({ feature: 'lookup', messages: msgs });
  assert.equal(JSON.parse(bodies[0]).reasoning_effort, 'low', 'unset = low on chat()');
  assert.equal(JSON.parse(bodies[1]).reasoning_effort, 'low', 'unset = low on streamChat()');

  setCfg({ baseUrl: GEM, apiKey: 'k', model: 'gemini-3.1-flash-lite', temperature: 0.3, thinking: { fast: 'default' } });
  bodies.length = 0;
  await chat({ feature: 'lookup', messages: msgs, temperature: 0.3, json: true });
  await streamChat({ feature: 'lookup', messages: msgs });
  assert.equal(bodies[0], JSON.stringify({ model: 'gemini-3.1-flash-lite', messages: msgs, temperature: 0.3, response_format: { type: 'json_object' } }), 'chat(): byte-identical to before');
  assert.equal(bodies[1], JSON.stringify({ model: 'gemini-3.1-flash-lite', messages: msgs, stream: true, stream_options: { include_usage: true }, temperature: 0.3 }), 'stream: byte-identical to before');

  // Claude: max_tokens as before, never reasoning_effort.
  setCfg({ baseUrl: ANT, apiKey: 'k', model: 'claude-sonnet-5-5', thinking: { fast: 'high' } });
  bodies.length = 0;
  await chat({ feature: 'lookup', messages: msgs });
  assert.equal(bodies[0], JSON.stringify({ model: 'claude-sonnet-5-5', messages: msgs, max_tokens: 8192 }));
}

// --- 4. 400 → resend once without the field ---
{
  setCfg({ baseUrl: GEM, apiKey: 'k', model: 'gemini-3.1-flash-lite', thinking: { tutor: 'high' } });
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return bodies.length === 1 ? okJson({ error: { message: 'Request contains an invalid argument.' } }, 400) : okChat();
  };
  const res = await chat({ feature: 'breakdown', messages: msgs, json: true });
  assert.equal(res.content, 'ok');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].reasoning_effort, 'high');
  assert.equal('reasoning_effort' in bodies[1], false, 'second try drops the field');
  assert.deepEqual(bodies[1].response_format, { type: 'json_object' }, 'everything else unchanged');

  // A second 400 is a normal error, no third try.
  bodies.length = 0;
  globalThis.fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return okJson({ error: 'bad' }, 400); };
  await assert.rejects(chat({ feature: 'breakdown', messages: msgs, retries: 2 }), e => e instanceof AiError && e.status === 400);
  assert.equal(bodies.length, 2);

  // No field sent → a 400 is not retried.
  setCfg({ baseUrl: GEM, apiKey: 'k', model: 'gemini-3.1-flash-lite', thinking: { tutor: 'default' } });
  bodies.length = 0;
  await assert.rejects(chat({ feature: 'breakdown', messages: msgs, retries: 2 }), e => e instanceof AiError && e.status === 400);
  assert.equal(bodies.length, 1);

  // Other statuses keep their behaviour: a 401 with the field is not resent.
  setCfg({ baseUrl: GEM, apiKey: 'k', model: 'gemini-3.1-flash-lite' });
  bodies.length = 0;
  globalThis.fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return okJson({ error: 'key' }, 401); };
  await assert.rejects(chat({ feature: 'lookup', messages: msgs, retries: 2 }), e => e instanceof AiError && e.status === 401);
  assert.equal(bodies.length, 1);

  // Stream: 400 before the first token → chat() → 400 → chat() without the field.
  bodies.length = 0;
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body); bodies.push(b);
    return 'reasoning_effort' in b ? okJson({ error: 'bad' }, 400) : okChat();
  };
  const sres = await streamChat({ feature: 'lookup', messages: msgs });
  assert.equal(sres.content, 'ok');
  assert.deepEqual(bodies.map(b => [!!b.stream, b.reasoning_effort ?? null]), [[true, 'low'], [false, 'low'], [false, null]]);

  // Resend without the field and backoff retries don't eat each other: 400→429→200 and 429→400→200 both succeed with retries: 1.
  const seq = statuses => {
    bodies.length = 0;
    globalThis.fetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      const st = statuses[bodies.length - 1];
      return st === 200 ? okChat() : new Response('{"error":"x"}', { status: st, headers: { 'Retry-After': '0' } });
    };
  };
  seq([400, 429, 200]);
  assert.equal((await chat({ feature: 'lookup', messages: msgs, retries: 1 })).content, 'ok');
  assert.deepEqual(bodies.map(b => b.reasoning_effort ?? null), ['low', null, null]);
  seq([429, 400, 200]);
  assert.equal((await chat({ feature: 'lookup', messages: msgs, retries: 1 })).content, 'ok');
  assert.deepEqual(bodies.map(b => b.reasoning_effort ?? null), ['low', 'low', null]);

  // Background resend rechecks the daily cap: another task pushes today over the cap while this request waits → no resend, daily_cap.
  setCfg({ baseUrl: GEM, apiKey: 'k', model: 'gemini-3.1-flash-lite', dailyTokenCap: 10 });
  M.clearUsage();
  bodies.length = 0;
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    M.recordUsage('segment', { input: 15, output: 0 });
    return okJson({ error: 'bad' }, 400);
  };
  await assert.rejects(chat({ feature: 'segment', messages: msgs, background: true }), e => e instanceof AiError && e.kind === 'daily_cap');
  assert.equal(bodies.length, 1, 'only one fetch');
  M.clearUsage();
}

// --- 5. Provider switch parks and restores the levels; pairing code carries them (whitelisted) ---
{
  const cfg = { provider: 'gemini', baseUrl: GEM, apiKey: 'AIza1', model: 'g', temperature: 0.7, tiers: { fast: 'g' }, thinking: { tutor: 'high', batch: 'default' } };
  const away = M.switchProvider(cfg, 'openai', []).config;
  assert.deepEqual(away.thinking, {}, 'a new provider starts at the default (low)');
  const back = M.switchProvider({ ...away, apiKey: 'sk', thinking: { fast: 'medium' } }, 'gemini', []).config;
  assert.deepEqual(back.thinking, { tutor: 'high', batch: 'default' });
  assert.deepEqual(back.profiles.openai.thinking, { fast: 'medium' });

  const code = M.encodePairBundle({ ai: { ...back, thinking: { fast: 'high', tutor: 'max', batch: 7 } } });
  const ai = M.decodePairBundle(code).ai;
  assert.deepEqual(ai.thinking, { fast: 'high' }, 'only known levels travel');
  assert.deepEqual(ai.profiles.openai.thinking, { fast: 'medium' });
}

console.log('ok — test-ai-thinking');
