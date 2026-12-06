/**
 * Regression tests for fix/picture (A5-2, A5-3, A5-7, A5-8, A9-6 frontend).
 * Bundles the real production modules & hooks with esbuild and verifies each bug end-to-end.
 * Run with: node test-picture-fix.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// --- Minimal browser globals for Node ---
const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
  key: i => Array.from(ls.keys())[i] ?? null,
  get length() { return ls.size; },
};

const listeners = new Map();
globalThis.window = {
  addEventListener(type, fn) {
    let set = listeners.get(type);
    if (!set) { set = new Set(); listeners.set(type, set); }
    set.add(fn);
  },
  removeEventListener(type, fn) {
    listeners.get(type)?.delete(fn);
  },
  dispatchEvent(ev) {
    for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
    return true;
  },
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (...a) => globalThis.clearTimeout(...a),
};
globalThis.HTMLElement = class HTMLElement {};
globalThis.HTMLButtonElement = class HTMLButtonElement extends globalThis.HTMLElement {};

const out = join(tmpdir(), `picture-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export { submitFluxImage, pollFluxImage } from './utils/picture/gen/flux.ts';",
      "export { createItemDraftController } from './utils/picture/itemDraft.ts';",
      "export { usePictureBoxEdit } from './hooks/usePictureBoxEdit.ts';",
      "export { usePictureDismiss } from './hooks/usePictureDismiss.tsx';",
      "export { usePictureSession } from './hooks/usePictureSession.ts';",
      "export { withEdit } from './utils/picture/store.ts';",
      "export { formatPictureError } from './utils/picture/errors.ts';",
      "export { setLang, t } from './utils/i18n.ts';",
      "export { __resetHooks, __runHook } from 'react';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  jsx: 'transform',
  outfile: out,
  logLevel: 'error',
  plugins: [
    {
      name: 'stub-react-and-tauri',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-stub' }));
        b.onResolve({ filter: /^react\/jsx-(dev-)?runtime$/ }, () => ({ path: 'jsx-runtime', namespace: 'jsx-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'jsx-stub' }, () => ({
          contents: 'export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const jsxDEV = jsx; export const Fragment = Symbol("Fragment");',
        }));
        b.onResolve({ filter: /\/wordVoice$/ }, () => ({ path: 'wordVoice', namespace: 'wv-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'wv-stub' }, () => ({
          contents: 'export const wordVoiceUrl = async () => null;',
        }));
        b.onResolve({ filter: /\/speech$/ }, () => ({ path: 'speech', namespace: 'speech-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'speech-stub' }, () => ({
          contents: 'export const loadClip = async (text, lang) => ({ text, lang, url: null }); export const playClip = () => {}; export const releaseClip = () => {}; export const stopClip = () => {};',
        }));
        b.onLoad({ filter: /.*/, namespace: 'react-stub' }, () => ({
          contents: `
            let hooks = [];
            let effects = [];
            let cursor = 0;
            const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
            export function __resetHooks() {
              for (const e of effects) { if (typeof e.cleanup === 'function') e.cleanup(); }
              hooks = [];
              effects = [];
              cursor = 0;
            }
            export function __runHook(fn) {
              cursor = 0;
              const res = fn();
              for (const e of effects) {
                if (e.pending) {
                  if (typeof e.cleanup === 'function') e.cleanup();
                  e.cleanup = e.fn();
                  e.pending = false;
                }
              }
              return res;
            }
            export function useState(init) {
              const i = cursor++;
              if (!(i in hooks)) hooks[i] = { v: typeof init === 'function' ? init() : init };
              const cell = hooks[i];
              const set = next => { cell.v = typeof next === 'function' ? next(cell.v) : next; };
              return [cell.v, set];
            }
            export function useRef(init) {
              const i = cursor++;
              if (!(i in hooks)) hooks[i] = { current: init };
              return hooks[i];
            }
            export function useCallback(fn, deps) {
              const i = cursor++;
              if (!(i in hooks) || !sameDeps(hooks[i].deps, deps)) hooks[i] = { fn, deps };
              return hooks[i].fn;
            }
            export function useMemo(fn, deps) {
              const i = cursor++;
              if (!(i in hooks) || !sameDeps(hooks[i].deps, deps)) hooks[i] = { val: fn(), deps };
              return hooks[i].val;
            }
            export function useEffect(fn, deps) {
              const i = cursor++;
              if (!(i in hooks)) {
                const e = { fn, deps, cleanup: null, pending: true };
                hooks[i] = e;
                effects.push(e);
              } else if (!deps || !sameDeps(hooks[i].deps, deps)) {
                hooks[i].fn = fn;
                hooks[i].deps = deps;
                hooks[i].pending = true;
              }
            }
            export function useSyncExternalStore(_sub, getSnap) {
              return getSnap();
            }
            export function createElement(type, props, ...children) {
              return { type, props, children };
            }
            export const Fragment = Symbol('Fragment');
            export default { useState, useRef, useCallback, useMemo, useEffect, useSyncExternalStore, createElement, Fragment };
          `,
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
          contents: [
            'const no = () => Promise.resolve(null);',
            'export const invoke = no, convertFileSrc = p => p, fetch = (...a) => globalThis.fetch(...a);',
            'export const open = no, save = no, readTextFile = no, exists = no, readFile = no, listen = no;',
            'export const homeDir = no, join = no, getCurrentWebview = no, getCurrentWindow = no;',
            'export const openUrl = no, revealItemInDir = no, check = no, relaunch = no, getVersion = no;',
          ].join('\n'),
        }));
        b.onResolve({ filter: /UndoToast$/ }, () => ({ path: 'UndoToast', namespace: 'undo-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'undo-stub' }, () => ({
          contents: 'export default function UndoToast(props) { return { props }; }',
        }));
      },
    },
  ],
});

const M = await import(out);
const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let passed = 0;
let failed = 0;
async function test(name, fn) {
  ls.clear();
  listeners.clear();
  M.__resetHooks();
  try {
    await fn();
    passed++;
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}\n  ${err?.message || err}`);
  } finally {
    M.__resetHooks();
  }
}

// --- A5-2: FLUX fallback polling URL must keep /v1 and only strip trailing /${model} ---
await test('A5-2: FLUX fallback pollUrl keeps /v1 when baseUrl does not end with /${model}, and strips /${model} when it does', async () => {
  // 1) Standard baseUrl https://api.bfl.ai/v1 without polling_url in response
  const calls1 = [];
  const sub1 = await M.submitFluxImage(
    { protocol: 'flux', baseUrl: 'https://api.bfl.ai/v1', apiKey: 'bfl-key', model: 'flux-pro-1.1' },
    'kitchen',
    { fetch: async (u) => { calls1.push(String(u)); return jsonRes({ id: 'task-1' }); } },
  );
  assert.equal(calls1[0], 'https://api.bfl.ai/v1/flux-pro-1.1');
  assert.equal(sub1.pollUrl, 'https://api.bfl.ai/v1/get_result?id=task-1');

  // 2) Default baseUrl (empty) without polling_url
  const subDefault = await M.submitFluxImage(
    { protocol: 'flux', baseUrl: '', apiKey: 'bfl-key', model: 'flux-pro-1.1' },
    'kitchen',
    { fetch: async () => jsonRes({ id: 'task-def' }) },
  );
  assert.equal(subDefault.pollUrl, 'https://api.bfl.ai/v1/get_result?id=task-def');

  // 3) baseUrl already ending with /${model} -> strips only /${model}, keeps /v1
  const calls2 = [];
  const sub2 = await M.submitFluxImage(
    { protocol: 'flux', baseUrl: 'https://api.bfl.ai/v1/flux-pro-1.1', apiKey: 'bfl-key', model: 'flux-pro-1.1' },
    'kitchen',
    { fetch: async (u) => { calls2.push(String(u)); return jsonRes({ id: 'task-2' }); } },
  );
  assert.equal(calls2[0], 'https://api.bfl.ai/v1/flux-pro-1.1');
  assert.equal(sub2.pollUrl, 'https://api.bfl.ai/v1/get_result?id=task-2');

  // 4) Custom proxy baseUrl with subpath keeps entire subpath
  const subProxy = await M.submitFluxImage(
    { protocol: 'flux', baseUrl: 'https://relay.example.com/bfl/v1/', apiKey: 'bfl-key', model: 'flux-dev' },
    'kitchen',
    { fetch: async () => jsonRes({ id: 'task-3' }) },
  );
  assert.equal(subProxy.pollUrl, 'https://relay.example.com/bfl/v1/get_result?id=task-3');

  // 5) pollFluxImage without pollUrl strips trailing /${model} when model is provided
  const pollCalls = [];
  await M.pollFluxImage(
    { baseUrl: 'https://api.bfl.ai/v1/flux-pro-1.1', apiKey: 'bfl-key', model: 'flux-pro-1.1' },
    { taskId: 'task-4' },
    { fetch: async (u) => { pollCalls.push(String(u)); return jsonRes({ status: 'Pending' }); } },
  );
  assert.equal(pollCalls[0], 'https://api.bfl.ai/v1/get_result?id=task-4');
});

await test('A5-2b: a pollUrl saved by the old build (/v1 dropped) falls back to the right /v1 address on 404', async () => {
  const calls = [];
  const fetch = async (u) => {
    calls.push(String(u));
    return String(u).includes('/v1/') ? jsonRes({ status: 'Pending' }) : jsonRes({ detail: 'Not Found' }, 404);
  };
  const cfg = { baseUrl: 'https://api.bfl.ai/v1', apiKey: 'bfl-key' }; // resumeGenJob passes no model
  const r = await M.pollFluxImage(cfg, { taskId: 'abc', pollUrl: 'https://api.bfl.ai/get_result?id=abc' }, { fetch });
  assert.equal(r.done, false);
  assert.deepEqual(calls, ['https://api.bfl.ai/get_result?id=abc', 'https://api.bfl.ai/v1/get_result?id=abc']);
  // A provider's own polling_url that fails some other way is not second-guessed.
  calls.length = 0;
  await assert.rejects(() => M.pollFluxImage(cfg, { taskId: 'x', pollUrl: 'https://eu.api.bfl.ai/v1/get_result?id=x' }, {
    fetch: async (u) => { calls.push(String(u)); return jsonRes({}, 500); },
  }));
  assert.equal(calls.length, 1);
});

// --- A5-3: Article with leading/trailing whitespace must not wedge itemDraft pendingCommit ---
await test('A5-3: submitting article with leading/trailing spaces settles pendingCommit and allows subsequent external updates', async () => {
  let pic = {
    image: '0123456789abcdef0123456789abcdef.jpg',
    items: [{ slot: 0, word: 'Tisch', article: 'der', meaning: '桌子', box: [0, 0, 100, 100] }],
    nextSlot: 1,
    rev: 0,
    level: 'daily',
  };
  const applyEdit = async fn => { pic = M.withEdit(pic, fn); };
  const editHook = M.__runHook(() => M.usePictureBoxEdit({
    lang: 'de',
    applyEdit,
    selectedSlot: 0,
    setSelectedSlot: () => {},
    setDrawing: () => {},
  }));

  const commits = [];
  const ctrl = M.createItemDraftController({
    onCommit: (slot, patch) => {
      commits.push({ slot, patch });
      editHook.handleEditItem(slot, patch);
    },
  });

  ctrl.syncItem(pic.items[0]);
  // User enters article with leading & trailing whitespace and blurs
  ctrl.setField('article', ' die ');
  assert.equal(ctrl.blur(), true);
  await Promise.resolve();

  // Persisted value is trimmed 'die'; echo back into draft controller
  assert.equal(pic.items[0].article, 'die');
  const afterEcho = ctrl.syncItem(pic.items[0]);
  assert.equal(afterEcho.article, 'die');

  // External update arrives (e.g. AI fill / redetect / undo) -> draft MUST refresh!
  pic = M.withEdit(pic, cur => ({
    ...cur,
    items: cur.items.map(it => (it.slot === 0 ? { ...it, article: 'das' } : it)),
  }));
  const afterExternal = ctrl.syncItem(pic.items[0]);
  assert.equal(afterExternal.article, 'das', 'external update must refresh article input after trimmed commit');

  // Whitespace-only edit around unchanged value must not wedge pendingCommit either
  const commitCountBefore = commits.length;
  ctrl.setField('article', ' das ');
  ctrl.blur();
  assert.equal(commits.length, commitCountBefore, 'whitespace-only change around same article should be a no-op');
  pic = M.withEdit(pic, cur => ({
    ...cur,
    items: cur.items.map(it => (it.slot === 0 ? { ...it, article: 'der' } : it)),
  }));
  assert.equal(ctrl.syncItem(pic.items[0]).article, 'der');

  // Clearing article with spaces-only commits '' and echoes cleanly
  ctrl.setField('article', '   ');
  assert.equal(ctrl.blur(), true);
  await Promise.resolve();
  assert.equal(pic.items[0].article, '');
  ctrl.syncItem(pic.items[0]);
  pic = M.withEdit(pic, cur => ({
    ...cur,
    items: cur.items.map(it => (it.slot === 0 ? { ...it, article: 'die' } : it)),
  }));
  assert.equal(ctrl.syncItem(pic.items[0]).article, 'die');
});

// --- A5-7: Undo dismiss ("不再显示") must restore doneSlots for dismissed item(s) ---
await test('A5-7: undoing single and batch dismiss restores doneSlots alongside items', async () => {
  let pic = {
    image: '0123456789abcdef0123456789abcdef.jpg',
    items: [
      { slot: 0, word: 'kettle', meaning: '水壶', box: [0, 0, 100, 100] },
      { slot: 1, word: 'mug', meaning: '马克杯', box: [100, 100, 200, 200] },
      { slot: 2, word: 'spoon', meaning: '勺子', box: [200, 200, 300, 300] },
    ],
    doneSlots: [0, 2],
    nextSlot: 3,
    rev: 0,
    level: 'daily',
  };
  let selectedSlot = 0;
  // Serialize applyEdit like real IndexedDB transactions
  let chain = Promise.resolve();
  const applyEdit = fn => {
    const p = chain.then(() => { pic = M.withEdit(pic, fn); });
    chain = p.catch(() => {});
    return p;
  };
  const renderDismiss = (protectedSlots = new Set()) => M.__runHook(() => M.usePictureDismiss({
    lang: 'en',
    activeItems: pic.items.filter(it => !it.gone),
    isProtected: s => protectedSlots.has(s),
    hasAnyCard: protectedSlots.size > 0,
    editing: false,
    applyEdit,
    selectedSlot,
    setSelectedSlot: s => { selectedSlot = s; },
    sayWord: () => {},
    sayToast: () => {},
  }));

  // 1) Single dismiss of done slot 0 -> doneSlots loses 0 -> undo restores slot 0 AND doneSlots [0, 2]
  let h = renderDismiss();
  h.dismissOne(pic.items[0]);
  await chain;
  assert.deepEqual(pic.items.map(i => i.slot), [1, 2]);
  assert.deepEqual(pic.doneSlots, [2]);

  h = renderDismiss();
  assert.ok(h.undoView, 'undo toast should be visible');
  h.undoView.props.onUndo();
  await chain;
  assert.deepEqual(pic.items.map(i => i.slot), [0, 1, 2]);
  assert.deepEqual(pic.doneSlots, [0, 2], 'undoing dismissOne must restore doneSlots for slot 0');

  // 2) Same-frame undo (undo invoked BEFORE applyEdit finishes) still restores doneSlots!
  h = renderDismiss();
  h.dismissOne(pic.items[0]);
  h = renderDismiss();
  h.undoView.props.onUndo();
  await chain;
  assert.deepEqual(pic.items.map(i => i.slot), [0, 1, 2]);
  assert.deepEqual(pic.doneSlots, [0, 2], 'same-frame undo must also restore doneSlots');

  // 3) Batch dismiss (keepOnlyAdded keeping protected slot 1, dismissing done slots 0 & 2) -> undo restores both
  h = renderDismiss(new Set([1]));
  h.keepOnlyAdded();
  await chain;
  assert.deepEqual(pic.items.map(i => i.slot), [1]);
  assert.equal(pic.doneSlots, undefined);

  h = renderDismiss(new Set([1]));
  h.undoView.props.onUndo();
  await chain;
  assert.deepEqual(pic.items.map(i => i.slot), [0, 1, 2]);
  assert.deepEqual(pic.doneSlots, [0, 2], 'undoing keepOnlyAdded must restore all dismissed doneSlots');
});

// --- A5-8: Explore mode ArrowLeft with no selected box jumps to LAST item (not len-2) ---
await test('A5-8: ArrowLeft in explore mode with no box selected picks the last item, ArrowRight picks the first', async () => {
  const items = [
    { slot: 10, word: 'apple', meaning: '苹果', box: [0, 0, 100, 100] },
    { slot: 20, word: 'banana', meaning: '香蕉', box: [100, 100, 200, 200] },
    { slot: 30, word: 'cherry', meaning: '樱桃', box: [200, 200, 300, 300] },
  ];
  let selectedSlot = null;
  const setSelectedSlot = next => {
    selectedSlot = typeof next === 'function' ? next(selectedSlot) : next;
  };
  const render = () => M.__runHook(() => M.usePictureSession({
    recordId: 'img-en-1',
    lang: 'en',
    activeItems: items,
    editing: false,
    drawing: false,
    defOpen: false,
    selectedSlot,
    setSelectedSlot,
    setEditing: () => {},
    setDrawing: () => {},
    closeDef: () => {},
    onAddReview: () => {},
  }));

  const fireKey = key => {
    let prevented = false;
    globalThis.window.dispatchEvent({
      type: 'keydown',
      key,
      isComposing: false,
      keyCode: 0,
      repeat: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      target: null,
      preventDefault() { prevented = true; },
      stopPropagation() {},
    });
    return prevented;
  };

  // No box selected -> ArrowLeft MUST select last item (slot 30), NOT second-to-last (slot 20)
  render();
  assert.equal(fireKey('ArrowLeft'), true);
  assert.equal(selectedSlot, 30, 'ArrowLeft with selectedSlot=null must jump to last item (slot 30)');

  // From last item (slot 30) -> ArrowLeft steps to slot 20
  render();
  fireKey('ArrowLeft');
  assert.equal(selectedSlot, 20);

  // Reset to null -> ArrowRight picks first item (slot 10)
  selectedSlot = null;
  render();
  fireKey('ArrowRight');
  assert.equal(selectedSlot, 10, 'ArrowRight with selectedSlot=null must pick first item (slot 10)');

  // From first item (slot 10) -> ArrowLeft wraps to last item (slot 30)
  render();
  fireKey('ArrowLeft');
  assert.equal(selectedSlot, 30, 'ArrowLeft from first item wraps to last item');

  // Stale selectedSlot not in activeItems -> ArrowLeft also picks last item (slot 30)
  selectedSlot = 999;
  render();
  fireKey('ArrowLeft');
  assert.equal(selectedSlot, 30, 'ArrowLeft with missing selectedSlot must pick last item');
});

// --- A9-6 (frontend): formatPictureError maps picture:heic_unsupported to localized picture.heicWinErr ---
await test('A9-6: formatPictureError maps picture:heic_unsupported to picture.heicWinErr in zh and en, keeping picture:heic:* mapped to importBadImage', async () => {
  M.setLang('zh');
  assert.equal(M.formatPictureError('picture:heic_unsupported'), M.t('picture.heicWinErr'));
  assert.equal(M.formatPictureError('picture:heic:sips failed'), M.t('picture.err.importBadImage'));

  M.setLang('en');
  const enMsg = M.formatPictureError('picture:heic_unsupported');
  assert.equal(enMsg, M.t('picture.heicWinErr'));
  assert.equal(/[\u4e00-\u9fff]/.test(enMsg), false, `English UI must not show Chinese: ${enMsg}`);
  assert.equal(M.formatPictureError('picture:heic:sips failed'), M.t('picture.err.importBadImage'));
  M.setLang('zh');
});

if (failed > 0) {
  console.error(`test-picture-fix: ${passed} passed, ${failed} failed`);
  process.exit(1);
}
console.log(`test-picture-fix: ${passed} passed`);
