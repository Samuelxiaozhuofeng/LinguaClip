import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Subtitle } from '../types';
import { lineAt, lineEnded } from '../utils/srtParser';
import { LOOP_GAP_MS, type LoopTimes, pageLoopHeld, useLoop } from '../utils/loop';
import type { DictKey } from '../utils/i18n';
import { exposureBreak } from '../utils/exposure';
import { advanceSegmentOnPlay, segmentForTime, shouldHoldSegmentEnd, type WatchSegment } from '../utils/segmentWatch';

// Watch page single-line loop and playback clock: page-local on/off (always defaults to off on
// entry, never writes global linguaclip_loop.on), shared repeat count from utils/loop, plus
// line-end decision logic shared between rAF tick and video timeupdate.

export interface WatchLineEndInput {
  loopOn: boolean;
  times: LoopTimes;
  plays: number;
  autoPause: boolean;
  busy: boolean;
  blocked: boolean;
}

export type WatchLineEndAction = 'loop' | 'pause' | 'continue';

// Pure decision at a subtitle line's end: loop takes priority over autoPause until `times` plays finish.
export function decideWatchLineEnd(p: WatchLineEndInput): WatchLineEndAction {
  if (p.busy || p.blocked) return 'continue';
  if (p.loopOn && (p.times === 0 || p.plays < p.times)) return 'loop';
  if (p.autoPause) return 'pause';
  return 'continue';
}

// Should video `ended` be treated as the final subtitle line reaching its end (e.g. endTime >= duration,
// or the final rAF/timeupdate missed the sliver before `ended`)?
export function shouldLoopAtVideoEnd(p: WatchLineEndInput & {
  lastEnd: number;
  before: number;
  now: number;
  alreadyHandled: boolean;
}): boolean {
  if (p.alreadyHandled) return false;
  const stillInLastLine = p.lastEnd >= p.now - 0.001 || p.before < p.lastEnd - 0.001;
  if (!stillInLastLine) return false;
  return decideWatchLineEnd(p) === 'loop';
}

// Every programmatic jump of the main player: what played up to here counts as seen, the jump never does.
const setTime = (v: HTMLMediaElement, sec: number) => { exposureBreak(v); v.currentTime = sec; };

export function useWatchLoop() {
  const [loopOn, setLoopOn] = useState(false);
  const { times } = useLoop();
  const loopOnRef = useRef(loopOn);
  loopOnRef.current = loopOn;
  const timesRef = useRef<LoopTimes>(times);
  timesRef.current = times;
  const playsRef = useRef(0);
  const lastLineRef = useRef(-1);
  const gapTimerRef = useRef(0);

  const clearGap = useCallback(() => {
    if (gapTimerRef.current) {
      window.clearTimeout(gapTimerRef.current);
      gapTimerRef.current = 0;
    }
  }, []);

  const inGap = useCallback(() => gapTimerRef.current !== 0, []);

  const resetPlays = useCallback(() => {
    playsRef.current = 0;
    lastLineRef.current = -1;
  }, []);

  // Record that line `lineIdx` just finished a play; returns completed play count (1 after 1st play).
  const lineEndedAt = useCallback((lineIdx: number) => {
    if (lastLineRef.current !== lineIdx) {
      lastLineRef.current = lineIdx;
      playsRef.current = 0;
    }
    playsRef.current += 1;
    return playsRef.current;
  }, []);

  const toggleLoop = useCallback(() => {
    const next = !loopOnRef.current;
    loopOnRef.current = next;
    setLoopOn(next);
    if (!next) {
      clearGap();
      resetPlays();
    }
    return next;
  }, [clearGap, resetPlays]);

  const scheduleLoop = useCallback((fn: () => void) => {
    clearGap();
    gapTimerRef.current = window.setTimeout(() => {
      gapTimerRef.current = 0;
      fn();
    }, LOOP_GAP_MS);
  }, [clearGap]);

  useEffect(() => () => clearGap(), [clearGap]);

  return {
    loopOn,
    times,
    loopOnRef,
    timesRef,
    playsRef,
    gapTimerRef,
    clearGap,
    inGap,
    resetPlays,
    lineEndedAt,
    toggleLoop,
    scheduleLoop,
  };
}

export interface WatchClockSegment {
  enabled: boolean;
  segments: readonly WatchSegment[];
  curSegRef: { current: number };
  heldSegRef: { current: number };
  blocked: boolean;
  onCurSeg: (idx: number) => void;
  onEnd: (seg: WatchSegment) => void;
  onSeek?: () => void;
}

const readAutoPause = (v: boolean | (() => boolean)) => (typeof v === 'function' ? v() : v);

export function useWatchClock(opts: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  lines: Subtitle[];
  loop: ReturnType<typeof useWatchLoop>;
  autoPause: boolean | (() => boolean);
  busy: () => boolean;
  blocked: boolean;
  suspended?: () => boolean;
  segment?: WatchClockSegment;
  onCur: (at: number, on: boolean) => void;
}) {
  const prevT = useRef(0);
  const lastPlayT = useRef(0);
  const heldAt = useRef(-1);
  const completedAt = useRef(-1);
  const oneShotRef = useRef<{ lineId: number; index: number; startTime: number; endTime: number } | null>(null);
  const pinnedRef = useRef<{ lineId: number; index: number; endTime: number } | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => { if (opts.blocked) opts.loop.clearGap(); }, [opts.blocked, opts.loop.clearGap]);
  useEffect(() => {
    opts.loop.clearGap();
    opts.loop.resetPlays();
    completedAt.current = -1;
    const os = oneShotRef.current;
    if (os) {
      const idx = opts.lines.findIndex(l => l.id === os.lineId);
      oneShotRef.current = idx >= 0
        ? { lineId: opts.lines[idx].id, index: idx, startTime: opts.lines[idx].startTime, endTime: opts.lines[idx].endTime }
        : null;
    }
    const pin = pinnedRef.current;
    if (pin) {
      const idx = opts.lines.findIndex(l => l.id === pin.lineId);
      pinnedRef.current = idx >= 0 ? { lineId: opts.lines[idx].id, index: idx, endTime: opts.lines[idx].endTime } : null;
    }
  }, [opts.lines, opts.loop.clearGap, opts.loop.resetPlays]);

  const clearOneShot = useCallback((keepPin = false) => {
    const os = oneShotRef.current;
    oneShotRef.current = null;
    if (keepPin) {
      if (os && os.index >= 0) pinnedRef.current = { lineId: os.lineId, index: os.index, endTime: os.endTime };
    } else {
      pinnedRef.current = null;
    }
  }, []);

  const seek = useCallback((sec: number, play = false, keepPlays = false): boolean => {
    const o = optsRef.current;
    const v = o.videoRef.current;
    if (!v || o.busy()) return false;
    oneShotRef.current = null;
    pinnedRef.current = null;
    o.loop.clearGap();
    if (!keepPlays) o.loop.resetPlays();
    heldAt.current = -1;
    completedAt.current = -1;
    const to = Math.max(0, Math.min(sec, Number.isFinite(v.duration) ? v.duration - 0.05 : sec));
    setTime(v, to);
    prevT.current = to;
    lastPlayT.current = to;
    if (o.segment?.enabled && o.segment.segments.length > 0) {
      const idx = segmentForTime(o.segment.segments, o.lines, to);
      o.segment.curSegRef.current = idx;
      o.segment.heldSegRef.current = -1;
      o.segment.onCurSeg(idx);
      if (!keepPlays) o.segment.onSeek?.();
    }
    if (play) v.play().catch(() => {});
    return true;
  }, []);

  // One-shot single-line playback (e.g. Watch shadowing "原声" A/B compare):
  // stops cleanly at line end even when autoPause & loopOn are OFF, keeping target & recording intact.
  const playLineOnce = useCallback((line: Subtitle) => {
    const o = optsRef.current;
    const v = o.videoRef.current;
    if (!v || o.busy()) return;
    o.loop.clearGap();
    o.loop.resetPlays();
    heldAt.current = -1;
    completedAt.current = -1;
    const byId = o.lines.findIndex(l => l.id === line.id);
    const index = byId >= 0 ? byId : lineAt(o.lines, line.startTime);
    oneShotRef.current = { lineId: line.id, index, startTime: line.startTime, endTime: line.endTime };
    pinnedRef.current = null;
    const to = Math.max(0, Math.min(line.startTime, Number.isFinite(v.duration) ? v.duration - 0.05 : line.startTime));
    setTime(v, to);
    prevT.current = to;
    lastPlayT.current = to;
    if (index >= 0) o.onCur(index, true);
    v.play().catch(() => {
      oneShotRef.current = null;
      if (index >= 0) pinnedRef.current = { lineId: line.id, index, endTime: line.endTime };
    });
  }, []);

  const gapLine = useCallback(() => (optsRef.current.loop.inGap() ? heldAt.current : -1), []);
  // 段末回听退出回到段末时补回 heldAt，防止开着句尾暂停时 Esc+空格 又被同一句停住。
  const holdLine = useCallback((lineIdx: number) => {
    heldAt.current = lineIdx;
    completedAt.current = lineIdx;
  }, []);

  const checkClock = useCallback((): boolean => {
    const o = optsRef.current;
    if (o.suspended?.()) return false;
    const v = o.videoRef.current;
    if (!v) return false;
    const now = v.currentTime, before = prevT.current;
    const oneShot = oneShotRef.current;
    if (oneShot) {
      if (o.busy()) {
        oneShotRef.current = null;
        pinnedRef.current = null;
      } else if (o.blocked) {
        return false;
      } else if (!v.paused && now >= oneShot.endTime - 0.001) {
        oneShotRef.current = null;
        const back = Math.max(oneShot.startTime, oneShot.endTime - 0.02);
        v.pause();
        setTime(v, back);
        prevT.current = back;
        lastPlayT.current = back;
        const atBack = oneShot.index >= 0 && oneShot.index < o.lines.length ? oneShot.index : lineAt(o.lines, back);
        heldAt.current = atBack;
        completedAt.current = atBack;
        pinnedRef.current = atBack >= 0 ? { lineId: oneShot.lineId, index: atBack, endTime: oneShot.endTime } : null;
        o.onCur(atBack, atBack >= 0 && back < o.lines[atBack].endTime);
        return false;
      } else {
        prevT.current = now;
        if (!v.paused) lastPlayT.current = now;
        const at = oneShot.index >= 0 && oneShot.index < o.lines.length ? oneShot.index : lineAt(o.lines, now);
        o.onCur(at, at >= 0 && now < o.lines[at].endTime);
        return false;
      }
    }
    const pinned = pinnedRef.current;
    if (pinned) {
      if (o.busy() || !v.paused) {
        pinnedRef.current = null;
      } else {
        prevT.current = now;
        if (pinned.index >= 0 && pinned.index < o.lines.length) {
          o.onCur(pinned.index, true);
          return false;
        }
        pinnedRef.current = null;
      }
    }
    // 裁决顺序：oneShot（上方已处理）→ 单句循环 → 段末停 → 句尾暂停。
    const was = lineAt(o.lines, before);
    const tol = 0.5 * Math.max(1, v.playbackRate);
    let lineEndedHere = false;
    let loopWillContinue = false;
    let deferredLinePause = false;
    if (!v.paused && was >= 0 && was !== heldAt.current && lineEnded(o.lines[was], before, now) && now - before < tol) {
      lineEndedHere = true;
      const plays = o.loop.lineEndedAt(was);
      const action = decideWatchLineEnd({
        loopOn: o.loop.loopOnRef.current,
        times: o.loop.timesRef.current,
        plays,
        autoPause: readAutoPause(o.autoPause),
        busy: o.busy(),
        blocked: o.blocked || pageLoopHeld(),
      });
      if (action === 'loop') {
        loopWillContinue = true;
        const line = o.lines[was];
        const back = Math.max(line.startTime, line.endTime - 0.02);
        v.pause();
        setTime(v, back);
        prevT.current = back;
        lastPlayT.current = back;
        heldAt.current = was;
        o.loop.scheduleLoop(() => {
          const cur = optsRef.current;
          if (!cur.loop.loopOnRef.current || cur.busy() || cur.blocked || pageLoopHeld()) return;
          seek(line.startTime, true, true);
        });
      } else {
        o.loop.resetPlays();
        completedAt.current = was;
        if (action === 'pause') deferredLinePause = true;
      }
    }
    const segCfg = o.segment;
    if (segCfg?.enabled && segCfg.segments.length > 0 && !loopWillContinue) {
      const curIdx = Math.max(0, Math.min(segCfg.curSegRef.current, segCfg.segments.length - 1));
      const curSeg = segCfg.segments[curIdx] ?? null;
      if (shouldHoldSegmentEnd({
        enabled: true,
        seg: curSeg,
        isLast: curIdx >= segCfg.segments.length - 1,
        heldSeg: segCfg.heldSegRef.current,
        before,
        now,
        playbackRate: v.playbackRate,
        paused: v.paused,
        loopWillContinue,
        blocked: o.busy() || o.blocked || pageLoopHeld() || segCfg.blocked,
      })) {
        o.loop.resetPlays();
        if (lineEndedHere && was >= 0) {
          heldAt.current = was;
          completedAt.current = was;
        }
        segCfg.heldSegRef.current = curSeg!.index;
        const back = Math.max(curSeg!.start, curSeg!.end - 0.02);
        v.pause();
        setTime(v, back);
        prevT.current = back;
        lastPlayT.current = back;
        segCfg.onEnd(curSeg!);
        const atBack = lineAt(o.lines, back);
        o.onCur(atBack, atBack >= 0 && back < o.lines[atBack].endTime);
        return true;
      }
    }
    if (deferredLinePause && was >= 0) {
      const back = Math.max(o.lines[was].startTime, o.lines[was].endTime - 0.02);
      v.pause();
      heldAt.current = was;
      setTime(v, back);
      prevT.current = back;
      lastPlayT.current = back;
    } else if (!loopWillContinue) {
      prevT.current = now;
      if (!v.paused) {
        lastPlayT.current = now;
        if (segCfg?.enabled && segCfg.segments.length > 0) {
          const curIdx = segCfg.curSegRef.current;
          const nextIdx = advanceSegmentOnPlay(segCfg.segments, curIdx, before, now);
          if (nextIdx !== curIdx) {
            segCfg.curSegRef.current = nextIdx;
            segCfg.heldSegRef.current = -1;
            segCfg.onCurSeg(nextIdx);
          }
        }
      }
    }
    const tNow = v.currentTime;
    const at = lineAt(o.lines, tNow);
    o.onCur(at, at >= 0 && tNow < o.lines[at].endTime);
    return false;
  }, [seek]);

  // If the final subtitle extends to or past video.duration (or ended fires right after a paused
  // timeupdate), intercept it when watch loop still has repeats left instead of jumping to summary.
  const tryEndLoop = useCallback((): boolean => {
    const o = optsRef.current;
    const v = o.videoRef.current;
    if (!v) return false;
    const oneShot = oneShotRef.current;
    if (oneShot) {
      oneShotRef.current = null;
      const endCap = Number.isFinite(v.duration) ? Math.min(oneShot.endTime, v.duration) : oneShot.endTime;
      const back = Math.max(oneShot.startTime, endCap - 0.05);
      setTime(v, back);
      prevT.current = back;
      lastPlayT.current = back;
      const atBack = oneShot.index >= 0 && oneShot.index < o.lines.length ? oneShot.index : lineAt(o.lines, back);
      heldAt.current = atBack;
      completedAt.current = atBack;
      pinnedRef.current = atBack >= 0 ? { lineId: oneShot.lineId, index: atBack, endTime: oneShot.endTime } : null;
      o.onCur(atBack, atBack >= 0 && back < o.lines[atBack].endTime);
      return true;
    }
    if (o.loop.inGap()) return true;
    const lastIdx = o.lines.length - 1;
    if (lastIdx < 0 || !o.loop.loopOnRef.current) return false;
    const now = v.currentTime;
    if (lineAt(o.lines, now) !== lastIdx) return false;
    const line = o.lines[lastIdx];
    const before = lastPlayT.current;
    const alreadyHandled = heldAt.current === lastIdx || completedAt.current === lastIdx;
    const stillInLastLine = line.endTime >= now - 0.001 || before < line.endTime - 0.001;
    if (alreadyHandled || !stillInLastLine) return false;
    const plays = o.loop.lineEndedAt(lastIdx);
    const shouldLoop = shouldLoopAtVideoEnd({
      loopOn: o.loop.loopOnRef.current,
      times: o.loop.timesRef.current,
      plays,
      autoPause: readAutoPause(o.autoPause),
      busy: o.busy(),
      blocked: o.blocked || pageLoopHeld(),
      lastEnd: line.endTime,
      before,
      now,
      alreadyHandled: false,
    });
    if (!shouldLoop) {
      o.loop.resetPlays();
      completedAt.current = lastIdx;
      return false;
    }
    // Step slightly off `duration` so manual Space / lookup unpause during the gap doesn't restart at 0:00.
    const endCap = Number.isFinite(v.duration) ? Math.min(line.endTime, v.duration) : line.endTime;
    const back = Math.max(line.startTime, endCap - 0.05);
    setTime(v, back);
    prevT.current = back;
    lastPlayT.current = back;
    heldAt.current = lastIdx;
    o.loop.scheduleLoop(() => {
      const cur = optsRef.current;
      if (!cur.loop.loopOnRef.current || cur.busy() || cur.blocked || pageLoopHeld()) return;
      seek(line.startTime, true, true);
    });
    return true;
  }, [seek]);

  useEffect(() => {
    let raf = 0;
    const tick = () => { checkClock(); raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [checkClock]);

  return { seek, playLineOnce, clearOneShot, checkClock, tryEndLoop, gapLine, holdLine };
}

export const watchLegend = (key: (id: string) => string, t: (k: DictKey) => string, ankiReady: boolean): [string, string][] => [
  [key('play'), t('keys.play')],
  [key('prev'), t('keys.prev')],
  [key('next'), t('keys.next')],
  [key('replay'), t('keys.replay')],
  [key('loop'), t('watch.loop')],
  [key('save'), t('watch.keySave')],
  [key('markPrev'), t('watch.keyMarkPrev')],
  [key('list'), t('watch.keyList')],
  [key('markReplay'), t('watch.keyMarkReplay')],
  [key('autoPause'), t('watch.autoPause')],
  [key('subs'), t('watch.keySubs')],
  [key('peek'), t('watch.showLine')],
  [key('full'), t('watch.fullscreen')],
  ...(ankiReady ? [[key('anki'), t('keys.anki')] as [string, string]] : []),
];
