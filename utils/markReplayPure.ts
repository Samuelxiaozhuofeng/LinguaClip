// 回听模式的纯逻辑（docs/relisten.md「回听模式」）：起播位置、队列构建与同步、0.15s 前置播放窗口、懂了类型判定（blind/faded/text）、邻句查找与非零结束统计。
import type { Subtitle } from '../types';
import { lineCardId } from './reviewSchedule';
import { lineAt } from './srtParser';
import { groupMarksBySession, isMarkUnvisited, markIdOf, type MarkStatusPatch, type MarkUnderstood, type WatchMark } from './watchMarksPure';

// 从看剧页以外直接进回听（学习页 / 素材库 / 退出浮条）= 独立回听：结束与退出都直接回到 `back` 那一页，不回观看位置。
// all = 没回听的（全听过就全部）；every = 全部标记（首页「回听全部 N 句」）；session = 某次看剧标的。
export type ReplayBack = 'home' | 'library';
export type WatchInitialReplay = ({ mode: 'all' } | { mode: 'every' } | { mode: 'session'; session: number }) & { back?: ReplayBack };

export const MARK_REPLAY_LEAD_SEC = 0.15;
export const MARK_REPLAY_RATES = [0.5, 0.75, 1, 1.25] as const;

// 从学习页 / 退出浮条直接进回听时的队列构建。
export function resolveInitialReplayQueue(
  marks: readonly WatchMark[],
  initial: WatchInitialReplay,
  currentSession: number,
): WatchMark[] {
  if (marks.length === 0) return [];
  if (initial.mode === 'every') return marks.slice();
  if (initial.mode === 'session') {
    const ses = marks.filter(m => m.session === initial.session);
    return ses.length ? ses : marks.slice();
  }
  const { allUnvisited } = groupMarksBySession(marks, currentSession);
  return allUnvisited.length ? allUnvisited : marks.slice();
}

// 乐观更新内存队列里单条标记的状态（与 watchMarksPure.applyPatchStatus 语义一致）。
export function applyOptimisticMarkPatch(
  queue: readonly WatchMark[],
  markId: string,
  patch: MarkStatusPatch,
  now = Date.now(),
): WatchMark[] {
  return queue.map(m => {
    if (m.id !== markId) return m;
    const next: WatchMark = { ...m };
    if (patch.visitedAt !== undefined && next.visitedAt === undefined) next.visitedAt = patch.visitedAt;
    if (patch.helped !== undefined) {
      if (patch.helped) next.helped = true;
      else delete next.helped;
    }
    if (patch.understood !== undefined) {
      if (patch.understood === null) { delete next.understood; delete next.understoodAt; }
      else { next.understood = patch.understood; next.understoodAt = patch.understoodAt ?? now; }
    }
    return next;
  });
}

// 入口不指定从哪条开始时，从队列里第一条没回听的开始，全回听过就从第一条。
export function pickMarkReplayStartIndex(queue: readonly WatchMark[], fromId?: string): number {
  if (queue.length === 0) return -1;
  if (fromId) {
    const hit = queue.findIndex(m => m.id === fromId);
    if (hit >= 0) return hit;
  }
  const unvisited = queue.findIndex(isMarkUnvisited);
  return unvisited >= 0 ? unvisited : 0;
}

// 从句首前 0.15 秒放到句尾停住（按视频总时长夹紧）。
export function markClipWindow(
  mark: Pick<WatchMark, 'start' | 'end'>,
  duration?: number,
): { from: number; to: number } {
  const cap = duration !== undefined && Number.isFinite(duration) && duration > 0 ? duration : null;
  const from = Math.max(0, mark.start - MARK_REPLAY_LEAD_SEC);
  const clampedFrom = cap !== null ? Math.min(from, Math.max(0, cap - 0.05)) : from;
  const rawTo = Math.max(clampedFrom, mark.end);
  const to = cap !== null ? Math.min(rawTo, cap) : rawTo;
  return { from: clampedFrom, to: Math.max(clampedFrom, to) };
}

// 懂了类型判定：没借助且未亮字幕 = blind；借助过且最近一次完整原速盲听 = faded；其余 = text。
export function resolveUnderstoodKind(state: {
  helped: boolean;
  showingSubs: boolean;
  lastFullBlindNormal: boolean;
}): MarkUnderstood {
  if (state.helped) return state.lastFullBlindNormal ? 'faded' : 'text';
  return state.showingSubs ? 'text' : 'blind';
}

export function nextMarkIndex(index: number, total: number): { index: number; ended: boolean } {
  if (total <= 0) return { index: 0, ended: true };
  if (index + 1 < total) return { index: index + 1, ended: false };
  return { index: total - 1, ended: true };
}

export function prevMarkIndex(index: number): number {
  return Math.max(0, index - 1);
}

// 在当前字幕里定位标记句的相邻句（用于回听里「前一句 / 后一句」）。lost 标记找不到原句返回 -1。
export function findNeighborSubtitleIndex(
  lines: readonly Subtitle[],
  mark: Pick<WatchMark, 'start' | 'lost'>,
  dir: -1 | 1,
): number {
  if (lines.length === 0 || mark.lost) return -1;
  const targetId = markIdOf(mark.start);
  let idx = lines.findIndex(l => markIdOf(l.startTime) === targetId);
  if (idx < 0) {
    const approx = lineAt(lines as Subtitle[], mark.start + 0.01);
    if (approx >= 0 && Math.abs(lines[approx].startTime - mark.start) <= 0.25) idx = approx;
  }
  if (idx < 0) return -1;
  const next = idx + dir;
  return next >= 0 && next < lines.length ? next : -1;
}

// 侧栏删标记或后台更新状态时同步回听队列：保留原顺序、剔除已删、刷新状态，不复活已删项。
export function syncMarkQueue(
  queue: readonly WatchMark[],
  latestMarks: readonly WatchMark[],
): WatchMark[] {
  const byId = new Map(latestMarks.map(m => [m.id, m]));
  const out: WatchMark[] = [];
  for (const item of queue) {
    const fresh = byId.get(item.id);
    if (fresh) out.push(fresh);
  }
  return out;
}

export interface MarkReplaySummary {
  total: number;
  blind: number;
  faded: number;
  text: number;
  inReview: number;
  notUnderstood: WatchMark[];
}

export type MarkReplayStatKind = 'blind' | 'faded' | 'text' | 'inReview';

export function summarizeMarkReplay(
  queue: readonly WatchMark[],
  inReviewIds: ReadonlySet<string>,
  videoId: string,
): MarkReplaySummary {
  let blind = 0;
  let faded = 0;
  let text = 0;
  let inReview = 0;
  const notUnderstood: WatchMark[] = [];
  for (const m of queue) {
    if (m.understood === 'blind') blind++;
    else if (m.understood === 'faded') faded++;
    else if (m.understood === 'text') text++;
    else notUnderstood.push(m);
    if (inReviewIds.has(lineCardId(videoId, m.start))) inReview++;
  }
  return { total: queue.length, blind, faded, text, inReview, notUnderstood };
}

// 结束小卡只列非零统计项。
export function nonZeroMarkReplayStats(
  summary: MarkReplaySummary,
): { kind: MarkReplayStatKind; count: number }[] {
  const rows: { kind: MarkReplayStatKind; count: number }[] = [
    { kind: 'blind', count: summary.blind },
    { kind: 'faded', count: summary.faded },
    { kind: 'text', count: summary.text },
    { kind: 'inReview', count: summary.inReview },
  ];
  return rows.filter(r => r.count > 0);
}

// 侧栏删标记或后台更新后，按标记 id 找回当前项（不按旧下标）：当前项还在 = keep；被删了 = switch 到原位置之后第一条
// 幸存项（没有就前一条），调用方须正式切过去重放；队列空了 = exit。结束小卡上只刷新队列，不切换。
export function resyncReplayQueue(
  queue: readonly WatchMark[],
  index: number,
  latestMarks: readonly WatchMark[],
): { action: 'keep' | 'switch' | 'exit'; queue: WatchMark[]; index: number } {
  const synced = syncMarkQueue(queue, latestMarks);
  if (synced.length === 0) return { action: 'exit', queue: synced, index: 0 };
  const curId = queue[index]?.id;
  const kept = curId === undefined ? -1 : synced.findIndex(m => m.id === curId);
  if (kept >= 0) return { action: 'keep', queue: synced, index: kept };
  const survivors = new Set(synced.map(m => m.id));
  const before = queue.slice(0, index).filter(m => survivors.has(m.id)).length;
  return { action: 'switch', queue: synced, index: Math.min(before, synced.length - 1) };
}

export interface ReplayVideoLike {
  paused: boolean;
  pause(): void;
  defaultPlaybackRate: number;
  playbackRate: number;
}

// 退出回听、把视频交还给观看前的复位：先停住（标记 / 邻句可能还在放，跳回 W 后不许自己续播），再恢复观看速度。
export function settleVideoForWatchRestore(v: ReplayVideoLike, speed: number): void {
  v.pause();
  v.defaultPlaybackRate = v.playbackRate = speed;
}

// 关掉邻句卡：邻句还在放就先停住，再清掉它的停止边界（否则主句已放完时视频会一直放下去）。
export function stopContextClip(v: ReplayVideoLike | null, ctx: { current: unknown }): void {
  if (ctx.current && v && !v.paused) v.pause();
  ctx.current = null;
}

// 回听里两种「停」，给 useMarkReplay 用：closeContextLine = 关邻句卡（上面那条）；pauseAll = 打开求助面板（听写等）前全停——
// 关循环、停邻句、暂停主视频，绝不重播（docs/relisten.md 2b；先关邻句再按旧的「在放」去切播放会从主句句首重放）。
export function replayStops<S extends { contextLine: unknown; loopOn: boolean }>(d: {
  video: () => ReplayVideoLike | null; ctx: { current: unknown }; clearLoopTimer: () => void; updateUi: (fn: (p: S) => S) => void;
  busy?: () => boolean; // Anki 录音占着播放器时关邻句卡不动播放器
}) {
  return {
    closeContextLine: () => { if (d.busy?.()) return; stopContextClip(d.video(), d.ctx); d.updateUi(p => ({ ...p, contextLine: null })); },
    pauseAll: () => {
      d.clearLoopTimer();
      const v = d.video();
      d.ctx.current = null;
      if (v && !v.paused) v.pause();
      d.updateUi(p => ({ ...p, contextLine: null, loopOn: false }));
    },
  };
}

// 侧栏删标记 / 后台更新后这一步怎么走：需要换播放位置（切替补项 / 退出回听）时，若 Anki 录音占着播放器或查词卡开着，
// 先 defer（队列原样不动，等放开后再算），免得界面先切了、播放器却没跳（声音与当前项错位）。
export function replayResyncStep(
  queue: readonly WatchMark[],
  index: number,
  latestMarks: readonly WatchMark[],
  state: { ended: boolean; blocked: boolean },
): { action: 'keep' | 'switch' | 'exit' | 'defer'; queue: WatchMark[]; index: number } {
  const res = resyncReplayQueue(queue, index, latestMarks);
  if (res.action === 'switch' && state.ended) return { ...res, action: 'keep' };
  if (res.action !== 'keep' && state.blocked) return { action: 'defer', queue: queue.slice(), index };
  return res;
}

// 回听里按空格：邻句在放 = 停邻句；在放 = 暂停；主句放完了或中途去听过邻句 = 从句首重放；否则接着放。
export function replayToggleAction(state: {
  contextActive: boolean;
  paused: boolean;
  clipFinished: boolean;
  clipInterrupted: boolean;
}): 'stopContext' | 'pause' | 'replayClip' | 'resume' {
  if (state.contextActive) return 'stopContext';
  if (!state.paused) return 'pause';
  return state.clipFinished || state.clipInterrupted ? 'replayClip' : 'resume';
}

// 退出回听停在 W 的保护：play 事件迟到（视频其实已被退出暂停）时不解除，否则跟读留白会把这次暂停当句尾、自动往下放。
export const restoreHoldAfterPlay = (hold: boolean, videoPaused: boolean): boolean => hold && videoPaused;

// 回听控件响应前先过这道闸：Anki 录音占着播放器 = 一律不响应；删标记还挂着 = 先补切（不直接换条 / 走到结束卡）。
export function replayGate(state: { busy: boolean; pendingResync: boolean }): 'ignore' | 'resync' | 'go' {
  if (state.busy) return 'ignore';
  return state.pendingResync ? 'resync' : 'go';
}

export interface MarkContextLine {
  dir: -1 | 1;
  sub: Subtitle;
  lineIndex: number;
}

export interface ReplayUiState {
  active: boolean;
  queue: WatchMark[];
  index: number;
  savedW: number;
  fromSummary: boolean;
  standalone: boolean; // 从看剧页以外进来：退出 = 离开看剧页回入口
  ended: boolean;
  showingSubs: boolean;
  rate: number;
  slowed: boolean;
  loopOn: boolean;
  helped: boolean;
  contextLine: MarkContextLine | null;
}
