/**
 * Behavioral tests for Picture-Word A6–A8:
 * - Three vision protocols (OpenAI compat + json_object 400 retry-once, Gemini native + thinking configs + /openai strip, Anthropic native)
 * - Multimodal token estimation (text-only, never counts base64 image payload)
 * - Vision config resolution, URL LAN rejection, coordinate format auto-pick
 * - Detection parsing, 4 coordinate formats, bad JSON / all bad boxes / partial valid boxes
 * - Single-flight detect job, rev stale discard + notice, error preserves existing items, blank-meaning & single-box fill same-image+slot+word guard
 * - removePictureRecord keep/delete cards without writing sync_tombstones.videos
 * - linguaclip_picture_ai excluded from secret-free backup and cross-platform Android restore
 * - HomeShelfHelpers image filter isolation & lastWayCard label
 *
 * Run with: node test-picture-vision.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

// --- Minimal transactional in-memory IndexedDB + localStorage harness ---
const state = { dbs: new Map(), ls: new Map() };
const resetEnv = () => { state.dbs.clear(); state.ls.clear(); };
const ensureStore = (dbName, storeName) => {
  let dbMap = state.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); state.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
};

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!state.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snapshots = new Map();
    for (const sName of names) {
      const st = ensureStore(this.name, sName);
      snapshots.set(sName, new Map(Array.from(st.entries(), ([k, v]) => [k, clone(v)])));
    }
    const rollback = () => {
      const dbMap = state.dbs.get(this.name);
      if (!dbMap) return;
      for (const [sName, snap] of snapshots) dbMap.set(sName, snap);
    };
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() {
        if (this._finished) return;
        this._finished = true;
        rollback();
        queueMicrotask(() => this.onabort?.());
      },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); }
          catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req });
            this._finished = true; rollback(); this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const getMap = () => state.dbs.get(this.name).get(storeName);
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: (v, k) => tx._schedule(() => {
            const key = k !== undefined ? k : v.id;
            getMap().set(key, clone(v));
            return key;
          }),
          delete: k => tx._schedule(() => { getMap().delete(k); }),
          clear: () => tx._schedule(() => { getMap().clear(); }),
        };
      },
    };
    queueMicrotask(() => { if (tx._pending === 0 && !tx._finished) { tx._finished = true; tx.oncomplete?.(); } });
    return tx;
  }
}

globalThis.indexedDB = {
  open(name) {
    const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      req.result = new FakeIDBDatabase(name);
      req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
    return req;
  },
};
globalThis.localStorage = {
  getItem: k => (state.ls.has(k) ? state.ls.get(k) : null),
  setItem: (k, v) => { state.ls.set(k, String(v)); },
  removeItem: k => { state.ls.delete(k); },
  clear: () => { state.ls.clear(); },
  key: i => Array.from(state.ls.keys())[i] ?? null,
  get length() { return state.ls.size; },
};

// Mock fetch for all AI requests (zero real network)
let fetchHandler = async () => { throw new Error('unexpected fetch'); };
let fetchCalls = [];
const mockFetch = async (url, init = {}) => {
  fetchCalls.push({ url: String(url), init });
  return fetchHandler(String(url), init);
};
globalThis.__mockFetch = mockFetch;
globalThis.fetch = mockFetch;

const jsonResp = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 200 ? 'OK' : 'Error',
  headers: { get: () => null },
  async text() { return typeof data === 'string' ? data : JSON.stringify(data); },
  async json() { return typeof data === 'string' ? JSON.parse(data) : data; },
});

const out = join(tmpdir(), `picture-vision-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/aiClient.ts';",
      "export * from './utils/picture/config.ts';",
      "export * from './utils/picture/vision.ts';",
      "export * from './utils/picture/jobs.ts';",
      "export * from './utils/picture/errors.ts';",
      "export * from './utils/picture/remove.ts';",
      "export * from './utils/picture/store.ts';",
      "export * from './utils/picture/cards.ts';",
      "export * from './utils/picture/prewarmVoice.ts';",
      "export * from './utils/picture/prewarmProgress.ts';",
      "export { addIgnoredWords } from './utils/picture/ignore.ts';",
      "export { DEVICE_ONLY, SECRET_KEYS, planLocalStorage } from './utils/backup.ts';",
      "export { getAllCards } from './utils/review.ts';",
      "export { readSyncMetaFromReviewMeta } from './utils/syncMeta.ts';",
      "export { getVideoRecord } from './utils/videoStorage.ts';",
      "export { matchesLibraryFilter, filterCounts } from './components/HomeShelfHelpers.ts';",
      "export { setLang, t } from './utils/i18n.ts';",
      "export { clearUsage, getMonthUsage, recordUsage } from './utils/aiUsage.ts';",
      "export { lastWayName } from './utils/lastWayCard.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, a => {
        if (a.path === '@tauri-apps/plugin-http') {
          return { contents: 'export const fetch = (...args) => globalThis.__mockFetch(...args);' };
        }
        return {
          contents: [
            'const no = () => Promise.resolve(null);',
            'export const invoke = no, convertFileSrc = p => p, fetch = (...a) => globalThis.__mockFetch(...a);',
            'export const open = no, save = no, readTextFile = no, exists = no, readFile = no, listen = no;',
            'export const homeDir = no, join = no, getCurrentWebview = no, getCurrentWindow = no;',
            'export const openUrl = no, revealItemInDir = no, check = no, relaunch = no, getVersion = no;',
            'export class Channel { constructor(cb) { this.onmessage = cb; } }',
          ].join('\n'),
        };
      });
    },
  }],
});

const M = await import(out);

let passed = 0;
async function test(name, fn) {
  resetEnv();
  fetchCalls = [];
  fetchHandler = async () => { throw new Error(`unhandled fetch in "${name}"`); };
  await fn();
  passed++;
}

// 1. OpenAI-compatible vision protocol + response_format 400 retry-once
await test('openai vision protocol sends data URL and retries once without response_format on 400', async () => {
  let attempt = 0;
  fetchHandler = async (url, init) => {
    attempt++;
    const body = JSON.parse(init.body);
    if (attempt === 1) {
      assert.equal(url, 'https://api.example.com/v1/chat/completions');
      assert.equal(init.headers.Authorization, 'Bearer sk-vision-123');
      assert.deepEqual(body.response_format, { type: 'json_object' });
      const parts = body.messages[0].content;
      assert.equal(parts[1].type, 'image_url');
      assert.equal(parts[1].image_url.url, `data:image/jpeg;base64,${M.TEST_TINY_JPEG_B64}`);
      return jsonResp({ error: { message: 'response_format json_object is not supported for this model' } }, 400);
    }
    assert.equal('response_format' in body, false, 'retry strips response_format');
    return jsonResp({
      model: 'gpt-4o-mini',
      choices: [{ message: { content: '{"items":[]}' } }],
      usage: { prompt_tokens: 120, completion_tokens: 15 },
    });
  };
  const res = await M.visionChat({
    endpoint: { protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-vision-123', model: 'gpt-4o-mini' },
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Detect objects' },
        { type: 'image', mimeType: 'image/jpeg', data: M.TEST_TINY_JPEG_B64 },
      ],
    }],
    json: true,
    retries: 0,
  });
  assert.equal(attempt, 2);
  assert.equal(res.content, '{"items":[]}');
  assert.equal(res.usage.input, 120);
});

// 2. OpenAI 401 does NOT retry and never leaks secret key
await test('openai 401 fails immediately without leaking key', async () => {
  let calls = 0;
  fetchHandler = async () => {
    calls++;
    return jsonResp({ error: { message: 'Invalid API key sk-secret-999' } }, 401);
  };
  await assert.rejects(
    () => M.visionChat({
      endpoint: { protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-999', model: 'gpt-4o' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', mimeType: 'image/jpeg', data: M.TEST_TINY_JPEG_B64 }] }],
      json: true,
      retries: 0,
    }),
    err => {
      assert.equal(err.code, 'http');
      assert.equal(err.status, 401);
      assert.equal(err.message.includes('sk-secret-999'), false);
      return true;
    },
  );
  assert.equal(calls, 1);
});

// 3. Gemini native protocol: strips /openai, x-goog-api-key, inlineData, responseSchema, and 3 thinkingConfig rules
await test('gemini native protocol strips /openai and applies per-model thinkingConfig', async () => {
  const seen = [];
  fetchHandler = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return jsonResp({
      candidates: [{ content: { parts: [{ text: '{"items":[]}' }] } }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
    });
  };
  const models = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3-flash-preview'];
  for (const model of models) {
    await M.visionChat({
      endpoint: {
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'AIza-test-key',
        model,
      },
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'List items' },
          { type: 'image', mimeType: 'image/jpeg', data: M.TEST_TINY_JPEG_B64 },
        ],
      }],
      json: true,
      responseSchema: M.DETECT_RESPONSE_SCHEMA,
      retries: 0,
    });
  }
  assert.equal(seen[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
  assert.equal(seen[0].headers['x-goog-api-key'], 'AIza-test-key');
  assert.equal(seen[0].body.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
  assert.equal(seen[0].body.generationConfig.responseMimeType, 'application/json');
  assert.ok(seen[0].body.generationConfig.responseSchema);
  assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { thinkingBudget: 0 }, '2.5 flash uses thinkingBudget: 0');
  assert.equal('thinkingConfig' in seen[1].body.generationConfig, false, '2.5 pro omits thinkingConfig');
  assert.deepEqual(seen[2].body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' }, '3.x uses thinkingLevel: LOW');
});

// 4. Anthropic native protocol: /messages, x-api-key, anthropic-version, base64 image block
await test('anthropic native protocol sends /messages with base64 image block', async () => {
  fetchHandler = async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(init.headers['x-api-key'], 'sk-ant-test');
    assert.equal(init.headers['anthropic-version'], '2023-06-01');
    assert.equal(body.messages[0].content[1].type, 'image');
    assert.equal(body.messages[0].content[1].source.type, 'base64');
    assert.equal(body.messages[0].content[1].source.media_type, 'image/jpeg');
    return jsonResp({
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'OK' }],
      usage: { input_tokens: 80, output_tokens: 2 },
    });
  };
  const res = await M.testVisionConnection({
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant-test',
    model: 'claude-sonnet-4-5',
  });
  assert.equal(res.reply, 'OK');
  assert.equal(res.model, 'claude-sonnet-4-5');
});

// 5. Multimodal token estimation ignores base64 image payload
await test('multimodal token estimation counts only text parts, never base64 image data', async () => {
  const bigB64 = 'A'.repeat(120_000);
  fetchHandler = async () => jsonResp({
    model: 'gpt-4o',
    choices: [{ message: { content: 'ok' } }],
    // omit usage so extractUsage falls back to token estimation
  });
  const res = await M.visionChat({
    endpoint: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' },
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'hello world' },
        { type: 'image', mimeType: 'image/jpeg', data: bigB64 },
      ],
    }],
    retries: 0,
  });
  assert.equal(res.usage.est, true);
  assert.ok(res.usage.input < 50, `expected small text-only estimate, got ${res.usage.input}`);
  assert.equal(M.messageText([{ type: 'text', text: 'abc' }, { type: 'image', mimeType: 'image/jpeg', data: bigB64 }]), 'abc');
});

// 6. Vision config URL check, autoBoxFormat, resolveVisionEndpoint, and preserving gen
await test('vision config validates URLs, picks boxFormat, resolves endpoints, and preserves gen', async () => {
  assert.equal(M.checkVisionUrl('https://api.openai.com/v1'), null);
  assert.equal(M.checkVisionUrl('http://127.0.0.1:11434/v1'), null);
  assert.equal(M.checkVisionUrl('http://localhost:8000/v1'), null);
  assert.equal(M.checkVisionUrl('http://macmini.tail123.ts.net/v1'), null);
  assert.equal(M.checkVisionUrl('http://192.168.1.10:8000/v1'), 'lan');
  assert.equal(M.checkVisionUrl('http://10.0.0.5:8000/v1'), 'lan');
  assert.equal(M.checkVisionUrl('http://example.com/v1'), 'insecure');

  assert.equal(M.autoBoxFormat('gemini-2.5-flash', 'gemini'), 'yxyx-1000');
  assert.equal(M.autoBoxFormat('qwen2.5-vl-72b-instruct', 'openai'), 'xyxy-px');
  assert.equal(M.autoBoxFormat('qwen3-vl-plus', 'openai'), 'xyxy-1000');
  assert.equal(M.autoBoxFormat('glm-4.5v', 'openai'), 'xyxy-1000');

  M.savePictureAiConfig({ vision: { mode: 'follow' }, gen: { provider: 'openai', model: 'gpt-image-1' } });
  const patched = M.patchPictureVisionConfig({ boxFormat: 'xyxy-1000' });
  assert.deepEqual(patched.gen, { provider: 'openai', model: 'gpt-image-1' }, 'patching vision preserves gen');

  const ep = M.resolveVisionEndpoint(
    { vision: { mode: 'follow', model: 'gemini-2.5-flash' } },
    { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIza-123', model: 'gemini-2.5-pro', temperature: 0.7 },
  );
  assert.equal(ep?.protocol, 'gemini');
  assert.equal(ep?.model, 'gemini-2.5-flash');
});

// 7. parseDetectedItems: 4 box formats, dedup, bad JSON, all-bad-boxes error
await test('parseDetectedItems converts 4 formats, deduplicates words, and rejects bad JSON / bad boxes', async () => {
  assert.throws(() => M.parseDetectedItems('not json at all', 'yxyx-1000', 800, 600), err => err.code === 'bad_json');

  assert.throws(
    () => M.parseDetectedItems(JSON.stringify({
      items: [
        { word: 'bad1', meaning: 'x', box: [500, 500, 500, 600] },
        { word: 'bad2', meaning: 'x', box: [-10, 0, 1200, 500] },
      ],
    }), 'yxyx-1000', 800, 600),
    err => err.code === 'bad_boxes' && err.message.includes('坐标格式可能不对'),
  );

  // xyxy-px on 1000x500 image: [xmin=100, ymin=100, xmax=300, ymax=250] => [ymin=200, xmin=100, ymax=500, xmax=300]
  const pxRes = M.parseDetectedItems(JSON.stringify({
    items: [
      { word: 'kettle', meaning: '水壶', box: [100, 100, 300, 250], alts: ['tea kettle'] },
      { word: 'Kettle', meaning: '重复', box: [100, 100, 300, 250] },
      { word: 'broken', meaning: '坏框', box: [0, 0, 0, 0] },
    ],
  }), 'xyxy-px', 1000, 500);
  assert.equal(pxRes.items.length, 1);
  assert.deepEqual(pxRes.items[0].box, [200, 100, 500, 300]);
  assert.equal(pxRes.droppedBoxes, 1);

  // xyxy-01: [0.1, 0.2, 0.5, 0.8] => [200, 100, 800, 500]
  const r01 = M.parseDetectedItems(JSON.stringify([{ word: 'mug', meaning: '杯子', box: [0.1, 0.2, 0.5, 0.8] }]), 'xyxy-01', 1000, 500);
  assert.deepEqual(r01.items[0].box, [200, 100, 800, 500]);

  // xyxy-1000: [100, 200, 400, 700] => [200, 100, 700, 400]
  const r1000 = M.parseDetectedItems(JSON.stringify([{ word: 'pan', meaning: '平底锅', box: [100, 200, 400, 700] }]), 'xyxy-1000', 1000, 500);
  assert.deepEqual(r1000.items[0].box, [200, 100, 700, 400]);
});

// 8. runDetectJob: single-flight, error preserves items, rev stale discard + notice
await test('runDetectJob enforces single-flight, preserves items on error, and discards stale rev with notice', async () => {
  M.setLang('zh');
  const rec = await M.createPictureRecord({
    displayName: 'Kitchen',
    lang: 'en',
    image: 'aaaa1111bbbb2222cccc3333dddd4444.jpg',
    w: 800,
    h: 600,
    source: 'photo',
    items: [{ slot: 0, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300] }],
  });

  const endpoint = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' };

  // 8a. Error writes detect.error and preserves existing items
  fetchHandler = async () => jsonResp({ error: { message: 'bad' } }, 500);
  const errRes = await M.runDetectJob(rec.id, {
    endpoint,
    boxFormat: 'yxyx-1000',
    readImageB64: async () => M.TEST_TINY_JPEG_B64,
  });
  assert.equal(errRes.status, 'error');
  const afterErr = await M.getVideoRecord(rec.id);
  assert.equal(afterErr.picture.items.length, 1, 'existing items preserved on detect failure');
  assert.equal(afterErr.picture.items[0].word, 'kettle');
  assert.ok(afterErr.picture.detect?.error);

  // 8b. Single-flight + stale rev discard during in-flight request
  let resolveFetch;
  let fetchCount = 0;
  fetchHandler = () => {
    fetchCount++;
    return new Promise(resolve => { resolveFetch = resolve; });
  };
  const p1 = M.runDetectJob(rec.id, { endpoint, boxFormat: 'yxyx-1000', readImageB64: async () => M.TEST_TINY_JPEG_B64 });
  const p2 = M.runDetectJob(rec.id, { endpoint, boxFormat: 'yxyx-1000', readImageB64: async () => M.TEST_TINY_JPEG_B64 });
  assert.equal(M.isDetectingPicture(rec.id), true);

  // Wait a microtask so fetchHandler has been invoked
  await new Promise(r => setTimeout(r, 10));
  assert.equal(fetchCount, 1, 'concurrent runDetectJob shares single in-flight request');

  // User edits boxes while detect is in flight (bumps rev)
  await M.editPicture(rec.id, cur => ({ ...cur, items: cur.items.map(it => ({ ...it, word: 'teapot' })) }));

  // Now AI response arrives with completely different items
  resolveFetch(jsonResp({
    model: 'gpt-4o',
    choices: [{ message: { content: JSON.stringify({ items: [{ word: 'spoon', meaning: '勺子', box: [200, 200, 400, 400] }] }) } }],
  }));

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 'stale');
  assert.equal(r2.status, 'stale');
  assert.equal(M.isDetectingPicture(rec.id), false);
  assert.equal(M.getDetectNotice(rec.id), '你改过框，这次识别没用上，可再点一次');

  const afterStale = await M.getVideoRecord(rec.id);
  assert.equal(afterStale.picture.items.length, 1);
  assert.equal(afterStale.picture.items[0].word, 'teapot', 'user edit is never overwritten by stale detect');
});

// 9. runFillBlankMeaningsJob & runFillSingleBoxJob guard same image + slot + word and never overwrite non-blank
await test('fill jobs guard same image+slot+word and only fill still-blank fields', async () => {
  const rec = await M.createPictureRecord({
    displayName: 'Desk',
    lang: 'en',
    image: '11112222333344445555666677778888.jpg',
    w: 800,
    h: 600,
    source: 'pack',
    items: [
      { slot: 0, word: 'lamp', meaning: '', box: [100, 100, 300, 300], sentence: 'Turn on the lamp.' },
      { slot: 1, word: 'mug', meaning: '', box: [400, 400, 600, 600] },
    ],
  });
  const endpoint = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' };

  let resolveFill;
  fetchHandler = () => new Promise(resolve => { resolveFill = resolve; });
  const pFill = M.runFillBlankMeaningsJob(rec.id, { uiLang: 'en', endpoint });
  await new Promise(r => setTimeout(r, 10));

  // While in flight: user changes slot 1's word from "mug" to "notebook", and manually types meaning on slot 0? No, keep slot 0 blank to verify fill.
  await M.editPicture(rec.id, cur => ({ ...cur, items: cur.items.map(it => (it.slot === 1 ? { ...it, word: 'notebook' } : it)) }));

  resolveFill(jsonResp({
    model: 'gpt-4o',
    choices: [{
      message: {
        content: JSON.stringify({
          items: [
            { slot: 0, word: 'lamp', meaning: 'desk light', sentenceMeaning: 'Switch on the light.' },
            { slot: 1, word: 'mug', meaning: 'drinking cup' },
          ],
        }),
      },
    }],
  }));
  const wrote = await pFill;
  assert.equal(wrote, true);
  const after = await M.getVideoRecord(rec.id);
  assert.equal(after.picture.items[0].meaning, 'desk light');
  assert.equal(after.picture.items[0].sentenceMeaning, 'Switch on the light.');
  assert.equal(after.picture.items[1].meaning, '', 'changed word slot is NOT mis-filled');

  // Single-box fill: preserves already-filled word, fills blank meaning/phonetic/sentence
  fetchHandler = async () => jsonResp({
    model: 'gpt-4o',
    choices: [{
      message: {
        content: JSON.stringify({
          word: 'different-word',
          meaning: '笔记本',
          phonetic: '/ˈnəʊtbʊk/',
          pos: 'n.',
          sentence: 'I write in my notebook.',
          sentenceMeaning: '我在笔记本上写字。',
        }),
      },
    }],
  });
  const singleRes = await M.runFillSingleBoxJob(rec.id, 1, {
    uiLang: 'zh',
    endpoint,
    readImageB64: async () => M.TEST_TINY_JPEG_B64,
  });
  assert.equal(singleRes.ok, true);
  const afterSingle = await M.getVideoRecord(rec.id);
  assert.equal(afterSingle.picture.items[1].word, 'notebook', 'non-blank word is never overwritten');
  assert.equal(afterSingle.picture.items[1].meaning, '笔记本');
  assert.equal(afterSingle.picture.items[1].phonetic, '/ˈnəʊtbʊk/');

  // A user-cleared article ('') is not refilled by single-box AI fill; a never-set one is.
  const deRec = await M.createPictureRecord({
    displayName: 'Tisch', lang: 'de', image: '11112222333344445555666677779999.jpg', w: 800, h: 600, source: 'pack',
    items: [
      { slot: 0, word: 'Tisch', article: '', meaning: '', box: [100, 100, 300, 300] },
      { slot: 1, word: 'Stuhl', meaning: '', box: [400, 400, 600, 600] },
    ],
  });
  fetchHandler = async () => jsonResp({ model: 'gpt-4o', choices: [{ message: { content: JSON.stringify({ word: 'Tisch', article: 'der', meaning: '桌子' }) } }] });
  await M.runFillSingleBoxJob(deRec.id, 0, { uiLang: 'zh', endpoint, readImageB64: async () => M.TEST_TINY_JPEG_B64 });
  fetchHandler = async () => jsonResp({ model: 'gpt-4o', choices: [{ message: { content: JSON.stringify({ word: 'Stuhl', article: 'der', meaning: '椅子' }) } }] });
  await M.runFillSingleBoxJob(deRec.id, 1, { uiLang: 'zh', endpoint, readImageB64: async () => M.TEST_TINY_JPEG_B64 });
  const deAfter = await M.getVideoRecord(deRec.id);
  assert.equal(deAfter.picture.items[0].article, '', 'cleared article stays cleared');
  assert.equal(deAfter.picture.items[0].meaning, '桌子');
  assert.equal(deAfter.picture.items[1].article, 'der');
});

// 9b. runFillSingleBoxJob discards result if user moved/resized the target box while in flight
await test('runFillSingleBoxJob discards AI result when target box coordinates changed in flight', async () => {
  const rec = await M.createPictureRecord({
    displayName: 'Kitchen',
    lang: 'en',
    image: '99998888777766665555444433332222.jpg',
    items: [
      { slot: 0, word: '', meaning: '', box: [100, 100, 250, 250] },
    ],
  });
  const endpoint = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' };
  let resolveBox;
  fetchHandler = () => new Promise(resolve => { resolveBox = resolve; });

  const pending = M.runFillSingleBoxJob(rec.id, 0, {
    uiLang: 'zh',
    endpoint,
    readImageB64: async () => M.TEST_TINY_JPEG_B64,
  });
  await new Promise(r => setTimeout(r, 10));

  // User drags/resizes slot 0 to a different object while AI request is in flight (word is still empty)
  await M.editPicture(rec.id, cur => ({
    ...cur,
    items: cur.items.map(it => (it.slot === 0 ? { ...it, box: [500, 500, 750, 750] } : it)),
  }));

  resolveBox(jsonResp({
    model: 'gpt-4o',
    choices: [{
      message: {
        content: JSON.stringify({
          word: 'toaster',
          meaning: '烤面包机',
          phonetic: '/ˈtəʊstə/',
          sentence: 'Put bread in the toaster.',
          sentenceMeaning: '把面包放进烤面包机。',
        }),
      },
    }],
  }));

  const res = await pending;
  assert.equal(res.ok, false, 'stale single-box AI fill must be discarded after box coordinates changed');
  const after = await M.getVideoRecord(rec.id);
  assert.deepEqual(after.picture.items[0].box, [500, 500, 750, 750]);
  assert.equal(after.picture.items[0].word, '', 'moved box must NOT receive stale AI word');
  assert.equal(after.picture.items[0].meaning, '', 'moved box must NOT receive stale AI meaning');
});

// 10. removePictureRecord never writes sync_tombstones.videos (both keep=true and keep=false)
await test('removePictureRecord keeps or deletes cards without ever writing tombstones.videos', async () => {
  // Case A: keepCards = true
  const recA = await M.createPictureRecord({
    displayName: 'Scene A',
    lang: 'en',
    image: 'aaaa0000111122223333444455556666.jpg',
    w: 800,
    h: 600,
    source: 'pack',
    items: [{ slot: 0, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300] }],
  });
  const cardA = await M.addPictureCard(recA, recA.picture.items[0]);
  const resA = await M.removePictureRecord(recA.id, true);
  assert.equal(resA.deletedCards, 0);
  assert.equal(await M.getVideoRecord(recA.id), null);
  assert.equal((await M.getAllCards()).some(c => c.id === cardA.id), true, 'card kept');
  const keptList = JSON.parse(localStorage.getItem('linguaclip_kept_orphans') || '[]');
  assert.equal(keptList.includes(cardA.id), true);
  const readTomb = () => M.readSyncMetaFromReviewMeta(
    Array.from(state.dbs.get('linguaclip_review')?.get('meta')?.values() ?? []),
  ).tombstones;
  const tombA = readTomb();
  assert.equal(recA.id in tombA.videos, false, 'keepCards=true must NOT write tombstones.videos');

  // Case B: keepCards = false
  const recB = await M.createPictureRecord({
    displayName: 'Scene B',
    lang: 'en',
    image: 'bbbb0000111122223333444455556666.jpg',
    w: 800,
    h: 600,
    source: 'pack',
    items: [{ slot: 0, word: 'mug', meaning: '马克杯', box: [100, 100, 300, 300] }],
  });
  const cardB = await M.addPictureCard(recB, recB.picture.items[0]);
  const resB = await M.removePictureRecord(recB.id, false);
  assert.equal(resB.deletedCards, 1);
  assert.equal(await M.getVideoRecord(recB.id), null);
  assert.equal((await M.getAllCards()).some(c => c.id === cardB.id), false, 'card deleted');
  const tombB = readTomb();
  assert.equal(recB.id in tombB.videos, false, 'keepCards=false must NOT write tombstones.videos');
  assert.equal(cardB.id in tombB.cards, true, 'deleting cards writes card tombstone only');
});

// 11. linguaclip_picture_ai is SECRET_KEYS + DEVICE_ONLY and never written on cross-platform Android restore
await test('linguaclip_picture_ai is protected on same-platform restore and never written on cross-platform Android restore', async () => {
  assert.equal(M.SECRET_KEYS.includes('linguaclip_picture_ai'), true);
  assert.equal(M.DEVICE_ONLY.includes('linguaclip_picture_ai'), true);

  const backupLs = {
    linguaclip_picture_ai: JSON.stringify({ vision: { mode: 'custom', apiKey: 'sk-vision-secret' } }),
    linguaclip_lang: 'zh',
  };

  // Same-platform restore when current machine already has picture_ai: existing secret is preserved
  const sameExisting = M.planLocalStorage(
    { linguaclip_picture_ai: JSON.stringify({ vision: { mode: 'follow' } }) },
    backupLs,
  );
  assert.equal(sameExisting.set.some(([k]) => k === 'linguaclip_picture_ai'), false, 'existing secret key is not overwritten');

  // Cross-platform restore onto an empty Android device: NEVER imports linguaclip_picture_ai
  const androidPlan = M.planLocalStorage({}, backupLs, { crossPlatform: true, target: 'android' });
  assert.equal(androidPlan.set.some(([k]) => k === 'linguaclip_picture_ai'), false, 'cross-platform Android restore never imports linguaclip_picture_ai');
  assert.equal(androidPlan.set.some(([k, v]) => k === 'linguaclip_lang' && v === 'zh'), true);
});

// 12. HomeShelfHelpers isolates image from video & lastWayCard labels image
await test('HomeShelfHelpers isolates image filter from video and lastWayCard labels picture mode', async () => {
  const imgRec = {
    id: 'img-en-1', title: 'Kitchen', mediaKind: 'image', lang: 'en',
    subtitles: [], videoPath: '', timestamp: 1, completedIds: [],
    picture: { image: 'abc.jpg', w: 800, h: 600, rev: 1, source: 'pack', items: [] },
  };
  const vidRec = {
    id: 'vid-1', title: 'Movie', subtitles: [], videoPath: '/a.mp4', timestamp: 2, completedIds: [],
  };
  assert.equal(M.matchesLibraryFilter(imgRec, 'image'), true);
  assert.equal(M.matchesLibraryFilter(imgRec, 'video'), false);
  assert.equal(M.matchesLibraryFilter(imgRec, 'all'), true);
  assert.equal(M.matchesLibraryFilter(vidRec, 'image'), false);
  assert.equal(M.matchesLibraryFilter(vidRec, 'video'), true);

  const counts = M.filterCounts([imgRec, vidRec]);
  assert.equal(counts.all, 2);
  assert.equal(counts.image, 1);
  assert.equal(counts.video, 1);
  assert.equal(M.lastWayName(imgRec), 'picture.cardMode');
});

// 13. Item 3 & 4: visionChat English errors, error-code persistence + i18n + legacy compat, dailyTokenCap & 'picture' usage category
await test('visionChat respects dailyTokenCap when background=true, records usage under picture, and uses i18n/error codes', async () => {
  M.clearUsage();
  M.setLang('en');

  // 13a. visionChat missing config in English UI must NOT contain Chinese characters
  await assert.rejects(
    () => M.visionChat({
      endpoint: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o' },
      messages: [{ role: 'user', content: 'hi' }],
      retries: 0,
    }),
    err => err.code === 'no_config' && !/[\u4e00-\u9fff]/.test(err.message),
  );

  // 13b. visionChat HTTP 401 in English UI must NOT contain Chinese characters
  fetchHandler = async () => jsonResp({ error: { message: 'bad key' } }, 401);
  await assert.rejects(
    () => M.visionChat({
      endpoint: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' },
      messages: [{ role: 'user', content: 'hi' }],
      retries: 0,
    }),
    err => err.code === 'http' && err.status === 401 && !/[\u4e00-\u9fff]/.test(err.message),
  );

  // 13c. visionChat records usage under byFeature.picture (never under lookup)
  fetchHandler = async () => jsonResp({
    model: 'gpt-4o',
    choices: [{ message: { content: '{"items":[]}' } }],
    usage: { prompt_tokens: 80, completion_tokens: 20 },
  });
  await M.visionChat({
    endpoint: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' },
    messages: [{ role: 'user', content: 'detect' }],
    retries: 0,
  });
  const month = M.getMonthUsage();
  assert.equal(month.byFeature.picture?.calls, 1, 'visionChat must record usage under picture');
  assert.equal(month.byFeature.picture?.input, 80);
  assert.equal(month.byFeature.picture?.output, 20);
  assert.equal(month.byFeature.lookup, undefined, 'visionChat must not record usage under lookup');

  // 13d. Category label exists in both zh and en
  M.setLang('zh');
  assert.notEqual(M.t('settingsAI.usageFeat_picture'), 'settingsAI.usageFeat_picture');
  M.setLang('en');
  assert.notEqual(M.t('settingsAI.usageFeat_picture'), 'settingsAI.usageFeat_picture');
  assert.equal(/[\u4e00-\u9fff]/.test(M.t('settingsAI.usageFeat_picture')), false);

  // 13e. dailyTokenCap blocks background visionChat, runFillBlankMeaningsJob, and background runDetectJob, while manual calls still pass
  localStorage.setItem('linguaclip_ai_config', JSON.stringify({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-main',
    model: 'gpt-4o',
    dailyTokenCap: 100,
  }));
  let callsWhenCapped = 0;
  fetchHandler = async () => {
    callsWhenCapped++;
    return jsonResp({
      model: 'gpt-4o',
      choices: [{ message: { content: JSON.stringify({ items: [{ word: 'cup', meaning: 'cup', box: [100, 100, 300, 300] }] }) } }],
    });
  };
  await assert.rejects(
    () => M.visionChat({
      endpoint: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' },
      messages: [{ role: 'user', content: 'bg' }],
      background: true,
      retries: 0,
    }),
    err => err.code === 'daily_cap' && !/[\u4e00-\u9fff]/.test(err.message),
  );
  assert.equal(callsWhenCapped, 0, 'capped background visionChat must make 0 fetch calls');

  const rec = await M.createPictureRecord({
    displayName: 'Pack',
    lang: 'en',
    image: 'aaaa1111bbbb2222cccc3333dddd4444.jpg',
    w: 800,
    h: 600,
    source: 'pack',
    items: [{ slot: 0, word: 'lamp', meaning: '', box: [100, 100, 300, 300] }],
  });
  const endpoint = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' };
  const fillOk = await M.runFillBlankMeaningsJob(rec.id, { uiLang: 'en', endpoint });
  assert.equal(fillOk, false);
  assert.equal(callsWhenCapped, 0, 'background fillBlankMeanings must respect dailyTokenCap');

  const bgDetect = await M.runDetectJob(rec.id, {
    uiLang: 'en',
    endpoint,
    background: true,
    readImageB64: async () => M.TEST_TINY_JPEG_B64,
  });
  assert.equal(bgDetect.status, 'error');
  assert.equal(callsWhenCapped, 0, 'background runDetectJob must respect dailyTokenCap');

  // Manual visionChat (no background flag) still works over cap
  const manualRes = await M.visionChat({
    endpoint,
    messages: [{ role: 'user', content: 'manual' }],
    retries: 0,
  });
  assert.ok(manualRes.content);
  assert.equal(callsWhenCapped, 1);

  // 13f. runDetectJob stores language-neutral error code and formatPictureError translates in zh/en + passes through legacy Chinese
  assert.equal(typeof M.formatPictureError, 'function', 'formatPictureError must be exported');
  fetchHandler = async () => jsonResp({ error: { message: 'denied' } }, 401);
  const detErr = await M.runDetectJob(rec.id, {
    uiLang: 'en',
    endpoint,
    readImageB64: async () => M.TEST_TINY_JPEG_B64,
  });
  assert.equal(detErr.status, 'error');
  const storedErr = (await M.getVideoRecord(rec.id)).picture.detect.error;
  assert.equal(/[\u4e00-\u9fff]/.test(storedErr), false, 'stored detect.error must be error code without hardcoded Chinese');
  M.setLang('en');
  const enShown = M.formatPictureError(storedErr);
  assert.ok(enShown.length > 0 && !/[\u4e00-\u9fff]/.test(enShown), `expected English error, got: ${enShown}`);
  M.setLang('zh');
  const zhShown = M.formatPictureError(storedErr);
  assert.match(zhShown, /认证失败|401/);

  // Legacy stored Chinese string compatibility
  M.setLang('en');
  assert.equal(M.formatPictureError('坐标格式可能不对，换一个试试'), '坐标格式可能不对，换一个试试');
  // Raw import codes (paste / Rust) never leak to the user.
  M.setLang('zh');
  assert.equal(M.formatPictureError('picture:too_large'), '图片太大了，换一张小一点的试试');
  assert.equal(M.formatPictureError('picture:missing_source'), '找不到这张图片文件，可能被移走或删掉了');
  assert.equal(M.formatPictureError('picture:heic:sips failed'), '读不出这张图片，换一张试试');
  assert.equal(M.formatPictureError('picture:io:No space left on device'), '图片没能存下来，可能磁盘满了或没有写入权限');
  assert.equal(M.formatPictureError(new Error('picture:bad_base64:Invalid byte 45')), '读不出这张图片，换一张试试');
});

// 14. Prewarm voices after detect (docs/picture.md「找出物品后提前准备发音」)
await test('prewarm: collect dedups words/sentences, skips gone/empty/over-limit, words first', async () => {
  const items = [
    { slot: 0, word: ' kettle ', meaning: '', box: [0, 0, 1, 1], sentence: 'The kettle is hot.' },
    { slot: 1, word: 'kettle', meaning: '', box: [0, 0, 1, 1], sentence: 'The kettle is hot.' },
    { slot: 2, word: 'pan', meaning: '', box: [0, 0, 1, 1], gone: true, sentence: 'gone one' },
    { slot: 3, word: '', meaning: '', box: [0, 0, 1, 1] },
    { slot: 4, word: 'cup', meaning: '', box: [0, 0, 1, 1], sentence: 'x'.repeat(400) },
  ];
  assert.deepEqual(M.collectPrewarmTasks(items), [
    { kind: 'word', text: 'kettle' },
    { kind: 'word', text: 'cup' },
    { kind: 'sentence', text: 'The kettle is hot.' },
  ]);
});

await test('prewarm: one shared queue caps 3 in flight across pictures; newer rev drops queued; switch-off stops queue', async () => {
  let on = true;
  M.setPrewarmEnabledForTest(() => on);
  try {
    const mkRec = (id, rev, words) => ({ id, lang: 'en', picture: { rev, items: words.map((w, i) => ({ slot: i, word: w, meaning: '', box: [0, 0, 1, 1] })) } });
    let live = 0; let peak = 0; const seen = [];
    const deps = {
      word: async w => { seen.push(w); live++; peak = Math.max(peak, live); await new Promise(r => setTimeout(r, 10)); live--; if (w === 'a2') throw new Error('boom'); },
      sentence: async () => {},
    };
    // two pictures at once + same-rev duplicate + newer rev of picture A
    M.prewarmPictureVoices(mkRec('img-en-a', 1, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']), deps);
    M.prewarmPictureVoices(mkRec('img-en-b', 1, ['b1', 'b2', 'b3']), deps);
    M.prewarmPictureVoices(mkRec('img-en-a', 1, ['zz']), deps); // re-detect (same rev) supersedes → zz queued
    M.prewarmPictureVoices(mkRec('img-en-a', 1, ['c1', 'c2']), deps); // supersedes again: drops a4..a6 and zz
    await M.prewarmIdle();
    assert.equal(peak, 3, 'never more than 3 in flight across pictures');
    assert.deepEqual(seen.slice().sort(), ['a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'c1', 'c2']);

    // re-detect that yields no items still cancels the old rev's queued tasks
    seen.length = 0;
    M.prewarmPictureVoices(mkRec('img-en-e', 1, ['e1', 'e2', 'e3', 'e4', 'e5']), deps);
    M.prewarmPictureVoices(mkRec('img-en-e', 2, []), deps);
    await M.prewarmIdle();
    assert.deepEqual(seen, ['e1', 'e2', 'e3'], 'empty newer rev drops queued e4/e5');

    // delete while queued: nothing more starts
    seen.length = 0;
    M.prewarmPictureVoices(mkRec('img-en-f', 1, ['f1', 'f2', 'f3', 'f4']), deps);
    M.cancelPrewarm('img-en-f');
    await M.prewarmIdle();
    assert.deepEqual(seen, ['f1', 'f2', 'f3']);

    // switch off mid-run: in-flight finish, nothing new starts
    seen.length = 0;
    M.prewarmPictureVoices(mkRec('img-en-d', 1, ['d1', 'd2', 'd3', 'd4', 'd5']), deps);
    on = false;
    await M.prewarmIdle();
    assert.deepEqual(seen, ['d1', 'd2', 'd3']);
  } finally {
    M.setPrewarmEnabledForTest(null);
  }
});

await test('prewarm: detect applied triggers prewarm only when opted in and picture words on', async () => {
  const calls = [];
  M.setPrewarmDeps({
    word: async (w, id) => { calls.push(['word', w, id]); },
    sentence: async (s, lang) => { calls.push(['sentence', s, lang]); },
  });
  try {
    const endpoint = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' };
    fetchHandler = async () => jsonResp({
      model: 'gpt-4o',
      choices: [{ message: { content: JSON.stringify({ items: [
        { word: 'spoon', meaning: '勺子', sentence: 'A spoon.', box: [200, 200, 400, 400] },
        { word: 'fork', meaning: '叉子', box: [500, 500, 700, 700] },
      ] }) } }],
    });
    const mk = () => M.createPictureRecord({
      displayName: 'K', lang: 'en', image: 'aaaa1111bbbb2222cccc3333dddd4444.jpg', w: 800, h: 600, source: 'photo', items: [],
    });
    const run = id => M.runDetectJob(id, { endpoint, boxFormat: 'yxyx-1000', readImageB64: async () => M.TEST_TINY_JPEG_B64 });
    const settle = () => M.prewarmIdle();

    // default off → nothing
    const r0 = await mk();
    assert.equal((await run(r0.id)).status, 'applied');
    await settle();
    assert.equal(calls.length, 0, 'default off: no prewarm');

    // on → every word + sentence once
    localStorage.setItem('linguaclip_practice_config', JSON.stringify({ picturePrewarmVoice: true }));
    const r1 = await mk();
    assert.equal((await run(r1.id)).status, 'applied');
    await settle();
    assert.deepEqual(calls.sort(), [['sentence', 'A spoon.', 'en'], ['word', 'fork', r1.id], ['word', 'spoon', r1.id]].sort());
    // re-detect the same picture (rev unchanged by detect) → prewarmed again
    calls.length = 0;
    assert.equal((await run(r1.id)).status, 'applied');
    await settle();
    assert.equal(calls.length, 3, 're-detect is not skipped');

    // picture words switched off → nothing even when opted in
    calls.length = 0;
    localStorage.setItem('linguaclip_practice_config', JSON.stringify({ picturePrewarmVoice: true, pictureWords: false }));
    const r2 = await mk();
    assert.equal((await run(r2.id)).status, 'applied');
    await settle();
    assert.equal(calls.length, 0, 'picture words off: no prewarm');
  } finally {
    M.setPrewarmDeps(null);
  }
});

await test('prewarm: starting a re-detect clears the old voice queue, progress and "not fetched" note at once', async () => {
  const calls = [];
  M.setPrewarmDeps({ word: async w => { calls.push(w); return w !== 'fork'; }, sentence: async () => true });
  localStorage.setItem('linguaclip_practice_config', JSON.stringify({ picturePrewarmVoice: true }));
  try {
    const endpoint = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' };
    const answer = () => jsonResp({ model: 'gpt-4o', choices: [{ message: { content: JSON.stringify({ items: [
      { word: 'spoon', meaning: '勺子', box: [200, 200, 400, 400] },
      { word: 'fork', meaning: '叉子', box: [500, 500, 700, 700] },
    ] }) } }] });
    fetchHandler = async () => answer();
    const r = await M.createPictureRecord({ displayName: 'K', lang: 'en', image: 'aaaa1111bbbb2222cccc3333dddd5555.jpg', w: 800, h: 600, source: 'photo', items: [] });
    const run = () => M.runDetectJob(r.id, { endpoint, boxFormat: 'yxyx-1000', readImageB64: async () => M.TEST_TINY_JPEG_B64 });
    assert.equal((await run()).status, 'applied');
    await M.prewarmIdle();
    assert.equal(M.getPrewarmProgress(r.id)?.failed, 1, 'first detect leaves "1 not fetched"');
    // Re-detect: while the AI is still thinking, the old note is already gone.
    let releaseAi;
    fetchHandler = () => new Promise(res => { releaseAi = () => res(answer()); });
    const again = run();
    for (let i = 0; i < 50 && !releaseAi; i++) await new Promise(res => setTimeout(res, 10));
    assert.equal(M.getPrewarmProgress(r.id), null, 'starting a re-detect clears the old progress / note');
    releaseAi();
    assert.equal((await again).status, 'applied');
    await M.prewarmIdle();
  } finally {
    M.setPrewarmDeps(null);
    localStorage.removeItem('linguaclip_practice_config');
  }
});

// 15. 不要的词（docs/picture.md「不要的词」）: detect sends recent ignored words in the prompt and drops them locally before writing
await test('runDetectJob filters ignored words, sends them in the prompt, and notices when all are ignored', async () => {
  M.setLang('zh');
  M.addIgnoredWords('es', ['autobús', 'árbol']);
  const rec = await M.createPictureRecord({
    displayName: 'Calle', lang: 'es', image: '9999aaaabbbbccccddddeeeeffff0000.jpg', w: 800, h: 600, source: 'photo',
  });
  const endpoint = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' };
  let sentPrompt = '';
  let reply = [];
  fetchHandler = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentPrompt = body.messages[0].content.find(p => p.type === 'text').text;
    return jsonResp({ model: 'gpt-4o', choices: [{ message: { content: JSON.stringify({ items: reply }) } }] });
  };
  const run = () => M.runDetectJob(rec.id, { endpoint, boxFormat: 'yxyx-1000', readImageB64: async () => M.TEST_TINY_JPEG_B64 });

  reply = [
    { word: 'autobuses', meaning: '公交车', box: [10, 10, 200, 200] },
    { word: 'el árbol', meaning: '树', box: [300, 300, 500, 500] },
    { word: 'perro', meaning: '狗', box: [600, 600, 800, 800], alts: ['autobús'] },
  ];
  const r1 = await run();
  assert.equal(r1.status, 'applied');
  assert.match(sentPrompt, /autobús/);
  assert.match(sentPrompt, /árbol/);
  const after = await M.getVideoRecord(rec.id);
  assert.deepEqual(after.picture.items.map(it => it.word), ['perro'], 'ignored words never written; alts not used for matching');
  assert.equal(M.getDetectNotice(rec.id), null);

  reply = [{ word: 'Autobús', meaning: '公交车', box: [10, 10, 200, 200] }];
  const r2 = await run();
  assert.equal(r2.status, 'applied');
  const kept = await M.getVideoRecord(rec.id);
  assert.deepEqual(kept.picture.items.map(it => [it.word, !!it.gone]), [['perro', false]], 'all-ignored re-detect leaves existing items untouched');
  assert.equal(M.getDetectNotice(rec.id), '识出的 1 个词都在「不再出现」名单里');
  assert.equal(r2.ignored, 1);
  M.clearDetectNotice(rec.id);

  // A word ignored elsewhere but already carded in THIS picture stays (not marked gone) on re-detect.
  M.addIgnoredWords('es', ['perro']);
  const withCard = await M.createPictureRecord({
    displayName: 'Parque', lang: 'es', image: '8888aaaabbbbccccddddeeeeffff0000.jpg', w: 800, h: 600, source: 'photo',
    items: [{ slot: 0, word: 'perro', meaning: '狗', box: [600, 600, 800, 800] }],
  });
  await M.addPictureCard({ id: withCard.id, name: 'Parque', lang: 'es' }, { slot: 0, word: 'perro', meaning: '狗', box: [600, 600, 800, 800] });
  reply = [{ word: 'perro', meaning: '狗', box: [610, 610, 790, 790] }, { word: 'autobús', meaning: '公交车', box: [10, 10, 200, 200] }];
  const r3 = await M.runDetectJob(withCard.id, { endpoint, boxFormat: 'yxyx-1000', readImageB64: async () => M.TEST_TINY_JPEG_B64 });
  assert.equal(r3.status, 'applied');
  const parque = await M.getVideoRecord(withCard.id);
  assert.deepEqual(parque.picture.items.map(it => [it.word, it.slot, !!it.gone]), [['perro', 0, false]]);
});

// 16. Doubao autoBoxFormat + article prompts/schema/parsing/single-box fill
await test('autoBoxFormat selects xyxy-1000 for Doubao vision & seed models (excluding seedream)', async () => {
  for (const model of ['doubao-1-5-vision-pro-32k', 'doubao-vision-lite-32k', 'doubao-seed-1-6-250615', 'doubao-seed-2-0-lite']) {
    assert.equal(M.autoBoxFormat(model), 'xyxy-1000', `${model} should auto-select xyxy-1000`);
  }
  assert.equal(M.autoBoxFormat('doubao-seedream-3-0-t2i'), 'yxyx-1000', 'seedream image-gen model must NOT trigger xyxy-1000');
});

await test('buildDetectPrompt & parseDetectedItems handle articles for de/fr/es/no and omit them for en/ja', async () => {
  const dePrompt = M.buildDetectPrompt('de', 'zh', 'daily', 'yxyx-1000');
  const noPrompt = M.buildDetectPrompt('no', 'en', 'daily', 'yxyx-1000');
  const enPrompt = M.buildDetectPrompt('en', 'zh', 'daily', 'yxyx-1000');
  const jaPrompt = M.buildDetectPrompt('ja', 'zh', 'daily', 'yxyx-1000');
  assert.match(dePrompt, /"article"/);
  assert.match(noPrompt, /"article"/);
  assert.equal(enPrompt.includes('"article"'), false, 'en prompt must not ask for article');
  assert.equal(jaPrompt.includes('"article"'), false, 'ja prompt must not ask for article');
  assert.ok('article' in M.DETECT_RESPONSE_SCHEMA.properties.items.items.properties);

  const frParsed = M.parseDetectedItems(JSON.stringify({
    items: [
      { word: "l'armoire", article: "L’", meaning: '衣柜', pos: 'n.f.', box: [100, 100, 400, 400] },
      { word: 'chaise', article: 'invalid', meaning: '椅子', pos: 'n.f.', box: [500, 500, 700, 700] },
    ],
  }), 'yxyx-1000', 800, 600, 'fr');
  assert.equal(frParsed.items[0].article, "l'");
  assert.equal(frParsed.items[0].word, 'armoire', 'duplicate leading article stripped from word');
  assert.equal(frParsed.items[1].article, undefined, 'invalid article dropped');

  const enParsed = M.parseDetectedItems(JSON.stringify({
    items: [{ word: 'table', article: 'the', meaning: '桌子', box: [100, 100, 400, 400] }],
  }), 'yxyx-1000', 800, 600, 'en');
  assert.equal(enParsed.items[0].article, undefined, 'en drops article even if model emitted one');

  // runFillSingleBoxJob fills blank article for German while keeping existing article untouched
  const rec = await M.createPictureRecord({
    displayName: 'Zimmer', lang: 'de', image: '7777aaaabbbbccccddddeeeeffff0000.jpg', w: 800, h: 600, source: 'photo',
    items: [{ slot: 0, word: 'Tisch', meaning: '', box: [100, 100, 300, 300] }],
  });
  const endpoint = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o' };
  fetchHandler = async () => jsonResp({
    model: 'gpt-4o',
    choices: [{ message: { content: JSON.stringify({ word: 'Tisch', article: 'der', meaning: '桌子', pos: 'n.m.' }) } }],
  });
  const fillRes = await M.runFillSingleBoxJob(rec.id, 0, { uiLang: 'zh', endpoint, readImageB64: async () => M.TEST_TINY_JPEG_B64 });
  assert.equal(fillRes.ok, true);
  assert.equal((await M.getVideoRecord(rec.id)).picture.items[0].article, 'der');
});

console.log(`test-picture-vision: ${passed} passed`);
