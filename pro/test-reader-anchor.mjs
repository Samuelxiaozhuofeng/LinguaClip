// 读字幕续读锚点自检（pro/useReaderClip.ts）：恢复到上次那句后，不滚动直接切看剧（标题下拉 / ⌘1–4）要带这句的时间，
// 哪怕同一视觉行上还有更早的短字幕；按下按钮不算移动，真实滚动 / 从头读 / 连续播放后才改用屏幕顶部那句。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: k => { store.delete(k); } };
globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {}, setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a) };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};

const reactShimSrc = `
  let states = [], refs = [], memos = [], cbs = [], effects = [], si = 0, ri = 0, mi = 0, ci = 0, ei = 0;
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
  export const __reset = () => { for (const e of effects) e?.cleanup?.(); states = []; refs = []; memos = []; cbs = []; effects = []; si = ri = mi = ci = ei = 0; };
  export const __render = (fn) => { si = ri = mi = ci = ei = 0; const out = fn(); for (const e of effects) if (e && e.pending) { e.pending = false; e.cleanup?.(); e.cleanup = e.cb() || undefined; } return out; };
  export const useState = init => { const i = si++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
  export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
  export const useMemo = (fn, deps) => { const i = mi++; if (memos[i] && same(deps, memos[i].deps)) return memos[i].val; const val = fn(); memos[i] = { val, deps }; return val; };
  export const useCallback = (fn, deps) => { const i = ci++; if (cbs[i] && same(deps, cbs[i].deps)) return cbs[i].fn; cbs[i] = { fn, deps }; return fn; };
  export const useEffect = (cb, deps) => { const i = ei++; const prev = effects[i]; if (!prev || !deps || !same(deps, prev.deps)) effects[i] = { cb, deps, cleanup: prev?.cleanup, pending: true }; };
  export const useSyncExternalStore = (_s, g) => g();
  export default { useState, useRef, useMemo, useCallback, useEffect, useSyncExternalStore };
`;
const out = join(tmpdir(), `reader-anchor-${process.pid}.mjs`);
await build({
  stdin: { contents: `export { useReaderClip } from './pro/useReaderClip.ts'; export { __reset, __render } from 'react';`, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  plugins: [{ name: 'stubs', setup(b) {
    const stub = (filter, name, contents) => {
      b.onResolve({ filter }, () => ({ path: name, namespace: 'stub' }));
      b.onLoad({ filter: new RegExp(`^${name}$`), namespace: 'stub' }, () => ({ loader: 'js', contents }));
    };
    stub(/^react$/, 'react', reactShimSrc);
    stub(/hooks\/useClip$/, 'clip', `export const useClip = () => ({ play: () => {}, stop: () => {}, video: () => null, ref: { current: null } });`);
    stub(/utils\/i18n$/, 'i18n', `export const useT = () => k => k;`);
  } }],
});
const M = await import(out);

// Four short lines on one visual row (y 100–130), then a line on the next row.
const lines = [0, 1, 2, 3, 4].map(i => ({ id: i + 1, startTime: i, endTime: i + 0.9, text: `L${i + 1}` }));
const row = i => (i < 4 ? { top: 100, bottom: 130 } : { top: 140, bottom: 170 });
const spans = lines.map((l, i) => ({ dataset: { line: String(l.id) }, getBoundingClientRect: () => row(i), getClientRects: () => [row(i)], scrollIntoView: () => {} }));
const box = { scrollTop: 0, getBoundingClientRect: () => ({ top: 92 }), querySelectorAll: () => spans, querySelector: sel => spans.find(s => sel.includes(`"${s.dataset.line}"`)) ?? null, scrollTo: () => {} };

const mount = (opts) => {
  M.__reset();
  const render = () => M.__render(() => M.useReaderClip({ recordId: 'v1', videoPath: '/v.mp4', lines, sections: [{ id: 1, subtitles: lines }], jaVersion: 0, kana: false, ...opts }));
  let h = render();
  h.scroller.current = box;
  h = render();
  return h;
};

// Resumed at line 4 (00:03). Switching to watch (pointerdown = touched) without scrolling keeps line 4.
{
  const h = mount({ resumeAt: lines[3], startSec: undefined });
  h.touched();
  assert.equal(h.leaveForWay(), 3, 'resumed, no scroll: the switch carries the resumed line (00:03), not the first line sharing its row');
}
// Same when entered from another way at 00:03 (startSec).
{
  const h = mount({ resumeAt: lines[3], startSec: 3 });
  h.touched();
  assert.equal(h.leaveForWay(), 3);
}
// A real scroll of the reader's drops the anchor: the top line on screen is the place.
{
  const h = mount({ resumeAt: lines[3], startSec: undefined });
  h.touched();
  await new Promise(r => setTimeout(r, 320)); // past the window where scrolling is the page's own
  h.onScroll();
  assert.equal(h.leaveForWay(), 0, 'after the reader scrolled, the top line on screen counts');
}
// "Start over" (jumpTo) drops it too.
{
  const h = mount({ resumeAt: lines[3], startSec: undefined });
  h.touched();
  h.jumpTo(0);
  assert.equal(h.leaveForWay(), 0);
}
// Nothing to resume: the top line on screen.
{
  const h = mount({ resumeAt: null, startSec: undefined });
  assert.equal(h.leaveForWay(), 0);
}
console.log('reader-anchor: all checks passed');
