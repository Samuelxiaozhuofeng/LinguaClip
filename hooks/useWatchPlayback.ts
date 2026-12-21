// 看剧页播放生命周期接线（从 WatchPage 拆出，保持 WatchPage ≤ 500 行）：加载恢复、定时与卸载存位置、浓缩播放与倍速同步。
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Subtitle } from '../types';
import { getCondensedPlay } from '../utils/storage';
import { createCondensedGuard, guardedCondensedSeek, resetCondensedGuard } from '../utils/condensedPlay';

export function useWatchPlayback(opts: {
  recordId: string;
  startSec?: number;
  initialReplay: boolean;
  kept: boolean;
  lines: Subtitle[];
  speed: number;
  videoRef: RefObject<HTMLVideoElement | null>;
  busy: () => boolean;
  turnHeld: { current: boolean };
  markReplayActiveRef: { current: boolean };
  markReplayCheckTick: () => void;
  checkClock: () => boolean;
  seek: (sec: number, play?: boolean, keepPlays?: boolean) => void;
  rawSeek: (sec: number, play?: boolean, keepPlays?: boolean) => void;
  readResumePos: (duration: number) => number;
  writePos: (sec: number) => void;
  condensedBlocked: () => boolean;
  onStartNormal: () => void;
}) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const loadedRef = useRef(false);
  const watchPosDirtyRef = useRef(!opts.initialReplay);
  const lastSaved = useRef(0);
  const condensedOn = useMemo(getCondensedPlay, []);
  const condensedGuard = useRef(createCondensedGuard());
  useEffect(() => { resetCondensedGuard(condensedGuard.current); }, [opts.recordId]);

  const startNormalPlayback = useCallback(() => {
    const o = optsRef.current;
    const v = o.videoRef.current;
    if (!v) return;
    watchPosDirtyRef.current = true;
    if (o.startSec !== undefined) {
      if (o.startSec > 0) o.rawSeek(Math.min(o.startSec, Math.max(0, v.duration - 0.1)));
      else if (!o.kept) o.writePos(0);
    } else {
      const pos = o.readResumePos(v.duration);
      if (pos > 0) o.rawSeek(pos);
    }
    v.play().catch(() => {});
    o.onStartNormal();
  }, []);

  const onLoaded = useCallback(() => {
    const o = optsRef.current;
    const v = o.videoRef.current;
    if (!v) return;
    loadedRef.current = true;
    setLoaded(true);
    setDuration(v.duration);
    if (!o.initialReplay) startNormalPlayback();
  }, [startNormalPlayback]);

  const onTime = useCallback(() => {
    const o = optsRef.current;
    if (o.turnHeld.current) return;
    const v = o.videoRef.current;
    if (!v) return;
    if (o.markReplayActiveRef.current) {
      o.markReplayCheckTick();
      setTime(v.currentTime);
      return;
    }
    const segEnded = o.checkClock();
    if (!segEnded && condensedOn && !v.paused && !o.busy() && !o.condensedBlocked()) {
      const jumpTo = guardedCondensedSeek({
        timeSec: v.currentTime, durationSec: v.duration, seeking: v.seeking,
        subtitles: o.lines, guard: condensedGuard.current,
      });
      if (jumpTo !== null) { o.seek(jumpTo, true); return; }
    }
    setTime(v.currentTime);
    if (!o.busy() && !o.kept && watchPosDirtyRef.current && Math.abs(v.currentTime - lastSaved.current) > 5) {
      lastSaved.current = v.currentTime;
      o.writePos(v.currentTime);
    }
  }, [condensedOn]);

  useEffect(() => {
    const v = opts.videoRef.current;
    return () => {
      const o = optsRef.current;
      if (!v || o.kept || v.ended || o.markReplayActiveRef.current || !watchPosDirtyRef.current) return;
      const pos = loadedRef.current ? v.currentTime : o.startSec;
      if (pos !== undefined && (pos > 0 || o.startSec !== undefined)) o.writePos(pos);
    };
  }, [opts.recordId, opts.startSec, opts.videoRef]);

  useEffect(() => {
    if (opts.videoRef.current && !opts.markReplayActiveRef.current) {
      opts.videoRef.current.defaultPlaybackRate = opts.videoRef.current.playbackRate = opts.speed;
    }
  }, [opts.speed, opts.videoRef, opts.markReplayActiveRef]);

  const resetCondensed = useCallback(() => resetCondensedGuard(condensedGuard.current), []);

  return {
    playing, setPlaying, time, setTime, duration, failed, setFailed,
    loaded, loadedRef, watchPosDirtyRef, lastSaved,
    startNormalPlayback, onLoaded, onTime, resetCondensed,
  };
}
