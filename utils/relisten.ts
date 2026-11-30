// 整集间隔重听对比与今日推荐素材挑选（B2.2）：1 / 3 / 7 / 21 天无惩罚顺延，仅保留最近两次对比（零无界数组、零 Tauri 依赖）。
import type { RelistenState, VideoRecord } from '../types';
import { isTextOnly } from './mediaKind';
import { getRelistenOn } from './storage';
import { notifySyncDirty } from './syncMeta';
import { updateVideoWith } from './videoStorage';

export type { RelistenState };

export const RELISTEN_DAYS = [1, 3, 7, 21] as const;
export const RELISTEN_DAY_MS = 86_400_000;
export const COMFORT_PCT_MIN = 75;
export const COMFORT_PCT_MAX = 95;
const COMFORT_PCT_IDEAL = 85;

export interface RelistenComparison {
  prevMissed: number;
  lastMissed: number;
  delta: number;
}

export interface RelistenCompletionResult {
  relisten: RelistenState;
  intervalDays: number;
  comparison: RelistenComparison | null;
}

export interface WatchRelistenBaseline {
  mine: number;
  looked: number;
}

/** Newly added watch difficulties since the current pass started (in-place replay sets baseline). */
export function computeWatchRelistenMissed(
  mineCount: number,
  lookedCount: number,
  baseline: WatchRelistenBaseline = { mine: 0, looked: 0 },
): number {
  return Math.max(0, mineCount - baseline.mine) + Math.max(0, lookedCount - baseline.looked);
}

const nonNegInt = (v: unknown): number | null => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  return Math.floor(v);
};

/** Strictly sanitize a `RelistenState` to at most 4 bounded scalar keys (never arrays or unknown fields). */
export function sanitizeRelistenState(raw: unknown): RelistenState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const round = nonNegInt(o.round);
  const dueAt = nonNegInt(o.dueAt);
  const lastMissed = nonNegInt(o.lastMissed);
  if (round === null || round < 1 || dueAt === null || lastMissed === null) return undefined;
  const prevMissed = o.prevMissed === undefined ? undefined : nonNegInt(o.prevMissed);
  return prevMissed !== undefined && prevMissed !== null
    ? { round, dueAt, lastMissed, prevMissed }
    : { round, dueAt, lastMissed };
}

function compareRelistenState(a: RelistenState, b: RelistenState): number {
  if (a.round !== b.round) return a.round - b.round;
  const aDone = a.dueAt === 0 ? 1 : 0;
  const bDone = b.dueAt === 0 ? 1 : 0;
  if (aDone !== bDone) return aDone - bDone;
  if (a.dueAt !== b.dueAt) return b.dueAt - a.dueAt;
  if (a.lastMissed !== b.lastMissed) return b.lastMissed - a.lastMissed;
  return (b.prevMissed ?? -1) - (a.prevMissed ?? -1);
}

/**
 * Total-order, commutative, associative, idempotent CRDT merge for `RelistenState`.
 * Higher round wins; at equal round, explicit skip/complete (`dueAt === 0`) beats active `dueAt > 0`;
 * ties break deterministically on smaller `dueAt`, smaller `lastMissed`, smaller `prevMissed ?? -1`.
 */
export function mergeRelistenState(a?: RelistenState, b?: RelistenState): RelistenState | undefined {
  const sa = sanitizeRelistenState(a);
  const sb = sanitizeRelistenState(b);
  if (!sa) return sb;
  if (!sb) return sa;
  return compareRelistenState(sa, sb) >= 0 ? sa : sb;
}

/**
 * Record completion of a whole-episode listen/watch/dictation session.
 * Advances along 1 / 3 / 7 / 21 day intervals with ZERO penalty for late relistens.
 * Only stores the latest 2 missed counts (`prevMissed`, `lastMissed`).
 */
export function recordEpisodeListenDone(
  record: Pick<VideoRecord, 'relisten'>,
  missedCount: number,
  now = Date.now(),
): RelistenCompletionResult {
  const prev = sanitizeRelistenState(record.relisten);
  const safeNow = Math.max(0, Math.floor(Number.isFinite(now) ? now : Date.now()));
  const missed = Math.max(0, Math.floor(Number.isFinite(missedCount) ? missedCount : 0));
  const nextRound = (prev?.round ?? 0) + 1;
  const intervalDays = nextRound <= RELISTEN_DAYS.length ? RELISTEN_DAYS[nextRound - 1] : 0;
  const dueAt = intervalDays > 0 ? safeNow + intervalDays * RELISTEN_DAY_MS : 0;
  const relisten: RelistenState = prev
    ? { round: nextRound, dueAt, lastMissed: missed, prevMissed: prev.lastMissed }
    : { round: nextRound, dueAt, lastMissed: missed };
  const comparison: RelistenComparison | null = prev
    ? { prevMissed: prev.lastMissed, lastMissed: missed, delta: missed - prev.lastMissed }
    : null;
  return { relisten, intervalDays, comparison };
}

/** Format human-readable comparison string (e.g. "上次 14 个难点 → 今天剩 5 个"). */
export function formatRelistenComparison(cmp: RelistenComparison, lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en'
    ? `Last time ${cmp.prevMissed} hard → ${cmp.lastMissed} left today`
    : `上次 ${cmp.prevMissed} 个难点 → 今天剩 ${cmp.lastMissed} 个`;
}

/**
 * Gracefully dismiss/skip the current due relisten reminder.
 * Keeps the bounded scalar object with `dueAt: 0` so cross-device sync propagates the skip cleanly.
 */
export function skipRelisten(record: Pick<VideoRecord, 'relisten'>): RelistenState | undefined {
  const prev = sanitizeRelistenState(record.relisten);
  if (!prev) return undefined;
  return prev.prevMissed !== undefined
    ? { round: prev.round, dueAt: 0, lastMissed: prev.lastMissed, prevMissed: prev.prevMissed }
    : { round: prev.round, dueAt: 0, lastMissed: prev.lastMissed };
}

export function isRelistenDue(
  record: Pick<VideoRecord, 'relisten' | 'importJob' | 'mediaKind' | 'videoPath' | 'podcast' | 'videoFileName'>,
  now = Date.now(),
): boolean {
  if (record.importJob || isTextOnly(record)) return false;
  const st = sanitizeRelistenState(record.relisten);
  return !!st && st.dueAt > 0 && st.dueAt <= now;
}

/**
 * Return the oldest due relisten episode when `relistenOn` is enabled, or `null` when toggled OFF.
 */
export function pickDueRelisten(
  records: readonly VideoRecord[],
  now = Date.now(),
  enabled?: boolean,
): VideoRecord | null {
  const on = enabled ?? getRelistenOn();
  if (!on) return null;
  const due = records.filter(r => isRelistenDue(r, now));
  if (due.length === 0) return null;
  due.sort((a, b) => (a.relisten!.dueAt - b.relisten!.dueAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return due[0];
}

/**
 * Pick a ready material in the comfortable 75%–95% known-word zone for Row 3 of Today recommendations.
 * Prefers unfinished items closest to 85% known coverage.
 */
export function pickComfortMaterial(
  records: readonly VideoRecord[],
  knownPcts: ReadonlyMap<string, number>,
  excludeIds?: ReadonlySet<string>,
): { record: VideoRecord; pct: number } | null {
  const cands: { record: VideoRecord; pct: number; unfinished: boolean; dist: number }[] = [];
  for (const r of records) {
    if (r.importJob || excludeIds?.has(r.id)) continue;
    const pct = knownPcts.get(r.id);
    if (pct === undefined || pct < COMFORT_PCT_MIN || pct > COMFORT_PCT_MAX) continue;
    cands.push({
      record: r,
      pct,
      unfinished: (r.completionRate ?? 0) < 100,
      dist: Math.abs(pct - COMFORT_PCT_IDEAL),
    });
  }
  if (cands.length === 0) return null;
  cands.sort((a, b) =>
    (a.unfinished !== b.unfinished ? (a.unfinished ? -1 : 1) : 0) ||
    (a.dist - b.dist) ||
    ((b.record.lastPracticed || 0) - (a.record.lastPracticed || 0)) ||
    (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0),
  );
  return { record: cands[0].record, pct: cands[0].pct };
}

/** Atomically record whole-episode relisten completion in IDB (no-op when relistenOn is OFF or record was deleted). */
export async function persistEpisodeListenDone(
  videoId: string,
  missedCount: number,
  now = Date.now(),
  enabled = getRelistenOn(),
): Promise<RelistenCompletionResult | null> {
  if (!enabled) return null;
  let result: RelistenCompletionResult | null = null;
  const updated = await updateVideoWith(videoId, rec => {
    result = recordEpisodeListenDone(rec, missedCount, now);
    return { ...rec, relisten: result.relisten, lastPracticed: Math.max(rec.lastPracticed || 0, now) };
  });
  if (!updated || !result) return null;
  notifySyncDirty();
  return result;
}

/** Atomically skip a due relisten reminder in IDB (safe no-op if record was deleted or had no relisten). */
export async function persistSkipRelisten(videoId: string, now = Date.now()): Promise<boolean> {
  const updated = await updateVideoWith(videoId, rec => {
    const next = skipRelisten(rec);
    if (!next) return null;
    return { ...rec, relisten: next, lastPracticed: Math.max(rec.lastPracticed || 0, now) };
  });
  if (!updated) return false;
  notifySyncDirty();
  return true;
}
