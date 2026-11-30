// App-icon shortcut launch intent parsing, URL `?go=` cleanup, and "continue" target selection
// shared between mobile/App.tsx (PWA URL param + Android static shortcuts) and Home's "接着练".
import type { VideoRecord } from '../types';

export type LaunchTarget = 'continue' | 'review';

/** Parses a launch shortcut target (`"continue"` or `"review"`); rejects anything else. */
export function parseLaunchGo(raw: unknown): LaunchTarget | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return v === 'continue' || v === 'review' ? v : null;
}

/** Reads `?go=...` from a URL search string (with or without leading `?`). */
export function parseLaunchFromSearch(search: string): LaunchTarget | null {
  if (!search) return null;
  try {
    return parseLaunchGo(new URLSearchParams(search).get('go'));
  } catch {
    return null;
  }
}

/**
 * Removes only the `go` query parameter from a URL or path, returning a relative
 * `pathname + search + hash` string suitable for `history.replaceState`.
 * Returns `null` when no `go` parameter was present (caller needs no replaceState).
 */
export function stripGoParam(input: string): string | null {
  if (!input) return null;
  try {
    const u = new URL(input, 'http://localhost');
    if (!u.searchParams.has('go')) return null;
    u.searchParams.delete('go');
    const qs = u.searchParams.toString();
    return `${u.pathname}${qs ? `?${qs}` : ''}${u.hash}`;
  } catch {
    return null;
  }
}

/** True when a record path points to an Android local file (not http/https, blob, or content URI). */
export function isAndroidLocalPath(path?: string): path is string {
  return !!path && !/^https?:\/\//i.test(path) && !path.startsWith('blob:') && !path.startsWith('content://');
}

function sortByRecent(records: readonly VideoRecord[]): VideoRecord[] {
  return [...records].sort((a, b) => (b.lastPracticed || 0) - (a.lastPracticed || 0));
}

/**
 * Picks the "Continue listening" target — identical to Home's "接着练" card:
 * 1. Most recently practiced finished record (`!r.importJob`) whose audio is available.
 * 2. Fallback: most recently practiced finished record with non-empty subtitles (read-only Study).
 * Returns `null` when there is no openable finished record (caller falls back to Home).
 */
export function pickContinueRecord(
  records: readonly VideoRecord[],
  isMissing: (r: VideoRecord) => boolean = () => false,
): VideoRecord | null {
  if (records.length === 0) return null;
  const ordered = sortByRecent(records);
  return (
    ordered.find(r => !r.importJob && !isMissing(r))
    ?? ordered.find(r => !r.importJob && !!r.subtitleText?.trim())
    ?? null
  );
}

/** Async variant of `pickContinueRecord` so Android can probe `media.fileInfo` lazily in order. */
export async function findContinueRecord(
  records: readonly VideoRecord[],
  isMissingAsync: (r: VideoRecord) => Promise<boolean> | boolean,
): Promise<VideoRecord | null> {
  if (records.length === 0) return null;
  const ordered = sortByRecent(records);
  for (const r of ordered) {
    if (r.importJob) continue;
    if (!(await isMissingAsync(r))) return r;
  }
  return ordered.find(r => !r.importJob && !!r.subtitleText?.trim()) ?? null;
}
