// 自检：阅读器悬浮画中画（pro/ReaderPip.tsx）的默认停靠、越界夹紧、四角锚定缩放与位置记忆持久化。
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync } from 'node:fs';
import { build } from 'esbuild';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
  clear: () => { store.clear(); },
};

const reactShim = `
  let states = [], idx = 0;
  export const __reset = () => { states = []; idx = 0; };
  export const __render = (fn) => { idx = 0; return fn(); };
  export const useState = (init) => {
    const i = idx++;
    if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
    return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
  };
  export const useRef = (init) => {
    const i = idx++;
    if (!(i in states)) states[i] = { current: init };
    return states[i];
  };
  export const useEffect = () => {};
  export default { useState, useRef, useEffect };
`;
const jsxShim = `
  export const Fragment = Symbol('Fragment');
  export const jsx = (type, props) => ({ type, props: props || {} });
  export const jsxs = jsx;
`;

const out = join(tmpdir(), `reader-pip-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { default as ReaderPip, clampPipRect, defaultPipRect, resizePipRect, pipHeightOf, PIP_MIN_W, PIP_MAX_W, PIP_TOP_SAFE, PIP_MARGIN } from './pro/ReaderPip.tsx';
      export { getWatchPrefs, saveWatchPrefs } from './utils/storage.ts';
      export { __reset, __render } from 'react';
    `,
    resolveDir: process.cwd(),
    loader: 'tsx',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-reader-pip',
    setup(b) {
      const stub = (filter, name, contents) => {
        b.onResolve({ filter }, () => ({ path: name, namespace: 'stub' }));
        b.onLoad({ filter: new RegExp(`^${name}$`), namespace: 'stub' }, () => ({ loader: 'js', contents }));
      };
      stub(/^react$/, 'react', reactShim);
      stub(/^react\/jsx-runtime$/, 'jsx-runtime', jsxShim);
      stub(/^lucide-react$/, 'lucide', `const I = () => null; export { I as GripHorizontal, I as Pause, I as Play, I as RotateCcw, I as X };`);
      stub(/components\/ui$/, 'ui', `export const Btn = () => null;`);
      stub(/utils\/i18n$/, 'i18n', `export const useT = () => k => k;`);
    },
  }],
});

const walk = (n, acc = []) => {
  if (!n || typeof n !== 'object') return acc;
  if (Array.isArray(n)) { n.forEach(x => walk(x, acc)); return acc; }
  acc.push(n);
  if (n.props && 'children' in n.props) walk(n.props.children, acc);
  return acc;
};

const M = await import(out);
try {
  // 1. Default placement in bottom-right safe area
  const def = M.defaultPipRect(1440, 900);
  assert.equal(def.w, 380);
  assert.ok(def.x > 900 && def.x + def.w <= 1440 - M.PIP_MARGIN);
  assert.ok(def.y > 500 && def.y + M.pipHeightOf(def.w) <= 900 - M.PIP_MARGIN);

  // 2. Clamp keeps oversized / offscreen saved coords inside small viewports
  const clamped = M.clampPipRect({ x: 2000, y: 1200, w: 999 }, 900, 600);
  assert.ok(clamped.w <= M.PIP_MAX_W && clamped.w >= M.PIP_MIN_W);
  assert.ok(clamped.x >= M.PIP_MARGIN && clamped.x + clamped.w <= 900 - M.PIP_MARGIN);
  assert.ok(clamped.y >= M.PIP_TOP_SAFE && clamped.y + M.pipHeightOf(clamped.w) <= 600 - M.PIP_MARGIN);

  // 3. Corner-anchored resize: nw keeps right/bottom fixed; se keeps left/top fixed
  const start = { x: 800, y: 400, w: 380 };
  const startRight = start.x + start.w;
  const startBottom = start.y + M.pipHeightOf(start.w);
  const bigger = M.resizePipRect(start, 'nw', -80, 0, 1440, 900);
  assert.equal(bigger.w, 460);
  assert.equal(bigger.x + bigger.w, startRight);
  assert.equal(bigger.y + M.pipHeightOf(bigger.w), startBottom);

  const shrunk = M.resizePipRect(start, 'se', -100, 0, 1440, 900);
  assert.equal(shrunk.w, 280);
  assert.equal(shrunk.x, start.x);
  assert.equal(shrunk.y, start.y);

  // 4. WatchPrefs persists readerPip, rejects malformed values, and defaults phraseMarks (the phone reader's) to true
  store.clear();
  assert.equal(M.getWatchPrefs().readerPip, null);
  assert.equal(M.getWatchPrefs().phraseMarks, true);
  M.saveWatchPrefs({ readerPip: { x: 120.4, y: 180.6, w: 420.2 } });
  assert.deepEqual(M.getWatchPrefs().readerPip, { x: 120, y: 181, w: 420 });
  store.set('linguaclip_watch_prefs', JSON.stringify({ readerPip: { x: 'bad', y: 10, w: -5 }, phraseMarks: false }));
  assert.equal(M.getWatchPrefs().readerPip, null);
  assert.equal(M.getWatchPrefs().phraseMarks, false);

  // 5. P1 regression: clicking a resize corner without moving in a shrunken window must NOT overwrite saved big-screen coords
  store.clear();
  M.saveWatchPrefs({ readerPip: { x: 1000, y: 550, w: 380 } });
  globalThis.window = { innerWidth: 900, innerHeight: 600, addEventListener() {}, removeEventListener() {} };
  M.__reset();
  const tree = M.__render(() => M.ReaderPip({
    visible: true, clip: null, paused: false, done: false, status: '',
    video: () => null, onClosePlayer() {}, onTogglePause() {}, onPlayOn() {},
  }));
  const se = walk(tree).find(n => n.props?.['data-pip-resize'] === 'se');
  assert.ok(se, 'se resize handle exists');
  const target = { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => true };
  se.props.onPointerDown({ button: 0, pointerId: 1, clientX: 500, clientY: 500, preventDefault() {}, stopPropagation() {}, currentTarget: target });
  se.props.onPointerUp({ pointerId: 1, currentTarget: target });
  assert.deepEqual(M.getWatchPrefs().readerPip, { x: 1000, y: 550, w: 380 }, 'clicking corner without resizing preserves saved coords');

  // Actual resize drag DOES persist the new rect
  se.props.onPointerDown({ button: 0, pointerId: 2, clientX: 500, clientY: 500, preventDefault() {}, stopPropagation() {}, currentTarget: target });
  se.props.onPointerMove({ pointerId: 2, clientX: 460, clientY: 500 });
  se.props.onPointerUp({ pointerId: 2, currentTarget: target });
  assert.equal(M.getWatchPrefs().readerPip?.w, 340, 'actual resize drag persists updated width');

  console.log('reader-pip: all checks passed');
} finally {
  try { unlinkSync(out); } catch {}
}
