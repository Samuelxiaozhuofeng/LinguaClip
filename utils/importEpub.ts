// EPUB 整书导入、桌面整书级联删除（含确认弹窗）、单章有声书贴合与跨组件事件总线。
import type { VideoRecord } from '../types';
import { dialog } from '../components/Dialog';
import { cancelTrans } from '@pro';
import {
  alignAudiobookToBook, DEFAULT_MAX_LINES_PER_CHAPTER, deleteWholeBook,
  normalizeWhisperWordsMs, splitBookChapters, type BookGroup, type DeleteWholeBookResult, type WhisperWordInput,
} from './bookChapters';
import { cancelPrep } from './breakdownPrep';
import { clipVideoNow } from './clips';
import { cancelCloze } from './clozePrep';
import {
  cacheFilePaths, epubSupported, fileNameFromPath, ownDir, parseEpub, pathExists,
  pickAudioPath, pickEpubFile, readSubtitleFile, relatedFilePaths, trashFile, writeCacheText,
} from './desktop';
import { getAllVideosFromDB, saveVideosToDB } from './fileSystemAccess';
import { t } from './i18n';
import { cancelImport } from './importJob';
import { cancelSegments } from './jaSegments';
import { forgetKeywords } from './keywordPrep';
import { cancelLevels } from './levelPrep';
import { forgetPhrases } from './phrasePrep';
import { remapVideoCards } from './reviewRemap';
import { getAllCards } from './review';
import { parseSRT } from './srtParser';
import { getLibraryFilter, saveLibraryFilter } from './storage';
import { bumpTs } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { invalidateWordsCache, loadWords, parseWords } from './wordTimes';

// Lightweight event buses so AddMenu & ReaderPage coordinate with App.tsx without changing Shell/proStub contracts.
const importEpubListeners = new Set<() => void>();
export const requestImportEpub = () => importEpubListeners.forEach(fn => fn());
export const subscribeImportEpub = (fn: () => void) => {
  importEpubListeners.add(fn);
  return () => { importEpubListeners.delete(fn); };
};

const openChapterListeners = new Set<(record: VideoRecord) => void>();
export const requestOpenBookChapter = (record: VideoRecord) => openChapterListeners.forEach(fn => fn(record));
export const subscribeOpenBookChapter = (fn: (record: VideoRecord) => void) => {
  openChapterListeners.add(fn);
  return () => { openChapterListeners.delete(fn); };
};

const chapterUpdatedListeners = new Set<(record: VideoRecord) => void>();
export const notifyBookChapterUpdated = (record: VideoRecord) => chapterUpdatedListeners.forEach(fn => fn(record));
export const subscribeBookChapterUpdated = (fn: (record: VideoRecord) => void) => {
  chapterUpdatedListeners.add(fn);
  return () => { chapterUpdatedListeners.delete(fn); };
};

export interface ImportedBookResult {
  bookId: string;
  title: string;
  chapters: VideoRecord[];
}

/** True only for Android's staged EPUB copy inside `<ownDir>/tmp/import-book-<digits>.epub`. */
export function isStagedAndroidEpubPath(path: string, ownDirPath: string): boolean {
  if (!path || !ownDirPath) return false;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const prefix = `${norm(ownDirPath)}/tmp/`;
  const target = norm(path);
  if (!target.startsWith(prefix)) return false;
  return /^import-book-\d+\.epub$/.test(target.slice(prefix.length));
}

/** Parse a local `.epub`, split into ~250-line chapters, and persist atomically in one IDB tx. */
export async function importEpubFromPath(
  path: string,
  maxLinesPerChapter = DEFAULT_MAX_LINES_PER_CHAPTER,
): Promise<ImportedBookResult> {
  const bookId = crypto.randomUUID();
  const baseDir = await ownDir().catch(() => '');
  const isStagedTmp = isStagedAndroidEpubPath(path, baseDir);
  try {
    const parsed = await parseEpub(path, bookId);
    const chapters = splitBookChapters(parsed, bookId, maxLinesPerChapter);
    if (chapters.length === 0) throw new Error('epub:empty');
    await saveVideosToDB(chapters);
    const filter = getLibraryFilter();
    if (filter !== 'all' && filter !== 'article') saveLibraryFilter('all');
    return { bookId, title: parsed.title?.trim() || chapters[0].book?.title || chapters[0].displayName, chapters };
  } catch (err) {
    await cleanupBookCoverFile(bookId).catch(() => {});
    throw err;
  } finally {
    if (isStagedTmp) await trashFile(path).catch(() => {});
  }
}

/** Interactive EPUB import entry (file picker + parse + save + friendly error alert). */
export async function importEpubInteractive(initialPath?: string): Promise<ImportedBookResult | null> {
  if (!epubSupported()) {
    dialog.alert(t('book.importFailTitle'), t('book.pwaUnsupported'));
    return null;
  }
  let path = initialPath ?? null;
  if (!path) {
    path = await pickEpubFile();
    if (!path) return null;
  }
  try {
    return await importEpubFromPath(path);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const body = raw === 'epub:empty'
      ? t('book.importEmptyBody')
      : raw === 'epub:unsupported'
        ? t('book.pwaUnsupported')
        : t('book.importFailBody', { detail: raw });
    dialog.alert(t('book.importFailTitle'), body);
    return null;
  }
}

async function cancelChapterJobs(ch: VideoRecord): Promise<void> {
  await Promise.allSettled([
    cancelPrep(ch.id), cancelCloze(ch.id), cancelSegments(ch.id), cancelLevels(ch.id),
    cancelTrans(ch.id), forgetKeywords(ch.id), forgetPhrases(ch.id),
    ...(ch.importJob ? [cancelImport(ch.id)] : []),
  ]);
}

function collectMediaRefs(records: VideoRecord[]): Set<string> {
  const refs = new Set<string>();
  for (const r of records) {
    if (r.videoPath) refs.add(r.videoPath);
    if (r.importJob?.source) refs.add(r.importJob.source);
    if (r.importJob?.converted) refs.add(r.importJob.converted);
  }
  return refs;
}

async function cleanupChapterFiles(
  ch: VideoRecord,
  deleteMedia: boolean,
  outsideRefs: ReadonlySet<string>,
): Promise<void> {
  if (deleteMedia && ch.videoPath) {
    const remaining = await getAllVideosFromDB().catch(() => null);
    const liveRefs = remaining ? collectMediaRefs(remaining) : null;
    const shared = liveRefs === null || outsideRefs.has(ch.videoPath) || liveRefs.has(ch.videoPath);
    if (!shared) {
      const paths = [ch.videoPath, ...await relatedFilePaths(ch.id, ch.videoPath, ch.subtitleFileName)];
      await Promise.allSettled(paths.map(trashFile));
      return;
    }
  }
  await Promise.allSettled((await cacheFilePaths(ch.id)).map(trashFile));
}

async function cleanupBookCoverFile(bookId: string): Promise<void> {
  if (!bookId || /[/\\]|\.\./.test(bookId)) return;
  try {
    const base = await ownDir();
    const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
    for (const ext of ['png', 'jpg', 'jpeg', 'webp'] as const) {
      const p = `${base}${sep}covers${sep}${bookId}.${ext}`;
      if (await pathExists(p)) await trashFile(p).catch(() => {});
    }
  } catch { /* cover absent or unavailable */ }
}

/** Whole-book cascade delete wired with desktop background job cancellation and file/cover cleanup. */
export async function deleteWholeBookDesktop(
  bookId: string,
  records: VideoRecord[],
  opts: { keepCards: boolean; deleteMedia?: boolean },
): Promise<DeleteWholeBookResult> {
  const allLive = await getAllVideosFromDB().catch(() => [] as VideoRecord[]);
  const outsideRefs = collectMediaRefs([...records, ...allLive].filter(r => r.book?.id !== bookId));

  // B6: pre-clip audio chapters before deleting records/media when keeping cards (matches Home.tsx).
  if (opts.keepCards) {
    const bookChapters = new Map<string, VideoRecord>();
    for (const r of [...records, ...allLive]) {
      if (r.book?.id === bookId) bookChapters.set(r.id, r);
    }
    for (const ch of bookChapters.values()) {
      if (ch.videoPath) await clipVideoNow(ch.id).catch(() => 0);
    }
  }

  return deleteWholeBook(bookId, records, {
    keepCards: opts.keepCards,
    deleteMedia: opts.deleteMedia,
    onCancelJobs: cancelChapterJobs,
    onCleanupFiles: (ch, delMedia) => cleanupChapterFiles(ch, delMedia, outsideRefs),
    onCleanupBookCover: cleanupBookCoverFile,
  });
}

/** Ask the user for confirmation and cascade-delete an entire book from Home / TOC. */
export async function confirmAndDeleteBook(
  group: BookGroup,
  allRecords: VideoRecord[],
): Promise<DeleteWholeBookResult | null> {
  const chapterIds = new Set(group.chapters.map(c => c.id));
  const cards = await getAllCards().then(cs => cs.filter(c => chapterIds.has(c.videoId))).catch(() => null);
  const cardCount = cards ? cards.length : -1;
  const cardsNote = cardCount < 0 ? ` ${t('home.deleteCardsUnknown')}` : '';

  const ok = await dialog.confirm(
    t('book.deleteTitle'),
    t('book.deleteBody', { title: group.title, n: group.chapters.length }) + cardsNote,
    { ok: t('home.deleteOk'), danger: true },
  );
  if (!ok) return null;

  let keepCards = false;
  if (cardCount > 0) {
    const keepAnswer = await dialog.confirm(
      t('home.keepCardsTitle'),
      t('book.keepCardsBody', { n: cardCount }),
      { ok: t('home.keepCardsOk'), cancel: t('home.keepCardsNo') },
    );
    if (keepAnswer === null) return null;
    keepCards = keepAnswer;
  }

  const audioCount = group.chapters.filter(c => !!c.videoPath).length;
  let deleteMedia = false;
  if (audioCount > 0) {
    const delAnswer = await dialog.confirm(
      t('book.deleteAudioTitle'),
      t('book.deleteAudioBody', { n: audioCount }),
      { ok: t('home.deleteFileOk'), cancel: t('home.deleteFileKeep'), danger: true },
    );
    if (delAnswer === null) return null;
    deleteMedia = delAnswer;
  }

  return deleteWholeBookDesktop(group.bookId, allRecords, { keepCards, deleteMedia });
}

export async function resolveAudioWords(record: VideoRecord, audioPath: string): Promise<WhisperWordInput[] | null> {
  // 1. Prefer cached Whisper word timings from a sibling record already pointing at this exact audio file.
  const all = await getAllVideosFromDB().catch(() => [] as VideoRecord[]);
  const sibling = all.find(r => r.id !== record.id && r.videoPath === audioPath);
  if (sibling) {
    const sibWords = await loadWords(sibling.id).catch(() => null);
    if (sibWords && sibWords.length > 0) return sibWords;
  }

  // 2. Next check for a sidecar `<audioStem>.words.json` beside the selected MP3/M4A.
  const sidecar = audioPath.replace(/\.[^./\\]+$/, '.words.json');
  if (sidecar !== audioPath && await pathExists(sidecar).catch(() => false)) {
    try {
      const f = await readSubtitleFile(sidecar);
      const parsed = parseWords(await f.text());
      if (parsed && parsed.length > 0) return parsed;
    } catch { /* ignore unreadable sidecar */ }
  }

  // 3. Only reuse this chapter's own `<id>.words.json` if it already points at the same audio file.
  if (record.videoPath === audioPath) {
    const own = await loadWords(record.id).catch(() => null);
    if (own && own.length > 0) return own;
  }
  return null;
}

export interface LinkAudiobookResult {
  record: VideoRecord;
  aligned: boolean;
  reason?: 'noWords' | 'lowMatch';
  matchedWords: number;
  totalBookWords: number;
}

/**
 * Link a local audiobook MP3/M4A to a book chapter. Requires Whisper word timestamps and a
 * sufficient LCS match rate (`alignAudiobookToBook`); rejects without mutating the record or
 * remapping cards when timings are missing or clearly do not match this chapter.
 */
export async function linkChapterAudiobook(
  record: VideoRecord,
  initialAudioPath?: string,
  explicitWords?: WhisperWordInput[],
): Promise<LinkAudiobookResult | null> {
  const audioPath = initialAudioPath ?? await pickAudioPath();
  if (!audioPath) return null;

  const fileName = fileNameFromPath(audioPath);
  const words = explicitWords ?? await resolveAudioWords(record, audioPath);

  if (!words || words.length === 0) {
    return { record, aligned: false, reason: 'noWords', matchedWords: 0, totalBookWords: 0 };
  }

  const subs = parseSRT(record.subtitleText);
  const aligned = alignAudiobookToBook(subs, words);
  if (!aligned.aligned) {
    return {
      record,
      aligned: false,
      reason: 'lowMatch',
      matchedWords: aligned.matchedWords,
      totalBookWords: aligned.totalBookWords,
    };
  }

  const newSubsAt = bumpTs(record.subsAt ?? 0, Date.now());
  const newSubsBy = getSyncDeviceId();
  const cachedWords = normalizeWhisperWordsMs(words);

  await remapVideoCards({
    videoId: record.id,
    remapId: crypto.randomUUID(),
    newSubtitleText: aligned.srt,
    newSubsAt,
    newSubsBy,
    pairs: aligned.pairs,
    patch: { videoPath: audioPath, videoFileName: fileName, mediaKind: 'article' },
  });

  await writeCacheText(record.id, 'words', JSON.stringify(cachedWords)).catch(console.error);
  invalidateWordsCache(record.id);

  const updated: VideoRecord = {
    ...record,
    subtitleText: aligned.srt,
    totalSubtitles: aligned.subtitles.length,
    subsAt: newSubsAt,
    subsBy: newSubsBy,
    videoPath: audioPath,
    videoFileName: fileName,
    mediaKind: 'article',
  };
  notifyBookChapterUpdated(updated);
  return { record: updated, aligned: true, matchedWords: aligned.matchedWords, totalBookWords: aligned.totalBookWords };
}
