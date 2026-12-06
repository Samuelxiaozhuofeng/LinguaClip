// A8-5 & A8-9 checks:
// 1) Android audioEngine hot-takeover only keeps playing on autoPlay:true (Listen -> Listen);
//    non-listen ways (autoPlay:false) pause + clear listen rules + seek(startSec).
// 2) Cross-engine bridge serialization & instance ownership so an old engine's pause/dispose
//    never lands after or stops a newly mounted engine's playback.
// 3) Android Kotlin temp ownership guard: only the writer deletes its temp; commits replace atomically.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `engine-takeover-${process.pid}.mjs`);
const stub = {
  name: 'stub-bridge-stateful',
  setup(b) {
    b.onResolve({ filter: /^\.\/(androidBridge|androidInit\.android)$/ }, a => ({ path: a.path, namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, a => ({
      loader: 'js',
      contents: a.path.includes('androidInit')
        ? 'export const consumePendingAndroidBgMarks = () => []; export const subscribeAndroidBgMarks = () => () => {};'
        : `
          export const calls = [];
          export const callArgs = [];
          export const nativeState = {
            playing: false,
            playbackState: 3,
            positionMs: 0,
            durationMs: 120000,
            rate: 1,
            mediaId: '',
            gen: 1,
            source: '',
            cueIndex: 0,
            timelineSize: 0,
            sectionEndMs: -1,
            sectionStopDriftMs: -1,
            autoPause: false,
            autoPauseCueIdx: -1,
            auxPlaying: false,
            hasMediaSession: true,
            loop: undefined,
          };
          export const gates = new Map();
          export function gateMethod(method) {
            let release;
            const p = new Promise(r => { release = r; });
            gates.set(method, p);
            return () => { gates.delete(method); release(); };
          }
          export const isAndroidNative = () => true;
          // Native events, as PlaybackService.kt sends them: pause (isPlaying listener), seek and
          // setRate each emit a playbackState snapshot of the player at that moment.
          const listeners = new Map();
          export const onAndroidEvent = (name, fn) => {
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name).add(fn);
            return () => listeners.get(name)?.delete(fn);
          };
          const emitNative = (name, payload) => { for (const fn of [...(listeners.get(name) ?? [])]) fn(payload); };
          const EMITS = { 'playback.pause': 'pause', 'playback.seek': 'seeked', 'playback.setRate': 'rate' };
          export const callAndroid = async (m, args = {}) => {
            calls.push(m);
            callArgs.push([m, args]);
            const g = gates.get(m);
            if (g) await g;
            if (m === 'playback.load') {
              nativeState.mediaId = args.mediaId ?? '';
              nativeState.source = args.source ?? '';
              nativeState.positionMs = args.startMs ?? 0;
              nativeState.playing = !!args.autoPlay;
              nativeState.rate = args.rate ?? 1;
              nativeState.gen += 1;
              nativeState.loop = undefined;
              nativeState.autoPause = false;
            } else if (m === 'playback.play') {
              nativeState.playing = true;
            } else if (m === 'playback.pause') {
              nativeState.playing = false;
            } else if (m === 'playback.seek') {
              nativeState.positionMs = args.positionMs ?? 0;
            } else if (m === 'playback.setRate') {
              nativeState.rate = args.rate ?? 1;
            } else if (m === 'playback.clearLoop') {
              nativeState.loop = undefined;
            } else if (m === 'playback.setAutoPause') {
              nativeState.autoPause = !!args.enabled;
            }
            if (EMITS[m]) emitNative('playbackState', { ...nativeState, reason: EMITS[m] });
            return { ...nativeState };
          };
        `,
    }));
  },
};

await build({
  stdin: {
    contents: "export * from './mobile/platform/audioEngine.android.ts'; export { calls, callArgs, nativeState, gateMethod } from './androidBridge';",
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'silent',
  plugins: [stub],
});
const M = await import(out);

const resetStub = (overrides = {}) => {
  M.calls.length = 0;
  M.callArgs.length = 0;
  Object.assign(M.nativeState, {
    playing: false,
    playbackState: 3,
    positionMs: 0,
    durationMs: 120000,
    rate: 1,
    mediaId: 'ep1',
    gen: 7,
    source: '/media/ep1.m4a',
    loop: undefined,
    autoPause: false,
    ...overrides,
  });
};

const flush = (ms = 20) => new Promise(r => setTimeout(r, ms));

// 1. A8-5: Switching from Listen to Dictation/Reader (autoPlay: false) while same episode is playing
//    must NOT stay playing; it must pause, clear listen rules, and seek to startSec.
{
  resetStub({
    playing: true,
    positionMs: 30000,
    loop: { startMs: 25000, endMs: 32000, remaining: 2, completedLoops: 1, maxDriftMs: 5, lastDriftMs: 5, waitingGap: false },
    autoPause: true,
  });
  let loadedArgs = null;
  let loadedCount = 0;
  const seenTimes = [];
  const eng = M.createAudioEngine({
    onState: st => { seenTimes.push(st.time); },
    onLoaded: (dur, t0) => { loadedArgs = { dur, t0 }; loadedCount++; },
  });
  await eng.load({
    source: '/media/ep1.m4a',
    mediaId: 'ep1',
    title: 'Ep 1',
    artist: 'Show',
    startSec: 12.5,
    autoPlay: false,
    rate: 0.75,
    cues: [{ id: 1, startMs: 12500, endMs: 16000, text: 'hello' }],
    stopsSec: [],
  });
  assert.equal(M.nativeState.playing, false, 'A8-5: autoPlay:false load must pause playing episode');
  assert.equal(M.nativeState.positionMs, 12500, 'A8-5: autoPlay:false load must seek to startSec');
  assert.equal(M.nativeState.loop, undefined, 'A8-5: autoPlay:false load must clear listen loop');
  assert.equal(M.nativeState.autoPause, false, 'A8-5: autoPlay:false load must clear listen autoPause');
  assert.ok(M.calls.includes('playback.pause'), 'A8-5: playback.pause must be called');
  const seekCall = M.callArgs.find(([m]) => m === 'playback.seek');
  assert.ok(seekCall && seekCall[1].positionMs === 12500, 'A8-5: playback.seek(startSec) must be called');
  assert.equal(eng.getState().playing, false, 'A8-5: engine state must report playing:false');
  assert.equal(eng.getState().time, 12.5, 'A8-5: engine state must report startSec');
  assert.deepEqual(loadedArgs, { dur: 120, t0: 12.5 }, 'A8-5: onLoaded must report duration and startSec');
  assert.equal(loadedCount, 1, 'A8-5: onLoaded fires once');
  assert.ok(!seenTimes.includes(30), 'A8-5: the old position (30s) is never published while taking over');
  eng.dispose();
}

// 2. A8-5: Listen resuming Listen (autoPlay: true) while same episode is playing preserves hot takeover.
{
  resetStub({ playing: true, positionMs: 45000 });
  let loadedArgs = null;
  const eng = M.createAudioEngine({
    onState: () => {},
    onLoaded: (dur, t0) => { loadedArgs = { dur, t0 }; },
  });
  await eng.load({
    source: '/media/ep1.m4a',
    mediaId: 'ep1',
    title: 'Ep 1',
    artist: 'Show',
    startSec: 0,
    autoPlay: true,
    rate: 1.25,
    cues: [{ id: 1, startMs: 0, endMs: 5000, text: 'a' }],
    stopsSec: [60],
  });
  assert.equal(M.nativeState.playing, true, 'Listen -> Listen hot takeover must stay playing');
  assert.equal(M.nativeState.positionMs, 45000, 'Listen -> Listen hot takeover must keep current position');
  assert.ok(!M.calls.includes('playback.pause'), 'Listen -> Listen must not pause');
  assert.ok(!M.calls.includes('playback.load'), 'Listen -> Listen must not hard-reload');
  assert.deepEqual(loadedArgs, { dur: 120, t0: 45 });
  eng.dispose();
}

// 3. A8-5: Unmounting old engine's pause must finish strictly BEFORE new engine's play starts
//    (preventing LinguaBridge CachedThreadPool from reordering a late dispose pause after new play).
{
  resetStub({ playing: true });
  const releaseSeek = M.gateMethod('playback.seek');
  const releasePause = M.gateMethod('playback.pause');

  const old = M.createAudioEngine({ onState: () => {} });
  old.seek(5, true); // enters bridge and blocks on releaseSeek
  await flush(5);
  old.pause();
  old.dispose();

  const next = M.createAudioEngine({ onState: () => {} });
  next.play();

  // Release seek; old's pause should now start, while next.play MUST wait until pause finishes!
  releaseSeek();
  await flush(10);
  assert.ok(M.calls.includes('playback.pause'), 'old pause must be dispatched after old seek');
  assert.ok(!M.calls.includes('playback.play'), 'new play must NOT start while old pause is still in flight');

  releasePause();
  await flush(10);
  assert.deepEqual(M.calls, ['playback.seek', 'playback.pause', 'playback.play']);
  assert.equal(M.nativeState.playing, true, 'new engine must end up playing after old pause completes');
  next.dispose();
}

// 4. A8-5: Late old.pause() / old.dispose() after a new engine has taken ownership must NOT stop new engine.
{
  resetStub({ playing: false });
  const old = M.createAudioEngine({ onState: () => {} });
  const next = M.createAudioEngine({ onState: () => {} });
  next.play();
  await flush(10);
  assert.equal(M.nativeState.playing, true, 'precondition: new engine is playing');

  M.calls.length = 0;
  old.pause();
  old.dispose();
  await flush(10);
  assert.ok(!M.calls.includes('playback.pause'), 'late pause from superseded engine must be ignored');
  assert.equal(M.nativeState.playing, true, 'new engine must stay playing');
  next.dispose();
}

// 4b. A8-5: switching ways — the old engine's queued pause lands after the new engine called load():
//     that pause's native snapshot (old position, 30s) must not become the new page's onLoaded.
{
  resetStub({ playing: true, positionMs: 30000 });
  const releasePause = M.gateMethod('playback.pause');
  const old = M.createAudioEngine({ onState: () => {} });
  old.pause();
  old.dispose();
  const seenTimes = [];
  const loadedCalls = [];
  const next = M.createAudioEngine({
    onState: st => { seenTimes.push(st.time); },
    onLoaded: (dur, t0) => { loadedCalls.push({ dur, t0 }); },
  });
  const loading = next.load({
    source: '/media/ep1.m4a', mediaId: 'ep1', title: 'Ep 1', artist: 'Show',
    startSec: 12.5, autoPlay: false, rate: 1, cues: [], stopsSec: [],
  });
  await flush(5);
  releasePause();
  await loading;
  await flush(10);
  assert.deepEqual(loadedCalls, [{ dur: 120, t0: 12.5 }], 'A8-5: old engine pause snapshot must not fire the new engine onLoaded');
  assert.ok(!seenTimes.includes(30), 'A8-5: the old position (30s) is never published to the new page');
  next.dispose();
}

// 5. A8-9: temp files belong to the task that creates them. The import <id> and repick-<id> share
//    mediaDir/<id>, so the service must never delete by name on cancel / timeout / reconcile (that
//    unlinked a running job's <id>.mp3.tmp and then lost the old MP3); writers delete their own temp
//    on failure and commit with an atomic same-directory replace that keeps the old file on failure.
//    Behaviour of the commit itself: JUnit MediaFileCommitTest (gradle :app:testArm64DebugUnitTest).
{
  const ktDir = join(process.cwd(), 'src-tauri/gen/android/app/src/main/java/com/linguaclip/app');
  const read = f => readFileSync(join(ktDir, f), 'utf8');
  const procService = read('MediaProcessingService.kt');
  assert.ok(!/\.delete\(\)|cleanupJobTemps|cleanupFiles|jobTmpFiles/.test(procService), 'A8-9: MediaProcessingService must not delete temp files (cancel only raises the flag)');
  assert.match(procService, /fun runOnWorker\(\s*jobId: String,\s*task:/, 'A8-9: runOnWorker registers no temp candidates');
  assert.ok(!existsSync(join(ktDir, 'MediaTempCleanup.kt')), 'A8-9: no name-based temp sweeper');

  const commit = read('MediaFileCommit.kt');
  assert.match(commit, /tmp\.renameTo\(dest\)/);
  assert.ok(!/dest\.delete\(\)/.test(commit), 'A8-9: commit never deletes the old target first');
  const writers = { 'MediaBridge.kt': 1, 'AudioEncodeUtil.kt': 2, 'MediaExtractorHelper.kt': 1, 'MediaWavDecoder.kt': 1 };
  for (const [f, n] of Object.entries(writers)) {
    const src = read(f);
    assert.equal((src.match(/MediaFileCommit\.replace\(tmp, dest, /g) || []).length, n, `A8-9: ${f} commits through MediaFileCommit`);
    assert.ok(!/dest\.exists\(\)\) dest\.delete\(\)/.test(src), `A8-9: ${f} must not delete the old target before the rename`);
    assert.ok(/catch \(e: Exception\) \{[\s\S]{0,120}tmp\.delete\(\)/.test(src), `A8-9: ${f} deletes its own temp on failure / cancel`);
  }
  // Per-call nanoTime names stay (concurrent cuts of one clip must not collide).
  const nanoPattern = /\$\{dest\.absolutePath\}\.\$\{System\.nanoTime\(\)\}\.tmp/g;
  assert.equal((read('AudioEncodeUtil.kt').match(nanoPattern) || []).length, 2);
  assert.equal((read('MediaExtractorHelper.kt').match(nanoPattern) || []).length, 1);
}

console.log('engine takeover + android temp cleanup guard ok');
