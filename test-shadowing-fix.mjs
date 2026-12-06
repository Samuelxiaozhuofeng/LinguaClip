/**
 * Regression checks for A6-3: Studio single-line loop + three-step shadowing coexistence.
 * Verifies that starting shadowing recording or user playback within the 1s loop gap
 * cancels any pending loop timer and holds pageLoopHeld(), preventing the loop timer from
 * resuming main playback and cancelling the user's recording/playback, and releases cleanly
 * when shadowing finishes or unmounts.
 * Run with: node test-shadowing-fix.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};

const out = join(tmpdir(), `shadow-loop-fix-${process.pid}.mjs`);

const harnessPlugin = {
  name: 'shadow-loop-harness',
  setup(b) {
    // Minimal React hook runtime supporting two independent component trees (player & shadowing).
    b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-multi-shim', namespace: 'shim' }));
    b.onLoad({ filter: /^react-multi-shim$/, namespace: 'shim' }, () => ({
      loader: 'js',
      contents: `
        let cur = null;
        const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
        export function __createTree() {
          return { states: [], refs: [], cbs: [], effects: [], si: 0, ri: 0, ci: 0, ei: 0 };
        }
        export function __render(tree, fn) {
          const prev = cur;
          cur = tree;
          try {
            let out;
            for (let pass = 0; pass < 6; pass++) {
              tree.si = 0; tree.ri = 0; tree.ci = 0; tree.ei = 0;
              out = fn();
              let dirty = false;
              for (const e of tree.effects) {
                if (e && e.pending) {
                  e.pending = false;
                  e.cleanup?.();
                  e.cleanup = e.cb() || undefined;
                  dirty = true;
                }
              }
              if (!dirty) break;
            }
            return out;
          } finally {
            cur = prev;
          }
        }
        export function __unmount(tree) {
          for (const e of tree.effects) e?.cleanup?.();
          tree.states = []; tree.refs = []; tree.cbs = []; tree.effects = [];
        }
        export const useState = init => {
          const t = cur;
          const i = t.si++;
          if (!(i in t.states)) t.states[i] = typeof init === 'function' ? init() : init;
          return [t.states[i], v => { t.states[i] = typeof v === 'function' ? v(t.states[i]) : v; }];
        };
        export const useRef = init => {
          const t = cur;
          const i = t.ri++;
          if (!(i in t.refs)) t.refs[i] = { current: init };
          return t.refs[i];
        };
        export const useCallback = (fn, deps) => {
          const t = cur;
          const i = t.ci++;
          const prev = t.cbs[i];
          if (prev && sameDeps(deps, prev.deps)) return prev.fn;
          t.cbs[i] = { fn, deps };
          return fn;
        };
        export const useEffect = (cb, deps) => {
          const t = cur;
          const i = t.ei++;
          const prev = t.effects[i];
          const changed = !prev || !deps || !sameDeps(deps, prev.deps);
          if (changed) t.effects[i] = { cb, deps, cleanup: prev?.cleanup, pending: true };
        };
        export const useSyncExternalStore = (_s, g) => g();
        export const useMemo = (fn) => fn();
      `,
    }));

    // Controllable recorder stub so tests can pause inside getUserMedia (async init window) and stop cleanly.
    b.onResolve({ filter: /^\.\.\/utils\/recorder$/ }, () => ({ path: 'recorder-stub', namespace: 'shim' }));
    b.onLoad({ filter: /^recorder-stub$/, namespace: 'shim' }, () => ({
      loader: 'js',
      contents: `
        export let __startGate = null;
        export let __cancelCount = 0;
        export const __setStartGate = p => { __startGate = p; };
        export const __resetRecStub = () => { __startGate = null; __cancelCount = 0; };
        export async function startRecording(opts = {}) {
          if (opts.signal?.aborted) throw new Error('mic:aborted');
          await opts.beforeOpenMic?.();
          if (__startGate) await __startGate;
          if (opts.signal?.aborted) throw new Error('mic:aborted');
          return {
            async stop() {
              return {
                wav: new Uint8Array([82, 73, 70, 70]),
                blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }),
                samples16k: new Float32Array(1600),
                durationSec: 1.0,
                envelope: [0.3, 0.5, 0.4],
                stopReason: 'manual',
              };
            },
            async cancel() { __cancelCount++; },
          };
        }
      `,
    }));

    b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
    b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
      loader: 'js',
      contents: `const noop = async () => null; export const invoke = noop, convertFileSrc = p => p, fetch = globalThis.fetch, homeDir = async () => '', join = async (...p) => p.join('/'), getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} }), getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: noop }), listen = async () => () => {}, open = noop, save = noop, openUrl = noop, revealItemInDir = noop, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => '', check = noop, relaunch = noop, getVersion = async () => '0.12.0';`,
    }));
  },
};

await build({
  stdin: {
    contents: `
      export { useVideoPlayer } from './hooks/useVideoPlayer';
      export { useShadowing } from './hooks/useShadowing';
      export { PracticeMode, LearningMode, BlurPlaybackMode } from './types';
      export { setLoopOn, setLoopTimes, pageLoopHeld } from './utils/loop';
      export { __createTree, __render, __unmount } from 'react';
      export { __setStartGate, __resetRecStub, __cancelCount } from '../utils/recorder';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [harnessPlugin],
});

const M = await import(out);

// Mock timers, rAF, URL.createObjectURL/revokeObjectURL, Audio, window.
const timeouts = new Map();
let nextTid = 1;
const intervals = new Map();
let nextIid = 1;
let rafCb = null;
const audioInstances = [];

const prevWindow = globalThis.window;
const prevRaf = globalThis.requestAnimationFrame;
const prevCaf = globalThis.cancelAnimationFrame;
const prevAudio = globalThis.Audio;
const prevCreateUrl = URL.createObjectURL;
const prevRevokeUrl = URL.revokeObjectURL;

globalThis.window = {
  setTimeout: (fn, ms) => { const id = nextTid++; timeouts.set(id, { fn, ms }); return id; },
  clearTimeout: id => { timeouts.delete(id); },
  setInterval: (fn, ms) => { const id = nextIid++; intervals.set(id, { fn, ms }); return id; },
  clearInterval: id => { intervals.delete(id); },
  addEventListener: () => {},
  removeEventListener: () => {},
};
globalThis.requestAnimationFrame = cb => { rafCb = cb; return 1; };
globalThis.cancelAnimationFrame = () => { rafCb = null; };
URL.createObjectURL = () => 'blob:mock-shadow-rec';
URL.revokeObjectURL = () => {};
globalThis.Audio = function FakeAudio(url) {
  const a = {
    src: url,
    currentTime: 0,
    paused: true,
    onended: null,
    onerror: null,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
  audioInstances.push(a);
  return a;
};

function makeFakeVideo() {
  const listeners = new Map();
  return {
    currentTime: 0,
    duration: 20,
    paused: true,
    volume: 1,
    playbackRate: 1,
    defaultPlaybackRate: 1,
    dataset: {},
    playCount: 0,
    play() {
      this.paused = false;
      this.playCount++;
      for (const fn of listeners.get('play') ?? []) fn();
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
      for (const fn of listeners.get('pause') ?? []) fn();
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      listeners.get(ev)?.delete(fn);
    },
    emit(ev) {
      for (const fn of listeners.get(ev) ?? []) fn();
    },
  };
}

function flushTimeouts() {
  const batch = [...timeouts.entries()];
  for (const [id, item] of batch) {
    if (!timeouts.has(id)) continue;
    timeouts.delete(id);
    item.fn();
  }
}

store.set('linguaclip_practice_config', JSON.stringify({ shadowing: true }));
M.setLoopOn(true);
M.setLoopTimes(0);

const line = { id: 1, startTime: 0, endTime: 2, text: 'Hello world' };
const subtitles = [line];

try {
  // --- Case 1: Start recording within 1s loop gap (Studio wiring) ---
  {
    M.__resetRecStub();
    timeouts.clear();
    const playerTree = M.__createTree();
    const shadowTree = M.__createTree();
    const video = makeFakeVideo();
    let mode = M.PracticeMode.LISTENING;
    let player;
    let shadow;

    const renderAll = () => {
      player = M.__render(playerTree, () => M.useVideoPlayer({
        videoRef: { current: video },
        subtitles,
        currentSubtitleIndex: 0,
        mode,
        shouldAutoAdvance: false,
        learningMode: M.LearningMode.DICTATION,
        onModeChange: next => { mode = next; },
      }));
      shadow = M.__render(shadowTree, () => M.useShadowing({
        line,
        lang: 'en',
        playing: player.isPlaying,
        onPauseMain: () => { if (player.isPlaying) player.togglePlay(); else video.pause(); },
        onPlayOriginal: () => player.handleReplayCurrent(false, 0, undefined, true),
      }));
    };

    // Initial render: line starts playing.
    renderAll();
    assert.equal(player.isPlaying, true, 'line auto-plays on mount');
    assert.equal(video.paused, false);

    // Line reaches endTime -> pauses video, switches to INPUT, and schedules 1s loop timer.
    video.currentTime = 2.05;
    video.emit('timeupdate');
    renderAll();
    assert.equal(player.isPlaying, false, 'paused at line end');
    assert.equal(video.paused, true);
    assert.equal(mode, M.PracticeMode.INPUT);
    assert.equal(timeouts.size, 1, '1s single-line loop timer scheduled after line end');

    // Within 1s: user starts recording. Hold getUserMedia open first to also test the async init window!
    let releaseMic;
    M.__setStartGate(new Promise(r => { releaseMic = r; }));
    const startPromise = shadow.startRec();
    await Promise.resolve();

    // Even if 1s elapses while mic is still opening, loop MUST NOT resume main playback!
    const playsBefore = video.playCount;
    flushTimeouts();
    renderAll();
    assert.equal(video.playCount, playsBefore, 'A6-3: loop timer must NOT fire during async mic startup');
    assert.equal(video.paused, true, 'A6-3: video stays paused during async mic startup');

    // Mic finishes opening -> phase enters 'recording' and pageLoopHeld() must be true.
    releaseMic();
    await startPromise;
    renderAll();
    assert.equal(shadow.phase, 'recording', 'A6-3: recording stays active');
    assert.equal(M.pageLoopHeld(), true, 'A6-3: pageLoopHeld() is true while recording');

    // Stop recording -> phase becomes 'ready', pageLoopHeld() releases to false.
    await shadow.stopRec();
    renderAll();
    assert.equal(shadow.phase, 'ready', 'recording finished cleanly');
    assert.equal(M.pageLoopHeld(), false, 'A6-3: pageLoopHeld() released after recording stops');

    // --- Case 2: Replay original, line ends -> 1s loop timer scheduled -> user clicks playMine within 1s ---
    shadow.playOriginal();
    renderAll();
    assert.equal(player.isPlaying, true, 'playOriginal starts video');
    video.currentTime = 2.05;
    video.emit('timeupdate');
    renderAll();
    assert.equal(timeouts.size, 1, '1s loop timer scheduled after playOriginal ends');

    shadow.playMine();
    await Promise.resolve();
    await Promise.resolve();
    renderAll();
    assert.equal(shadow.playingMine, true, 'playMine started');
    assert.equal(M.pageLoopHeld(), true, 'A6-3: pageLoopHeld() is true during playMine');

    const playsDuringMine = video.playCount;
    flushTimeouts();
    renderAll();
    assert.equal(video.playCount, playsDuringMine, 'A6-3: loop timer must NOT interrupt playMine');
    assert.equal(shadow.playingMine, true, 'A6-3: playMine remains playing');

    // User playback ends naturally -> pageLoopHeld() releases to false.
    const a = audioInstances[audioInstances.length - 1];
    a.onended();
    renderAll();
    assert.equal(shadow.playingMine, false);
    assert.equal(M.pageLoopHeld(), false, 'A6-3: pageLoopHeld() released when playMine ends');

    // --- Case 3: Normal looping resumes once shadowing is idle/ready ---
    player.handleReplayCurrent();
    renderAll();
    video.currentTime = 2.05;
    video.emit('timeupdate');
    renderAll();
    assert.equal(timeouts.size, 1, 'normal loop timer schedules again after shadowing finishes');
    const playsBeforeLoop = video.playCount;
    flushTimeouts();
    renderAll();
    assert.equal(video.playCount, playsBeforeLoop + 1, 'normal single-line loop replays when shadowing is not active');

    // --- Case 4: Unmounting while recording releases pageLoopHeld() (no permanent loop leak) ---
    M.__setStartGate(null);
    video.currentTime = 2.05;
    video.emit('timeupdate');
    renderAll();
    await shadow.startRec();
    renderAll();
    assert.equal(M.pageLoopHeld(), true, 'held during recording before unmount');
    M.__unmount(shadowTree);
    M.__unmount(playerTree);
    assert.equal(M.pageLoopHeld(), false, 'A6-3: unmount during recording MUST release pageLoopHeld()');
  }
} finally {
  globalThis.window = prevWindow;
  globalThis.requestAnimationFrame = prevRaf;
  globalThis.cancelAnimationFrame = prevCaf;
  globalThis.Audio = prevAudio;
  URL.createObjectURL = prevCreateUrl;
  URL.revokeObjectURL = prevRevokeUrl;
}

console.log('test-shadowing-fix ok');
