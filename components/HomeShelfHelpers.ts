// 首页货架的筛选、进度位置、标题文案与删除标题纯辅助函数（拆分自 Home.tsx 以保持单文件 ≤ 500 行）。
import type { VideoRecord } from '../types';
import { groupBookshelf, type BookGroup, type ShelfEntry as BookShelfEntry } from '../utils/bookChapters';
import type { DictKey } from '../utils/i18n';
import { type ShelfPos, lastWaySec } from '../utils/lastWayCard';
import { isImage, isTextOnly, mediaKindOf } from '../utils/mediaKind';
import { getReadPos } from '../utils/readLooked';
import { buildSections, sectionAt, sectionLengthOf } from '../utils/sections';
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
  for (const v of allRecords) {
    if (v.book?.id) {
      if (seenBooks.has(v.book.id)) continue;
      seenBooks.add(v.book.id);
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

export interface SingleShelfItem { kind: 'single'; record: VideoRecord; lastPracticed: number }
export type UnifiedShelfEntry = BookGroup | SingleShelfItem;

/** Compose unified shelf entries BEFORE lead extraction: BookGroups stay whole, everything else is a single, newest first (a book wins a tie). */
export function composeShelf(bookEntries: readonly BookShelfEntry[]): UnifiedShelfEntry[] {
  const books: UnifiedShelfEntry[] = [];
  const singles: UnifiedShelfEntry[] = [];
  for (const e of bookEntries) {
    if (e.kind === 'book') books.push(e);
    else singles.push({ kind: 'single', record: e.record, lastPracticed: e.record.lastPracticed });
  }
  return [...books, ...singles].sort((a, b) => b.lastPracticed - a.lastPracticed);
}

/** Pick the lead entry and remaining shelf entries without ever splitting a book. */
export function splitShelfLead(
  entries: readonly UnifiedShelfEntry[],
  isFinished?: (entry: UnifiedShelfEntry) => boolean,
): {
  leadEntry: UnifiedShelfEntry | undefined;
  restEntries: UnifiedShelfEntry[];
} {
  const isReady = (e: UnifiedShelfEntry) =>
    e.kind === 'book' || (!e.record.importJob && !(isImage(e.record) && !e.record.picture?.image && !!e.record.picture?.gen));
  const leadEntry = (isFinished ? entries.find(e => isReady(e) && !isFinished(e)) : undefined)
    ?? entries.find(isReady);
  const restEntries = leadEntry ? entries.filter(e => e !== leadEntry) : [...entries];
  return { leadEntry, restEntries };
}

/** The record an entry opens: a book's active chapter, otherwise the record itself. */
export const entryRecord = (e: UnifiedShelfEntry): VideoRecord => (e.kind === 'book' ? e.activeChapter : e.record);

/**
 * The Learn home's one lead (「上次学习」, docs/stats.md): newest-practiced ready entry not yet finished,
 * else the newest ready one. Always from ALL records, never the shelf filter; the "Today" bar's
 * after-review resume uses the same pick.
 */
export function pickHomeLead(
  allRecords: VideoRecord[],
  isFinished: (v: VideoRecord) => boolean,
  vocabPcts?: Map<string, number>,
): UnifiedShelfEntry | undefined {
  const entries = composeShelf(groupBookshelf(allRecords, vocabPcts));
  return splitShelfLead(entries, e => e.kind === 'single' && isFinished(e.record)).leadEntry;
}

