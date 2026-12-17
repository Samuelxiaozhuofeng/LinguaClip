/**
 * Checks the mark-replay helper panels' guards (docs/relisten.md 2b):
 *   1. utils/markHelperPanel.ts: a panel belongs to the mark it was opened on — another mark / the queue over = not rendered
 *      (so no request goes out); all three live on blind; sibling keys never collide.
 *   2. hooks/markShadowGuard.ts over the real hooks/useListenSel.ts: replay shadowing's own recording stops when the lookup
 *      card opens or sounds, or the main video takes over; playing it first silences the card (release) — one sound at a time.
 *   3. hooks/useWatchKeys.ts nativeKey + the panels rendered (react-dom/server): every button of 拆开教我 and of replay
 *      shadowing sits inside [data-native-keys] (Enter / Space press it, never 懂了); the plain ShadowingBar (watch / Studio) does not.
 * Run with: node test-mark-panel.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mem = new Map();
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: k => { mem.delete(k); }, clear: () => mem.clear(), key: i => [...mem.keys()][i] ?? null, get length() { return mem.size; },
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
if (!globalThis.navigator) globalThis.navigator = { userAgent: 'node', platform: 'MacIntel' };

const out = join(tmpdir(), `mark-panel-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      // Server rendering wants a server snapshot; the stores here (pure modules) give the same one.
      const useSES = React.useSyncExternalStore;
      React.useSyncExternalStore = (sub, get, server) => useSES(sub, get, server ?? get);
      import MarkBreakdownDrill from './components/MarkBreakdownDrill.tsx';
      import MarkShadowPanel from './components/MarkShadowPanel.tsx';
      import { ShadowingBar } from './components/ShadowingBar.tsx';
      import { useShadowing } from './hooks/useShadowing.ts';
      export * from './utils/markHelperPanel.ts';
      export { bindShadowHush, shadowPauseMain, cardHoldsSound } from './hooks/markShadowGuard.ts';
      export { listenSel, listenHost, setListenHost, cardSounded, onListenCmd } from './hooks/useListenSel.ts';
      export { nativeKey, helperKeyAct, understoodKey } from './hooks/useWatchKeys.ts';
      export { savePracticeConfig, getPracticeConfig } from './utils/storage.ts';
      const line = { id: 1, startTime: 1, endTime: 3, text: 'I was looking for my dog.' };
      const noop = () => {};
      export const renderBreakdown = () => renderToStaticMarkup(React.createElement(MarkBreakdownDrill, {
        videoId: 'v', text: line.text, start: 1, end: 3, ja: false, busy: false,
        pauseMain: noop, onPlayLine: noop, onLookup: noop, onClose: noop, onBack: noop }));
      export const renderShadow = (busy = false) => renderToStaticMarkup(React.createElement(MarkShadowPanel, {
        line, lang: 'en', playing: false, busy, pauseMain: noop, playOriginal: noop, onRecording: noop, onClose: noop, onEnter: noop }));
      const Plain = () => React.createElement(ShadowingBar, { shadow: useShadowing({ line, lang: 'en', playing: false, onPauseMain: noop, onPlayOriginal: noop }), variant: 'sheet' });
      export const renderPlainShadow = () => renderToStaticMarkup(React.createElement(Plain));
    `,
    resolveDir: process.cwd(),
    loader: 'tsx',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  outfile: out,
  logLevel: 'error',
  define: { 'process.env.ROUTER9_BASE_URL': '""', 'process.env.ROUTER9_BASE_KEY': '""', 'import.meta.env': '{}' },
  plugins: [{
    name: 'stub-http',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub-http' }));
      b.onLoad({ filter: /.*/, namespace: 'stub-http' }, () => ({ contents: 'export const fetch = globalThis.fetch;' }));
    },
  }],
});
const M = await import(out);

// 1. Panel ownership: checked while rendering, so the very render that switches marks already drops the old panel.
{
  const at = (id, o = {}) => ({ id, ended: false, showingSubs: true, ...o });
  assert.equal(M.livePanel(null, at('a')), null);
  assert.equal(M.livePanel({ which: 'breakdown', id: 'a' }, at('a')), 'breakdown');
  assert.equal(M.livePanel({ which: 'breakdown', id: 'a' }, at('b')), null, 'another mark: 拆开教我 is not rendered (no request for b)');
  assert.equal(M.livePanel({ which: 'shadow', id: 'a' }, at('b', { showingSubs: false })), null, 'shadowing of a never shows on blind b');
  assert.equal(M.livePanel({ which: 'dict', id: 'a' }, at('b')), null);
  assert.equal(M.livePanel({ which: 'dict', id: 'a' }, at('a', { ended: true })), null, 'queue over');
  assert.equal(M.livePanel({ which: 'breakdown', id: 'a' }, at('a', { showingSubs: false })), 'breakdown', '拆开教我 opens on blind too (no spoiler: notes only after each block is written)');
  assert.equal(M.livePanel({ which: 'dict', id: 'a' }, at('a', { showingSubs: false })), 'dict', 'dictation lives on blind');
  assert.equal(M.livePanel({ which: 'shadow', id: 'a' }, at('a', { showingSubs: false })), 'shadow');
  const keys = ['line', 'shadow', 'dict', 'breakdown'].map(k => M.panelKey(k, 'a'));
  assert.equal(new Set(keys).size, keys.length, 'sibling keys differ');
  console.log('✓ panel ownership: switch = gone at once, all three live on blind, keys distinct');
}

// 2. Two players, one sound: replay shadowing's own recording vs the card / the main video.
{
  const hostLog = [];
  M.setListenHost({ busy: () => false, used: () => {}, replaying: () => true, yieldToMain: () => hostLog.push('card closes') });
  let stops = 0;
  const off = M.bindShadowHush(() => { stops++; });
  M.listenSel.setOpen(true);
  assert.equal(stops, 1, 'the card opening stops my recording at once');
  M.listenSel.pick('x y', 2, 0, 0);
  assert.equal(stops, 1, 'a new range alone does not (the card sounds when it plays)');
  M.cardSounded();
  assert.equal(stops, 2, 'the card\'s player sounds (strip / speaker): mine stops');
  M.listenHost().yieldToMain();
  assert.equal(stops, 3, 'the main video takes over (replay move / play, 拆开教我 plays): mine stops');
  assert.deepEqual(hostLog, ['card closes']);
  M.listenSel.setOpen(false);
  M.listenSel.setOpen(true);
  assert.equal(stops, 4, 'opened again: stops again');
  off();
  M.cardSounded(); M.listenHost().yieldToMain(); M.listenSel.setOpen(false); M.listenSel.setOpen(true);
  assert.equal(stops, 4, 'unbound (panel closed): nothing');
  M.listenSel.setOpen(false);

  const order = [];
  const offCmd = M.onListenCmd(c => order.push(`card ${c}`));
  M.shadowPauseMain(() => order.push('pause main'))();
  offCmd();
  assert.deepEqual(order, ['card release', 'pause main'], 'my recording / mic first silences the card (card stays open), then pauses replay');
  console.log('✓ shadowing playback and the card / main video never sound together');
}

// 2b. 拆开教我's block voice arriving late: not while the lookup card is open or an Anki clip is being cut.
{
  let busy = false;
  M.setListenHost({ busy: () => busy, used: () => {}, replaying: () => true, yieldToMain: () => {} });
  assert.equal(M.cardHoldsSound(), false);
  M.listenSel.setOpen(true);
  assert.equal(M.cardHoldsSound(), true, 'lookup card open: the late block voice stays quiet');
  M.listenSel.setOpen(false);
  busy = true;
  assert.equal(M.cardHoldsSound(), true, 'Anki recording: quiet');
  busy = false;
  console.log('✓ a late block voice never sounds over the lookup card / Anki recording');
}

// 2c. Keys with a helper panel open: a held Enter acts once; the drill holds the main video while the lookup card is open.
{
  const ev = (key, code, repeat = false) => ({ key, code, repeat, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false });
  const enter = ev('Enter', 'Enter'), held = ev('Enter', 'Enter', true), space = ev(' ', 'Space');
  const calls = [];
  const drill = { close() {}, enter: () => calls.push('enter'), replay: () => calls.push('replay'), holdsMain: true };
  const dict = { close() {}, enter: () => calls.push('enter'), replay: () => calls.push('replay') };
  M.helperKeyAct(enter, drill, false)();
  M.helperKeyAct(held, drill, false)();
  M.helperKeyAct(space, drill, false)();
  assert.deepEqual(calls, ['enter', 'replay'], 'a held Enter is eaten, not passed on');
  assert.notEqual(M.helperKeyAct(space, drill, true), null, 'drill + lookup open: Space is eaten (never the main video)');
  M.helperKeyAct(space, drill, true)();
  assert.deepEqual(calls, ['enter', 'replay'], '…and plays nothing');
  assert.equal(M.helperKeyAct(space, dict, true), null, 'dictation panel: unchanged (falls to the replay keys)');
  assert.equal(M.helperKeyAct(enter, drill, true), null, 'lookup open: Enter is not the panel\'s');
  assert.equal(M.helperKeyAct(enter, null, false), null);
  assert.equal(M.understoodKey(enter, false), true);
  assert.equal(M.understoodKey(held, false), false, 'the panel closed by the first press: its repeats never mark 懂了');
  assert.equal(M.understoodKey(enter, true), false);
  console.log('✓ held Enter acts once; Space never starts the main video under the drill + lookup card');
}

// 3. Keys: Enter / Space on a button in a marked panel press the button; the page keys stay out.
{
  const el = inside => ({ closest: sel => (sel === '[data-native-keys]' && inside ? {} : null) });
  assert.equal(M.nativeKey({ key: 'Enter', target: el(true) }), true);
  assert.equal(M.nativeKey({ key: ' ', target: el(true) }), true);
  assert.equal(M.nativeKey({ key: 'Enter', target: el(false) }), false, 'outside: Enter is still 懂了');
  assert.equal(M.nativeKey({ key: 'Escape', target: el(true) }), false, 'Esc keeps its layers');
  assert.equal(M.nativeKey({ key: 'k', target: el(true) }), false, 'the recording key etc. untouched');
  assert.equal(M.nativeKey({ key: 'Enter', target: null }), false);
  assert.equal(M.nativeKey({ key: 'Enter', target: {} }), false, 'window / non-element target');

  let blurred = 0, focused = 0;
  const btn = { blur: () => { blurred++; }, focus: () => { focused++; } };
  const target = { closest: s => (s === 'button' ? btn : null) };
  M.blurAfterMouse({ detail: 1, target });
  M.blurAfterMouse({ detail: 0, target });
  assert.equal(blurred, 1, 'a mouse click leaves no focus');
  assert.equal(focused, 1, 'a keyboard press gets its focus back after the button\'s own blur (Enter again = this button, never 懂了)');
  const gone = { blur() {}, focus: () => { throw new Error('a disabled / removed button is never refocused'); }, disabled: true };
  M.blurAfterMouse({ detail: 0, target: { closest: () => gone } });

  // Each rendered panel: its root carries data-native-keys, so every button inside is covered.
  const rootMarked = (html, attr) => {
    const open = html.match(/^<(\w+)([^>]*)>/);
    assert.ok(open && open[2].includes(attr) && open[2].includes('data-native-keys'), `root of ${attr} marked: ${html.slice(0, 160)}`);
    assert.ok(/<button/.test(html), `${attr} has buttons`);
  };
  rootMarked(M.renderBreakdown(), 'data-mark-breakdown');
  M.savePracticeConfig({ ...M.getPracticeConfig(), shadowing: true });
  const shadowHtml = M.renderShadow();
  rootMarked(shadowHtml, 'data-mark-shadow');
  assert.ok(/data-testid="shadowing-bar"/.test(shadowHtml), 'the three-step bar is inside');
  assert.ok(!/ inert/.test(shadowHtml), 'not busy: the bar takes keys');
  const busyHtml = M.renderShadow(true);
  assert.ok(/<div[^>]* inert[^>]*>(?:(?!<\/div>)[\s\S])*data-testid="shadowing-bar"/.test(busyHtml) || /<div[^>]* inert=""[^>]*>[\s\S]*shadowing-bar/.test(busyHtml),
    `Anki busy: the bar is inert (no Tab / Enter can start playback or the mic): ${busyHtml.slice(0, 240)}`);
  const plain = M.renderPlainShadow();
  assert.ok(/data-testid="shadowing-bar"/.test(plain) && !plain.includes('data-native-keys'), 'watch / Studio shadowing bar unchanged');
  console.log('✓ panel buttons take Enter / Space natively; other pages unchanged');
}
console.log('test-mark-panel: all passed');
