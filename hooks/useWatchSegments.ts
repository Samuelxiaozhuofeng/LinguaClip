// 看剧页「分段看」状态与交互编排（docs/segment-watch.md）：切段、当前段、段末小卡、回听本段标记返回恢复、原地切换看剧模式与断点收口。
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { isAudioRecord } from '../utils/desktop';
import { useT, type DictKey } from '../utils/i18n';
import { formatTimeCode, getLastWay, getWatchPos, setLastWay, setWatchPos } from '../utils/storage';
import {
  advanceSegmentFar, buildWatchSegments, getSegmentFar, getSegmentPos, getSegmentWatchLen,
  normalizeSegmentResume, recordWayChoice, segmentForTime, segmentMarks, setSegmentPos,
  type WatchSegment,
} from '../utils/segmentWatch';
import type { WatchMark } from '../utils/watchMarksPure';
import type { WatchClockSegment } from './useWatchLoop';

export const SEG_REPLAY_BACK_KEYS: { bar: DictKey; end: DictKey } = {
  bar: 'watch.segReplayBack',
  end: 'watch.segReplayBack',
};

export function useWatchSegments(opts: {
  record: VideoRecord;
  initialSegment?: boolean;
  lines: Subtitle[];
  marks: readonly WatchMark[];
  videoRef: RefObject<HTMLVideoElement | null>;
  busy: () => boolean;
  markReplayActiveRef: { current: boolean };
  kept: boolean;
  shadowBlockedRef: { current: boolean }; // 跟读录音中 / 播放我的跟读
  turnHeld: { current: boolean };
  onToast: (msg: string) => void;
}) {
  const t = useT();
  const canSeg = !opts.kept && !isAudioRecord(opts.record);
  const [segOn, setSegOn] = useState(() => canSeg && !!opts.initialSegment);
  const segOnRef = useRef(segOn);
  segOnRef.current = segOn;

  // 段长在本次进入看剧页时读取；在设置里改完后下次进页面重切。
  const [segLen] = useState(getSegmentWatchLen);
  const segments = useMemo(() => buildWatchSegments(opts.lines, segLen), [opts.lines, segLen]);
  const segmentsRef = useRef<WatchSegment[]>(segments);
  segmentsRef.current = segments;
  const linesRef = useRef(opts.lines);
  linesRef.current = opts.lines;

  const [far, setFar] = useState(() => getSegmentFar(opts.record.id));
  useEffect(() => { setFar(getSegmentFar(opts.record.id)); }, [opts.record.id]);

  const [curSegIdx, setCurSegIdx] = useState(0);
  const curSegRef = useRef(0);
  const heldSegRef = useRef(-1);
  const [endSegIdx, setEndSegIdx] = useState<number | null>(null);
  const endSegOpenRef = useRef(false);
  const segReplayRef = useRef<{ segIndex: number; end: number } | null>(null);
  const pendingSegReplayRef = useRef<{ segIndex: number; end: number } | null>(null);
  const [segReplayActive, setSegReplayActive] = useState(false);

  const setCurSeg = useCallback((idx: number) => {
    curSegRef.current = idx;
    setCurSegIdx(prev => (prev === idx ? prev : idx));
  }, []);

  const setEndCard = useCallback((idx: number | null) => {
    endSegOpenRef.current = idx !== null;
    setEndSegIdx(idx);
  }, []);

  // 字幕被编辑或重切后修正段序号，避免下标越界。
  useEffect(() => {
    if (segments.length === 0) { setCurSeg(-1); setEndCard(null); return; }
    const sec = opts.videoRef.current?.currentTime ?? 0;
    const maxIdx = segments.length - 1;
    if (curSegRef.current < 0 || curSegRef.current > maxIdx) {
      setCurSeg(segmentForTime(segments, opts.lines, sec));
    }
    if (endSegIdx !== null && endSegIdx > maxIdx) setEndCard(null);
  }, [segments, opts.lines, opts.videoRef, endSegIdx, setCurSeg, setEndCard]);

  // 读写观看位置的唯一收口：分段看只走 linguaclip_segment_watch，普通看剧只走 linguaclip_watch_pos。
  const readPos = useCallback(
    () => (segOnRef.current ? getSegmentPos(opts.record.id) : getWatchPos(opts.record.id)),
    [opts.record.id],
  );
  const readResumePos = useCallback(
    (duration: number) => {
      const raw = segOnRef.current ? getSegmentPos(opts.record.id) : getWatchPos(opts.record.id);
      if (!segOnRef.current) return raw > 0 && raw < duration - 3 ? raw : 0;
      const norm = normalizeSegmentResume(raw, linesRef.current);
      return norm > 0 ? Math.min(norm, Math.max(0, duration - 0.1)) : 0;
    },
    [opts.record.id],
  );
  const writePos = useCallback(
    (sec: number) => {
      if (segOnRef.current) setSegmentPos(opts.record.id, sec);
      else setWatchPos(opts.record.id, sec);
    },
    [opts.record.id],
  );

  const onEnd = useCallback((seg: WatchSegment) => {
    const nextFar = advanceSegmentFar(opts.record.id, seg.end);
    setFar(nextFar);
    setCurSeg(seg.index);
    setEndCard(seg.index);
  }, [opts.record.id, setCurSeg, setEndCard]);

  const closeEndCard = useCallback(() => {
    // Esc 关小卡：保留 heldSegRef，按空格接着放不再停在同处；手动 seek 关小卡时由时钟先清 heldSegRef。
    setEndCard(null);
  }, [setEndCard]);

  const clockSegment = useMemo<WatchClockSegment>(() => {
    const cfg: WatchClockSegment = {
      enabled: segOn && segments.length > 0,
      segments,
      curSegRef,
      heldSegRef,
      blocked: false,
      onCurSeg: setCurSeg,
      onEnd,
      onSeek: closeEndCard,
    };
    Object.defineProperty(cfg, 'blocked', {
      get: () => opts.turnHeld.current || opts.shadowBlockedRef.current,
      enumerable: true,
    });
    return cfg;
  }, [segOn, segments, opts.turnHeld, opts.shadowBlockedRef, setCurSeg, onEnd, closeEndCard]);

  const curSeg = segOn && curSegIdx >= 0 ? (segments[curSegIdx] ?? null) : null;
  const endSeg = segOn && endSegIdx !== null ? (segments[endSegIdx] ?? null) : null;
  const endNextSeg = endSeg ? (segments[endSeg.index + 1] ?? null) : null;
  const endMarks = useMemo(
    () => (endSeg ? segmentMarks(opts.marks, segments, endSeg.index) : []),
    [endSeg, opts.marks, segments],
  );

  const replayAll = useCallback((seek: (sec: number, play?: boolean) => boolean | void) => {
    if (!endSeg || opts.busy()) return;
    if (seek(endSeg.start, true) === false) return;
    setEndCard(null);
  }, [endSeg, opts, setEndCard]);

  const nextSegment = useCallback((seek: (sec: number, play?: boolean) => boolean | void) => {
    if (!endSeg || !endNextSeg || opts.busy()) return;
    if (seek(endNextSeg.start, true) === false) return;
    setEndCard(null);
  }, [endSeg, endNextSeg, opts, setEndCard]);

  const stopHere = useCallback((args: { clearDirty: () => void; leave: () => void }) => {
    if (!endSeg || !endNextSeg || opts.busy() || opts.markReplayActiveRef.current) return;
    setSegmentPos(opts.record.id, endNextSeg.start);
    setFar(advanceSegmentFar(opts.record.id, endSeg.end));
    args.clearDirty();
    setEndCard(null);
    args.leave();
  }, [endSeg, endNextSeg, opts, setEndCard]);

  // 仅在 startReplay 真正进入回听（调用 prepareReplayEnter）时提交 segReplayRef 与关卡，避免被 busy / blockedStart 拦下后残留状态。
  const startEndReplay = useCallback((startReplay: (q: WatchMark[]) => void) => {
    if (!endSeg || endMarks.length === 0 || opts.busy() || opts.markReplayActiveRef.current || opts.turnHeld.current) return;
    pendingSegReplayRef.current = { segIndex: endSeg.index, end: endSeg.end };
    try {
      startReplay(endMarks);
    } finally {
      pendingSegReplayRef.current = null;
    }
  }, [endSeg, endMarks, opts]);

  const prepareReplayEnter = useCallback(() => {
    if (pendingSegReplayRef.current) {
      segReplayRef.current = pendingSegReplayRef.current;
      pendingSegReplayRef.current = null;
      setSegReplayActive(true);
    }
    setEndCard(null);
  }, [setEndCard]);

  // 退出回听时若来自段末小卡：jumping 则正常看剧不重开；否则回到段末并保留 heldSeg、重开小卡。
  const consumeReplayRestore = useCallback((jumping: boolean): { segIndex: number; back: number } | null => {
    const sr = segReplayRef.current;
    if (!sr) return null;
    segReplayRef.current = null;
    setSegReplayActive(false);
    if (jumping) return null;
    const seg = segmentsRef.current[Math.min(sr.segIndex, Math.max(0, segmentsRef.current.length - 1))];
    const back = seg ? Math.max(seg.start, seg.end - 0.02) : Math.max(0, sr.end - 0.02);
    const idx = seg ? seg.index : sr.segIndex;
    return { segIndex: idx, back };
  }, []);

  const restoreEndCardAt = useCallback((segIndex: number) => {
    setCurSeg(segIndex);
    heldSegRef.current = segIndex;
    setEndCard(segIndex);
  }, [setCurSeg, setEndCard]);

  // 最后一段自然放完或手动「看完了」：只写分段断点归零与 far=末尾。
  const finishAll = useCallback((duration: number): boolean => {
    if (!segOnRef.current) return false;
    const lastEnd = segmentsRef.current.length > 0 ? segmentsRef.current[segmentsRef.current.length - 1].end : 0;
    const farTo = Math.max(Number.isFinite(duration) ? duration : 0, lastEnd);
    setSegmentPos(opts.record.id, 0);
    setFar(advanceSegmentFar(opts.record.id, farTo));
    setEndCard(null);
    return true;
  }, [opts.record.id, setEndCard]);

  // 页内原地切换看剧 ↔ 分段看：先存旧模式断点，清掉小卡 / 循环 / heldSeg，不重载视频。
  const switchKind = useCallback((nextSeg: boolean, args: {
    loaded: boolean;
    dirty: boolean;
    clearTimers: () => void;
    resetSavedAt: (sec: number) => void;
  }) => {
    if (!canSeg || opts.busy() || opts.markReplayActiveRef.current || nextSeg === segOnRef.current) return;
    const v = opts.videoRef.current;
    const curSec = v?.currentTime ?? 0;
    if (args.loaded && v && !v.ended && args.dirty) {
      writePos(curSec);
    }
    args.clearTimers();
    setEndCard(null);
    heldSegRef.current = -1;
    segReplayRef.current = null;
    setSegReplayActive(false);
    recordWayChoice(nextSeg ? 'segment' : 'watch', opts.record.id);
    if (getLastWay(opts.record.id) !== 'watch') setLastWay(opts.record.id, 'watch');
    segOnRef.current = nextSeg;
    setSegOn(nextSeg);
    if (nextSeg && segmentsRef.current.length > 0) {
      setCurSeg(segmentForTime(segmentsRef.current, linesRef.current, curSec));
    }
    args.resetSavedAt(curSec);
    opts.onToast(t('way.switched', { way: t(nextSeg ? 'way.segmentWatch' : 'way.watch'), time: formatTimeCode(curSec) }));
  }, [canSeg, opts, writePos, setEndCard, setCurSeg, t]);

  const cardOpen = segOn && endSeg !== null;

  return {
    segOn, segOnRef, canSeg, segments, curSeg, curSegIdx, endSeg, endMarks,
    far, cardOpen, endSegOpenRef, heldSegRef, clockSegment,
    readPos, readResumePos, writePos,
    closeEndCard, replayAll, nextSegment, stopHere,
    startEndReplay, prepareReplayEnter, consumeReplayRestore, restoreEndCardAt,
    finishAll, switchKind,
    replayBackKeys: segReplayActive ? SEG_REPLAY_BACK_KEYS : null,
  };
}
