// 看剧页标记状态、串行操作队列、提示条与复习卡联动（docs/relisten.md「标记」「本集标记侧栏」）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle } from '../types';
import type { DictKey } from '../utils/i18n';
import { addLine, getAllCards, inReview, subscribeCards, undoAddLine, type AddLineResult, type LineRef } from '../utils/review';
import { resolveAndLockMarkReview } from '../utils/markReviewPref';
import { srtHash } from '../utils/syncClock';
import {
  WatchMarksError, addWatchMark, loadWatchMarks, markIdOf, removeWatchMark, shiftWatchMark,
  subscribeWatchMarks, toggleWatchMark, undoWatchMark, updateWatchMarkStatus,
  type MarkLine, type MarkUndo, type WatchMark,
} from '../utils/watchMarks';
import { abandonMarkPrep, dropMarkPrep, queueMarkPrep } from '../utils/markPrep';

export type MarkToastKind =
  | 'added'
  | 'added_review'
  | 'added_no_review'
  | 'requeued'
  | 'removed'
  | 'prev_already'
  | 'already'
  | 'error';

export interface MarkToastState {
  opId: number;
  kind: MarkToastKind;
  markId?: string;
  start?: number;
  text?: string;
  lineIndex?: number;
  undo?: MarkUndo | null;
  cardRes?: AddLineResult | null;
  errorKey?: DictKey;
  canSwitchPrev?: boolean;
}

const TOAST_MS = 4000;

export function useWatchMarks(params: {
  videoId: string;
  videoFileName: string;
  videoPath?: string;
  subtitleText: string;
  lines: Subtitle[];
  generated?: boolean;
}) {
  const { videoId, videoFileName, videoPath, subtitleText, lines, generated } = params;
  const sessionRef = useRef<{ videoId: string; id: number }>({ videoId, id: Date.now() });
  if (sessionRef.current.videoId !== videoId) {
    sessionRef.current = { videoId, id: Date.now() };
  }
  const session = sessionRef.current.id;

  const srt = useMemo(() => srtHash(subtitleText), [subtitleText]);
  const markLines = useMemo<MarkLine[]>(() => lines.map(l => ({ start: l.startTime, end: l.endTime, text: l.text })), [lines]);

  const [status, setStatus] = useState<'loading' | 'ok' | 'bad' | 'newer' | 'error'>('loading');
  const [marks, setMarks] = useState<WatchMark[]>([]);
  const [inReviewIds, setInReviewIds] = useState<Set<string>>(() => new Set());
  const [toast, setToast] = useState<MarkToastState | null>(null);
  const [toastHovered, setToastHovered] = useState(false);

  const toastRef = useRef<MarkToastState | null>(null);
  toastRef.current = toast;
  const opSeqRef = useRef(0);
  const canceledOpsRef = useRef(new Set<number>());
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
  // 标记后预先拆好（utils/markPrep.ts）：离开看剧页 / 换视频时没发出去的丢掉。
  useEffect(() => () => abandonMarkPrep(videoId), [videoId]);

  const refreshMarks = useCallback(() => {
    let active = true;
    loadWatchMarks(videoId).then(res => {
      if (!active || !aliveRef.current) return;
      setStatus(res.status);
      setMarks(res.marks);
    }).catch(() => {
      if (!active || !aliveRef.current) return;
      setStatus('error');
      setMarks([]);
    });
    return () => { active = false; };
  }, [videoId]);

  useEffect(() => {
    setToast(null);
    setStatus('loading');
    const cancel = refreshMarks();
    const unsub = subscribeWatchMarks(changedId => {
      if (!changedId || changedId === videoId) refreshMarks();
    });
    return () => { cancel(); unsub(); };
  }, [videoId, subtitleText, refreshMarks]);

  useEffect(() => {
    let active = true;
    const syncCards = () => {
      getAllCards().then(cards => {
        if (!active || !aliveRef.current) return;
        const ids = new Set<string>();
        for (const c of cards) {
          if (c.deck === 'line' && c.videoId === videoId && inReview(c)) ids.add(c.id);
        }
        setInReviewIds(ids);
      }).catch(() => {});
    };
    syncCards();
    const unsub = subscribeCards(syncCards);
    return () => { active = false; unsub(); };
  }, [videoId]);

  // 提示条换成新的或消失时清掉悬停：被点掉 / 换掉的那条收不到 mouseleave，不清的话之后每条提示都不再自动消失，
  // A 键就一直当成「改成上一句」去挪早先的标记。
  const toastOpId = toast?.opId;
  useEffect(() => { setToastHovered(false); }, [toastOpId]);

  useEffect(() => {
    if (!toast || toastHovered) return;
    const timer = window.setTimeout(() => {
      setToast(cur => (cur && cur.opId === toast.opId ? null : cur));
    }, TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toast, toastHovered]);

  const showToast = useCallback((next: MarkToastState | null) => {
    toastRef.current = next;
    if (aliveRef.current) setToast(next);
  }, []);

  const showError = useCallback((err: unknown) => {
    const opId = ++opSeqRef.current;
    let errorKey: DictKey = 'watch.markSaveFailed';
    if (err instanceof WatchMarksError) {
      if (err.code === 'cap') errorKey = 'watch.markCapReached';
      else if (err.code === 'bad' || err.code === 'newer') {
        errorKey = 'watch.markUnreadable';
        if (aliveRef.current) setStatus(err.code);
      }
    }
    showToast({ opId, kind: 'error', errorKey });
  }, [showToast]);

  const enqueue = useCallback((task: () => Promise<void>) => {
    const run = chainRef.current.then(task, task);
    chainRef.current = run.catch(() => {});
    return run;
  }, []);

  // 偏好开启且非 generated 素材时，标记成功后顺手加入句子复习；若期间已被撤销 / 改句则立刻撤回迟到的卡。
  const maybeAddReview = useCallback((opId: number, line: Subtitle) => {
    if (generated) return;
    void (async () => {
      const on = await resolveAndLockMarkReview().catch(() => false);
      if (!on || canceledOpsRef.current.has(opId)) return;
      const ref: LineRef = { videoId, videoName: videoFileName, videoPath, text: line.text, start: line.startTime, end: line.endTime };
      const res = await addLine(ref, 'saved').catch(e => { console.error(e); return null; });
      if (!res) return;
      const actuallyAdded = res.created || res.addedReason || res.prevSaved === false;
      if (!actuallyAdded) return;
      if (canceledOpsRef.current.has(opId)) {
        void undoAddLine(res, 'saved').catch(console.error);
        return;
      }
      if (!aliveRef.current) return;
      setToast(cur => {
        if (!cur || cur.opId !== opId) return cur;
        const updated: MarkToastState = { ...cur, kind: 'added_review', cardRes: res };
        toastRef.current = updated;
        return updated;
      });
    })();
  }, [generated, videoId, videoFileName, videoPath]);

  const toggleCurrent = useCallback((curAt: number) => {
    if (curAt < 0 || curAt >= lines.length) return;
    const sub = lines[curAt];
    const line: MarkLine = { start: sub.startTime, end: sub.endTime, text: sub.text };
    void enqueue(async () => {
      try {
        const res = await toggleWatchMark(videoId, { line, session, srt, lines: markLines });
        if (!aliveRef.current) return;
        setStatus('ok');
        setMarks(res.marks);
        const opId = ++opSeqRef.current;
        if (res.action === 'added') {
          showToast({
            opId, kind: 'added', markId: res.mark.id, start: res.mark.start, text: res.mark.text,
            lineIndex: curAt, undo: res.undo, canSwitchPrev: curAt > 0,
          });
          maybeAddReview(opId, sub);
          queueMarkPrep(videoId, sub.text, { start: sub.startTime, end: sub.endTime });
        } else if (res.action === 'requeued') {
          showToast({
            opId, kind: 'requeued', markId: res.mark.id, start: res.mark.start, text: res.mark.text,
            lineIndex: curAt, undo: res.undo, canSwitchPrev: curAt > 0,
          });
        } else {
          // 取消标记永远不碰复习卡（不变量 1）。
          dropMarkPrep(videoId, sub.text);
          showToast({
            opId, kind: 'removed', markId: res.mark.id, start: res.mark.start, text: res.mark.text,
            undo: res.undo, canSwitchPrev: false,
          });
        }
      } catch (e) {
        showError(e);
      }
    });
  }, [enqueue, lines, markLines, maybeAddReview, session, showError, showToast, srt, videoId]);

  const runShift = useCallback(async (active: MarkToastState) => {
    if (!active.canSwitchPrev || !active.undo || active.lineIndex === undefined || active.lineIndex <= 0) return;
    const toIdx = active.lineIndex - 1;
    const sub = lines[toIdx];
    if (!sub) return;
    canceledOpsRef.current.add(active.opId);
    if (active.cardRes) void undoAddLine(active.cardRes, 'saved').catch(console.error);
    if (active.text) dropMarkPrep(videoId, active.text);
    try {
      const toLine: MarkLine = { start: sub.startTime, end: sub.endTime, text: sub.text };
      const res = await shiftWatchMark(videoId, { fromUndo: active.undo, toLine, session, srt, lines: markLines });
      if (!aliveRef.current) return;
      setStatus('ok');
      setMarks(res.marks);
      const opId = ++opSeqRef.current;
      if (res.action === 'shifted') {
        showToast({
          opId, kind: 'added', markId: res.mark.id, start: res.mark.start, text: res.mark.text,
          lineIndex: toIdx, undo: res.undo, canSwitchPrev: toIdx > 0,
        });
        maybeAddReview(opId, sub);
        queueMarkPrep(videoId, sub.text, { start: sub.startTime, end: sub.endTime });
      } else {
        showToast({ opId, kind: 'prev_already', markId: res.mark.id, start: res.mark.start, text: res.mark.text });
      }
    } catch (e) {
      showError(e);
    }
  }, [lines, markLines, maybeAddReview, session, showError, showToast, srt, videoId]);

  const shiftToPrev = useCallback(() => {
    void enqueue(async () => {
      const active = toastRef.current;
      if (active) await runShift(active);
    });
  }, [enqueue, runShift]);

  // A 键：提示条在（且可改上一句）→ 改成上一句；不在 → 直接标当前句的前一句。
  const markPrev = useCallback((curAt: number) => {
    void enqueue(async () => {
      const active = toastRef.current;
      if (active && active.canSwitchPrev && active.undo && active.lineIndex !== undefined && active.lineIndex > 0) {
        await runShift(active);
        return;
      }
      const prevIdx = curAt - 1;
      if (prevIdx < 0 || prevIdx >= lines.length) return;
      const sub = lines[prevIdx];
      const line: MarkLine = { start: sub.startTime, end: sub.endTime, text: sub.text };
      try {
        const res = await addWatchMark(videoId, { line, session, srt, lines: markLines });
        if (!aliveRef.current) return;
        setStatus('ok');
        setMarks(res.marks);
        const opId = ++opSeqRef.current;
        if (res.action === 'added') {
          showToast({
            opId, kind: 'added', markId: res.mark.id, start: res.mark.start, text: res.mark.text,
            lineIndex: prevIdx, undo: res.undo, canSwitchPrev: prevIdx > 0,
          });
          maybeAddReview(opId, sub);
          queueMarkPrep(videoId, sub.text, { start: sub.startTime, end: sub.endTime });
        } else if (res.action === 'requeued') {
          showToast({
            opId, kind: 'requeued', markId: res.mark.id, start: res.mark.start, text: res.mark.text,
            lineIndex: prevIdx, undo: res.undo, canSwitchPrev: prevIdx > 0,
          });
        } else {
          showToast({ opId, kind: 'already', markId: res.mark.id, start: res.mark.start, text: res.mark.text });
        }
      } catch (e) {
        showError(e);
      }
    });
  }, [enqueue, lines, markLines, maybeAddReview, session, showError, showToast, srt, videoId]);

  const removeMark = useCallback((markId: string) => {
    void enqueue(async () => {
      try {
        const res = await removeWatchMark(videoId, markId, { srt, lines: markLines });
        if (!res || !aliveRef.current) return;
        setStatus('ok');
        setMarks(res.marks);
        dropMarkPrep(videoId, res.removed.text); // 侧栏取消 = 和再按 S 取消一样，没发出的讲解 / 发音都不再做
        const opId = ++opSeqRef.current;
        // 取消标记永远不碰复习卡（不变量 1）。
        showToast({
          opId, kind: 'removed', markId: res.removed.id, start: res.removed.start, text: res.removed.text,
          undo: res.undo, canSwitchPrev: false,
        });
      } catch (e) {
        showError(e);
      }
    });
  }, [enqueue, markLines, showError, showToast, srt, videoId]);

  const undoToast = useCallback(() => {
    void enqueue(async () => {
      const active = toastRef.current;
      if (!active || !active.undo) return;
      canceledOpsRef.current.add(active.opId);
      if (active.cardRes) void undoAddLine(active.cardRes, 'saved').catch(console.error);
      if (active.kind !== 'removed' && active.text) dropMarkPrep(videoId, active.text);
      try {
        const res = await undoWatchMark(videoId, active.undo, { srt, lines: markLines });
        if (!aliveRef.current) return;
        setStatus('ok');
        setMarks(res.marks);
        showToast(null);
      } catch (e) {
        showError(e);
      }
    });
  }, [enqueue, markLines, showError, showToast, srt, videoId]);

  const declineReview = useCallback(() => {
    const active = toastRef.current;
    if (!active || !active.cardRes) return;
    const cardRes = active.cardRes;
    canceledOpsRef.current.add(active.opId);
    void undoAddLine(cardRes, 'saved').catch(console.error);
    showToast({ ...active, kind: 'added_no_review', cardRes: null });
  }, [showToast]);

  const clearUnderstood = useCallback((markId: string) => {
    void updateWatchMarkStatus(videoId, markId, { understood: null, understoodAt: null }).catch(console.error);
  }, [videoId]);

  const markedIdSet = useMemo(() => new Set(marks.map(m => m.id)), [marks]);
  const sessionMarks = useMemo(() => marks.filter(m => m.session === session), [marks, session]);
  const sessionMarkIds = useMemo(() => new Set(sessionMarks.map(m => m.id)), [sessionMarks]);
  const isTargetMarked = useCallback((sub: Subtitle | null) => (sub ? markedIdSet.has(markIdOf(sub.startTime)) : false), [markedIdSet]);
  const isTargetSessionMarked = useCallback((sub: Subtitle | null) => (sub ? sessionMarkIds.has(markIdOf(sub.startTime)) : false), [sessionMarkIds]);

  return {
    session,
    status,
    marks,
    sessionMarks,
    markedIdSet,
    sessionMarkIds,
    inReviewIds,
    toast,
    setToastHovered,
    isTargetMarked,
    isTargetSessionMarked,
    toggleCurrent,
    markPrev,
    shiftToPrev,
    removeMark,
    undoToast,
    declineReview,
    clearUnderstood,
  };
}
