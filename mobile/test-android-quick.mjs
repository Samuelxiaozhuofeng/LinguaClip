/**
 * Android quick-fix regression guards (A8-1, A8-2, A8-4, A8-7):
 * - AndroidManifest declares RECORD_AUDIO + MODIFY_AUDIO_SETTINGS for WebView mic capture.
 * - Android CSP allows blob: in img-src for mobile picture scenes.
 * - CameraCapture ignores hidden transitions before stream is open (first-time permission dialog),
 *   still cancels & stops tracks when backgrounded after stream is open or unmounted mid-request.
 * - flushBgEventsToReview never writes FSRS cards for generated records, logs light vocab brain
 *   recall instead, and still acknowledges the background event.
 * Run with: node mobile/test-android-quick.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const failures = [];
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`  FAIL: ${name}\n    ${err?.message || err}`);
  }
}

// --- A8-1: AndroidManifest.xml must declare MODIFY_AUDIO_SETTINGS alongside RECORD_AUDIO ---
await test('A8-1 AndroidManifest declares RECORD_AUDIO and MODIFY_AUDIO_SETTINGS', () => {
  const manifest = readFileSync('src-tauri/gen/android/app/src/main/AndroidManifest.xml', 'utf8');
  assert.match(manifest, /uses-permission\s+android:name="android\.permission\.RECORD_AUDIO"/);
  assert.match(manifest, /uses-permission\s+android:name="android\.permission\.MODIFY_AUDIO_SETTINGS"/);
});

// --- A8-2: Android CSP img-src must allow blob: for mobile picture ObjectURLs ---
await test('A8-2 Android CSP img-src allows blob:', () => {
  const conf = JSON.parse(readFileSync('src-tauri/tauri.android.conf.json', 'utf8'));
  const csp = String(conf?.app?.security?.csp || '');
  const directives = new Map(
    csp.split(';').map(part => part.trim()).filter(Boolean).map(part => {
      const [dir, ...vals] = part.split(/\s+/);
      return [dir, vals];
    }),
  );
  const imgSrc = directives.get('img-src') || [];
  const mediaSrc = directives.get('media-src') || [];
  const scriptSrc = directives.get('script-src') || [];
  assert.ok(imgSrc.includes('blob:'), `expected img-src to include blob:, got: ${imgSrc.join(' ')}`);
  assert.ok(mediaSrc.includes('blob:'), `expected media-src to keep blob:, got: ${mediaSrc.join(' ')}`);
  assert.deepEqual(scriptSrc, ["'self'"], `expected script-src to remain 'self', got: ${scriptSrc.join(' ')}`);
});

// --- A8-4: CameraCapture first-time permission dialog visibilitychange lifecycle ---
const camOut = join(tmpdir(), `test-android-quick-cam-${process.pid}.mjs`);
await build({
  entryPoints: ['mobile/picture/CameraCapture.tsx'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  jsx: 'transform',
  tsconfigRaw: '{}',
  outfile: camOut,
  logLevel: 'error',
  plugins: [{
    name: 'cam-stubs',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'cam-stub' }));
      b.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide', namespace: 'cam-stub' }));
      b.onResolve({ filter: /\.\.\/\.\.\/utils\/i18n$/ }, () => ({ path: 'i18n', namespace: 'cam-stub' }));
      b.onResolve({ filter: /\.\.\/backClose$/ }, () => ({ path: 'back', namespace: 'cam-stub' }));
      b.onResolve({ filter: /\.\.\/ui$/ }, () => ({ path: 'ui', namespace: 'cam-stub' }));
      b.onLoad({ filter: /^react$/, namespace: 'cam-stub' }, () => ({
        contents: `
          export function useRef(init) {
            const h = globalThis.__CAM_HOOKS;
            const idx = h.refIdx++;
            if (idx === 0 && init === null && h.videoEl) return { current: h.videoEl };
            return { current: init };
          }
          export function useState(init) {
            const h = globalThis.__CAM_HOOKS;
            const idx = h.stateIdx++;
            let val = init;
            const set = next => {
              val = typeof next === 'function' ? next(val) : next;
              h.states.push({ idx, val });
            };
            return [val, set];
          }
          export function useEffect(fn) {
            globalThis.__CAM_HOOKS.effects.push(fn);
          }
          export default { createElement: () => null };
        `,
      }));
      b.onLoad({ filter: /^lucide$/, namespace: 'cam-stub' }, () => ({ contents: 'export const X = () => null;' }));
      b.onLoad({ filter: /^i18n$/, namespace: 'cam-stub' }, () => ({ contents: 'export const useT = () => k => k;' }));
      b.onLoad({ filter: /^back$/, namespace: 'cam-stub' }, () => ({ contents: 'export const useBackClose = () => {};' }));
      b.onLoad({ filter: /^ui$/, namespace: 'cam-stub' }, () => ({ contents: 'export const btnPlain = ""; export const btnPrimary = "";' }));
    },
  }],
});
const { CameraCapture } = await import(camOut);

function createCameraEnv(getUserMediaImpl) {
  const docListeners = new Map();
  const doc = {
    hidden: false,
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) { docListeners.get(ev)?.delete(fn); },
    fire(ev) { for (const fn of [...(docListeners.get(ev) || [])]) fn(); },
  };
  const videoListeners = new Map();
  const videoEl = {
    srcObject: null,
    videoWidth: 0,
    videoHeight: 0,
    readyState: 0,
    addEventListener(ev, fn) {
      if (!videoListeners.has(ev)) videoListeners.set(ev, new Set());
      videoListeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) { videoListeners.get(ev)?.delete(fn); },
    play() {
      return Promise.resolve().then(() => {
        this.videoWidth = 1280;
        this.videoHeight = 720;
        this.readyState = 2;
        for (const fn of [...(videoListeners.get('loadedmetadata') || [])]) fn();
      });
    },
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.document = doc;
  globalThis.window = globalThis;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: getUserMediaImpl } },
  });
  const hooks = { refIdx: 0, stateIdx: 0, states: [], effects: [], videoEl };
  globalThis.__CAM_HOOKS = hooks;
  let cancelCount = 0;
  CameraCapture({ onPhoto: () => {}, onCancel: () => { cancelCount++; }, onFallbackGallery: () => {} });
  const cleanup = hooks.effects[0]();
  const flush = () => new Promise(r => setTimeout(r, 10));
  const restore = () => {
    cleanup?.();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
  };
  return { doc, videoEl, hooks, getCancelCount: () => cancelCount, cleanup, flush, restore };
}

function makeFakeStream() {
  let stopped = 0;
  const track = { stop() { stopped++; } };
  return { stream: { getTracks: () => [track] }, getStopped: () => stopped };
}

await test('A8-4 CameraCapture survives permission dialog hidden->visible and cancels on real backgrounding', async () => {
  let resolveGum;
  const gumPromise = new Promise(r => { resolveGum = r; });
  const env = createCameraEnv(() => gumPromise);
  try {
    await env.flush();
    // 1. Permission dialog pauses Activity -> document.hidden becomes true before stream exists.
    env.doc.hidden = true;
    env.doc.fire('visibilitychange');
    assert.equal(env.getCancelCount(), 0, 'permission dialog hidden event must NOT cancel CameraCapture');

    // 2. User taps Allow -> getUserMedia resolves (even if onResume has not cleared document.hidden yet).
    const fake = makeFakeStream();
    resolveGum(fake.stream);
    await env.flush();
    env.doc.hidden = false;
    env.doc.fire('visibilitychange');
    await env.flush();

    assert.equal(env.getCancelCount(), 0, 'granting camera permission must NOT cancel CameraCapture');
    assert.equal(fake.getStopped(), 0, 'granted camera stream must NOT be stopped');
    assert.equal(
      env.hooks.states.some(s => s.idx === 0 && s.val === 'live'),
      true,
      `expected camera state to reach 'live', got: ${JSON.stringify(env.hooks.states)}`,
    );

    // 3. Genuine backgrounding after stream is live MUST stop stream and call onCancel.
    env.doc.hidden = true;
    env.doc.fire('visibilitychange');
    assert.equal(fake.getStopped(), 1, 'real backgrounding while live must stop camera track');
    assert.equal(env.getCancelCount(), 1, 'real backgrounding while live must call onCancel');
  } finally {
    env.restore();
  }
});

await test('A8-4 CameraCapture stops late stream if unmounted while permission dialog is open', async () => {
  let resolveGum;
  const gumPromise = new Promise(r => { resolveGum = r; });
  const env = createCameraEnv(() => gumPromise);
  try {
    await env.flush();
    env.cleanup();
    const fake = makeFakeStream();
    resolveGum(fake.stream);
    await env.flush();
    assert.equal(fake.getStopped(), 1, 'stream resolving after unmount must be stopped immediately');
    assert.equal(env.getCancelCount(), 0, 'unmount cleanup must not fire extra onCancel');
  } finally {
    env.restore();
  }
});

await test('A8-4 CameraCapture shows error fallback when permission is denied while hidden', async () => {
  let rejectGum;
  const gumPromise = new Promise((_, rej) => { rejectGum = rej; });
  const env = createCameraEnv(() => gumPromise);
  try {
    await env.flush();
    env.doc.hidden = true;
    env.doc.fire('visibilitychange');
    rejectGum(new Error('NotAllowedError'));
    await env.flush();
    assert.equal(env.getCancelCount(), 0, 'denied permission must show error fallback, not silently cancel');
    assert.equal(
      env.hooks.states.some(s => s.idx === 0 && s.val === 'error'),
      true,
      `expected camera state to reach 'error', got: ${JSON.stringify(env.hooks.states)}`,
    );
  } finally {
    env.restore();
  }
});

// --- A8-7: flushBgEventsToReview must skip addLine for generated records, log vocab brain, and still ack ---
const initOut = join(tmpdir(), `test-android-quick-init-${process.pid}.mjs`);
await build({
  entryPoints: ['mobile/platform/androidInit.android.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: initOut,
  logLevel: 'error',
  plugins: [{
    name: 'init-stubs',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: 'tauri-core', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\/androidBridge$/ }, () => ({ path: 'bridge', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\/desktop\.android$/ }, () => ({ path: 'desktop', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/\.\.\/utils\/clips$/ }, () => ({ path: 'clips', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/\.\.\/utils\/syncEngine$/ }, () => ({ path: 'sync', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/restoreClips$/ }, () => ({ path: 'rclips', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/settings\/ClipsSection$/ }, () => ({ path: 'csec', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\/ankiDroid$/ }, () => ({ path: 'anki', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/ankiDroidExport$/ }, () => ({ path: 'ankie', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/\.\.\/utils\/fileSystemAccess$/ }, () => ({ path: 'fsa', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/\.\.\/utils\/backup$/ }, () => ({ path: 'backup', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/\.\.\/utils\/review$/ }, () => ({ path: 'review', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/\.\.\/utils\/vocabBrain$/ }, () => ({ path: 'vocab', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/\.\.\/utils\/storage$/ }, () => ({ path: 'storage', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: 'store', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/phoneWays$/ }, () => ({ path: 'ways', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\.\/picture\/cleanupLegacy$/ }, () => ({ path: 'legacy', namespace: 'init-stub' }));
      b.onResolve({ filter: /^\.\/androidVerify\.android$/ }, () => ({ path: 'verify', namespace: 'init-stub' }));

      b.onLoad({ filter: /^tauri-core$/, namespace: 'init-stub' }, () => ({ contents: 'export const invoke = async () => null;' }));
      b.onLoad({ filter: /^bridge$/, namespace: 'init-stub' }, () => ({
        contents: `
          export const isAndroidNative = () => true;
          export const isAndroidDebug = () => false;
          export const onAndroidEvent = () => () => {};
          export const callAndroid = async (method, args = {}) => globalThis.__INIT_MOCK.callAndroid(method, args);
        `,
      }));
      b.onLoad({ filter: /^desktop$/, namespace: 'init-stub' }, () => ({ contents: 'export const clipsInfo = async () => null;' }));
      b.onLoad({ filter: /^clips$/, namespace: 'init-stub' }, () => ({
        contents: 'export const fillClips=()=>{};export const getClipProgress=()=>null;export const registerExtraKeptClips=()=>{};export const retryClips=()=>{};export const startClips=()=>{};export const subscribeClips=()=>()=>{};',
      }));
      b.onLoad({ filter: /^sync$/, namespace: 'init-stub' }, () => ({ contents: 'export const createSyncExtraKeptClipsProvider = () => async () => [];' }));
      b.onLoad({ filter: /^rclips$/, namespace: 'init-stub' }, () => ({ contents: 'export const readRestoreKeptClips = async () => [];' }));
      b.onLoad({ filter: /^csec$/, namespace: 'init-stub' }, () => ({ contents: 'export const registerClipsRuntime = () => {};' }));
      b.onLoad({ filter: /^anki$/, namespace: 'init-stub' }, () => ({ contents: 'export const dummy = 0;' }));
      b.onLoad({ filter: /^ankie$/, namespace: 'init-stub' }, () => ({ contents: 'export const exportToAnkiDroid = async () => null;' }));
      b.onLoad({ filter: /^fsa$/, namespace: 'init-stub' }, () => ({
        contents: 'export const getVideoFromDB = async id => globalThis.__INIT_MOCK.videos.get(id) ?? null;',
      }));
      b.onLoad({ filter: /^backup$/, namespace: 'init-stub' }, () => ({ contents: 'export const PENDING_KEY = "linguaclip_restore_pending";' }));
      b.onLoad({ filter: /^review$/, namespace: 'init-stub' }, () => ({
        contents: 'export const addLine = async (ref, reason) => { globalThis.__INIT_MOCK.addedLines.push({ ref, reason }); };',
      }));
      b.onLoad({ filter: /^vocab$/, namespace: 'init-stub' }, () => ({
        contents: `
          export const inferVideoLang = rec => rec.lang || null;
          export const recordVocabListenMissed = async (lang, text, now, ifNewer) => {
            const m = globalThis.__INIT_MOCK;
            m.vocabCalls?.push({ lang, text, now, ifNewer });
            if (m.vocabFailures > 0) { m.vocabFailures--; throw new Error('idb write failed'); }
            m.vocabMissed.push({ lang, text });
          };
        `,
      }));
      b.onLoad({ filter: /^storage$/, namespace: 'init-stub' }, () => ({ contents: 'export const setWatchPos = () => {};' }));
      b.onLoad({ filter: /^store$/, namespace: 'init-stub' }, () => ({ contents: 'export const RESTORE_LOCK = "linguaclip_restore_lock";' }));
      b.onLoad({ filter: /^ways$/, namespace: 'init-stub' }, () => ({ contents: 'export const getPhoneLastWay = () => null;' }));
      b.onLoad({ filter: /^legacy$/, namespace: 'init-stub' }, () => ({ contents: 'export const cleanupLegacyAndroidPictureVideos = async () => {};' }));
      b.onLoad({ filter: /^verify$/, namespace: 'init-stub' }, () => ({ contents: 'export const runPhase0Verification = async () => {};' }));
    },
  }],
});

const lsStore = new Map();
globalThis.localStorage = {
  getItem: k => (lsStore.has(k) ? lsStore.get(k) : null),
  setItem: (k, v) => { lsStore.set(k, String(v)); },
  removeItem: k => { lsStore.delete(k); },
};
const { flushBgEventsToReview } = await import(initOut);

await test('A8-7 flushBgEventsToReview skips FSRS addLine for generated records, logs vocab brain, and acks', async () => {
  const acked = [];
  const addedLines = [];
  const vocabMissed = [];
  const events = [
    {
      id: 'ev-gen-1',
      type: 'mark_missed',
      mediaId: 'gen-ep-1',
      source: '/media/gen-ep-1.mp3',
      index: 0,
      startMs: 1000,
      endMs: 3500,
      positionMs: 2000,
      text: 'This is an AI-generated story sentence.',
      ts: 1700000001000,
    },
    {
      id: 'ev-real-1',
      type: 'mark_missed',
      mediaId: 'real-ep-1',
      source: '/media/real-ep-1.mp3',
      index: 1,
      startMs: 4000,
      endMs: 7000,
      positionMs: 5000,
      text: 'This is a real podcast sentence.',
      ts: 1700000002000,
    },
    {
      id: 'ev-del-1',
      type: 'mark_missed',
      mediaId: 'deleted-ep',
      source: '/media/deleted-ep.mp3',
      index: 0,
      startMs: 0,
      endMs: 1000,
      positionMs: 500,
      text: 'Gone episode line.',
      ts: 1700000003000,
    },
  ];
  const videos = new Map([
    ['gen-ep-1', { id: 'gen-ep-1', displayName: 'AI Story', videoFileName: 'gen-ep-1.mp3', videoPath: '/media/gen-ep-1.mp3', lang: 'en', generated: true }],
    ['real-ep-1', { id: 'real-ep-1', displayName: 'Real Podcast', videoFileName: 'real-ep-1.mp3', videoPath: '/media/real-ep-1.mp3', lang: 'en' }],
  ]);
  globalThis.__INIT_MOCK = {
    videos,
    addedLines,
    vocabMissed,
    async callAndroid(method, args) {
      if (method === 'playback.peekBgEvents') return { events };
      if (method === 'playback.ackBgEvents') { acked.push(...(args.ids || [])); return { ok: true }; }
      throw new Error(`unexpected method: ${method}`);
    },
  };

  const total = await flushBgEventsToReview();
  assert.equal(total, 3, 'all three events (generated, real, deleted) must be acked');
  assert.deepEqual(acked, ['ev-gen-1', 'ev-real-1', 'ev-del-1'], 'ackBgEvents must include generated event id');
  assert.equal(addedLines.length, 1, 'only the non-generated record may write an FSRS line card');
  assert.equal(addedLines[0].ref.videoId, 'real-ep-1');
  assert.equal(addedLines[0].reason, 'missed');
  assert.deepEqual(vocabMissed, [{ lang: 'en', text: 'This is an AI-generated story sentence.' }],
    'generated record must log lightweight vocab brain recall');
});

await test('A8-7 generated event: failed vocab write is not acked and retries next flush with its own time', async () => {
  const acked = [];
  const vocabCalls = [];
  const ev = {
    id: 'ev-gen-retry', type: 'mark_missed', mediaId: 'gen-ep-2', source: '/media/gen-ep-2.mp3', index: 0,
    startMs: 0, endMs: 1000, positionMs: 500, text: 'Generated retry sentence.', ts: 1700000009000,
  };
  let pending = [ev];
  globalThis.__INIT_MOCK = {
    videos: new Map([['gen-ep-2', { id: 'gen-ep-2', displayName: 'AI', videoFileName: 'g.mp3', lang: 'en', generated: true }]]),
    addedLines: [],
    vocabMissed: [],
    vocabCalls,
    vocabFailures: 1,
    async callAndroid(method, args) {
      if (method === 'playback.peekBgEvents') return { events: pending };
      if (method === 'playback.ackBgEvents') { acked.push(...(args.ids || [])); pending = pending.filter(e => !args.ids.includes(e.id)); return { ok: true }; }
      throw new Error(`unexpected method: ${method}`);
    },
  };
  assert.equal(await flushBgEventsToReview(), 0);
  assert.deepEqual(acked, [], 'A8-7: a failed vocab write must leave the event in the native queue');
  assert.equal(await flushBgEventsToReview(), 1);
  assert.deepEqual(acked, ['ev-gen-retry'], 'A8-7: the next flush writes and acks it');
  assert.equal(globalThis.__INIT_MOCK.vocabMissed.length, 1);
  assert.deepEqual(vocabCalls.map(c => [c.now, c.ifNewer]), [[ev.ts, true], [ev.ts, true]],
    'A8-7: applied at the event time, only over older listen state (replay-safe)');
});

if (failures.length > 0) {
  console.error(`\nFAILED (${failures.length}): mobile/test-android-quick`);
  process.exit(1);
}
console.log('PASS: mobile/test-android-quick');
