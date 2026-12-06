/**
 * Phone practice ways look words up in the record's hand-picked language (record.lang) when
 * there is one, and only guess from the subtitles otherwise (utils/resolveDictLang.ts):
 * Blur / Cloze / Custom / Dictation each render with a stubbed useWordLookup that records
 * the language it was given. Run with: node mobile/test-ways-dict-lang.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
};
globalThis.window = {
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (...a) => globalThis.clearTimeout(...a),
  addEventListener: () => {},
  removeEventListener: () => {},
};
globalThis.document = { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' };
globalThis.requestAnimationFrame = fn => globalThis.setTimeout(fn, 0);
globalThis.cancelAnimationFrame = id => globalThis.clearTimeout(id);
globalThis.__wdLangs = [];

const reactShim = `
  let states = [], refs = [], memos = [], cbs = [], effects = [], si = 0, ri = 0, mi = 0, ci = 0, ei = 0;
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
  export const __reset = () => {
    for (const e of effects) { try { e?.cleanup?.(); } catch {} }
    states = []; refs = []; memos = []; cbs = []; effects = []; si = ri = mi = ci = ei = 0;
  };
  export const __render = fn => { si = ri = mi = ci = ei = 0; return fn(); };
  export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
  export const Fragment = Symbol.for('react.fragment');
  export const memo = c => c;
  export const forwardRef = c => c;
  export const createContext = v => ({ _v: v, Provider: ({ children }) => children });
  export const useContext = c => c?._v ?? null;
  export const useState = init => {
    const i = si++;
    if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
    return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
  };
  export const useReducer = (r, init) => { const [s, set] = useState(init); return [s, a => set(x => r(x, a))]; };
  export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
  export const useMemo = (fn, deps) => {
    const i = mi++;
    if (memos[i] && same(deps, memos[i].deps)) return memos[i].val;
    const val = fn();
    memos[i] = { val, deps };
    return val;
  };
  export const useCallback = (fn, deps) => { const i = ci++; if (cbs[i] && same(deps, cbs[i].deps)) return cbs[i].fn; cbs[i] = { fn, deps }; return fn; };
  export const useEffect = () => { ei++; };
  export const useLayoutEffect = useEffect;
  export const useSyncExternalStore = (_s, g) => g();
  export const useId = () => 'id';
  export default { createElement, Fragment, memo, forwardRef, createContext, useContext, useState, useReducer, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, useId };
`;

const out = join(tmpdir(), `mobile-ways-dict-lang-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { BlurWay } from './mobile/ways/Blur.tsx';
      export { ClozeWay } from './mobile/ways/Cloze.tsx';
      export { CustomWay } from './mobile/ways/Custom.tsx';
      export { DictationWay } from './mobile/ways/Dictation.tsx';
      export { __reset, __render } from 'react';
    `,
    resolveDir: '.',
    loader: 'tsx',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-ways-dict-lang',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'shim' }));
      b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx-runtime', namespace: 'shim' }));
      b.onLoad({ filter: /^react$/, namespace: 'shim' }, () => ({ loader: 'js', contents: reactShim }));
      b.onLoad({ filter: /^jsx-runtime$/, namespace: 'shim' }, () => ({
        loader: 'js',
        contents: `import { createElement, Fragment } from 'react'; export { Fragment }; export const jsx = (t, p) => createElement(t, p, p?.children); export const jsxs = jsx; export const jsxDEV = jsx;`,
      }));
      // The one thing under test: which language each way hands to the word lookup.
      b.onResolve({ filter: /\.\.\/useWordLookup$/ }, () => ({ path: 'wlookup', namespace: 'stub' }));
      b.onLoad({ filter: /^wlookup$/, namespace: 'stub' }, () => ({
        loader: 'js',
        contents: `
          export const useWordLookup = lang => {
            globalThis.__wdLangs.push(lang);
            return { def: null, lookup: async () => {}, explain: undefined, close: () => {}, keep: async () => 'saved' };
          };
        `,
      }));
      // Everything else a way imports from its own folder or the phone shell renders nothing
      // or does nothing here; utils/ stay real except what reaches Tauri / storage.
      b.onResolve({ filter: /^\.\.?\/[^/]+$/ }, a => {
        if (!/mobile[\\/]ways$/.test(a.resolveDir) && !/mobile$/.test(a.resolveDir)) return null;
        if (/\/(types|registry|drillCommon|dictation)$/.test(a.path)) return null;
        return { path: `${a.resolveDir}/${a.path}`, namespace: 'ui-stub' };
      });
      b.onLoad({ filter: /.*/, namespace: 'ui-stub' }, a => {
        const file = ['.tsx', '.ts'].map(e => a.path + e).find(f => existsSync(f));
        const src = file ? readFileSync(file, 'utf8') : '';
        const names = [...new Set([
          ...[...src.matchAll(/export\s+(?:const|function|class|let)\s+([A-Za-z0-9_]+)/g)].map(m => m[1]),
          ...[...src.matchAll(/export\s*\{([^}]*)\}/g)].flatMap(m => m[1].split(',').map(x => x.trim().split(/\s+as\s+/).pop())),
        ])].filter(n => n && /^[A-Za-z_]\w*$/.test(n));
        const hook = 'new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : k === Symbol.iterator ? [][Symbol.iterator] : k === Symbol.toPrimitive ? () => 0 : H), apply: () => H })';
        return {
          loader: 'js',
          contents: `const H = ${hook}; const nil = () => null;\n`
            + names.map(n => `export const ${n} = ${/^use[A-Z]/.test(n) ? '() => H' : /^[A-Z]/.test(n) ? 'nil' : '() => H'};`).join('\n')
            + '\nexport default nil;',
        };
      });
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\// }, a => ({ path: a.path, namespace: 'desktop-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'desktop-stub' }, () => ({
        loader: 'js',
        contents: `module.exports = new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : async () => null) });`,
      }));
      b.onResolve({ filter: /utils\/(review|vocabBrain|jaSegments|today|relisten|levelPrep|clozePrep)$|hooks\/useSavedLines$/ }, a => ({ path: a.path, namespace: 'data-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'data-stub' }, () => ({
        loader: 'js',
        contents: `
          export const useSavedLines = () => ({ savedIds: new Set(), toggleSave: () => {} });
          export const settleSplits = async () => {};
          export const getClozeJob = () => null, subscribeCloze = () => () => {}, prepareCloze = async () => null;
          export const getLevelJob = () => null, subscribeLevels = () => () => {}, prepareLevels = async () => null;
          export const addLine = async () => null, clearMastered = async () => null, countLine = () => {};
          export const recordVocabListenMissed = async () => {}, recordVocabListenKnown = async () => {};
          export const persistEpisodeListenDone = async () => {};
        `,
      }));
    },
  }],
});

const W = await import(out);
const enSrt =
  '1\n00:00:01,000 --> 00:00:03,000\nThe quick brown fox is in the house and with a friend.\n\n' +
  '2\n00:00:04,000 --> 00:00:06,000\nThat was for you and we have to go to the park.';
const rec = lang => ({
  id: 'ways-lang', displayName: 'Ways', videoFileName: 'ep.mp3', subtitleFileName: 'ep.srt',
  subtitleText: enSrt, ...(lang ? { lang } : {}), currentSubtitleIndex: 0, currentSectionIndex: 0,
  totalSubtitles: 2, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
});
const props = r => ({ record: r, startSec: 0, onPos: () => {}, onLine: () => {}, onExit: () => {}, onReview: () => {}, noAudio: true });

const failures = [];
for (const name of ['BlurWay', 'ClozeWay', 'CustomWay', 'DictationWay']) {
  try {
    globalThis.__wdLangs.length = 0;
    W.__reset();
    W.__render(() => W[name](props(rec('no'))));
    assert.equal(globalThis.__wdLangs.at(-1), 'no', `${name}: hand-picked record.lang ("no") wins over the subtitle guess ("en")`);
    globalThis.__wdLangs.length = 0;
    W.__reset();
    W.__render(() => W[name](props(rec(undefined))));
    assert.equal(globalThis.__wdLangs.at(-1), 'en', `${name}: no hand-picked language -> guessed from the subtitles`);
    console.log(`${name} ok`);
  } catch (e) {
    failures.push(`${name}: ${e?.message ?? e}`);
    console.error(`[FAIL ${name}]`, e?.message ?? e);
  }
}
if (failures.length) throw new Error(`ways-dict-lang failed (${failures.length}):\n${failures.join('\n')}`);
console.log('ways-dict-lang: all checks passed');
