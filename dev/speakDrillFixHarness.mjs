// test-speak-drill-fix*.mjs 共用的测试底座：假 IndexedDB / 浏览器全局、React 与依赖替身、打包真实模块。不是自检脚本本身，不进 npm run check。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
let env = { dbs: new Map(), ls: new Map() };
export const resetEnv = () => { env = { dbs: new Map(), ls: new Map() }; };
export const getEnv = () => env;
const getStoreMap = (dbName, storeName) => {
  let dbMap = env.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); env.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
};

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!env.dbs.get(this.name)?.has(s) };
  }
  close() {}
  createObjectStore(storeName) { getStoreMap(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snap = env;
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() { this._finished = true; queueMicrotask(() => this.onabort?.()); },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); } catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req });
            this._finished = true; this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const map = () => {
          let dbMap = snap.dbs.get(this.name);
          if (!dbMap) { dbMap = new Map(); snap.dbs.set(this.name, dbMap); }
          let st = dbMap.get(storeName);
          if (!st) { st = new Map(); dbMap.set(storeName, st); }
          return st;
        };
        return {
          get: key => tx._schedule(() => clone(map().get(key))),
          getAll: () => tx._schedule(() => Array.from(map().values(), x => clone(x))),
          put: val => tx._schedule(() => { map().set(val.id, clone(val)); return val.id; }),
          delete: key => tx._schedule(() => { map().delete(key); }),
          clear: () => tx._schedule(() => { map().clear(); }),
        };
      },
    };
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
  getItem: k => (env.ls.has(k) ? env.ls.get(k) : null),
  setItem: (k, v) => { env.ls.set(k, String(v)); },
  removeItem: k => { env.ls.delete(k); },
  clear: () => { env.ls.clear(); },
  key: i => Array.from(env.ls.keys())[i] ?? null,
  get length() { return env.ls.size; },
};
globalThis.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  setTimeout,
  clearTimeout,
};
globalThis.document = {
  addEventListener: () => {},
  removeEventListener: () => {},
  body: {},
};

export const createdAudios = [];
class FakeAudio {
  constructor(url) {
    this.src = url;
    this.currentTime = 0;
    this.onended = null;
    this.onerror = null;
    this.playCount = 0;
    this.paused = true;
    createdAudios.push(this);
  }
  play() {
    this.playCount += 1;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}
globalThis.Audio = FakeAudio;
let blobSeq = 0;
globalThis.URL = {
  createObjectURL: () => `blob:mock-${++blobSeq}`,
  revokeObjectURL: () => {},
};

globalThis.__FIX_MOCKS__ = {
  startRecording: async () => { throw new Error('unmocked startRecording'); },
  speakDrill: {
    searchScene: async () => ({ mode: 'kw', items: [] }),
    generateScene: async () => [],
    clearSceneGroup: async () => {},
    recordSpoken: () => {},
  },
  requestSpeakFeedback: async () => { throw new Error('unmocked requestSpeakFeedback'); },
  generateStoryMaterial: async () => { throw new Error('unmocked generateStoryMaterial'); },
  readPhrases: async () => null,
  readKeywords: async () => null,
  saveSpeakCardSpy: null,
};

const out = join(tmpdir(), `speak-drill-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { useDrillRecorder } from './hooks/useDrillRecorder.ts';
      export { useSpeakDrillScene } from './hooks/useSpeakDrillScene.ts';
      export { default as SpeakDrillCard } from './components/SpeakDrillCard.tsx';
      export { default as SpeakOutputModal } from './components/SpeakOutputModal.tsx';
      export { SpeakOutputSheet } from './mobile/SpeakOutputSheet.tsx';
      export { default as StoryStudioModal } from './components/StoryStudioModal.tsx';
      export { saveSpeakCard } from './utils/speakOutput.ts';
      export { formatCommentNote } from './utils/speakDrill/schedule.ts';
      export { hasRealSourceWordCard, saveWordGuarded } from './utils/storyStudio.ts';
      export { saveWordCard } from './mobile/useWordLookup.ts';
      export { cardHasAudio } from './utils/mediaKind.ts';
      export * as Review from './utils/review.ts';
      export { setLang, getLang, t } from './utils/i18n.ts';
      export * as ReactHooks from 'react';
    `,
    resolveDir: process.cwd(),
    loader: 'tsx',
  },
  bundle: true,
  format: 'esm',
  jsx: 'automatic',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'fix-harness',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({
        contents: `
          const Fragment = Symbol('Fragment');
          let states = [];
          let refs = [];
          let effects = [];
          let cleanups = [];
          let sIdx = 0;
          let rIdx = 0;
          let eIdx = 0;
          let cIdx = 0;
          let cbs = [];
          export function resetHooks() {
            for (const fn of cleanups) { if (typeof fn === 'function') fn(); }
            states = []; refs = []; effects = []; cleanups = []; cbs = [];
            sIdx = 0; rIdx = 0; eIdx = 0; cIdx = 0;
          }
          export function beginRender() { sIdx = 0; rIdx = 0; eIdx = 0; cIdx = 0; }
          export function flushEffects() {
            const pending = effects.slice();
            effects = [];
            for (const { idx, fn } of pending) {
              if (typeof cleanups[idx] === 'function') cleanups[idx]();
              cleanups[idx] = fn() || null;
            }
          }
          const createElement = (type, props, ...children) => ({
            type,
            props: { ...(props || {}), children: children.length <= 1 ? children[0] : children },
          });
          const useState = (init) => {
            const idx = sIdx++;
            if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
            const setter = (v) => {
              states[idx] = typeof v === 'function' ? v(states[idx]) : v;
            };
            return [states[idx], setter];
          };
          const useRef = (init) => {
            const idx = rIdx++;
            if (!(idx in refs)) refs[idx] = { current: init };
            return refs[idx];
          };
          const useEffect = (fn, deps) => {
            const idx = eIdx++;
            const prev = refs['eff_' + idx];
            const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]));
            if (changed) {
              refs['eff_' + idx] = deps ? deps.slice() : null;
              effects.push({ idx, fn });
            }
          };
          const useMemo = (fn) => fn();
          const useCallback = (fn, deps) => {
            const idx = cIdx++;
            const prev = cbs[idx];
            if (prev && deps && prev.deps && deps.length === prev.deps.length && !deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
              return prev.fn;
            }
            cbs[idx] = { fn, deps: deps ? deps.slice() : null };
            return fn;
          };
          const useSyncExternalStore = (_sub, snap) => snap();
          export { Fragment, createElement, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
          export default { Fragment, createElement, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore };
        `,
      }));
      b.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'react-dom', namespace: 'rdom' }));
      b.onLoad({ filter: /.*/, namespace: 'rdom' }, () => ({
        contents: 'export const createPortal = (n) => n;',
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
        contents: `
          const Icon = () => null;
          export const ArrowRight = Icon, BookmarkCheck = Icon, BookmarkPlus = Icon, Loader2 = Icon,
            MessageSquare = Icon, Pause = Icon, Play = Icon, RotateCcw = Icon, Volume2 = Icon, X = Icon,
            BookMarked = Icon, BookOpen = Icon, ChevronDown = Icon, Film = Icon, Headphones = Icon,
            Plus = Icon, Crop = Icon, Keyboard = Icon, Mic = Icon, Star = Icon, Sparkles = Icon, Youtube = Icon, Square = Icon, Check = Icon, Search = Icon,
            SlidersHorizontal = Icon, Trash2 = Icon, ArrowUpRight = Icon, Filter = Icon, MoreHorizontal = Icon,
            Upload = Icon, Send = Icon, Eye = Icon, EyeOff = Icon, ChevronLeft = Icon, ChevronRight = Icon,
            Image = Icon, ImageOff = Icon, CheckCircle2 = Icon, Pencil = Icon, RefreshCw = Icon, Settings = Icon, VolumeX = Icon,
            AlertCircle = Icon, CheckCircle = Icon, Download = Icon, HelpCircle = Icon, Info = Icon, MicOff = Icon, Volume1 = Icon, Ban = Icon, Flame = Icon;
        `,
      }));
      b.onResolve({ filter: /^\.\.\/utils\/recorder$/ }, a =>
        a.importer.endsWith('useDrillRecorder.ts') ? { path: 'mock-recorder', namespace: 'mock-rec' } : null);
      b.onLoad({ filter: /.*/, namespace: 'mock-rec' }, () => ({
        contents: `export const startRecording = (o) => globalThis.__FIX_MOCKS__.startRecording(o);`,
      }));
      b.onResolve({ filter: /^\.\.\/utils\/speakDrill$/ }, a =>
        (a.importer.endsWith('useSpeakDrillScene.ts') || a.importer.endsWith('SpeakDrillCard.tsx'))
          ? { path: 'mock-sd', namespace: 'mock-sd' } : null);
      b.onLoad({ filter: /.*/, namespace: 'mock-sd' }, () => ({
        contents: `export const speakDrill = new Proxy({}, { get: (_, k) => (...args) => globalThis.__FIX_MOCKS__.speakDrill[k](...args) });`,
      }));
      b.onResolve({ filter: /^\.\.\/utils\/speakOutput$/ }, a =>
        (a.importer.endsWith('SpeakOutputModal.tsx') || a.importer.endsWith('SpeakOutputSheet.tsx') || a.importer.endsWith('useSpeakOutput.ts'))
          ? { path: 'mock-so', namespace: 'mock-so' } : null);
      b.onLoad({ filter: /.*/, namespace: 'mock-so' }, () => ({
        resolveDir: process.cwd(),
        contents: `
          import * as Real from './utils/speakOutput.ts';
          export const estimateSpeakTokens = Real.estimateSpeakTokens;
          export const pickOutputPrompts = Real.pickOutputPrompts;
          export const requestSpeakFeedback = (o) => globalThis.__FIX_MOCKS__.requestSpeakFeedback(o);
          export const saveSpeakCard = (o) => {
            if (globalThis.__FIX_MOCKS__.saveSpeakCardSpy) return globalThis.__FIX_MOCKS__.saveSpeakCardSpy(o, Real.saveSpeakCard);
            return Real.saveSpeakCard(o);
          };
        `,
      }));
      b.onResolve({ filter: /^\.\.\/utils\/phrasePrep$/ }, a =>
        (a.importer.endsWith('SpeakOutputModal.tsx') || a.importer.endsWith('SpeakOutputSheet.tsx') || a.importer.endsWith('useSpeakOutput.ts'))
          ? { path: 'mock-pp', namespace: 'mock-pp' } : null);
      b.onLoad({ filter: /.*/, namespace: 'mock-pp' }, () => ({
        contents: `export const readPhrases = (...a) => globalThis.__FIX_MOCKS__.readPhrases(...a);`,
      }));
      b.onResolve({ filter: /^\.\.\/utils\/keywordPrep$/ }, a =>
        (a.importer.endsWith('SpeakOutputModal.tsx') || a.importer.endsWith('SpeakOutputSheet.tsx') || a.importer.endsWith('useSpeakOutput.ts'))
          ? { path: 'mock-kp', namespace: 'mock-kp' } : null);
      b.onLoad({ filter: /.*/, namespace: 'mock-kp' }, () => ({
        contents: `export const readKeywords = (...a) => globalThis.__FIX_MOCKS__.readKeywords(...a);`,
      }));
      b.onResolve({ filter: /^\.\.\/utils\/storyStudio$/ }, a =>
        a.importer.endsWith('StoryStudioModal.tsx') ? { path: 'mock-ss', namespace: 'mock-ss' } : null);
      b.onLoad({ filter: /.*/, namespace: 'mock-ss' }, () => ({
        resolveDir: process.cwd(),
        contents: `
          export { estimateStoryTokens, pickStudioTargets } from './utils/storyStudio.ts';
          export const generateStoryMaterial = (o) => globalThis.__FIX_MOCKS__.generateStoryMaterial(o);
        `,
      }));
      b.onResolve({ filter: /^@pro$/ }, () => ({ path: 'pro-stub', namespace: 'pro-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'pro-stub' }, () => ({
        contents: 'export const HomeStarter = () => null; export const Listen = null; export const cancelTrans = async () => {};',
      }));
      // 「我的表达」 is its own lazy block (off by default); these fixes test the line drill only.
      b.onResolve({ filter: /^\.\/MyExprSlot$/ }, () => ({ path: 'expr-slot', namespace: 'expr-slot' }));
      b.onLoad({ filter: /.*/, namespace: 'expr-slot' }, () => ({ contents: 'export const MyExprSlot = () => null;' }));
      b.onResolve({ filter: /^\.\/(SpeakDrillStage|SpeakDrillFlip)$/ }, a =>
        a.importer.endsWith('SpeakDrillCard.tsx') ? { path: a.path, namespace: 'sd-sub' } : null);
      b.onLoad({ filter: /.*/, namespace: 'sd-sub' }, () => ({
        contents: 'export default () => null;',
      }));
      b.onResolve({ filter: /^\.\.\/hooks\/(useDrillMedia|useDrillKeys|useDrillAssist)$/ }, a =>
        a.importer.endsWith('SpeakDrillCard.tsx') ? { path: a.path, namespace: 'sd-hooks' } : null);
      b.onLoad({ filter: /.*/, namespace: 'sd-hooks' }, () => ({
        contents: `
          export const useDrillMedia = () => ({
            hasVideoVisual: false, hasPictureVisual: false, hasStageVisual: false,
            source: null, videoSrc: null, pictureSrc: null, onPictureError: () => {},
            videoRef: { current: null }, onLoadedMetadata: () => {},
            sourceMissing: false, playingKind: null, playPrev: () => {}, playOriginal: () => {}, stop: () => {},
          });
          export const useDrillKeys = () => {};
          export const useDrillAssist = () => ({
            asrStatus: 'idle', asrText: '', cloudNotice: null, install: null,
            installBaseModel: () => {}, useCloud: () => {}, runAsr: () => {}, clearAsr: () => {},
            aiStatus: 'idle', aiComment: null, aiSaved: false, requestAiComment: async () => {},
            saveAiComment: () => {}, clearAi: () => {}, cancelAll: () => {},
          });
        `,
      }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        contents: `const no = () => Promise.resolve(null);
          export const fetch = (...a) => globalThis.fetch(...a), open = no, save = no, readTextFile = no,
            exists = no, readFile = no, listen = async () => () => {}, homeDir = no, join = no,
            getCurrentWebview = no, getCurrentWindow = no, openUrl = no, revealItemInDir = no,
            check = no, relaunch = no, getVersion = async () => '0.12.0', invoke = no, convertFileSrc = p => p;
          export class Channel { constructor(cb) { this.onmessage = cb; } }`,
      }));
    },
  }],
});

export const M = await import(out);

export const renderFlat = (node) => {
  if (node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(renderFlat);
  if (typeof node.type === 'function') return renderFlat(node.type(node.props));
  const ch = node.props?.children;
  return { ...node, props: { ...node.props, children: ch === undefined ? undefined : renderFlat(ch) } };
};
export const findAll = (node, pred, outArr = []) => {
  if (node == null || typeof node !== 'object') return outArr;
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, outArr)); return outArr; }
  if (pred(node)) outArr.push(node);
  findAll(node.props?.children, pred, outArr);
  return outArr;
};
export const textOf = (node) => {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.props?.children);
  return '';
};
export const tick = () => new Promise(r => setTimeout(r, 0));

export const setAiCfg = () => {
  env.ls.set('linguaclip_ai_config', JSON.stringify({
    baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o-mini',
  }));
};

export const failures = [];
export async function runCase(id, fn) {
  try {
    await fn();
    console.log(`PASS ${id}`);
  } catch (err) {
    console.error(`FAIL ${id}: ${err.message}`);
    failures.push({ id, err });
  }
}

