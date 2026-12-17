/**
 * Checks AI provider presets, per-feature models and provider switching in
 * utils/aiConfig.ts (docs/ai-providers.md), plus that a real AI job sends the
 * feature's model with the provider's headers.
 * Run with: node test-ai-providers.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = {};
globalThis.localStorage = {
  getItem: k => store[k] ?? null,
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};
const setCfg = c => { store.linguaclip_ai_config = JSON.stringify(c); };

const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, init });
  if (String(url).endsWith('/models')) {
    return new Response(JSON.stringify({ data: [
      { id: 'models/gemini-2.5-flash' }, { id: 'models/text-embedding-004' }, { id: 'models/gemini-2.5-pro' },
    ] }), { status: 200 });
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: '{"word":"x","definition":"d","partOfSpeech":"n"}' } }] }), { status: 200 });
};

const out = join(tmpdir(), `ai-providers-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/aiConfig.ts'; export { getWordDefinition } from './utils/ai.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true,
  format: 'esm',
  outfile: out,
  plugins: [{
    name: 'stub-tauri-http',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const fetch = (...a) => globalThis.fetch(...a);' }));
    },
  }],
});
const A = await import(out);

// modelFor: own pick → (batch jobs) desktop line-splitting model → main model.
setCfg({ model: 'main', segmentModel: 'seg', featureModels: { translate: 'cheap' } });
assert.equal(A.modelFor('translate'), 'cheap');
assert.equal(A.modelFor('breakdown'), 'seg', 'batch jobs keep the old segmentModel fallback');
assert.equal(A.modelFor('lookup'), 'main', 'look-up never used segmentModel');
setCfg({ model: 'main', segmentModel: 'seg', featureModels: { translate: '' } });
assert.equal(A.modelFor('translate'), 'main', 'phone "use default" means the main model, not segmentModel');
assert.equal(A.modelFor('cloze'), 'seg', 'never-set jobs keep the old fallback');
setCfg({ model: 'main' });
assert.equal(A.modelFor('cloze'), 'main');
assert.equal(A.aiRouter('cloze'), null, 'no key / url → AI off');

// providerOf: a preset is recognised by its address; anything else is custom.
assert.equal(A.providerOf({ baseUrl: 'https://api.anthropic.com/v1/' }), 'claude');
assert.equal(A.providerOf({ baseUrl: 'https://api.deepseek.com/v1' }), 'custom');
assert.equal(A.providerOf({ baseUrl: '' }), 'custom');
assert.equal(A.providerOf({ baseUrl: '', provider: 'gemini' }), 'gemini');
assert.equal(A.providerOf({ baseUrl: 'https://api.openai.com/v1', provider: 'custom' }), 'custom', 'explicit custom wins over an official address');
assert.equal(A.providerOf({ baseUrl: 'https://proxy.example/v1', provider: 'openai' }), 'custom', 'preset whose address was edited elsewhere');

// Temperature: never for Claude, nor OpenAI reasoning models.
assert.equal(A.sendsTemperature('https://api.openai.com/v1', 'gpt-4o'), true);
assert.equal(A.sendsTemperature('https://api.openai.com/v1', 'gpt-5-mini'), false);
assert.equal(A.sendsTemperature('https://openrouter.ai/api/v1', 'openai/o3-mini'), false);
assert.equal(A.sendsTemperature('https://api.anthropic.com/v1', 'claude-x'), false);

// Headers: Anthropic gets its version + browser-CORS opt-in; others only Bearer.
const h = A.aiHeaders('https://api.anthropic.com/v1', 'k');
assert.equal(h.Authorization, 'Bearer k');
assert.equal(h['anthropic-version'], '2023-06-01');
assert.equal(h['anthropic-dangerous-direct-browser-access'], 'true');
assert.deepEqual(Object.keys(A.aiHeaders('https://api.openai.com/v1', 'k', false)), ['Authorization']);

// Model list: Gemini's "models/" prefix dropped, embeddings filtered out.
assert.deepEqual(A.tidyModelIds(['models/gemini-2.5-pro', 'text-embedding-3-small', 'gpt-4o', 'whisper-1']), ['gemini-2.5-pro', 'gpt-4o']);
assert.deepEqual(A.tidyModelIds(['text-embedding-3-small']), ['text-embedding-3-small'], 'all filtered → keep the raw list');
const listed = await A.listModels(A.AI_PRESETS.gemini.baseUrl, 'g');
assert.deepEqual(listed, ['gemini-2.5-flash', 'gemini-2.5-pro']);
assert.deepEqual(A.getCachedModels(), listed);
A.setCachedModels(['keep']);
await A.listModels(A.AI_PRESETS.gemini.baseUrl, 'g', false);
assert.deepEqual(A.getCachedModels(), ['keep'], 'remember=false leaves the cache alone');

// Switching provider parks the old one's key / models / picks and brings them back.
const start = { model: 'gpt-4o', temperature: 0.7, apiKey: 'sk-o', baseUrl: A.AI_PRESETS.openai.baseUrl, featureModels: { translate: 'gpt-4o-mini' }, autoCloze: true };
const toClaude = A.switchProvider(start, 'claude', ['gpt-4o', 'gpt-4o-mini']);
assert.equal(toClaude.config.baseUrl, 'https://api.anthropic.com/v1');
assert.equal(toClaude.config.apiKey, '');
assert.equal(toClaude.config.model, '');
assert.deepEqual(toClaude.config.featureModels, {});
assert.deepEqual(toClaude.models, []);
assert.equal(toClaude.config.autoCloze, true, 'non-provider settings untouched');
const withKey = { ...toClaude.config, apiKey: 'sk-ant', model: 'claude-x' };
const back = A.switchProvider(withKey, 'openai', ['claude-x']);
assert.equal(back.config.apiKey, 'sk-o');
assert.equal(back.config.model, 'gpt-4o');
assert.deepEqual(back.config.featureModels, { translate: 'gpt-4o-mini' });
assert.deepEqual(back.models, ['gpt-4o', 'gpt-4o-mini']);
assert.equal(back.config.profiles.claude.apiKey, 'sk-ant');
const toCustom = A.switchProvider(back.config, 'custom', []);
assert.equal(toCustom.config.baseUrl, '');
assert.equal(A.providerOf(toCustom.config), 'custom');

// A real look-up call: the look-up model, Claude headers, no temperature, a max_tokens.
calls.length = 0;
setCfg({ provider: 'claude', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant', model: 'claude-main', temperature: 0.7, featureModels: { lookup: 'claude-small' } });
await A.getWordDefinition('x', 'a x b');
const sent = JSON.parse(calls[0].init.body);
assert.equal(calls[0].url, 'https://api.anthropic.com/v1/chat/completions');
assert.equal(sent.model, 'claude-small');
assert.equal('temperature' in sent, false, 'Claude: temperature never sent');
assert.equal(sent.max_tokens, 8192);
assert.equal(calls[0].init.headers['anthropic-version'], '2023-06-01');

// Same call against OpenAI keeps temperature and has no Claude-only fields.
calls.length = 0;
setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o', temperature: 0.3 });
await A.getWordDefinition('x', 'a x b');
const sent2 = JSON.parse(calls[0].init.body);
assert.equal(sent2.temperature, 0.3);
assert.equal('max_tokens' in sent2, false);

// Three-tier routing: AI_FEATURES stays 6 items; AiTierFeature routes via fast tier.
assert.deepEqual(A.AI_FEATURES, ['lookup', 'breakdown', 'translate', 'segment', 'cloze', 'keywords']);
assert.equal(A.tierOf('breakdown'), 'tutor');
for (const f of ['segment', 'cloze', 'keywords', 'translate']) assert.equal(A.tierOf(f), 'batch');
for (const f of ['lookup', 'tutor', 'rewrite', 'story', 'guide', 'speak']) assert.equal(A.tierOf(f), 'fast');

// Resolution chain: featureModels > tiers[tierOf(f)] > legacy segmentModel > model.
setCfg({
  model: 'main-m',
  segmentModel: 'legacy-seg',
  tiers: { fast: 'fast-m', tutor: 'tutor-m', batch: 'batch-m' },
  featureModels: { translate: 'own-trans', cloze: '' },
});
assert.equal(A.modelFor('translate'), 'own-trans', 'featureModels wins over tiers');
assert.equal(A.modelFor('cloze'), 'batch-m', 'empty featureModels falls back to tier before model');
assert.equal(A.modelFor('segment'), 'batch-m', 'batch tier wins over legacy segmentModel');
assert.equal(A.modelFor('breakdown'), 'tutor-m', 'breakdown uses tutor tier');
assert.equal(A.modelFor('lookup'), 'fast-m', 'lookup uses fast tier');
for (const f of ['tutor', 'rewrite', 'story', 'guide', 'speak']) {
  assert.equal(A.modelFor(f), 'fast-m', `AiTierFeature ${f} uses fast tier`);
}

// When tiers entry is unset/blank: untouched non-lookup falls back to legacy segmentModel, then model.
setCfg({
  model: 'main-m',
  segmentModel: 'legacy-seg',
  tiers: { fast: '  ', tutor: '' },
  featureModels: { translate: '' },
});
assert.equal(A.modelFor('breakdown'), 'legacy-seg', 'blank tutor tier falls back to segmentModel');
assert.equal(A.modelFor('translate'), 'main-m', 'explicit empty featureModels skips segmentModel when batch tier unset');
assert.equal(A.modelFor('lookup'), 'main-m', 'lookup never uses segmentModel');
assert.equal(A.modelFor('story'), 'legacy-seg', 'AiTierFeature falls back to segmentModel when fast tier unset');
setCfg({ model: 'main-m', tiers: {} });
for (const f of ['tutor', 'rewrite', 'story', 'guide', 'speak']) {
  assert.equal(A.modelFor(f), 'main-m', `AiTierFeature ${f} falls back to main model`);
}
setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'main-m', tiers: { fast: 'fast-m' } });
assert.equal(A.aiRouter('tutor')?.model, 'fast-m', 'aiRouter resolves AiTierFeature via tiers');

// switchProvider parks, clears, and restores tiers without cross-provider leakage.
const tieredStart = {
  model: 'gpt-4o',
  temperature: 0.7,
  apiKey: 'sk-o',
  baseUrl: A.AI_PRESETS.openai.baseUrl,
  tiers: { fast: 'gpt-4o-mini', tutor: 'o3-mini', batch: 'gpt-4.1-mini' },
  featureModels: { lookup: 'gpt-4o-mini' },
};
const swClaude = A.switchProvider(tieredStart, 'claude', ['gpt-4o']);
assert.deepEqual(swClaude.config.tiers, {}, 'switching to new provider clears tiers (no leakage)');
assert.deepEqual(swClaude.config.profiles.openai.tiers, { fast: 'gpt-4o-mini', tutor: 'o3-mini', batch: 'gpt-4.1-mini' });
const claudeEdited = {
  ...swClaude.config,
  apiKey: 'sk-ant',
  model: 'claude-sonnet',
  tiers: { fast: 'claude-haiku', tutor: 'claude-opus' },
};
const swBackOpenai = A.switchProvider(claudeEdited, 'openai', ['claude-sonnet', 'claude-haiku']);
assert.deepEqual(swBackOpenai.config.tiers, { fast: 'gpt-4o-mini', tutor: 'o3-mini', batch: 'gpt-4.1-mini' }, 'switching back restores original tiers');
assert.deepEqual(swBackOpenai.config.profiles.claude.tiers, { fast: 'claude-haiku', tutor: 'claude-opus' });
// Mutating active tiers must not mutate parked profile tiers.
swBackOpenai.config.tiers.fast = 'mutated';
assert.equal(swBackOpenai.config.profiles.openai.tiers.fast, 'gpt-4o-mini', 'tiers restored as shallow copy');
const swGemini = A.switchProvider(swBackOpenai.config, 'gemini', []);
assert.deepEqual(swGemini.config.tiers, {}, 'unconfigured provider starts with empty tiers');
const swBackClaude = A.switchProvider(swGemini.config, 'claude', []);
assert.deepEqual(swBackClaude.config.tiers, { fast: 'claude-haiku', tutor: 'claude-opus' }, 'claude tiers preserved across multi-hop switches');

// Real-component regression tests: SettingsAI / AiAfterImport (legacy segmentModel ghost) & mobile AiSection (tiers.fast sync).
{
  const uiOut = join(tmpdir(), `ai-settings-ui-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `
        export { default as SettingsAI } from './components/SettingsAI.tsx';
        export { AiSection } from './mobile/settings/AiSection.tsx';
        export { getAIConfig, modelFor } from './utils/aiConfig.ts';
        export { t } from './utils/i18n.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    outfile: uiOut,
    plugins: [{
      name: 'ui-harness',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-shim' }));
        b.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({
          contents: `
            const Fragment = Symbol('Fragment');
            const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
            const useState = (init) => [typeof init === 'function' ? init() : init, () => {}];
            const useRef = (v) => ({ current: v });
            const useEffect = () => {};
            const useMemo = (fn) => fn();
            const useCallback = (fn) => fn;
            const useSyncExternalStore = (_sub, snap) => snap();
            export { Fragment, createElement, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
            export default { Fragment, createElement, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
          `,
        }));
        b.onResolve({ filter: /^react\/jsx-(dev-)?runtime$/ }, () => ({ path: 'jsx', namespace: 'jsx-shim' }));
        b.onLoad({ filter: /.*/, namespace: 'jsx-shim' }, () => ({
          contents: `
            export const Fragment = Symbol('Fragment');
            export const jsx = (type, props) => ({ type, props: props || {} });
            export const jsxs = jsx;
            export const jsxDEV = jsx;
          `,
        }));
        b.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide', namespace: 'lucide-shim' }));
        b.onLoad({ filter: /.*/, namespace: 'lucide-shim' }, () => ({
          contents: `export const ExternalLink = () => null; export const ChevronDown = () => null; export const ChevronRight = () => null; export const CheckCircle2 = () => null; export const Check = () => null; export const Copy = () => null; export const Loader2 = () => null;`,
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
          contents: `const no = () => Promise.resolve(null);
            export const fetch = (...a) => globalThis.fetch(...a), open = no, save = no, readTextFile = no,
              exists = no, readFile = no, listen = no, homeDir = no, join = no, getCurrentWebview = no,
              getCurrentWindow = no, openUrl = no, revealItemInDir = no, check = no, relaunch = no, getVersion = no,
              invoke = no, convertFileSrc = p => p;
            export class Channel { constructor(cb) { this.onmessage = cb; } }`,
        }));
      },
    }],
  });
  const UI = await import(uiOut);

  const renderTree = (node) => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(renderTree);
    if (typeof node.type === 'function') return renderTree(node.type(node.props));
    const ch = node.props?.children;
    return { ...node, props: { ...node.props, children: ch === undefined ? undefined : renderTree(ch) } };
  };
  const findAll = (node, pred, out = []) => {
    if (node == null || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, out)); return out; }
    if (pred(node)) out.push(node);
    findAll(node.props?.children, pred, out);
    return out;
  };
  // Model pickers only (the thinking-level dropdowns sit between the tiers and the segment model).
  const isModelSelect = n => n.type === 'select' && !String(n.props['aria-label'] ?? '').includes(UI.t('settingsAI.thinking'));
  const applyPatch = (patch) => {
    const next = { ...UI.getAIConfig(), ...patch };
    setCfg(next);
    return next;
  };

  // (a) SettingsAI (advanced fold): changing line-splitting model migrates legacy segmentModel into empty tiers.tutor & tiers.batch.
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o', segmentModel: 'gpt-4o-mini' });
  const segTree = renderTree(UI.SettingsAI({
    config: UI.getAIConfig(), onPatch: applyPatch, onReplace: setCfg,
    cachedModels: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1-mini'], advancedOpen: true,
  }));
  // Order in SettingsAI when advanced fold is open: [0]=tiers.fast, [1]=tiers.tutor, [2]=tiers.batch, [3]=segmentModel
  const segSelect = findAll(segTree, isModelSelect)[3];
  assert.equal(segSelect.props.value, 'gpt-4o-mini', 'SettingsAI segmentModel picker surfaces legacy segmentModel');
  segSelect.props.onChange({ target: { value: 'gpt-4.1-mini' } });
  assert.equal(UI.getAIConfig().segmentModel, '', 'changing line-splitting model clears legacy segmentModel');
  assert.equal(UI.modelFor('segment'), 'gpt-4.1-mini', 'segment uses newly selected model');
  assert.equal(UI.modelFor('breakdown'), 'gpt-4o-mini', 'breakdown keeps legacy segmentModel via migrated tiers.tutor');
  assert.equal(UI.modelFor('translate'), 'gpt-4o-mini', 'translate keeps legacy segmentModel via migrated tiers.batch');
  assert.equal(UI.modelFor('cloze'), 'gpt-4o-mini', 'cloze keeps legacy segmentModel via migrated tiers.batch');
  assert.equal(UI.modelFor('keywords'), 'gpt-4o-mini', 'keywords keeps legacy segmentModel via migrated tiers.batch');

  // (b) SettingsAI: changing tiers.batch migrates legacy segmentModel into empty tiers.tutor (breakdown stays intact).
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o', segmentModel: 'gpt-4o-mini' });
  const aiTree = renderTree(UI.SettingsAI({
    config: UI.getAIConfig(), onPatch: applyPatch, onReplace: setCfg,
    cachedModels: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1-mini', 'o3-mini'], advancedOpen: true,
  }));
  const selects = findAll(aiTree, isModelSelect);
  // Order in SettingsAI (with advanced fold open): [0]=tiers.fast, [1]=tiers.tutor, [2]=tiers.batch
  assert.equal(selects[0].props.value, 'gpt-4o');
  assert.equal(selects[2].props.value, 'gpt-4o-mini', 'tiers.batch picker surfaces legacy segmentModel to match modelFor');
  selects[2].props.onChange({ target: { value: 'gpt-4.1-mini' } });
  assert.equal(UI.getAIConfig().segmentModel, '', 'setting tiers.batch removes legacy segmentModel');
  assert.equal(UI.modelFor('segment'), 'gpt-4.1-mini');
  assert.equal(UI.modelFor('cloze'), 'gpt-4.1-mini');
  assert.equal(UI.modelFor('breakdown'), 'gpt-4o-mini', 'changing tiers.batch preserves breakdown via migrated tiers.tutor');

  // Setting tiers.tutor when legacy segmentModel exists migrates batch & clears legacy segmentModel (so later clearing tutor never resurrects it).
  setCfg({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o', segmentModel: 'gpt-4o-mini' });
  const aiTree2 = renderTree(UI.SettingsAI({
    config: UI.getAIConfig(), onPatch: applyPatch, onReplace: setCfg,
    cachedModels: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'], advancedOpen: true,
  }));
  const selects2 = findAll(aiTree2, isModelSelect);
  selects2[1].props.onChange({ target: { value: 'o3-mini' } });
  assert.equal(UI.getAIConfig().segmentModel, '', 'setting tiers.tutor clears legacy segmentModel');
  assert.equal(UI.modelFor('breakdown'), 'o3-mini');
  assert.equal(UI.modelFor('translate'), 'gpt-4o-mini', 'setting tiers.tutor preserves batch jobs via migrated tiers.batch');
  const aiTree3 = renderTree(UI.SettingsAI({
    config: UI.getAIConfig(), onPatch: applyPatch, onReplace: setCfg,
    cachedModels: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'], advancedOpen: true,
  }));
  findAll(aiTree3, isModelSelect)[1].props.onChange({ target: { value: '' } });
  assert.equal(UI.modelFor('breakdown'), 'gpt-4o', 'clearing tiers.tutor falls back to main model, never legacy segmentModel');

  // (b2) Thinking levels: three dropdowns (everyday / tutor / batch), unset shows low, a pick patches only that tier.
  const thinkSel = findAll(aiTree3, n => n.type === 'select' && !isModelSelect(n));
  assert.equal(thinkSel.length, 3);
  assert.deepEqual(thinkSel.map(n => n.props.value), ['low', 'low', 'low']);
  thinkSel[1].props.onChange({ target: { value: 'default' } });
  assert.deepEqual(UI.getAIConfig().thinking, { tutor: 'default' });
  assert.equal(UI.modelFor('breakdown'), 'gpt-4o', 'picking a thinking level leaves models alone');

  // (c) Mobile AiSection: editing Default Model syncs tiers.fast when present (restored desktop backup).
  setCfg({
    provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o',
    model: 'gpt-4o-mini', tiers: { fast: 'gpt-4o-mini', tutor: 'o3-mini', batch: 'gpt-4.1-mini' },
  });
  const mobTree = renderTree(UI.AiSection({}));
  const mobDefault = findAll(mobTree, n => n.type === 'select' && n.props['aria-label'] === UI.t('m.aiDefaultModel'))[0];
  assert.ok(mobDefault, 'mobile default model select found');
  mobDefault.props.onChange({ target: { value: 'gpt-4.1' } });
  assert.equal(UI.getAIConfig().model, 'gpt-4.1');
  assert.equal(UI.getAIConfig().tiers?.fast, 'gpt-4.1', 'mobile default model edit syncs tiers.fast');
  assert.equal(UI.getAIConfig().tiers?.tutor, 'o3-mini', 'other desktop tiers preserved');
  assert.equal(UI.modelFor('lookup'), 'gpt-4.1', 'modelFor("lookup") updates instead of being shadowed by old tiers.fast');

  // Mobile-only config without tiers does not invent tiers when editing Default Model.
  setCfg({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-o', model: 'gpt-4o-mini' });
  const mobTree2 = renderTree(UI.AiSection({}));
  const mobDefault2 = findAll(mobTree2, n => n.type === 'select' && n.props['aria-label'] === UI.t('m.aiDefaultModel'))[0];
  mobDefault2.props.onChange({ target: { value: 'gpt-4.1' } });
  assert.equal(UI.getAIConfig().tiers, undefined);
  assert.equal(UI.modelFor('lookup'), 'gpt-4.1');
}

// Retiring the legacy segmentModel (settings writes a tier) never moves any feature's effective model.
{
  const before = { model: 'main', segmentModel: 'legacy', featureModels: { translate: '', cloze: 'cheap' } };
  const feats = ['lookup', 'breakdown', 'translate', 'segment', 'cloze', 'keywords', 'tutor', 'speak'];
  const routes = cfg => feats.map(f => A.modelFor(f, cfg));
  const m = A.migrateLegacySegmentModel(before);
  const after = { ...before, ...m, segmentModel: '' };
  assert.deepEqual(routes(after).slice(0, 6), routes(before).slice(0, 6), 'base features keep their model after migration');
  assert.equal(A.modelFor('translate', after), 'main', 'explicit "use default" translate stays on the main model');
  assert.equal(A.modelFor('keywords', after), 'legacy', 'untouched batch features keep the legacy model via the batch tier');
  assert.deepEqual(A.migrateLegacySegmentModel({ model: 'main', featureModels: { translate: '' } }).featureModels, { translate: '' }, 'no legacy model: nothing changes');
}

console.log('test-ai-providers: all passed');
