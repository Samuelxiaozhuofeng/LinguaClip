/**
 * 防剧透曝光（utils/exposure.ts + hooks/useExposure.ts，docs/sentence-mining.md「曝光」）：
 * 只认主播放器真实连续播放过的区间；拖动、续播起点、快进到片尾、单句循环、浓缩跳点、变速、Anki 借用都不虚增。
 * Run with: node test-exposure.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `exposure-${process.pid}.mjs`);
await build({
  stdin: {
    contents: "export * from './utils/exposure'; export { useExposure } from './hooks/useExposure'; export { useWatchClock, useWatchLoop } from './hooks/useWatchLoop'; export { guardedCondensedSeek, createCondensedGuard } from './utils/condensedPlay';",
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stub-react',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        // effects run at once and hand back their cleanup through globalThis (one hook "mount" at a time)
        contents: 'export const useCallback=x=>x,useEffect=f=>{const c=f();if(c)(globalThis.__cleanups??=[]).push(c)},useRef=x=>({current:x}),useState=x=>[x,()=>{}],useSyncExternalStore=(_,g)=>g();',
      }));
    },
  }],
});
const X = await import(out);

// --- pure ---
assert.deepEqual(X.mergeSpans([[5, 6], [0, 2], [2, 3], [1, 1.5], [3.0005, 4]]), [[0, 4], [5, 6]], 'merge overlapping / touching, keep holes');
assert.equal(X.covers([[0, 4], [5, 6]], 4.5, 5.5), false, 'a hole is not covered');
assert.equal(X.covers([[0, 30]], 26, 28.5), true);
assert.equal(X.covers([[26.1, 28.4]], 26, 28.5), true, 'sampling slack at both ends');
assert.equal(X.covers([[26.5, 28.5]], 26, 28.5), false, 'missed the start');
assert.equal(X.stepExposure(null, { t: 1, wall: 0, rate: 1, paused: false, seeking: false }).span, null);
assert.deepEqual(X.stepExposure({ t: 1, wall: 0, rate: 1 }, { t: 1.25, wall: 250, rate: 1, paused: false, seeking: false }).span, [1, 1.25]);
assert.equal(X.stepExposure({ t: 1, wall: 0, rate: 1 }, { t: 9, wall: 250, rate: 1, paused: false, seeking: false }).span, null, 'a jump');
assert.equal(X.stepExposure({ t: 9, wall: 0, rate: 1 }, { t: 1, wall: 250, rate: 1, paused: false, seeking: false }).span, null, 'backwards');
assert.equal(X.stepExposure({ t: 1, wall: 0, rate: 1 }, { t: 4, wall: 3000, rate: 1, paused: false, seeking: false }).span, null, 'sampling stalled');
assert.deepEqual(X.stepExposure({ t: 1, wall: 0, rate: 2 }, { t: 1.5, wall: 250, rate: 2, paused: false, seeking: false }).span, [1, 1.5], '2× plays twice as fast');
assert.equal(X.stepExposure({ t: 1, wall: 0, rate: 1 }, { t: 1.5, wall: 250, rate: 2, paused: false, seeking: false }).span, null, 'rate changed');

// --- 返修 3：容差只吸收采样抖动，不能吞掉没播过的短字幕 ---
assert.equal(X.covers([[1, 3]], 3.01, 3.13), false, 'a short line right after the seen stretch was never played');
assert.equal(X.covers([[0, 10.02]], 9.9, 10.1), false, 'a short line cut by a jump at its middle is not seen');
assert.equal(X.covers([[0, 10.02]], 10, 12), false, 'the line just after a jump boundary is not seen');
assert.equal(X.covers([[3.2, 9]], 3.01, 3.13), false, 'must really overlap: a short line just before the seen stretch');
assert.equal(X.covers([[3.03, 3.11]], 3.01, 3.13), true, 'a short line played (a few ms lost to sampling) is seen');
assert.equal(X.covers([[3.06, 3.13]], 3.01, 3.13), false, 'slack never exceeds a quarter of the line');
assert.equal(X.covers([[0, 30]], 5, 5), true, 'a point inside');
assert.equal(X.covers([[0, 30]], 31, 31), false, 'a point outside');

// --- the hook on a fake player ---
let wall = 0;
Object.defineProperty(globalThis, 'performance', { value: { now: () => wall }, configurable: true });
globalThis.requestAnimationFrame = () => 0;
const timers = new Map(); let timerId = 0;
globalThis.window = { setTimeout: fn => { timers.set(++timerId, fn); return timerId; }, clearTimeout: id => { timers.delete(id); } };
const fireTimers = () => { const fns = [...timers.values()]; timers.clear(); fns.forEach(f => f()); };
globalThis.cancelAnimationFrame = () => {};
class Media extends EventTarget {
  constructor() { super(); this._t = 0; this.paused = true; this.ended = false; this.seeking = false; this.playbackRate = 1; this.duration = 900; this.readyState = 4; }
  get currentTime() { return this._t; }
  set currentTime(v) { this._t = v; this.seeking = true; this.fire('seeking'); this.seeking = false; this.fire('seeked'); }
  fire(ev) { this.dispatchEvent(new Event(ev)); }
  play() { this.paused = false; this.fire('play'); this.fire('playing'); return Promise.resolve(); }
  pause() { if (!this.paused) { this.paused = true; this.fire('pause'); } }
  // Real playback: time moves with the wall clock (× rate), timeupdate every 0.25 s of wall time.
  run(sec, onTick) { for (let w = 0; w < sec - 1e-9; w += 0.25) { wall += 250; this._t += 0.25 * this.playbackRate; this.fire('timeupdate'); onTick?.(this); } }
}
const mount = (key, suspended) => {
  globalThis.__cleanups = [];
  const m = new Media();
  X.useExposure({ current: m }, key, suspended);
  const cleanups = globalThis.__cleanups;
  return { m, unmount: () => cleanups.forEach(c => c()) };
};
const lines = [{ startTime: 26, endTime: 28.5, text: '¿Te gustan los panes a ti?' }, { startTime: 767, endTime: 770, text: '¿Y tú?' }];
let n = 0;
const fresh = () => X.exposureKey(`v${++n}`, lines);
const seenQ = (key, l = lines[0]) => X.covers(X.exposedSpans(key), l.startTime, l.endTime);

// 1. Watched straight through from the start: the 00:26 question was seen.
{ const key = fresh(); const { m, unmount } = mount(key); m.play(); m.run(40); m.pause(); unmount(); assert.ok(seenQ(key)); }
// 2. Dragged from 0:05 to 5:40 and watched on: 00:26 and 12:47 never seen.
{ const key = fresh(); const { m } = mount(key); m.play(); m.run(5); m.currentTime = 340; m.run(30); m.pause();
  assert.equal(seenQ(key), false); assert.equal(seenQ(key, lines[1]), false);
  assert.deepEqual(X.exposedSpans(key).map(s => s.map(Math.round)), [[0, 5], [340, 370]]); }
// 3. Resumed at 5:40 (the resume point is a seek before playing): nothing before it counts.
{ const key = fresh(); const { m } = mount(key); m.currentTime = 340; m.play(); m.run(10); m.pause(); assert.equal(seenQ(key), false); }
// 4. Fast-forward to the end, then it ends: only the tail.
{ const key = fresh(); const { m } = mount(key); m.play(); m.currentTime = 895; m.run(5); m.ended = true; m.fire('ended'); m.pause();
  assert.deepEqual(X.exposedSpans(key).map(s => s.map(Math.round)), [[895, 900]]); }
// 5. A jump nobody announced (no seeking event): never counted, and playback after it is.
{ const key = fresh(); const { m } = mount(key); m.play(); m.run(2); m._t = 26.2; m.run(2.5); m.pause();
  assert.equal(X.covers(X.exposedSpans(key), 2, 26), false); assert.ok(X.covers(X.exposedSpans(key), 26.3, 28.6)); }
// 6. An Anki clip borrowing the player: nothing recorded meanwhile.
{ const key = fresh(); let busy = true; const { m } = mount(key, () => busy); m.currentTime = 26; m.play(); m.run(3); m.pause(); busy = false;
  assert.deepEqual(X.exposedSpans(key), []); }
// 7. Rate changes: 2× counts at 2×; the change itself breaks the run, nothing is invented across it.
{ const key = fresh(); const { m } = mount(key); m.playbackRate = 2; m.play(); m.run(5); m.playbackRate = 1; m.fire('ratechange'); m.run(2); m.pause();
  const spans = X.exposedSpans(key); assert.ok(X.covers(spans, 0.3, 9.5)); assert.ok(spans[spans.length - 1][1] <= 12.01); }
// 8. A long stall in sampling (window hidden): the stretch is not taken on trust.
{ const key = fresh(); const { m } = mount(key); m.play(); m.run(1); wall += 10000; m._t += 10; m.fire('timeupdate'); m.run(1); m.pause();
  assert.equal(X.covers(X.exposedSpans(key), 1.5, 10.5), false); }
// 9. Unmounting flushes the last stretch (leaving the page right after a line).
{ const key = fresh(); const { m, unmount } = mount(key); m.currentTime = 25.9; m.play(); m.run(2.75); unmount(); assert.ok(seenQ(key)); }
// 10. Switched off (no key): nothing at all.
{ const { m } = mount(null); m.play(); m.run(30); assert.equal(X.exposedSpans(fresh()).length, 0); }

// --- the watch page's own jumps (useWatchClock) break exposure before writing currentTime ---
const watchClock = (m, linesOn, opts = {}) => {
  globalThis.__cleanups = [];
  const loop = X.useWatchLoop();
  if (opts.loop) loop.toggleLoop();
  return X.useWatchClock({ videoRef: { current: m }, lines: linesOn, loop, autoPause: !!opts.autoPause, busy: () => false, blocked: false, onCur: () => {} });
};
// 11. Single-line loop: the line plays, jumps back to its start — no gap after it is invented, the line itself counts.
{
  const key = fresh(); const { m } = mount(key);
  const subs = [{ id: 1, startTime: 26, endTime: 28.5, text: 'a' }, { id: 2, startTime: 40, endTime: 42, text: 'b' }];
  const clock = watchClock(m, subs, { loop: true });
  clock.seek(26, true);
  m.run(2.75, () => clock.checkClock()); // crosses 28.5: holds at the line end
  assert.ok(m.paused, 'held in the loop gap');
  fireTimers(); // the gap ends: back to the line's start, playing again
  assert.equal(m.currentTime, 26);
  m.run(2.75, () => clock.checkClock());
  assert.ok(seenQ(key)); assert.equal(X.covers(X.exposedSpans(key), 28.5, 40), false);
  assert.deepEqual(X.exposedSpans(key).map(s => s.map(x => Math.round(x * 10) / 10)), [[26, 28.5]], 'the line once, nothing after it');
}
// 12. Condensed play: the gap between lines is skipped by a programmatic seek — never counted.
{
  const key = fresh(); const { m } = mount(key);
  const subs = [{ id: 1, startTime: 0, endTime: 2, text: 'a' }, { id: 2, startTime: 8, endTime: 10, text: 'b' }];
  const clock = watchClock(m, subs);
  const guard = X.createCondensedGuard();
  m.play();
  m.run(6, mm => { clock.checkClock(); const to = X.guardedCondensedSeek({ timeSec: mm.currentTime, durationSec: mm.duration, seeking: mm.seeking, subtitles: subs, guard }); if (to !== null) clock.seek(to, true); });
  m.pause();
  const spans = X.exposedSpans(key);
  assert.ok(X.covers(spans, 0.3, 1.9), 'the first line');
  assert.equal(X.covers(spans, 3, 7), false, 'the skipped gap');
}
// 13. Auto-pause at a line end steps back a hair: the line stays covered, nothing past the jump is added.
{
  const key = fresh(); const { m } = mount(key);
  const subs = [{ id: 1, startTime: 26, endTime: 28.5, text: 'a' }, { id: 2, startTime: 29, endTime: 31, text: 'b' }];
  const clock = watchClock(m, subs, { autoPause: true });
  clock.seek(26, true);
  m.run(3, () => clock.checkClock());
  assert.ok(seenQ(key)); assert.ok(m.paused, 'paused at the line end');
}

// The key changes with the subtitles (re-timed / edited): exposure starts over.
assert.notEqual(X.exposureKey('v', lines), X.exposureKey('v', [{ ...lines[0], startTime: 26.5 }, lines[1]]));
assert.notEqual(X.exposureKey('v', lines), X.exposureKey('w', lines));
// 返修 7：Anki 录制一开始就给播放器打了 data-anki-rec，页面还没重渲染成「忙」之前它放的也不算看过。
{
  const key = fresh(); const { m, unmount } = mount(key, () => false);
  m.dataset = { ankiRec: '1' };
  m.currentTime = 26; m.play(); m.run(3); m.pause();
  assert.deepEqual(X.exposedSpans(key), [], 'an Anki clip playing is never watched');
  delete m.dataset.ankiRec;
  m.play(); m.run(1); m.pause();
  assert.equal(X.exposedSpans(key).length, 1, 'normal playback after it counts again');
  unmount();
}
// Text (reader) exposure never counts as played.
{ const key = fresh(); X.recordExposure(key, [26, 28.5], 'text'); assert.equal(seenQ(key), false); assert.ok(X.covers(X.exposedSpans(key, true), 26, 28.5)); }

console.log('test-exposure: ok');
