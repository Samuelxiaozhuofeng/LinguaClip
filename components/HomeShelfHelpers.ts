// 首页货架的筛选、进度位置、标题文案与删除标题纯辅助函数（拆分自 Home.tsx 以保持单文件 ≤ 500 行）。
import type { VideoRecord } from '../types';
import type { BookGroup, ShelfEntry as BookShelfEntry } from '../utils/bookChapters';
import type { DictKey } from '../utils/i18n';
import { type ShelfPos, lastWaySec } from '../utils/lastWayCard';
import { isImage, isTextOnly, mediaKindOf } from '../utils/mediaKind';
import { getReadPos } from '../utils/readLooked';
import { buildSections, sectionAt, sectionLengthOf } from '../utils/sections';
import { groupShelfBySeries, type SeriesGroup, type SingleShelfItem } from '../utils/seriesGroup';
import { lineAt, parseSRT } from '../utils/srtParser';
import { getLastWay, getWatchPos, type LibraryFilter } from '../utils/storage';

export const STAGE_KEYS: Record<NonNullable<VideoRecord['importJob']>['stage'], DictKey> = {
  queued: 'import.stageQueued', setup: 'import.stageSetup', ytSetup: 'import.stageYtSetup',
  convertSetup: 'import.stageConvertSetup', convert: 'import.stageConvert', download: 'import.stageDownload',
  transcribe: 'import.stageTranscribe', cloud: 'import.stageCloud', retranscribe: 'import.stageRetranscribe',
  segment: 'import.stageSegment', extract: 'import.stageExtract',
};

export function matchesLibraryFilter(v: VideoRecord, filter: LibraryFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'podcast') return !!v.podcast;
  if (filter === 'article') return mediaKindOf(v) === 'article';
  if (filter === 'image') return isImage(v);
  return !v.podcast && mediaKindOf(v) !== 'article' && !isImage(v);
}

export function filterCounts(allRecords: VideoRecord[]) {
  let all = 0;
  let podcast = 0;
  let article = 0;
  let image = 0;
  const seenBooks = new Set<string>();
  const seenSeries = new Set<string>();
  for (const v of allRecords) {
    if (v.book?.id) {
      if (seenBooks.has(v.book.id)) continue;
      seenBooks.add(v.book.id);
    } else {
      const sid = v.series?.id?.trim();
      if (sid) {
        if (seenSeries.has(sid)) continue;
        seenSeries.add(sid);
      }
    }
    all++;
    if (v.podcast) podcast++;
    else if (mediaKindOf(v) === 'article') article++;
    else if (isImage(v)) image++;
  }
  return {
    all,
    video: all - podcast - article - image,
    podcast,
    article,
    image,
  };
}

export function shelfHeadingKey(filter: LibraryFilter, hasLead: boolean): DictKey {
  if (filter === 'podcast') return hasLead ? 'home.otherPodcasts' : 'nav.podcasts';
  if (filter === 'article') return hasLead ? 'home.otherArticles' : 'nav.articles';
  if (filter === 'image') return hasLead ? 'picture.otherPictures' : 'picture.navLabel';
  if (filter === 'video') return hasLead ? 'home.others' : 'nav.videos';
  return hasLead ? 'home.otherAll' : 'nav.learn';
}

export function onlyOneKeyFor(filter: LibraryFilter): DictKey {
  if (filter === 'podcast') return 'home.onlyOnePodcast';
  if (filter === 'article') return 'home.onlyOneArticle';
  if (filter === 'image') return 'picture.onlyOnePicture';
  if (filter === 'video') return 'home.onlyOne';
  return 'home.onlyOneAll';
}

export function deleteTitleKeyFor(v: VideoRecord, audio: boolean): DictKey {
  if (isImage(v)) return 'picture.deleteTitle';
  if (isTextOnly(v)) return 'home.deleteArticleTitle';
  if (v.podcast) return 'home.deleteEpTitle';
  return audio ? 'home.deleteAudioTitle' : 'home.deleteTitle';
}

export function buildShelfPositions(videos: VideoRecord[] | null, hasListen: boolean): Map<string, ShelfPos> {
  const byId = new Map<string, ShelfPos>();
  for (const v of videos ?? []) {
    if (v.importJob || !v.subtitleText) continue;
    try {
      const subs = parseSRT(v.subtitleText);
      const way = getLastWay(v.id);
      const textOnly = isTextOnly(v);
      const customSec = textOnly ? getReadPos(v.id) : lastWaySec(v.id, way);
      const end = subs[subs.length - 1]?.endTime ?? 0;
      const sections = buildSections(subs, sectionLengthOf(v));
      if (sections.length === 0) continue;
      if (v.podcast && hasListen) {
        byId.set(v.id, { part: sectionAt(sections, getWatchPos(v.id)), parts: sections.length, line: 0, lines: 0, listen: true });
        continue;
      }
      const part = Math.min(Math.max(v.currentSectionIndex, 0), sections.length - 1);
      const lines = sections[part].subtitles.length;
      const isRead = textOnly || way === 'read';
      const readLine = isRead && customSec && customSec > 0 ? Math.max(1, lineAt(subs, customSec) + 1) : 0;
      const customPct = textOnly
        ? (subs.length && readLine ? Math.min(100, (readLine / subs.length) * 100) : 0)
        : (end && customSec !== undefined ? Math.min(100, (customSec / end) * 100) : 0);
      byId.set(v.id, {
        part,
        parts: sections.length,
        line: Math.min(Math.max(v.currentSubtitleIndex, 0), lines),
        lines,
        ...(customSec !== undefined ? { customSec, customPct, watch: way === 'watch', read: isRead, ...(readLine ? { readLine } : {}) } : {}),
      });
    } catch { /* a record we cannot parse just falls back to percent */ }
  }
  return byId;
}

export type UnifiedShelfEntry = BookGroup | SeriesGroup | SingleShelfItem;
export type RestShelfEntry = UnifiedShelfEntry;

/** Compose unified shelf entries BEFORE lead extraction: preserve BookGroups and fold non-book series into SeriesGroups. */
export function composeShelf(bookEntries: readonly BookShelfEntry[]): UnifiedShelfEntry[] {
  const books: BookGroup[] = [];
  const singles: VideoRecord[] = [];
  for (const e of bookEntries) {
    if (e.kind === 'book') books.push(e);
    else singles.push(e.record);
  }
  return [...books, ...groupShelfBySeries(singles)].sort((a, b) => b.lastPracticed - a.lastPracticed);
}

/** Backwards-compatible alias for composing shelf entries. */
export const composeRestShelf = composeShelf;

/** Pick the lead entry and remaining shelf entries without ever splitting a book or series group. */
export function splitShelfLead(entries: readonly UnifiedShelfEntry[]): {
  leadEntry: UnifiedShelfEntry | undefined;
  restEntries: UnifiedShelfEntry[];
} {
  const isReadySingle = (r: VideoRecord) => !r.importJob && !(isImage(r) && !r.picture?.image && !!r.picture?.gen);
  const leadEntry = entries.find(e =>
    e.kind === 'book' || (e.kind === 'series' ? e.episodes.some(ep => !ep.importJob) : isReadySingle(e.record)),
  );
  const restEntries = leadEntry ? entries.filter(e => e !== leadEntry) : [...entries];
  return { leadEntry, restEntries };
}
