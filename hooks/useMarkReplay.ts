// 看剧页「回听模式」状态机（docs/relisten.md「回听模式」）：独立观看位置 W、0.15s 前置单句播放、曝光安全跳转、第 2 次手动重播自动 0.75×、盲听 / 借助 / 撤辅助懂了判定与邻句改标。
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Subtitle } from '../types';
import { exposureBreak } from '../utils/exposure';
import { helpedTarget } from '../utils/listenGuard';
import { listenHost } from './useListenSel';
import { useT } from '../utils/i18n';
import { LOOP_GAP_MS } from '../utils/loop';
import {
  applyOptimisticMarkPatch, findNeighborSubtitleIndex, markClipWindow, nextMarkIndex,
  pickMarkReplayStartIndex, prevMarkIndex, resolveInitialReplayQueue, resolveUnderstoodKind,
  replayGate, replayResyncStep, replayStops, replayToggleAction, stopContextClip, type WatchInitialReplay,
  type MarkContextLine, type ReplayUiState,
} from '../utils/markReplayPure';
import { getSlowReplay, getWatchPos, type MarkReplaySubs } from '../utils/storage';
import { NO_REPLAYS, replayRate, replaySpan, tallyReplay, type ReplayTally } from '../utils/studyWays';
import { srtHash } from '../utils/syncClock';
import { replaceWatchMark, updateWatchMarkStatus, type MarkLine, type MarkStatusPatch, type WatchMark } from '../utils/watchMarks';

export type { MarkContextLine, WatchInitialReplay };

const INIT_UI: ReplayUiState = {
  active: false, queue: [], index: 0, savedW: 0, fromSummary: false, standalone: false, ended: false,
  showingSubs: false, rate: 1, slowed: false, loopOn: false, helped: false, contextLine: null,
};

export function useMarkReplay(opts: {
  videoId: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  lines: Subtitle[];
  subtitleText: string;
  marks: WatchMark[];
  markStatus: 'loading' | 'ok' | 'bad' | 'newer' | 'error';
  markSession: number;
  markReplaySubs: MarkReplaySubs;
  setMarkReplaySubs: (subs: MarkReplaySubs) => void;
  busy: () => boolean;
  blockedStart: () => boolean;
  lookupOpen: () => boolean;
  onPrepareEnter: () => void;
  onRestoreWatch: (w: number, fromSummary: boolean, jumping: boolean) => void;
  onStandaloneExit: () => void; // 独立回听结束 / 退出：直接回入口，不碰观看位置
  onToast: (msg: string) => void;
  initialReplay?: WatchInitialReplay;
  loaded: boolean;
  onInitialFallback: () => void;
  getWatchPos?: () => number; // 分段看时由页面传入分段断点读取，避免读写 linguaclip_watch_pos
}) {
  const t = useT();
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const [ui, setUi] = useState<ReplayUiState>(INIT_UI);
  const uiRef = useRef<ReplayUiState>(ui);
  const updateUi = useCallback((fn: (prev: ReplayUiState) => ReplayUiState) => {
    const next = fn(uiRef.current);
    uiRef.current = next;
    setUi(next);
  }, []);
  const activeRef = useRef(false);
  activeRef.current = ui.active;

  const clipFinishedRef = useRef(false);
  const clipInterruptedRef = useRef(false); // 主句没放完就去听了邻句：之后空格从主句句首重放
  const pendingResyncRef = useRef(false); // 删标记时播放器被占着：等放开再切
  const passBlindRef = useRef(false);
  const passNormalRateRef = useRef(true);
  const lastFullBlindNormalRef = useRef(false);
  const replayTallyRef = useRef<ReplayTally>(NO_REPLAYS);
  const manualRateRef = useRef(false);
  const contextClipRef = useRef<{ start: number; end: number } | null>(null);
  const loopTimerRef = useRef(0);

  const srt = useMemo(() => srtHash(opts.subtitleText), [opts.subtitleText]);
  const markLines = useMemo<MarkLine[]>(
    () => opts.lines.map(l => ({ start: l.startTime, end: l.endTime, text: l.text })),
    [opts.lines],
  );

  const clearLoopTimer = useCallback(() => {
    if (loopTimerRef.current) {
      window.clearTimeout(loopTimerRef.current);
      loopTimerRef.current = 0;
    }
  }, []);

  // 曝光安全跳转：任何写 currentTime 之前先同步断开曝光；Anki 录音 busy 时拒跳。
  const replaySeek = useCallback((sec: number, play: boolean, playbackRate?: number) => {
    const o = optsRef.current;
    const v = o.videoRef.current;
    if (!v || o.busy()) return false;
    const cap = Number.isFinite(v.duration) && v.duration > 0 ? v.duration - 0.05 : sec;
    const to = Math.max(0, Math.min(sec, Math.max(0, cap)));
    if (play) listenHost().yieldToMain(); // the lookup card goes first: its sound never plays over this line
    exposureBreak(v);
    v.currentTime = to;
    if (playbackRate !== undefined) {
      v.defaultPlaybackRate = playbackRate;
      v.playbackRate = playbackRate;
    }
    if (play) v.play().catch(() => {});
    else v.pause();
    return true;
  }, []);

  const patchMark = useCallback((markId: string, patch: MarkStatusPatch) => {
    updateUi(prev => ({ ...prev, queue: applyOptimisticMarkPatch(prev.queue, markId, patch) }));
    void updateWatchMarkStatus(optsRef.current.videoId, markId, patch).catch(console.error);
  }, [updateUi]);

  const playClip = useCallback((mark: WatchMark, effRate: number, blind: boolean) => {
    clearLoopTimer();
    contextClipRef.current = null;
    const win = markClipWindow(mark, optsRef.current.videoRef.current?.duration);
    clipFinishedRef.current = false;
    clipInterruptedRef.current = false;
    passBlindRef.current = blind;
    passNormalRateRef.current = effRate === 1;
    replaySeek(win.from, true, effRate);
  }, [clearLoopTimer, replaySeek]);

  const goTo = useCallback((nextIdx: number, listOverride?: WatchMark[], forceShowSubs?: boolean) => {
    const list = listOverride ?? uiRef.current.queue;
    if (nextIdx < 0 || list.length === 0) return;
    if (nextIdx >= list.length) {
      clearLoopTimer();
      contextClipRef.current = null;
      listenHost().yieldToMain(); // the queue is over: the lookup card stops and closes like on any other move
      optsRef.current.videoRef.current?.pause();
      updateUi(p => ({ ...p, ended: true, contextLine: null }));
      return;
    }
    const item = list[nextIdx];
    const show = forceShowSubs ?? (optsRef.current.markReplaySubs === 'show');
    lastFullBlindNormalRef.current = false;
    replayTallyRef.current = NO_REPLAYS;
    manualRateRef.current = false;
    updateUi(p => ({
      ...p,
      queue: list,
      index: nextIdx,
      ended: false,
      contextLine: null,
      showingSubs: show,
      helped: !!item.helped,
      slowed: false,
      loopOn: false,
    }));
    playClip(item, uiRef.current.rate, !show);
  }, [clearLoopTimer, playClip, updateUi]);

  // toWatch: 独立回听里从侧栏点某句 = 转成正常看剧（回到观看位置再跳过去），不离开页面。
  const leaveReplay = useCallback((toWatch: boolean) => {
    if (!uiRef.current.active || optsRef.current.busy()) return;
    const { savedW, fromSummary, standalone } = uiRef.current;
    clearLoopTimer();
    contextClipRef.current = null;
    if (standalone && !toWatch) { optsRef.current.videoRef.current?.pause(); optsRef.current.onStandaloneExit(); return; } // 保持回听态直到页面卸载：位置不写、不闪回观看画面
    activeRef.current = false;
    updateUi(p => ({ ...INIT_UI, rate: p.rate }));
    optsRef.current.onRestoreWatch(savedW, fromSummary, toWatch);
  }, [clearLoopTimer, updateUi]);
  const exit = useCallback(() => leaveReplay(false), [leaveReplay]);
  const exitToWatch = useCallback(() => leaveReplay(true), [leaveReplay]);

  const start = useCallback((
    rawQueue: WatchMark[],
    fromId?: string,
    enterOpts?: { fromSummary?: boolean; fromHome?: boolean; initialW?: number; standalone?: boolean },
  ) => {
    const o = optsRef.current;
    if (o.blockedStart() || rawQueue.length === 0) return;
    clearLoopTimer();
    const startIdx = pickMarkReplayStartIndex(rawQueue, fromId);
    if (startIdx < 0) return;
    const wasActive = uiRef.current.active;
    const fromSum = !!enterOpts?.fromSummary;
    const w = wasActive
      ? uiRef.current.savedW
      : fromSum
        ? 0
        : enterOpts?.fromHome
          ? (enterOpts.initialW ?? (o.getWatchPos ? o.getWatchPos() : getWatchPos(o.videoId)))
          : (o.videoRef.current?.currentTime ?? (o.getWatchPos ? o.getWatchPos() : getWatchPos(o.videoId)));
    o.onPrepareEnter();
    activeRef.current = true;
    const copy = rawQueue.slice();
    updateUi(p => ({ ...p, active: true, savedW: w, fromSummary: wasActive ? p.fromSummary : fromSum, standalone: wasActive ? p.standalone : !!enterOpts?.standalone, queue: copy }));
    goTo(startIdx, copy);
  }, [clearLoopTimer, goTo, updateUi]);

  // 侧栏删标记或后台更新时同步队列（绝不复活已删项）：按 id 找回当前项；当前项被删就正式切到替补项重放；队列空了自动退出。
  // Anki 录音 / 查词卡占着时先挂起，checkTick 每帧重试。
  const applyResync = useCallback(() => {
    const st = uiRef.current;
    const o = optsRef.current;
    if (!st.active) { pendingResyncRef.current = false; return; }
    const res = replayResyncStep(st.queue, st.index, o.marks, { ended: st.ended, blocked: o.busy() || o.lookupOpen() });
    pendingResyncRef.current = res.action === 'defer';
    if (res.action === 'defer') return;
    if (res.action === 'exit') { exit(); return; }
    if (res.action === 'switch') { goTo(res.index, res.queue); return; }
    updateUi(p => ({ ...p, queue: res.queue, index: res.index }));
  }, [exit, goTo, updateUi]);
  useEffect(() => { applyResync(); }, [opts.marks, applyResync]);
  // 查词卡关掉 / 录音结束那一刻补切挂起的删除（视频停着时 checkTick 不跑）。
  useEffect(() => { if (pendingResyncRef.current && !optsRef.current.busy() && !optsRef.current.lookupOpen()) applyResync(); });
  // 回听控件统一过闸：录音中不响应；删标记还挂着 = 先补切，这一下不再换条 / 走到结束卡。
  const passGate = useCallback(() => {
    const g = replayGate({ busy: optsRef.current.busy(), pendingResync: pendingResyncRef.current });
    if (g === 'resync') applyResync();
    return g === 'go';
  }, [applyResync]);

  // 从学习页 / 退出浮条直接进回听：等视频 metadata 与标记都就绪后立刻进入，不覆盖观看位置。
  const initialConsumedRef = useRef(false);
  useEffect(() => { initialConsumedRef.current = false; }, [opts.videoId, opts.initialReplay]);
  useEffect(() => {
    const init = opts.initialReplay;
    if (!init || initialConsumedRef.current || !opts.loaded || opts.markStatus === 'loading') return;
    initialConsumedRef.current = true;
    if (opts.markStatus !== 'ok' || opts.marks.length === 0) {
      opts.onInitialFallback();
      return;
    }
    const q = resolveInitialReplayQueue(opts.marks, init, opts.markSession);
    start(q, init.mode === 'every' ? q[0]?.id : undefined, { fromHome: true, initialW: optsRef.current.getWatchPos ? optsRef.current.getWatchPos() : getWatchPos(opts.videoId), standalone: true });
  }, [opts.initialReplay, opts.loaded, opts.markStatus, opts.marks, opts.markSession, opts.videoId, opts.onInitialFallback, start]);

  const finishCurrentClip = useCallback(() => {
    const st = uiRef.current;
    const item = st.queue[st.index];
    if (!item) return;
    clipFinishedRef.current = true;
    if (!item.visitedAt) patchMark(item.id, { visitedAt: Date.now() });
    if (passBlindRef.current && passNormalRateRef.current) lastFullBlindNormalRef.current = true;
    if (st.loopOn) {
      const expectedId = item.id;
      clearLoopTimer();
      loopTimerRef.current = window.setTimeout(() => {
        loopTimerRef.current = 0;
        const o = optsRef.current;
        const nowSt = uiRef.current;
        const cur = nowSt.queue[nowSt.index];
        if (!nowSt.active || nowSt.ended || !nowSt.loopOn || o.busy() || o.lookupOpen() || cur?.id !== expectedId) return;
        playClip(cur, nowSt.slowed ? 0.75 : nowSt.rate, !nowSt.showingSubs);
      }, LOOP_GAP_MS);
    }
  }, [clearLoopTimer, patchMark, playClip]);

  const checkTick = useCallback(() => {
    const o = optsRef.current;
    const v = o.videoRef.current;
    if (pendingResyncRef.current && !o.busy() && !o.lookupOpen()) applyResync();
    const st = uiRef.current;
    if (!st.active || st.ended || !v || o.busy() || v.seeking || v.paused) return;
    const ctx = contextClipRef.current;
    if (ctx) {
      if (v.currentTime >= ctx.end - 0.01) { v.pause(); contextClipRef.current = null; }
      return;
    }
    if (clipFinishedRef.current) return;
    const item = st.queue[st.index];
    if (!item) return;
    if (v.currentTime >= markClipWindow(item, v.duration).to - 0.01) {
      v.pause();
      finishCurrentClip();
    }
  }, [applyResync, finishCurrentClip]);

  const onVideoEnded = useCallback(() => {
    if (!uiRef.current.active) return;
    if (contextClipRef.current) { contextClipRef.current = null; return; }
    if (!clipFinishedRef.current) finishCurrentClip();
  }, [finishCurrentClip]);

  useEffect(() => {
    if (!ui.active || ui.ended) return;
    let raf = 0;
    const tick = () => { checkTick(); raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [ui.active, ui.ended, checkTick]);

  useEffect(() => () => clearLoopTimer(), [clearLoopTimer]);

  // forId: only that mark (the one a lookup card was opened on); returns the mark written, null = none.
  const noteHelped = useCallback((forId?: string | null): string | null => {
    const st = uiRef.current;
    const item = st.active ? st.queue[st.index] : null;
    if (!item || helpedTarget(item.id, forId) === null) return null;
    passBlindRef.current = false;
    lastFullBlindNormalRef.current = false;
    if (!st.helped) updateUi(p => ({ ...p, helped: true }));
    if (!item.helped) patchMark(item.id, { helped: true });
    return item.id;
  }, [patchMark, updateUi]);

  const revealSubs = useCallback(() => {
    if (!uiRef.current.active || uiRef.current.showingSubs) return;
    updateUi(p => ({ ...p, showingSubs: true }));
    noteHelped();
  }, [noteHelped, updateUi]);

  const changeSubsPref = useCallback((pref: MarkReplaySubs) => {
    if (optsRef.current.busy()) return; // Anki 录音中不动播放器（停邻句会截断录音）
    optsRef.current.setMarkReplaySubs(pref);
    const show = pref === 'show';
    if (uiRef.current.showingSubs === show) return;
    if (!show) stopContextClip(optsRef.current.videoRef.current, contextClipRef);
    updateUi(p => ({ ...p, showingSubs: show, ...(show ? {} : { contextLine: null }) }));
    if (show) noteHelped();
  }, [noteHelped, updateUi]);

  const togglePlay = useCallback(() => {
    const o = optsRef.current;
    const v = o.videoRef.current;
    const st = uiRef.current;
    if (!st.active || st.ended || !v || o.busy()) return;
    clearLoopTimer();
    const act = replayToggleAction({
      contextActive: !!contextClipRef.current, paused: v.paused,
      clipFinished: clipFinishedRef.current, clipInterrupted: clipInterruptedRef.current,
    });
    if (act === 'stopContext') { contextClipRef.current = null; v.pause(); return; }
    if (act === 'pause') { v.pause(); return; }
    if (!passGate()) return; // 删当前标记还挂着：先补切，不重播已删的那句
    const item = st.queue[st.index];
    if (!item) return;
    if (act === 'replayClip') playClip(item, st.slowed ? 0.75 : st.rate, !st.showingSubs);
    else { listenHost().yieldToMain(); v.play().catch(() => {}); }
  }, [clearLoopTimer, passGate, playClip]);

  // 手动重播：复用 tallyReplay / replayRate，第 2 次起自动 0.75×，手动改速度即撤销。
  const replay = useCallback(() => {
    const st = uiRef.current;
    if (!st.active || st.ended || !passGate()) return;
    const item = st.queue[st.index];
    if (!item) return;
    const nextTally = tallyReplay(replayTallyRef.current, replaySpan());
    replayTallyRef.current = nextTally;
    const count = nextTally.counts[replaySpan()] ?? 0;
    const { rate: effRate, slowed: isSlow } = replayRate(st.rate, count, getSlowReplay() && !manualRateRef.current);
    updateUi(p => ({ ...p, slowed: isSlow }));
    playClip(item, effRate, !st.showingSubs);
  }, [passGate, playClip, updateUi]);

  const setReplayRate = useCallback((nextRate: number) => {
    manualRateRef.current = true;
    if (nextRate !== 1) passNormalRateRef.current = false;
    updateUi(p => ({ ...p, rate: nextRate, slowed: false }));
    const v = optsRef.current.videoRef.current;
    if (v && uiRef.current.active) { v.defaultPlaybackRate = nextRate; v.playbackRate = nextRate; }
  }, [updateUi]);

  const toggleLoop = useCallback(() => {
    const st = uiRef.current;
    if (!st.active || st.ended || optsRef.current.busy()) return;
    const next = !st.loopOn;
    updateUi(p => ({ ...p, loopOn: next }));
    if (!next) { clearLoopTimer(); return; }
    const v = optsRef.current.videoRef.current;
    const item = st.queue[st.index];
    if (v && v.paused && item && passGate()) playClip(item, st.slowed ? 0.75 : st.rate, !st.showingSubs);
  }, [clearLoopTimer, passGate, playClip, updateUi]);

  const prev = useCallback(() => {
    const st = uiRef.current;
    if (!st.active || !passGate()) return;
    const target = prevMarkIndex(st.index);
    if (target !== st.index) goTo(target);
  }, [goTo, passGate]);

  const next = useCallback(() => {
    const st = uiRef.current;
    if (!st.active || !passGate()) return;
    const res = nextMarkIndex(st.index, st.queue.length);
    goTo(res.ended ? st.queue.length : res.index);
  }, [goTo, passGate]);

  const jumpToDot = useCallback((i: number) => {
    const st = uiRef.current;
    if (!st.active || !passGate()) return;
    if (i >= 0 && i < st.queue.length) goTo(i);
  }, [goTo, passGate]);

  const toggleUnderstood = useCallback(() => {
    const st = uiRef.current;
    if (!st.active || st.ended || !passGate()) return;
    const item = st.queue[st.index];
    if (!item) return;
    if (item.understood) { patchMark(item.id, { understood: null, understoodAt: null }); return; }
    const kind = resolveUnderstoodKind({
      helped: st.helped,
      showingSubs: st.showingSubs,
      lastFullBlindNormal: lastFullBlindNormalRef.current,
    });
    const now = Date.now();
    patchMark(item.id, { understood: kind, understoodAt: now, ...(item.visitedAt ? {} : { visitedAt: now }) });
    next();
  }, [next, passGate, patchMark]);

  // ↺ 不看字幕再听一遍（H）：藏字幕 + 1× + 放整句。
  const unaidedReplay = useCallback(() => {
    const st = uiRef.current;
    if (!st.active || st.ended || !st.helped || !passGate()) return;
    const item = st.queue[st.index];
    if (!item) return;
    manualRateRef.current = false;
    replayTallyRef.current = NO_REPLAYS;
    updateUi(p => ({ ...p, contextLine: null, showingSubs: false, rate: 1, slowed: false, loopOn: false }));
    playClip(item, 1, true);
  }, [passGate, playClip, updateUi]);

  // 听写 / 跟读面板（docs/relisten.md 2b）：放这一句或其中一段（0..1），同一套曝光断开 / busy 判断；blind = 藏着字幕放（跟读亮着字幕放传 false）。
  // 返回是否放出去了（拆开教我放原声块：false = 视频不可用 / 被挡，退回标准发音）。
  const dictationPlay = useCallback((fromRatio = 0, toRatio?: number, blind = true): boolean => {
    const st = uiRef.current;
    const item = st.active && !st.ended ? st.queue[st.index] : null;
    if (!item || !passGate()) return false;
    const rate = st.slowed ? 0.75 : st.rate;
    if (fromRatio <= 0 && toRatio === undefined) { playClip(item, rate, blind); return true; }
    const v = optsRef.current.videoRef.current;
    if (!v || v.error) return false;
    clearLoopTimer();
    const span = item.end - item.start;
    if (!clipFinishedRef.current) clipInterruptedRef.current = true;
    contextClipRef.current = { start: item.start + span * fromRatio, end: toRatio === undefined ? item.end : item.start + span * toRatio };
    return replaySeek(contextClipRef.current.start, true, rate);
  }, [clearLoopTimer, passGate, playClip, replaySeek]);
  const markBlind = useCallback(() => {
    const item = uiRef.current.active ? uiRef.current.queue[uiRef.current.index] : null;
    if (!item || item.understood || uiRef.current.helped) return;
    const now = Date.now();
    patchMark(item.id, { understood: 'blind', understoodAt: now, ...(item.visitedAt ? {} : { visitedAt: now }) });
  }, [patchMark]);

  const currentItem = ui.active ? ui.queue[ui.index] ?? null : null;
  const prevNeighborIdx = useMemo(() => (currentItem ? findNeighborSubtitleIndex(opts.lines, currentItem, -1) : -1), [opts.lines, currentItem]);
  const nextNeighborIdx = useMemo(() => (currentItem ? findNeighborSubtitleIndex(opts.lines, currentItem, 1) : -1), [opts.lines, currentItem]);

  const playNeighbor = useCallback((dir: -1 | 1) => {
    const o = optsRef.current;
    const st = uiRef.current;
    if (!st.active || st.ended || !passGate()) return;
    const item = st.queue[st.index];
    if (!item) return;
    const idx = findNeighborSubtitleIndex(o.lines, item, dir);
    if (idx < 0) return;
    clearLoopTimer();
    const sub = o.lines[idx];
    updateUi(p => ({ ...p, contextLine: { dir, sub, lineIndex: idx } }));
    if (!clipFinishedRef.current) clipInterruptedRef.current = true;
    contextClipRef.current = { start: sub.startTime, end: sub.endTime };
    replaySeek(sub.startTime, true, 1);
  }, [clearLoopTimer, passGate, replaySeek, updateUi]);

  const replaceWithNeighbor = useCallback(() => {
    const o = optsRef.current;
    const st = uiRef.current;
    const cur = st.queue[st.index];
    if (!st.active || !cur || !st.contextLine || o.busy()) return;
    const targetSub = st.contextLine.sub;
    const toLine: MarkLine = { start: targetSub.startTime, end: targetSub.endTime, text: targetSub.text };
    const atIdx = st.index;
    void replaceWatchMark(o.videoId, { fromId: cur.id, toLine, srt, lines: markLines }).then(res => {
      if (!res || !uiRef.current.active) return;
      if (res.action === 'already') { o.onToast(t('watch.replayMoveAlready')); return; }
      const updated = uiRef.current.queue.slice();
      if (atIdx < updated.length) updated[atIdx] = res.mark;
      o.onToast(t('watch.replayMoved'));
      goTo(atIdx, updated, true);
    }).catch(console.error);
  }, [goTo, markLines, srt, t]);

  const replayRemaining = useCallback((remaining: WatchMark[]) => {
    if (remaining.length === 0) { exit(); return; }
    goTo(0, remaining.slice());
  }, [exit, goTo]);

  return {
    ...ui,
    activeRef,
    currentItem,
    effectiveRate: ui.slowed ? 0.75 : ui.rate,
    canUnaid: ui.showingSubs && ui.helped,
    hasPrevNeighbor: prevNeighborIdx >= 0,
    hasNextNeighbor: nextNeighborIdx >= 0,
    start, exit, exitToWatch, checkTick, onVideoEnded, noteHelped, revealSubs, changeSubsPref,
    togglePlay, replay, setReplayRate, toggleLoop, prev, next, jumpToDot, toggleUnderstood,
    unaidedReplay, playNeighbor, replaceWithNeighbor, replayRemaining, dictationPlay, markBlind,
    closeEnd: () => updateUi(p => ({ ...p, ended: false })),
    ...replayStops({ video: () => optsRef.current.videoRef.current, ctx: contextClipRef, clearLoopTimer, updateUi, busy: () => optsRef.current.busy() }),
  };
}
