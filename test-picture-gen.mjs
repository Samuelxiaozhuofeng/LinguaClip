/**
 * Picture-word AI image generation adapter tests (utils/picture/gen/*).
 * Bundles the real modules with esbuild and stubs @tauri-apps/plugin-http with fake fetch.
 * Run with: node test-picture-gen.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `picture-gen-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/gen/index.ts';",
      "export { formatPictureError, encodePictureError } from './utils/picture/errors.ts';",
      "export { setLang } from './utils/i18n.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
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

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 9, 10]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');
const JPG_B64 = Buffer.from(JPG_BYTES).toString('base64');
const WEBP_B64 = Buffer.from(WEBP_BYTES).toString('base64');

const jsonRes = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const binRes = (bytes, mime = 'image/png', status = 200) =>
  new Response(bytes, { status, headers: { 'content-type': mime } });
const headersOf = init => {
  const h = new Headers(init?.headers);
  const rec = {};
  h.forEach((v, k) => { rec[k.toLowerCase()] = v; });
  return rec;
};

let passed = 0;
async function test(name, fn) { await fn(); passed++; }

// --- 1. Prompt builder (daily vs advanced) ---
await test('buildGenPrompt keeps kantu scene rules and differentiates daily vs advanced', () => {
  const daily = M.buildGenPrompt('kitchen', 'daily');
  assert.match(daily, /kitchen/);
  assert.match(daily, /8 to 14 everyday objects/);
  assert.match(daily, /EXACTLY ONCE/);
  assert.match(daily, /NO text/i);
  assert.match(daily, /No people, no hands/i);
  assert.match(daily, /flat illustration/i);

  const adv = M.buildGenPrompt('workshop', 'advanced');
  assert.match(adv, /workshop/);
  assert.match(adv, /8 to 14/);
  assert.match(adv, /specialised|advanced/i);
  assert.match(adv, /leave out basic beginner/i);
});

// --- 2. OpenAI-compatible protocol + provider quirks + response formats ---
await test('OpenAI default omits response_format, respects empty size, and handles b64_json', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, headers: headersOf(init), body: JSON.parse(init.body) });
    return jsonRes({ data: [{ b64_json: PNG_B64 }] });
  };
  const res = await M.generatePicture(
    { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-image-1' },
    'a cozy kitchen',
    { fetch: fakeFetch },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/images/generations');
  assert.equal(calls[0].headers.authorization, 'Bearer sk-test');
  assert.equal(calls[0].body.model, 'gpt-image-1');
  assert.equal('size' in calls[0].body, false);
  assert.equal('response_format' in calls[0].body, false);
  assert.equal('watermark' in calls[0].body, false);
  assert.equal(res.mime, 'image/png');
  assert.deepEqual(res.bytes, PNG_BYTES);
});

await test('OpenAI sendResponseFormat=true sends response_format and size when provided', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return jsonRes({ data: [{ b64_json: JPG_B64 }] });
  };
  const res = await M.generatePicture(
    { protocol: 'openai', baseUrl: 'https://relay.example.com/v1/', apiKey: 'sk-relay', model: 'dall-e-3', size: '1024x1024', sendResponseFormat: true },
    'street market',
    { fetch: fakeFetch },
  );
  assert.equal(calls[0].url, 'https://relay.example.com/v1/images/generations');
  assert.equal(calls[0].body.size, '1024x1024');
  assert.equal(calls[0].body.response_format, 'b64_json');
  assert.equal(res.mime, 'image/jpeg');
  assert.deepEqual(res.bytes, JPG_BYTES);
});

await test('OpenAI quirks: Seedream (volces.com / ep-…) sends watermark:false and immediately downloads URL', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    if (String(url).endsWith('/images/generations')) {
      calls.push({ url, body: JSON.parse(init.body) });
      return jsonRes({ data: [{ url: 'https://cdn.volces.com/generated.jpg' }] });
    }
    calls.push({ url: String(url), method: init?.method || 'GET' });
    return binRes(JPG_BYTES, 'image/jpeg');
  };
  const res = await M.generatePicture(
    { protocol: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'ark-key', model: 'ep-20250501-abcde', size: '1024x1024' },
    'bakery',
    { fetch: fakeFetch },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.model, 'ep-20250501-abcde');
  assert.equal(calls[0].body.watermark, false);
  assert.equal(calls[0].body.size, '1024x1024');
  assert.equal('response_format' in calls[0].body, false);
  assert.equal(calls[1].url, 'https://cdn.volces.com/generated.jpg');
  assert.deepEqual(res.bytes, JPG_BYTES);
  assert.equal(res.mime, 'image/jpeg');
});

await test('OpenAI quirks: SiliconFlow uses image_size and parses images[0].url', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    if (String(url).includes('/images/generations')) {
      calls.push({ url, body: JSON.parse(init.body) });
      return jsonRes({ images: [{ url: 'https://sf-cdn.example.com/pic.webp' }] });
    }
    calls.push({ url: String(url) });
    return binRes(WEBP_BYTES, 'image/webp');
  };
  const res = await M.generatePicture(
    { protocol: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'sf-key', model: 'Kwai-Kolors/Kolors', size: '1024x1024' },
    'bathroom',
    { fetch: fakeFetch },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.image_size, '1024x1024');
  assert.equal('size' in calls[0].body, false);
  assert.deepEqual(res.bytes, WEBP_BYTES);
  assert.equal(res.mime, 'image/webp');
});

await test('OpenAI quirks: xAI omits size even when configured', async () => {
  const calls = [];
  await M.generatePicture(
    { protocol: 'openai', baseUrl: 'https://api.x.ai/v1', apiKey: 'xai-key', model: 'grok-2-image', size: '1024x1024' },
    'garage',
    { fetch: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return jsonRes({ data: [{ b64_json: PNG_B64 }] }); } },
  );
  assert.equal('size' in calls[0].body, false);
  assert.equal('image_size' in calls[0].body, false);
});

// --- 3. Gemini native protocol ---
await test('Gemini native strips /openai, uses x-goog-api-key, sets responseModalities IMAGE, parses inlineData', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, headers: headersOf(init), body: JSON.parse(init.body) });
    return jsonRes({ candidates: [{ content: { parts: [{ text: 'ok' }, { inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } }] });
  };
  const res = await M.generatePicture(
    { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIza-test-key', model: 'models/gemini-2.5-flash-image', size: '1:1' },
    'living room',
    { fetch: fakeFetch },
  );
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent');
  assert.equal(calls[0].headers['x-goog-api-key'], 'AIza-test-key');
  assert.equal('authorization' in calls[0].headers, false);
  assert.equal(calls[0].body.generationConfig.responseModalities.includes('IMAGE'), true);
  assert.equal(calls[0].body.generationConfig.imageConfig.aspectRatio, '1:1');
  assert.deepEqual(res.bytes, PNG_BYTES);
});

// --- 4. Chat image reply pure parser (3 variants) + URL download ---
await test('parseChatImageReply handles choices[0].message.images[], data:image, and markdown image link', async () => {
  const fromImages = M.parseChatImageReply({
    choices: [{ message: { content: '', images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } }] } }],
  });
  assert.equal(fromImages?.kind, 'bytes');
  assert.equal(fromImages?.mime, 'image/png');
  assert.deepEqual(fromImages?.bytes, PNG_BYTES);

  const fromDataUri = M.parseChatImageReply({
    choices: [{ message: { content: `Here is your scene:\n![alt](data:image/jpeg;base64,${JPG_B64})` } }],
  });
  assert.equal(fromDataUri?.kind, 'bytes');
  assert.equal(fromDataUri?.mime, 'image/jpeg');
  assert.deepEqual(fromDataUri?.bytes, JPG_BYTES);

  const fromMarkdownUrl = M.parseChatImageReply({
    choices: [{ message: { content: 'Generated: ![kitchen](https://cdn.example.com/kitchen.webp "kitchen")' } }],
  });
  assert.deepEqual(fromMarkdownUrl, { kind: 'url', url: 'https://cdn.example.com/kitchen.webp' });

  const downloaded = await M.resolveChatImageReply(
    { choices: [{ message: { content: '![pic](https://cdn.example.com/pic.webp)' } }] },
    { fetch: async () => binRes(WEBP_BYTES, 'image/webp') },
  );
  assert.deepEqual(downloaded.bytes, WEBP_BYTES);
  assert.equal(downloaded.mime, 'image/webp');
});

// --- 5. DashScope (Tongyi Wanxiang): sync vs async submit + poll ---
await test('DashScope sync model fetches directly without X-DashScope-Async', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/multimodal-generation/generation')) {
      calls.push({ url: u, headers: headersOf(init), body: JSON.parse(init.body) });
      return jsonRes({ output: { choices: [{ message: { content: [{ image: 'https://oss.example.com/wan26.png' }] } }] } });
    }
    calls.push({ url: u });
    return binRes(PNG_BYTES, 'image/png');
  };
  const submitted = await M.submitPictureGen(
    { protocol: 'dashscope', apiKey: 'sk-ds', model: 'wan2.6-t2i', size: '1024x1024' },
    'study desk',
    { fetch: fakeFetch },
  );
  assert.equal(submitted.done, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
  assert.equal('x-dashscope-async' in calls[0].headers, false);
  assert.equal(calls[0].body.parameters.size, '1024*1024');
  assert.deepEqual(submitted.bytes, PNG_BYTES);
});

await test('DashScope async model submits with X-DashScope-Async: enable, then polls task_id to SUCCEEDED', async () => {
  const calls = [];
  let pollCount = 0;
  const fakeFetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method || 'GET', headers: headersOf(init), body: init?.body ? JSON.parse(init.body) : null });
    if (u.endsWith('/image-synthesis')) return jsonRes({ output: { task_id: 'task-ds-001', task_status: 'PENDING' } });
    if (u.endsWith('/tasks/task-ds-001')) {
      pollCount++;
      if (pollCount === 1) return jsonRes({ output: { task_id: 'task-ds-001', task_status: 'RUNNING' } });
      return jsonRes({ output: { task_id: 'task-ds-001', task_status: 'SUCCEEDED', results: [{ url: 'https://dashscope-oss.example.com/out.jpg' }] } });
    }
    return binRes(JPG_BYTES, 'image/jpeg');
  };
  const cfg = { protocol: 'dashscope', apiKey: 'sk-ds', model: 'wanx2.1-t2i-turbo', size: '1024*1024' };
  const sub = await M.submitPictureGen(cfg, 'camping', { fetch: fakeFetch });
  assert.equal(sub.done, false);
  assert.equal(sub.taskId, 'task-ds-001');
  assert.equal(sub.pollUrl, 'https://dashscope.aliyuncs.com/api/v1/tasks/task-ds-001');
  assert.equal(calls[0].headers['x-dashscope-async'], 'enable');
  assert.equal(calls[0].body.input.prompt, 'camping');
  assert.deepEqual(await M.pollPictureGen(cfg, sub, { fetch: fakeFetch }), { done: false });
  const p2 = await M.pollPictureGen(cfg, sub, { fetch: fakeFetch });
  assert.equal(p2.done, true);
  assert.deepEqual(p2.bytes, JPG_BYTES);
});

await test('DashScope async poll FAILED throws rejected error', async () => {
  await assert.rejects(
    M.pollPictureGen(
      { protocol: 'dashscope', apiKey: 'sk-ds' },
      { taskId: 'task-bad', pollUrl: 'https://dashscope.aliyuncs.com/api/v1/tasks/task-bad' },
      { fetch: async () => jsonRes({ output: { task_status: 'FAILED', message: 'content blocked' } }) },
    ),
    err => err instanceof M.GenError && err.kind === 'rejected',
  );
});

// --- 6. FLUX (Black Forest Labs) ---
await test('FLUX submits with x-key, returns id + polling_url, polls to Ready and downloads result.sample', async () => {
  const calls = [];
  let pollStep = 0;
  const fakeFetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, headers: headersOf(init), body: init?.body ? JSON.parse(init.body) : null });
    if (u.endsWith('/flux-pro-1.1')) return jsonRes({ id: 'bfl-123', polling_url: 'https://api.bfl.ai/v1/get_result?id=bfl-123' });
    if (u.includes('/get_result')) {
      pollStep++;
      if (pollStep === 1) return jsonRes({ id: 'bfl-123', status: 'Pending' });
      return jsonRes({ id: 'bfl-123', status: 'Ready', result: { sample: 'https://bfl-cdn.example.com/sample.png' } });
    }
    return binRes(PNG_BYTES, 'image/png');
  };
  const result = await M.generatePicture(
    { protocol: 'flux', apiKey: 'bfl-secret', model: 'flux-pro-1.1', size: '1024x768' },
    'library',
    { fetch: fakeFetch, pollIntervalMs: 0 },
  );
  assert.equal(calls[0].url, 'https://api.bfl.ai/v1/flux-pro-1.1');
  assert.equal(calls[0].headers['x-key'], 'bfl-secret');
  assert.equal(calls[0].body.width, 1024);
  assert.equal(calls[0].body.height, 768);
  assert.equal(calls[1].headers['x-key'], 'bfl-secret');
  assert.equal(calls[3].url, 'https://bfl-cdn.example.com/sample.png');
  assert.deepEqual(result.bytes, PNG_BYTES);
});

await test('FLUX poll moderation failure throws rejected error', async () => {
  await assert.rejects(
    M.pollPictureGen(
      { protocol: 'flux', apiKey: 'bfl-secret' },
      { taskId: 'bfl-x', pollUrl: 'https://api.bfl.ai/v1/get_result?id=bfl-x' },
      { fetch: async () => jsonRes({ id: 'bfl-x', status: 'Content Moderated' }) },
    ),
    err => err instanceof M.GenError && err.kind === 'rejected',
  );
});

// --- 7. MiniMax image_generation ---
await test('MiniMax sends response_format: base64 and decodes data.image_base64[0]', async () => {
  const calls = [];
  const res = await M.generatePicture(
    { protocol: 'minimax', apiKey: 'mm-key', model: 'image-01', size: '16:9' },
    'train station',
    { fetch: async (url, init) => { calls.push({ url: String(url), headers: headersOf(init), body: JSON.parse(init.body) }); return jsonRes({ data: { image_base64: [JPG_B64] }, base_resp: { status_code: 0 } }); } },
  );
  assert.equal(calls[0].url, 'https://api.minimaxi.com/v1/image_generation');
  assert.equal(calls[0].headers.authorization, 'Bearer mm-key');
  assert.equal(calls[0].body.response_format, 'base64');
  assert.equal(calls[0].body.aspect_ratio, '16:9');
  assert.deepEqual(res.bytes, JPG_BYTES);
});

await test('MiniMax non-zero base_resp.status_code throws rejected', async () => {
  await assert.rejects(
    M.generatePicture(
      { protocol: 'minimax', apiKey: 'mm-key', model: 'image-01' },
      'park',
      { fetch: async () => jsonRes({ base_resp: { status_code: 1004, status_msg: 'auth fail' } }) },
    ),
    err => err instanceof M.GenError && err.kind === 'rejected',
  );
});

// --- 8. Error classification: 4xx -> rejected, network & 5xx -> unknown, key never leaked ---
await test('HTTP 4xx classifies as rejected; 5xx and network errors classify as unknown; key is redacted', async () => {
  const secretKey = 'sk-super-secret-value-999';
  for (const status of [400, 401, 403, 404, 429]) {
    await assert.rejects(
      M.generatePicture(
        { protocol: 'openai', apiKey: secretKey, model: 'gpt-image-1' },
        'kitchen',
        { fetch: async () => jsonRes({ error: { message: `Invalid key ${secretKey}` } }, status) },
      ),
      err => err instanceof M.GenError && err.kind === 'rejected' && err.status === status && !err.message.includes(secretKey),
    );
  }
  for (const status of [500, 502, 503]) {
    await assert.rejects(
      M.generatePicture(
        { protocol: 'openai', apiKey: secretKey, model: 'gpt-image-1' },
        'kitchen',
        { fetch: async () => jsonRes({ error: { message: `Server crashed with ${secretKey}` } }, status) },
      ),
      err => err instanceof M.GenError && err.kind === 'unknown' && err.status === status && !err.message.includes(secretKey),
    );
  }
  await assert.rejects(
    M.generatePicture(
      { protocol: 'gemini', apiKey: secretKey, model: 'gemini-2.5-flash-image' },
      'kitchen',
      { fetch: async () => { throw new Error(`socket reset key=${secretKey}`); } },
    ),
    err => err instanceof M.GenError && err.kind === 'unknown' && !err.message.includes(secretKey),
  );
});

// --- 9. URL allowlist & LAN http rejection ---
await test('URL validation allows https, 127.0.0.1, localhost, *.ts.net and rejects LAN http', async () => {
  for (const ok of ['https://api.openai.com/v1', 'http://127.0.0.1:8188/v1', 'http://localhost:11434/v1', 'http://mac-studio.tail1234.ts.net:8000/v1']) {
    assert.ok(M.validateGenUrl(ok));
  }
  M.setLang('zh');
  for (const lan of ['http://192.168.1.20:8080/v1', 'http://10.0.0.8/v1', 'http://172.16.5.2/v1', 'http://my-nas.local/v1']) {
    let called = false;
    await assert.rejects(
      M.generatePicture(
        { protocol: 'openai', baseUrl: lan, apiKey: 'sk-test', model: 'm1' },
        'kitchen',
        { fetch: async () => { called = true; return jsonRes({}); } },
      ),
      err => err instanceof M.GenError
        && err.kind === 'rejected'
        && err.code === 'gen_lan_unsupported'
        && /本期不支持局域网地址/.test(M.formatPictureError(err)),
    );
    assert.equal(called, false);
  }
});

// --- 10. listGenModels without tidyModelIds & timeout / URL download failure / bad key ---
await test('listGenModels returns image models unfiltered (no tidyModelIds) and strips models/ prefix', async () => {
  const openAiModels = await M.listGenModels(
    { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' },
    { fetch: async () => jsonRes({ data: [{ id: 'dall-e-3' }, { id: 'gpt-image-1' }, { id: 'imagen-3.0-generate-002' }, { id: 'gpt-4o' }] }) },
  );
  assert.deepEqual(openAiModels, ['dall-e-3', 'gpt-4o', 'gpt-image-1', 'imagen-3.0-generate-002']);

  const geminiModels = await M.listGenModels(
    { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIza-1' },
    { fetch: async (url) => { assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models'); return jsonRes({ models: [{ name: 'models/gemini-2.5-flash-image' }, { name: 'models/imagen-3.0-generate-002' }] }); } },
  );
  assert.deepEqual(geminiModels, ['gemini-2.5-flash-image', 'imagen-3.0-generate-002']);

  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => jsonRes({ data: [{ b64_json: PNG_B64 }] });
    const fallbackRes = await M.generatePicture({ protocol: 'openai', apiKey: 'sk-global', model: 'gpt-image-1' }, 'bakery');
    assert.deepEqual(fallbackRes.bytes, PNG_BYTES);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

await test('Request timeout and image URL download failure classify as unknown; bad key rejects before fetch', async () => {
  await assert.rejects(
    M.generatePicture(
      { protocol: 'openai', apiKey: 'sk-timeout', model: 'gpt-image-1' },
      'kitchen',
      { timeoutMs: 15, fetch: (_url, init) => new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })) },
    ),
    err => err instanceof M.GenError && err.kind === 'unknown',
  );
  await assert.rejects(
    M.generatePicture(
      { protocol: 'openai', apiKey: 'sk-url-fail', model: 'gpt-image-1' },
      'kitchen',
      { fetch: async (url) => String(url).includes('/images/generations') ? jsonRes({ data: [{ url: 'https://cdn.example.com/expired.png' }] }) : new Response('gone', { status: 404 }) },
    ),
    err => err instanceof M.GenError && err.kind === 'unknown',
  );
  let called = false;
  await assert.rejects(
    M.generatePicture({ protocol: 'openai', apiKey: 'sk bad key', model: 'gpt-image-1' }, 'kitchen', { fetch: async () => { called = true; return jsonRes({}); } }),
    err => err instanceof M.GenError && err.kind === 'rejected',
  );
  assert.equal(called, false);
});

// --- 11. GenError uses error codes localized for zh & en; provider details preserved; legacy Chinese pass-through ---
await test('GenError uses PicErrCode (no hardcoded Chinese) and formats cleanly in both zh and en', async () => {
  let safetyErr = null;
  try {
    await M.generatePicture(
      { protocol: 'gemini', apiKey: 'AIza-test', model: 'gemini-2.5-flash-image' },
      'kitchen',
      { fetch: async () => jsonRes({ candidates: [{ finishReason: 'SAFETY' }] }) },
    );
  } catch (e) { safetyErr = e; }
  assert.ok(safetyErr instanceof M.GenError && safetyErr.kind === 'rejected');
  assert.equal(/[\u4e00-\u9fff]/.test(safetyErr.message), false, `GenError.message must not hardcode Chinese: ${safetyErr.message}`);
  M.setLang('en');
  const enSafety = M.formatPictureError(safetyErr);
  assert.equal(/[\u4e00-\u9fff]/.test(enSafety), false, `English UI must not show Chinese: ${enSafety}`);
  assert.match(enSafety, /safety/i);
  M.setLang('zh');
  assert.match(M.formatPictureError(safetyErr), /安全策略/);

  // Provider HTTP detail is preserved while message is localized
  let httpErr = null;
  try {
    await M.generatePicture(
      { protocol: 'openai', apiKey: 'sk-test', model: 'gpt-image-1' },
      'kitchen',
      { fetch: async () => jsonRes({ error: { message: 'Quota exhausted for org' } }, 429) },
    );
  } catch (e) { httpErr = e; }
  assert.ok(httpErr instanceof M.GenError && httpErr.kind === 'rejected' && httpErr.status === 429);
  assert.equal(/[\u4e00-\u9fff]/.test(httpErr.message), false, `HTTP GenError must not hardcode Chinese: ${httpErr.message}`);
  M.setLang('en');
  const enHttp = M.formatPictureError(httpErr);
  assert.equal(/[\u4e00-\u9fff]/.test(enHttp), false, `English HTTP error must not show Chinese: ${enHttp}`);
  assert.match(enHttp, /429/);
  assert.match(enHttp, /Quota exhausted for org/);
  M.setLang('zh');
  assert.match(M.formatPictureError(httpErr), /额度不足/);
  assert.match(M.formatPictureError(httpErr), /Quota exhausted for org/);

  // Legacy stored raw Chinese string still displays as-is
  M.setLang('en');
  assert.equal(
    M.formatPictureError('Gemini 安全策略拦截了这次生图，请换个场景词试试'),
    'Gemini 安全策略拦截了这次生图，请换个场景词试试',
  );
  M.setLang('zh');
});

console.log(`test-picture-gen: ${passed} passed`);
