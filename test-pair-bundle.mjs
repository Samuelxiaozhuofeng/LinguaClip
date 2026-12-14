/**
 * Desktop → phone pairing code with the AI / transcription settings (docs/sync.md §6):
 * encode / decode, whitelisting, old-phone compatibility, the phone's overwrite rules,
 * and that the long codes it makes still come back out of a real QR decoder (jsQR).
 * Run with: node test-pair-bundle.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jsQR from 'jsqr';

const store = {};
globalThis.localStorage = {
  getItem: k => store[k] ?? null,
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};

const out = join(tmpdir(), `pair-bundle-${process.pid}.mjs`);
await build({
  stdin: {
    contents: "export * from './utils/pairBundle.ts'; export { qrMatrix, QR_MAX_BYTES } from './utils/qr.ts'; export { decodePairCode, encodePairCode } from './utils/syncConfig.ts';",
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const m = await import(out);

const sync = { preset: 'jianguoyun', url: 'https://dav.jianguoyun.com/dav/', username: 'me@example.com', password: 'app-pass-123', rootDir: 'LinguaClip', syncClips: true, wifiOnlyClips: false, wifiOnlyAudio: true };
const longKey = 'sk-proj-' + 'A1b2C3d4'.repeat(20); // 168 chars, like a real OpenAI project key
const desktopAi = {
  provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: longKey, model: 'gpt-5-mini', temperature: 0.7,
  promptTemplate: 'Define the word "{word}" as it is used in this sentence: "{context}". Provide a brief definition and its part of speech.',
  tiers: { fast: 'gpt-5-mini', tutor: 'gpt-5', batch: 'gpt-5-nano' },
  featureModels: { lookup: 'gpt-5-nano', translate: '' },
  profiles: {
    claude: { baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant-' + 'x'.repeat(100), model: 'claude-sonnet-5-5', models: Array.from({ length: 60 }, (_, i) => `m-${i}`) },
    gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'g' }, // no key: still kept
  },
  autoBreakdown: true, breakdownSounds: false, dailyTokenCap: 200000, limits: { segment: 3 },
  junk: 'not sent', segmentModel: '',
};
const desktopTr = { mode: 'local', localModel: 'standard', gpu: true, gpuName: 'X', groqKey: 'gsk_' + 'g'.repeat(52), bailianKey: '', customUrl: '', customKey: 'orphan', customModel: 'whisper-1', splitLong: true };

// 0. Pairing carries only the three settings; anything else handed in (e.g. 「我的表达」rows, practice config) is dropped.
{
  const exprRow = { id: 'speaking_expr', v: 1, items: { e1: { id: 'e1', text: 'Hello' } } };
  const code = m.encodePairBundle({ sync, ai: desktopAi, tr: desktopTr, reviewMeta: [exprRow], practice: { myExpr: true }, speaking_expr: exprRow });
  const b = m.decodePairBundle(code);
  assert.deepEqual(Object.keys(b).sort(), ['ai', 'sync', 'tr'], 'the bundle has only sync / ai / tr');
  assert.equal(/speaking_expr|myExpr/.test(JSON.stringify(b)), false, 'no expression data travels by pairing');
}

// 1. Round trip with everything.
{
  const code = m.encodePairBundle({ sync, ai: desktopAi, tr: desktopTr });
  const b = m.decodePairBundle(code);
  assert.deepEqual(b.sync, sync);
  assert.equal(b.ai.apiKey, longKey);
  assert.deepEqual(b.ai.tiers, desktopAi.tiers);
  assert.deepEqual(b.ai.featureModels, { lookup: 'gpt-5-nano', translate: '' }, "an explicit '' (use default) survives");
  assert.equal(b.ai.promptTemplate, undefined, 'the default prompt is not sent');
  assert.equal(b.ai.junk, undefined);
  assert.equal(b.ai.profiles.claude.models, undefined, 'model lists are not sent');
  assert.equal(b.ai.profiles.claude.apiKey.startsWith('sk-ant-'), true);
  assert.deepEqual(b.ai.profiles.gemini, { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'g' }, 'a parked provider keeps its address / model even without a key');
  assert.equal(b.ai.dailyTokenCap, 200000);
  assert.equal(b.ai.autoBreakdown, true);
  assert.equal(b.ai.breakdownSounds, false);
  assert.deepEqual(b.tr, { groqKey: desktopTr.groqKey, mode: 'local' }, 'only filled keys; a custom key without its address is not sent');
  // Old phones read the same code: the WebDAV part still decodes, the extras are ignored.
  assert.deepEqual(m.decodePairCode(code), sync);
  // Fits a QR code and a real decoder reads it back exactly.
  const bytes = new TextEncoder().encode(code).length;
  assert.ok(bytes <= m.QR_MAX_BYTES, `code is ${bytes} bytes`);
}

// 2. AI only (no sync configured on the desktop).
{
  const code = m.encodePairBundle({ ai: desktopAi });
  const b = m.decodePairBundle(code);
  assert.equal(b.sync, null);
  assert.equal(b.tr, null);
  assert.equal(b.ai.model, 'gpt-5-mini');
  assert.equal(m.decodePairCode(code), null, 'old phones reject an AI-only code (shown as "wrong format")');
}

// 2b. A key the desktop itself rejects (inner space / non-ASCII) is not sent; drive + transcription still are.
{
  const code = m.encodePairBundle({ sync, ai: { ...desktopAi, apiKey: 'sk-abc def' }, tr: desktopTr });
  const b = m.decodePairBundle(code);
  assert.equal(b.ai, null);
  assert.deepEqual(b.sync, sync);
  assert.equal(b.tr.groqKey, desktopTr.groqKey);
  assert.throws(() => m.encodePairBundle({ ai: { ...desktopAi, apiKey: 'sk-键' } }), /empty/);
  // Surrounding spaces are trimmed (the phone would otherwise refuse the key), not rejected.
  assert.equal(m.decodePairBundle(m.encodePairBundle({ ai: { ...desktopAi, apiKey: ` ${longKey} ` } })).ai.apiKey, longKey);
}

// 3. Plain old codes still read; nothing to send throws; garbage is rejected.
{
  const old = m.encodePairCode(sync);
  assert.deepEqual(m.decodePairBundle(old), { sync, ai: null, tr: null });
  assert.throws(() => m.encodePairBundle({ ai: { model: 'x', temperature: 1 } }), /empty/);
  assert.equal(m.decodePairBundle('hello'), null);
  assert.equal(m.decodePairBundle('linguaclip-sync://v1/!!!'), null);
  // A broken AI part is dropped, the WebDAV part still applies.
  const raw = JSON.parse(Buffer.from(m.encodePairBundle({ sync, ai: desktopAi }).slice('linguaclip-sync://v1/'.length), 'base64url').toString());
  raw.k = { apiKey: 42, baseUrl: ['x'] };
  const broken = 'linguaclip-sync://v1/' + Buffer.from(JSON.stringify(raw)).toString('base64url');
  assert.deepEqual(m.decodePairBundle(broken), { sync, ai: null, tr: null });
}

// 4. Phone applies: AI replaces the whole config; transcription overwrites only filled keys.
{
  store.linguaclip_ai_config = JSON.stringify({ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIzaOLD', model: 'gemini-old', featureModels: { cloze: 'gemini-old' }, tiers: { fast: 'gemini-old' } });
  store.linguaclip_ai_models = JSON.stringify(['gemini-old', 'gemini-older']);
  store.linguaclip_transcribe_config = JSON.stringify({ mode: 'bailian', bailianKey: 'sk-bailian-phone', groqKey: 'gsk_phone_old', customUrl: 'https://asr.phone/v1', customKey: 'ck-phone' });
  const b = m.decodePairBundle(m.encodePairBundle({ sync, ai: desktopAi, tr: desktopTr }));
  m.applyPairSecrets(b);
  const ai = JSON.parse(store.linguaclip_ai_config);
  assert.equal(ai.provider, 'openai');
  assert.equal(ai.apiKey, longKey);
  assert.deepEqual(ai.featureModels, { lookup: 'gpt-5-nano', translate: '' }, "the phone's old per-feature picks are gone");
  assert.deepEqual(ai.tiers, desktopAi.tiers);
  assert.equal(ai.temperature, 0.7);
  assert.deepEqual(JSON.parse(store.linguaclip_ai_models), [], 'a new address clears the cached model list');
  const tr = JSON.parse(store.linguaclip_transcribe_config);
  assert.equal(tr.groqKey, desktopTr.groqKey, 'filled desktop key overwrites');
  assert.equal(tr.bailianKey, 'sk-bailian-phone', "an empty desktop key leaves the phone's alone");
  assert.equal(tr.customKey, 'ck-phone');
  assert.equal(tr.mode, 'cloud', 'desktop on local whisper → the cloud service it has a key for');

  // Same address: the model list stays. Desktop already on Bailian: phone follows.
  store.linguaclip_ai_models = JSON.stringify(['gpt-5-mini']);
  m.applyPairSecrets({ ai: m.cleanAiForPair({ ...desktopAi, model: 'gpt-5' }), tr: m.cleanTranscribeForPair({ mode: 'bailian', bailianKey: 'sk-desk-b', groqKey: 'gsk_d' }) });
  assert.deepEqual(JSON.parse(store.linguaclip_ai_models), ['gpt-5-mini']);
  assert.equal(JSON.parse(store.linguaclip_transcribe_config).mode, 'bailian');
  assert.equal(JSON.parse(store.linguaclip_transcribe_config).bailianKey, 'sk-desk-b');
}

// 5. Summaries.
{
  assert.equal(m.describeAi(desktopAi), `OpenAI · gpt-5-mini · Key ••••${longKey.slice(-4)}`);
  assert.equal(m.describeAi({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-1234', model: 'deepseek-chat' }), 'api.deepseek.com/v1 · deepseek-chat · Key ••••1234');
  assert.equal(m.describeTranscribe({ groqKey: 'g', bailianKey: 'b' }, { groq: 'Groq', bailian: '百炼', custom: '自定义' }), 'Groq · 百炼');
}

// 6. QR: every version from 1 to 40 decodes back to the exact text (jsQR, a real decoder).
function decodeMatrix(mat, scale = 4) {
  const n = mat.length, quiet = 4, size = (n + quiet * 2) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!mat[r][c]) continue;
    for (let y = 0; y < scale; y++) for (let x = 0; x < scale; x++) {
      const i = (((r + quiet) * scale + y) * size + (c + quiet) * scale + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 0;
    }
  }
  return jsQR(data, size, size, { inversionAttempts: 'dontInvert' })?.data ?? null;
}
const CAP_L = [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586, 644, 718, 792, 858, 929, 1003, 1091, 1171, 1273, 1367, 1465, 1528, 1628, 1732, 1840, 1952, 2068, 2188, 2303, 2431, 2563, 2699, 2809, 2953];
for (let v = 1; v <= 40; v++) {
  const text = 'linguaclip-sync://v1/Ab9_-'.repeat(120).slice(0, CAP_L[v - 1]);
  const mat = m.qrMatrix(text);
  assert.equal(mat.length, 17 + (v === 23 ? 24 : v) * 4, `version ${v} chosen for ${CAP_L[v - 1]} bytes (23 → 24: jsQR misreads 23)`);
  assert.equal(decodeMatrix(mat), text, `version ${v} decodes`);
}
assert.throws(() => m.qrMatrix('x'.repeat(2954)), /too long/);
{
  const code = m.encodePairBundle({ sync, ai: desktopAi, tr: desktopTr });
  assert.equal(decodeMatrix(m.qrMatrix(code)), code, 'the real pairing code decodes from its QR');
}

console.log('pair bundle: all passed');
