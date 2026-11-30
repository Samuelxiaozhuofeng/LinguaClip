// Lightweight series/playlist grouping for Home shelf (reuses the same collapse mechanism as books; zero base64).
import type { VideoRecord } from '../types';

export interface SeriesGroup {
  kind: 'series';
  id: string;
  title: string;
  episodes: VideoRecord[];
  activeEpisode: VideoRecord;
  completedCount: number;
  totalCount: number;
  lastPracticed: number;
}

export interface SingleShelfItem {
  kind: 'single';
  record: VideoRecord;
  lastPracticed: number;
}

export type ShelfEntry = SeriesGroup | SingleShelfItem;

function seriesIdOf(r: VideoRecord): string | null {
  const id = r.series?.id?.trim();
  return id ? id : null;
}

function compareEpisodeOrder(a: VideoRecord, b: VideoRecord): number {
  const ia = a.series?.index ?? Number.MAX_SAFE_INTEGER;
  const ib = b.series?.index ?? Number.MAX_SAFE_INTEGER;
  if (ia !== ib) return ia - ib;
  if (a.dateAdded !== b.dateAdded) return a.dateAdded - b.dateAdded;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Pick which episode a collapsed series card should resume: latest practiced incomplete, else latest practiced, else first by index. */
export function pickActiveEpisode(sortedEpisodes: readonly VideoRecord[]): VideoRecord {
  const incomplete = sortedEpisodes.filter(ep => ep.completionRate < 100);
  const pool = incomplete.length > 0 ? incomplete : sortedEpisodes;
  let best = pool[0];
  for (let i = 1; i < pool.length; i++) {
    const cand = pool[i];
    if (cand.lastPracticed > best.lastPracticed) {
      best = cand;
    } else if (cand.lastPracticed === best.lastPracticed && compareEpisodeOrder(cand, best) < 0) {
      best = cand;
    }
  }
  return best;
}

/** Collapse records that share a `series.id` into single shelf groups while preserving recency order. */
export function groupShelfBySeries(records: readonly VideoRecord[]): ShelfEntry[] {
  const groups = new Map<string, VideoRecord[]>();
  const singles: SingleShelfItem[] = [];

  for (const r of records) {
    const sid = seriesIdOf(r);
    if (!sid) {
      singles.push({ kind: 'single', record: r, lastPracticed: r.lastPracticed });
      continue;
    }
    const list = groups.get(sid);
    if (list) list.push(r);
    else groups.set(sid, [r]);
  }

  const out: ShelfEntry[] = [...singles];
  for (const [id, rawEpisodes] of groups.entries()) {
    const episodes = [...rawEpisodes].sort(compareEpisodeOrder);
    const activeEpisode = pickActiveEpisode(episodes);
    let completedCount = 0;
    let maxDeclaredTotal = 0;
    let lastPracticed = 0;
    let title = '';
    for (const ep of episodes) {
      if (ep.completionRate >= 100) completedCount++;
      if (ep.series && ep.series.total > maxDeclaredTotal) maxDeclaredTotal = ep.series.total;
      if (ep.lastPracticed > lastPracticed) lastPracticed = ep.lastPracticed;
      if (!title && ep.series?.title?.trim()) title = ep.series.title.trim();
    }
    out.push({
      kind: 'series',
      id,
      title: title || activeEpisode.displayName,
      episodes,
      activeEpisode,
      completedCount,
      totalCount: Math.max(maxDeclaredTotal, episodes.length),
      lastPracticed,
    });
  }

  return out.sort((a, b) => b.lastPracticed - a.lastPracticed);
}

/** Return the previous (-1) or next (+1) episode in the same series, or null at the boundaries. */
export function neighborSeriesEpisode(
  records: readonly VideoRecord[],
  current: VideoRecord,
  delta: -1 | 1,
): VideoRecord | null {
  const sid = seriesIdOf(current);
  if (!sid) return null;
  const episodes = records.filter(r => seriesIdOf(r) === sid).sort(compareEpisodeOrder);
  const pos = episodes.findIndex(ep => ep.id === current.id);
  if (pos < 0) return null;
  return episodes[pos + delta] ?? null;
}

/** Compact progress tuple for collapsed series card badges. */
export function seriesProgress(group: SeriesGroup): { current: number; total: number; completed: number } {
  const idx = group.activeEpisode.series?.index;
  const current = typeof idx === 'number' && Number.isFinite(idx) && idx > 0
    ? idx
    : Math.max(1, group.episodes.indexOf(group.activeEpisode) + 1);
  return { current, total: group.totalCount, completed: group.completedCount };
}
