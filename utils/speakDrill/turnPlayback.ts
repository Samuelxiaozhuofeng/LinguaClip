// 「轮到你说」浮层自己的播放（docs/sentence-mining.md「作答」）：统一可取消的播放序列 + 在边界前停住的单段播放。
// 与主播放器无关；切题 / 录音 / 失焦 / 卸载调 cancel，旧序列的后续一步都不会再开始（不会盖住用户的录音）。
import type { TurnClip } from './turnPlan';

export type Step = (signal: AbortSignal) => Promise<boolean>;
export type SeqEnd = 'done' | 'cancelled' | 'failed';

// One sequence at a time: starting another cancels the one before (its next step never starts).
export function createSequencer() {
  let current: AbortController | null = null;
  return {
    async run(steps: Step[]): Promise<SeqEnd> {
      current?.abort();
      const mine = new AbortController();
      current = mine;
      try {
        for (const step of steps) {
          if (mine.signal.aborted) return 'cancelled';
          const ok = await step(mine.signal).catch(() => false);
          if (mine.signal.aborted) return 'cancelled';
          if (!ok) return 'failed';
        }
        return 'done';
      } finally {
        if (current === mine) current = null;
      }
    },
    cancel() { current?.abort(); current = null; },
    busy: () => current !== null,
  };
}

export type MediaLike = {
  currentTime: number; readonly paused: boolean; readonly readyState: number; readonly seeking: boolean; readonly playbackRate?: number;
  play(): Promise<void>; pause(): void;
  addEventListener(type: string, fn: () => void, opts?: { once?: boolean }): void;
  removeEventListener(type: string, fn: () => void): void;
};
type ClipOpts = {
  onReady?: () => void; // seek done: the picture may show now
  frame?: (cb: () => void) => number; cancelFrame?: (id: number) => void;
  timer?: (cb: () => void, ms: number) => number; clearTimer?: (id: number) => void;
  loadMs?: number;
  stallMs?: number; // playing but time not moving this long (buffering for good): give up, release
};
const EARLY = 0.03; // stop this much before the bound (a frame's worth)
const WATCH_MS = 250; // how often progress is checked once playing

// Plays [start, stop] and pauses there: frames + timeupdate both check, and a timer set to the exact time
// left ((stop − now) ÷ rate, worked out again after every play / seek / rate change) stops it even when
// frames are throttled and timeupdate comes only every 250 ms. While buffering (waiting / stalled, or
// time simply not moving) that timer is off and only a 250 ms progress check runs: it re-arms the timer
// once time moves again, and ends the play as failed after stallMs without progress (never spins).
// false: aborted, failed to load / seek, stuck, or an error — the caller falls back to text.
export function playClipOn(el: MediaLike, clip: TurnClip, signal: AbortSignal, o: ClipOpts = {}): Promise<boolean> {
  const frame = o.frame ?? (cb => requestAnimationFrame(cb));
  const cancelFrame = o.cancelFrame ?? (id => cancelAnimationFrame(id));
  const timer = o.timer ?? ((cb, ms) => window.setTimeout(cb, ms));
  const clearTimer = o.clearTimer ?? (id => window.clearTimeout(id));
  return new Promise(resolve => {
    if (signal.aborted || !(clip.stop > clip.start)) { resolve(false); return; }
    let done = false, playing = false, buffering = false, raf = 0, stopTimer = 0, watch = 0;
    let lastT = -1, still = 0; // progress check: last time seen, ms without it moving
    const timers: number[] = [];
    const off: [string, () => void][] = [];
    const listen = (ev: string, fn: () => void) => { el.addEventListener(ev, fn); off.push([ev, fn]); };
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      el.pause();
      if (raf) cancelFrame(raf);
      timers.forEach(clearTimer);
      if (stopTimer) clearTimer(stopTimer);
      if (watch) clearTimer(watch);
      off.forEach(([ev, fn]) => el.removeEventListener(ev, fn));
      signal.removeEventListener('abort', onAbort);
      resolve(ok && !signal.aborted);
    };
    const onAbort = () => finish(false);
    const check = () => { if (playing && el.currentTime >= clip.stop - EARLY) finish(true); };
    const arm = () => {
      if (stopTimer) clearTimer(stopTimer);
      stopTimer = 0;
      if (done || !playing || buffering) return;
      const left = (clip.stop - EARLY - el.currentTime) / (el.playbackRate || 1);
      if (left <= 0) { finish(true); return; }
      const from = el.currentTime;
      // fired: re-armed only if time moved since (else the progress check takes over: no 5 ms spin)
      stopTimer = timer(() => { stopTimer = 0; check(); if (!done && el.currentTime > from) arm(); }, left * 1000);
    };
    const progress = () => {
      watch = 0;
      if (done) return;
      const t = el.currentTime;
      if (t !== lastT) { lastT = t; still = 0; buffering = false; if (!stopTimer) arm(); } // moving = not buffering (a 'stalled' fetch may play on)
      else if ((still += WATCH_MS) >= (o.stallMs ?? 5000)) { finish(false); return; }
      watch = timer(progress, WATCH_MS);
    };
    const stall = () => { buffering = true; if (stopTimer) clearTimer(stopTimer); stopTimer = 0; };
    const resume = () => { buffering = false; arm(); };
    const tick = () => { raf = 0; if (done) return; check(); if (!done) raf = frame(tick); };
    const begin = () => {
      if (done) return;
      if (Math.abs(el.currentTime - clip.start) > 0.25) { finish(false); return; } // the seek didn't land
      o.onReady?.();
      playing = true;
      el.play().then(() => { if (done) el.pause(); else arm(); }).catch(() => finish(false));
      raf = frame(tick);
      arm();
      lastT = el.currentTime;
      watch = timer(progress, WATCH_MS);
    };
    const seek = () => {
      if (done) return;
      el.pause();
      listen('seeked', begin);
      el.currentTime = clip.start;
    };
    signal.addEventListener('abort', onAbort);
    listen('timeupdate', check);
    listen('playing', resume);
    listen('waiting', stall);
    listen('stalled', stall);
    listen('ratechange', arm);
    listen('ended', () => finish(playing));
    listen('error', () => finish(false));
    timers.push(timer(() => { if (!playing) finish(false); }, o.loadMs ?? 8000));
    if (el.readyState >= 1) seek(); else listen('loadedmetadata', seek);
  });
}
