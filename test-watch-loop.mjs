/**
 * Checks watch page single-line loop decision logic in hooks/useWatchLoop.ts.
 * Run with: node test-watch-loop.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `watch-loop-${process.pid}.mjs`);
await build({
  entryPoints: ['hooks/useWatchLoop.ts'],
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-react',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const useCallback=x=>x,useEffect=()=>{},useRef=x=>({current:x}),useState=x=>[x,()=>{}],useSyncExternalStore=(_,g)=>g();',
      }));
    },
  }],
});
const { decideWatchLineEnd, shouldLoopAtVideoEnd, useWatchClock, useWatchLoop } = await import(out);

const base = { loopOn: false, times: 3, plays: 1, autoPause: false, busy: false, blocked: false };

// 1. Loop takes priority over autoPause while plays < times.
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 3, plays: 1, autoPause: true }), 'loop');
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 3, plays: 2, autoPause: true }), 'loop');
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 3, plays: 1, autoPause: false }), 'loop');

// 2. Once `times` plays finish (plays >= times): autoPause on -> 'pause', off -> 'continue'.
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 3, plays: 3, autoPause: true }), 'pause');
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 3, plays: 3, autoPause: false }), 'continue');
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 5, plays: 4, autoPause: true }), 'loop');
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 5, plays: 5, autoPause: true }), 'pause');
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 10, plays: 9, autoPause: false }), 'loop');
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 10, plays: 10, autoPause: false }), 'continue');

// 3. Infinite loop (times === 0) always returns 'loop' regardless of plays or autoPause.
for (const plays of [1, 3, 10, 999]) {
  assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 0, plays, autoPause: false }), 'loop');
  assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 0, plays, autoPause: true }), 'loop');
}

// 4. Loop off falls back to autoPause or continue.
assert.equal(decideWatchLineEnd({ ...base, loopOn: false, times: 0, plays: 1, autoPause: true }), 'pause');
assert.equal(decideWatchLineEnd({ ...base, loopOn: false, times: 0, plays: 1, autoPause: false }), 'continue');

// 5. Busy (Anki recording) or blocked (drill/summary/lookup/pageLoopHeld) always returns 'continue'.
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 0, plays: 1, autoPause: true, busy: true }), 'continue');
assert.equal(decideWatchLineEnd({ ...base, loopOn: true, times: 3, plays: 1, autoPause: true, blocked: true }), 'continue');
assert.equal(decideWatchLineEnd({ ...base, loopOn: false, times: 3, plays: 1, autoPause: true, busy: true }), 'continue');
assert.equal(decideWatchLineEnd({ ...base, loopOn: false, times: 3, plays: 1, autoPause: true, blocked: true }), 'continue');

// 6. Final subtitle line reaching video `ended` (e.g. Whisper endTime >= duration).
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 3, plays: 1, lastEnd: 19.2, before: 18.95, now: 19.0, alreadyHandled: false }), true);
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 3, plays: 2, lastEnd: 19.0, before: 18.98, now: 19.0, alreadyHandled: false }), true);
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 3, plays: 3, lastEnd: 19.2, before: 18.95, now: 19.0, alreadyHandled: false }), false);
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 0, plays: 50, lastEnd: 19.2, before: 18.95, now: 19.0, alreadyHandled: false }), true);
// Last-frame race: lineEnded missed before `ended` fired (`before < lastEnd - 0.001`).
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 3, plays: 1, lastEnd: 18.95, before: 18.85, now: 19.0, alreadyHandled: false }), true);
// Already handled by checkClock on this play -> must NOT phantom-loop again at `ended`.
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 3, plays: 1, lastEnd: 18.98, before: 18.99, now: 19.0, alreadyHandled: true }), false);
// Video ended in end credits long after final line -> must NOT loop final line.
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 0, plays: 1, lastEnd: 120.0, before: 149.0, now: 150.0, alreadyHandled: false }), false);
// Loop off / busy / blocked at video end -> fall through to summary.
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: false, times: 0, plays: 1, lastEnd: 19.2, before: 18.95, now: 19.0, alreadyHandled: false }), false);
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 0, plays: 1, busy: true, lastEnd: 19.2, before: 18.95, now: 19.0, alreadyHandled: false }), false);
assert.equal(shouldLoopAtVideoEnd({ ...base, loopOn: true, times: 0, plays: 1, blocked: true, lastEnd: 19.2, before: 18.95, now: 19.0, alreadyHandled: false }), false);

// 7. Real hook sequence: paused final timeupdate right before `ended` must not swallow the loop,
// and looping at video end must rewind off `duration` so Space during the gap won't restart at 0:00.
{
  const timers = new Map();
  let nextTid = 1;
  globalThis.window = {
    setTimeout: (fn) => { const id = nextTid++; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  const lines = [
    { id: 1, startTime: 0, endTime: 10, text: 'first' },
    { id: 2, startTime: 15, endTime: 18.99, text: 'last' },
  ];
  const video = { currentTime: 15, duration: 19, paused: false, playbackRate: 1, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
  const loop = useWatchLoop();
  loop.timesRef.current = 3;
  loop.toggleLoop();
  const clock = useWatchClock({ videoRef: { current: video }, lines, loop, autoPause: false, busy: () => false, blocked: false, onCur: () => {} });

  // Play 1: playing at 18.975, then browser pauses at 19.000 and fires timeupdate -> ended.
  video.currentTime = 18.975; video.paused = false; clock.checkClock();
  video.currentTime = 19.0; video.paused = true; clock.checkClock();
  assert.equal(clock.tryEndLoop(), true, 'play 1 should loop after paused final timeupdate');
  assert.ok(video.currentTime < 19.0 && video.currentTime >= 15.0, 'tryEndLoop should rewind slightly off duration');
  assert.equal(clock.gapLine(), 1, 'gapLine should report last line index during gap');

  // Fire scheduled gap timer -> play 2 starts at 15s and hits ended again.
  const [t1] = [...timers.values()]; timers.clear(); t1();
  assert.equal(video.currentTime, 15);
  assert.equal(video.paused, false);
  video.currentTime = 18.975; clock.checkClock();
  video.currentTime = 19.0; video.paused = true; clock.checkClock();
  assert.equal(clock.tryEndLoop(), true, 'play 2 should loop');

  // Fire scheduled gap timer -> play 3 finishes -> tryEndLoop returns false (open summary).
  const [t2] = [...timers.values()]; timers.clear(); t2();
  video.currentTime = 18.975; clock.checkClock();
  video.currentTime = 19.0; video.paused = true; clock.checkClock();
  assert.equal(clock.tryEndLoop(), false, 'play 3 (reached times=3) should stop looping and show summary');

  // Manual Space during end-of-video gap: clears gap, plays last 0.05s, hits ended -> must NOT re-loop.
  clock.seek(15, true);
  video.currentTime = 18.975; clock.checkClock();
  video.currentTime = 19.0; video.paused = true; clock.checkClock();
  assert.equal(clock.tryEndLoop(), true);
  loop.clearGap();
  video.play();
  video.currentTime = 19.0; video.paused = true; clock.checkClock();
  assert.equal(clock.tryEndLoop(), false, 'Space during end gap should proceed to summary instead of re-looping');

  // Seeking into end credits well past last subtitle -> ended must NOT loop last line.
  const creditLines = [{ id: 1, startTime: 15, endTime: 120, text: 'last' }];
  const v2 = { currentTime: 0, duration: 150, paused: false, playbackRate: 1, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
  const loop2 = useWatchLoop();
  loop2.timesRef.current = 0;
  loop2.toggleLoop();
  const clock2 = useWatchClock({ videoRef: { current: v2 }, lines: creditLines, loop: loop2, autoPause: false, busy: () => false, blocked: false, onCur: () => {} });
  clock2.seek(149, true);
  v2.currentTime = 150; v2.paused = true; clock2.checkClock();
  assert.equal(clock2.tryEndLoop(), false, 'ending in end credits must not loop last line');
}

// 8. D2: One-shot single-line playback ("原声" in watch shadowing) stops at line end even when autoPause & loopOn are OFF.
{
  const lines = [
    { id: 1, startTime: 0, endTime: 10, text: 'first' },
    { id: 2, startTime: 10, endTime: 20, text: 'second' },
  ];
  let curState = { at: 0, on: true };
  const video = { currentTime: 5, duration: 20, paused: true, playbackRate: 1, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
  const loop = useWatchLoop(); // loopOn = false
  const clock = useWatchClock({
    videoRef: { current: video }, lines, loop, autoPause: false, busy: () => false, blocked: false,
    onCur: (at, on) => { curState = { at, on }; },
  });

  assert.equal(typeof clock.playLineOnce, 'function', 'D2: useWatchClock must expose playLineOnce');
  clock.playLineOnce(lines[0]);
  assert.equal(video.currentTime, 0, 'D2: playLineOnce seeks to line start');
  assert.equal(video.paused, false, 'D2: playLineOnce starts playback');

  video.currentTime = 5;
  clock.checkClock();
  assert.equal(video.paused, false, 'D2: still playing mid-line');
  assert.equal(curState.at, 0, 'D2: still on line 0');

  // Playback crosses into abutting line 1 (10.05 >= 10.00): must pause & hold on line 0 so recording is NOT reset!
  video.currentTime = 10.05;
  clock.checkClock();
  assert.equal(video.paused, true, 'D2: one-shot original playback must pause at line end even with autoPause=false');
  assert.ok(video.currentTime < 10 && video.currentTime >= 0, 'D2: rewinds slightly inside line 0');
  assert.equal(curState.at, 0, 'D2: target stays on line 0 (does not advance to line 1)');

  // One-shot was consumed: resuming playback manually plays through normally into line 1.
  video.play();
  video.currentTime = 10.2;
  clock.checkClock();
  assert.equal(video.paused, false, 'D2: normal playback continues after one-shot is consumed');
  assert.equal(curState.at, 1, 'D2: normal playback advances to line 1');

  // One-shot on the final line hitting video `ended` must stay on line 1 instead of jumping to summary.
  clock.playLineOnce(lines[1]);
  video.currentTime = 19.95;
  clock.checkClock();
  video.currentTime = 20.0;
  video.paused = true;
  assert.equal(clock.tryEndLoop(), true, 'D2: one-shot on last line intercepts ended instead of opening summary');
  assert.ok(video.currentTime < 20.0 && video.currentTime >= 10.0, 'D2: rewinds slightly off duration on last line');
}

// 9. Item 3 & Item 4: blocked mid-one-shot preserves one-shot boundary (with real effects), and overlapping subtitles stay pinned
{
  const effOut = join(tmpdir(), `watch-loop-eff-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export { useWatchClock, useWatchLoop } from './hooks/useWatchLoop'; export { __reset, __render } from 'react';`,
      resolveDir: '.',
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    outfile: effOut,
    logLevel: 'error',
    plugins: [{
      name: 'react-eff-watch',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-eff', namespace: 'shim' }));
        b.onLoad({ filter: /^react-eff$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
            let states = [], refs = [], cbs = [], effects = [], si = 0, ri = 0, ci = 0, ei = 0;
            const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
            export const __reset = () => { for (const e of effects) e?.cleanup?.(); states = []; refs = []; cbs = []; effects = []; si = ri = ci = ei = 0; };
            export const __render = (fn) => {
              si = ri = ci = ei = 0;
              let out = fn();
              for (const e of effects) { if (e && e.pending) { e.pending = false; e.cleanup?.(); e.cleanup = e.cb() || undefined; } }
              return out;
            };
            export const useState = init => { const i = si++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
            export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
            export const useCallback = (fn, deps) => { const i = ci++; if (cbs[i] && same(deps, cbs[i].deps)) return cbs[i].fn; cbs[i] = { fn, deps }; return fn; };
            export const useEffect = (cb, deps) => { const i = ei++; const prev = effects[i]; if (!prev || !deps || !same(deps, prev.deps)) effects[i] = { cb, deps, cleanup: prev?.cleanup, pending: true }; };
            export const useSyncExternalStore = (_s, g) => g();
          `,
        }));
      },
    }],
  });
  const W = await import(effOut);
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  try {
    // 9a. Item 3: Opening lookup / tutor / subtitle-edit (blocked=true) mid-one-shot must NOT clear one-shot
    W.__reset();
    let lines = [
      { id: 1, startTime: 0, endTime: 10, text: 'first' },
      { id: 2, startTime: 10, endTime: 20, text: 'second' },
    ];
    let blocked = false;
    let curState = { at: 0, on: true };
    const video = { currentTime: 5, duration: 20, paused: true, playbackRate: 1, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
    const render = () => W.__render(() => {
      const loop = W.useWatchLoop();
      return W.useWatchClock({ videoRef: { current: video }, lines, loop, autoPause: false, busy: () => false, blocked, onCur: (at, on) => { curState = { at, on }; } });
    });

    let clock = render();
    clock.playLineOnce(lines[0]);
    video.currentTime = 4;
    clock.checkClock();
    assert.equal(video.paused, false);

    // Mid-playback lookup / tutor / edit opens: video pauses & blocked becomes true
    video.pause();
    blocked = true;
    clock = render();
    clock.checkClock();

    // Even if user saved a subtitle text edit while blocked (new lines array), one-shot must survive!
    lines = [
      { id: 1, startTime: 0, endTime: 10, text: 'first edited' },
      { id: 2, startTime: 10, endTime: 20, text: 'second' },
    ];
    blocked = false;
    clock = render();
    video.play(); // simulates unpause()
    video.currentTime = 10.05;
    clock.checkClock();
    assert.equal(video.paused, true, 'Item3: closing overlay & resuming must still stop at line 0 end');
    assert.equal(curState.at, 0, 'Item3: cur stays on line 0 so shadowing recording is NOT reset');

    // Manual Space (clearOneShot) or seek still clears one-shot
    clock.playLineOnce(lines[0]);
    clock.clearOneShot();
    video.currentTime = 10.05;
    clock.checkClock();
    assert.equal(video.paused, false, 'Item3: manual clearOneShot lets playback continue past line end');
    assert.equal(curState.at, 1);

    // 9b. Item 4: Overlapping subtitles (line 0: 0-4s, line 1: 3-6s) stay pinned on line 0 during & after one-shot
    W.__reset();
    const overlapLines = [
      { id: 1, startTime: 0, endTime: 4, text: 'overlap first' },
      { id: 2, startTime: 3, endTime: 6, text: 'overlap second' },
    ];
    lines = overlapLines;
    blocked = false;
    curState = { at: 0, on: true };
    const vOv = { currentTime: 0, duration: 10, paused: true, playbackRate: 1, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
    const renderOv = () => W.__render(() => {
      const loop = W.useWatchLoop();
      return W.useWatchClock({ videoRef: { current: vOv }, lines, loop, autoPause: false, busy: () => false, blocked, onCur: (at, on) => { curState = { at, on }; } });
    });

    clock = renderOv();
    clock.playLineOnce(overlapLines[0]);
    // At 3.2s (inside overlap with line 1): must remain on line 0!
    vOv.currentTime = 3.2;
    clock.checkClock();
    assert.equal(vOv.paused, false, 'Item4: still playing line 0 at 3.2s');
    assert.equal(curState.at, 0, 'Item4: overlapping line 1 at 3.2s must NOT steal current line during one-shot');

    // Reaches line 0 end (4.02s): pauses and stays on line 0
    vOv.currentTime = 4.02;
    clock.checkClock();
    assert.equal(vOv.paused, true, 'Item4: pauses at line 0 end (4s)');
    assert.equal(curState.at, 0, 'Item4: stays on line 0 when stopping at 4s');

    // Subsequent rAF ticks while paused at 3.98s must KEEP line 0 pinned (not jump to line 1!)
    clock.checkClock();
    clock.checkClock();
    assert.equal(curState.at, 0, 'Item4: stays pinned on line 0 across paused frames after stop');

    // Shadowing playMine/startRec calls clearOneShot(true) while paused: must KEEP pin on line 0
    clock.clearOneShot(true);
    clock.checkClock();
    assert.equal(curState.at, 0, 'Item4: clearOneShot(true) keeps pin on line 0 while paused');

    // Resuming normal playback unpins and advances to line 1
    vOv.play();
    vOv.currentTime = 4.1;
    clock.checkClock();
    assert.equal(curState.at, 1, 'Item4: resuming normal playback releases pin and moves to line 1');

    // Seeking while pinned also releases pin
    clock.playLineOnce(overlapLines[0]);
    vOv.currentTime = 4.02;
    clock.checkClock();
    assert.equal(curState.at, 0);
    clock.seek(3.5, false);
    clock.checkClock();
    assert.equal(curState.at, 1, 'Item4: seeking releases pin and updates to line 1');

    // 10. Dynamic autoPause reader (shadowing gap on while prefs.autoPause is off) & segment-end priority.
    W.__reset();
    const gapLines = [
      { id: 1, startTime: 0, endTime: 10, text: 'line 1' },
      { id: 2, startTime: 10, endTime: 20, text: 'line 2' },
    ];
    const prefsAutoPause = false;
    const shadowGapOnRef = { current: false };
    const segs = [
      { index: 0, start: 0, end: 10, firstLine: 0, lastLine: 0, lineCount: 1 },
      { index: 1, start: 10, end: 20, firstLine: 1, lastLine: 1, lineCount: 1 },
    ];
    const curSegRef = { current: 0 };
    const heldSegRef = { current: -1 };
    let segEndedCount = 0;
    const vGap = { currentTime: 0, duration: 20, paused: false, playbackRate: 1, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
    const renderGap = (segEnabled) => W.__render(() => {
      const loop = W.useWatchLoop();
      return W.useWatchClock({
        videoRef: { current: vGap },
        lines: gapLines,
        loop,
        autoPause: () => prefsAutoPause || shadowGapOnRef.current,
        busy: () => false,
        blocked: false,
        segment: {
          enabled: segEnabled, segments: segs, curSegRef, heldSegRef, blocked: false,
          onCurSeg: () => {}, onEnd: () => { segEndedCount += 1; },
        },
        onCur: () => {},
      });
    });

    // 10a. prefs.autoPause=false and shadowGapOnRef=false -> must NOT pause at line 0 end.
    let gapClock = renderGap(false);
    vGap.currentTime = 9.95; vGap.paused = false; gapClock.checkClock();
    vGap.currentTime = 10.02; gapClock.checkClock();
    assert.equal(vGap.paused, false, 'shadow gap off + autoPause off must keep playing past line end');

    // 10b. shadowGapOnRef flips true without re-rendering autoPause -> MUST pause at line 1 end.
    gapClock.seek(9.0, true);
    shadowGapOnRef.current = true;
    vGap.currentTime = 9.95; gapClock.checkClock();
    vGap.currentTime = 10.02; gapClock.checkClock();
    assert.equal(vGap.paused, true, 'shadow gap on + autoPause off must pause at line end');
    assert.ok(vGap.currentTime < 10 && vGap.currentTime >= 0, 'rewinds slightly inside finished line');

    // 10c. Same line end coincides with segment 0 end -> segment end wins over shadowing gap pause.
    W.__reset();
    curSegRef.current = 0; heldSegRef.current = -1; segEndedCount = 0;
    vGap.currentTime = 9.95; vGap.paused = false;
    gapClock = renderGap(true);
    gapClock.seek(9.95, true);
    vGap.currentTime = 10.02;
    const hitSegEnd = gapClock.checkClock();
    assert.equal(hitSegEnd, true, 'segment end must win when shadowing gap pause coincides');
    assert.equal(segEndedCount, 1, 'segment onEnd fires once');
    assert.equal(vGap.paused, true, 'video paused at segment end');
  } finally {
    W.__reset();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
}

console.log('test-watch-loop: all passed');
