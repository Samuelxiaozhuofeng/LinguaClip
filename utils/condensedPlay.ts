// Condensed playback: skips silent gaps > 2s between subtitles when enabled (default OFF in PracticeConfig),
// with seek-loop guard so keyframe snapping slightly before jumpTo never causes infinite re-seeks.
import type { Subtitle } from '../types';

export const DEFAULT_CONDENSED_THRESHOLD_SEC = 2.0;
const MIN_REMAINING_JUMP_SEC = 0.25;

type TimeSpan = Pick<Subtitle, 'startTime' | 'endTime'>;

export interface CondensedSeekGuard {
  lastTarget: number | null;
}

export const createCondensedGuard = (): CondensedSeekGuard => ({ lastTarget: null });
export const resetCondensedGuard = (guard: CondensedSeekGuard): void => { guard.lastTarget = null; };

/**
 * Given the current playback position `timeSec` and subtitle spans, returns the
 * target timestamp to jump to when inside a silent gap exceeding `thresholdSec`,
 * or `null` when playback should continue untouched (disabled, inside a subtitle,
 * gap <= threshold, overlapping spans, or past the last subtitle).
 */
export function nextCondensedSeek(
  timeSec: number,
  subtitles: readonly TimeSpan[],
  thresholdSec = DEFAULT_CONDENSED_THRESHOLD_SEC,
  enabled = true,
): number | null {
  if (!enabled || !Number.isFinite(timeSec) || timeSec < 0) return null;
  if (!Number.isFinite(thresholdSec) || thresholdSec < 0 || subtitles.length === 0) return null;

  let prevEnd = 0;
  let nextStart = Infinity;

  for (let i = 0; i < subtitles.length; i++) {
    const s = subtitles[i];
    if (!Number.isFinite(s.startTime) || !Number.isFinite(s.endTime)) continue;
    const start = Math.max(0, s.startTime);
    const end = Math.max(start, s.endTime);

    // Currently inside any subtitle line (handles overlapping subtitles too).
    if (timeSec >= start && timeSec < end) return null;

    if (end <= timeSec) {
      if (end > prevEnd) prevEnd = end;
    } else if (start > timeSec) {
      if (start < nextStart) nextStart = start;
    }
  }

  if (!Number.isFinite(nextStart)) return null;

  const totalGap = nextStart - prevEnd;
  const remaining = nextStart - timeSec;
  if (totalGap > thresholdSec && remaining > MIN_REMAINING_JUMP_SEC) {
    return nextStart;
  }
  return null;
}

/**
 * Loop-safe condensed seek helper shared by desktop Watch/Listen and mobile Listen:
 * - Skips while `seeking` is true or `enabled` is false.
 * - Ignores jumps at/past `durationSec - 0.1`.
 * - Suppresses re-seeking the same target if keyframe snapping lands slightly before `jumpTo`.
 */
export function guardedCondensedSeek(opts: {
  timeSec: number;
  durationSec?: number;
  seeking?: boolean;
  subtitles: readonly TimeSpan[];
  guard: CondensedSeekGuard;
  enabled?: boolean;
  thresholdSec?: number;
}): number | null {
  const { timeSec, durationSec, seeking, subtitles, guard, enabled = true, thresholdSec = DEFAULT_CONDENSED_THRESHOLD_SEC } = opts;
  if (!enabled || seeking) return null;
  if (guard.lastTarget !== null && timeSec >= guard.lastTarget - 0.05) {
    guard.lastTarget = null;
  }
  const jumpTo = nextCondensedSeek(timeSec, subtitles, thresholdSec, enabled);
  if (jumpTo === null) return null;
  if (durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0 && jumpTo >= durationSec - 0.1) {
    return null;
  }
  if (guard.lastTarget !== null && Math.abs(jumpTo - guard.lastTarget) < 0.05) {
    return null;
  }
  guard.lastTarget = jumpTo;
  return jumpTo;
}
