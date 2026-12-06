// 文章 / 网页入库、Edge TTS 升级有声课文（安全重映射卡片）与全局「添加文章」事件总线。
import type { VideoRecord } from '../types';
import { articleToSrt } from './articleSplit';
import * as Desktop from './desktop';
import type { FetchArticleResult, TtsArticleProgress, TtsArticleResult } from './desktop';
import { detectLang, type DictLang } from './dictionary';
import { getVideoFromDB, saveVideoToDB } from './fileSystemAccess';
import { remapVideoCards, type RemapPair } from './reviewRemap';
import { VOICES } from './speech';
import { parseSRT } from './srtParser';
import { getLibraryFilter, saveLibraryFilter } from './storage';
import { bumpTs } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { extractArticleFromHtml, normalizeArticleUrl, type ExtractedArticle } from './webClipper';
import { invalidateWordsCache } from './wordTimes';

// Lightweight event buses so AddMenu & ReaderPage coordinate with App.tsx without changing Shell/proStub contracts.
const addArticleListeners = new Set<() => void>();
export const requestAddArticle = () => addArticleListeners.forEach(fn => fn());
export const subscribeAddArticle = (fn: () => void) => {
  addArticleListeners.add(fn);
  return () => { addArticleListeners.delete(fn); };
};

const articleUpdatedListeners = new Set<(record: VideoRecord) => void>();
export const subscribeArticleUpdated = (fn: (record: VideoRecord) => void) => {
  articleUpdatedListeners.add(fn);
  return () => { articleUpdatedListeners.delete(fn); };
};
const notifyArticleUpdated = (record: VideoRecord) => articleUpdatedListeners.forEach(fn => fn(record));

export function sanitizeFileNameTitle(title: string): string {
  const cleaned = title
    .replace(/[/\\\0:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'Article';
  return cleaned;
}

export interface CreateArticleArgs {
  title: string;
  text: string;
  sourceUrl?: string;
  lang?: DictLang;
}

/** Create and persist a pure-text article VideoRecord (`mediaKind: 'article'`, no videoPath). */
export async function createArticleRecord(args: CreateArticleArgs): Promise<VideoRecord> {
  const { srt } = articleToSrt(args.text);
  const parsed = parseSRT(srt);
  if (parsed.length === 0) throw new Error('article:empty');

  const now = Date.now();
  const displayName = args.title.trim() || parsed[0].text.slice(0, 48);
  const safeStem = sanitizeFileNameTitle(displayName);
  const record: VideoRecord = {
    id: crypto.randomUUID(),
    displayName,
    videoFileName: `${safeStem}.txt`,
    subtitleFileName: '',
    subtitleText: srt,
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: parsed.length,
    completionRate: 0,
    dateAdded: now,
    lastPracticed: now,
    totalPracticeTime: 0,
    mediaKind: 'article',
    subsAt: bumpTs(0, now),
    subsBy: getSyncDeviceId(),
    ...(args.sourceUrl ? { sourceUrl: args.sourceUrl } : {}),
    ...(args.lang ? { lang: args.lang } : {}),
  };

  await saveVideoToDB(record);
  const filter = getLibraryFilter();
  if (filter !== 'all' && filter !== 'article') saveLibraryFilter('all');
  return record;
}

export interface ClippedWebArticle extends ExtractedArticle {
  url: string;
  upgradedFromHttp: boolean;
}

/** Normalize URL (upgrading `http://` -> `https://`), fetch via SSRF-safe native command, and extract main body. */
export async function fetchAndExtractArticle(
  rawUrl: string,
  fetcher: (url: string) => Promise<FetchArticleResult | string> = Desktop.fetchArticleHtml,
): Promise<ClippedWebArticle> {
  const norm = normalizeArticleUrl(rawUrl);
  if (norm.ok === false) throw new Error(`article:url_${norm.reason}`);
  const fetched = await fetcher(norm.url);
  const html = typeof fetched === 'string' ? fetched : (fetched?.html ?? '');
  const resolvedUrl = (typeof fetched === 'string' ? '' : fetched?.finalUrl) || norm.url;
  const extracted = extractArticleFromHtml(html, resolvedUrl);
  if (!extracted.text.trim()) throw new Error('article:no_content');
  return { ...extracted, url: resolvedUrl, upgradedFromHttp: norm.upgradedFromHttp };
}

export function voiceForRecord(record: Pick<VideoRecord, 'lang' | 'subtitleText'>): string {
  const lang = record.lang ?? detectLang(parseSRT(record.subtitleText).map(s => s.text)) ?? 'en';
  return VOICES[lang] ?? VOICES.en;
}

export interface UpgradeArticleDeps {
  synthesize?: (
    id: string,
    lines: string[],
    voice: string,
    rate: string,
    onProgress?: (p: TtsArticleProgress) => void,
  ) => Promise<TtsArticleResult>;
  writeWords?: (id: string, text: string) => Promise<void>;
  /** Resolves null only when the record is really gone; a failed read must reject. */
  getRecord?: (id: string) => Promise<VideoRecord | null>;
  trashFile?: (path: string) => Promise<void>;
  deleteWords?: (id: string) => Promise<void>;
}

/**
 * Upgrade a pure-text (or missing-audio) article to an audio lesson via Edge TTS (`tts_article`).
 * Remaps all existing review cards safely across IDBs via `remapVideoCards`.
 * If Edge TTS fails (403 / offline / unsupported), the original text-only article stays intact.
 * If the article record was deleted mid-flight, generated files are trashed — unless the card remap
 * already moved cards onto the new mp3 (deleted with "keep cards" while it ran). Files are only
 * trashed on a confirmed deletion: a failed read never counts as "deleted".
 */
export async function upgradeArticleToAudio(
  record: VideoRecord,
  voice?: string,
  onProgress?: (p: TtsArticleProgress) => void,
  deps: UpgradeArticleDeps = {},
): Promise<VideoRecord> {
  const oldSubs = parseSRT(record.subtitleText);
  const lines = oldSubs.map(s => s.text);
  if (lines.length === 0) throw new Error('article:empty');

  const synthesize = deps.synthesize ?? Desktop.ttsArticle;
  const writeWords = deps.writeWords ?? ((id: string, text: string) => Desktop.writeCacheText(id, 'words', text));
  const getRecord = deps.getRecord ?? (getVideoFromDB as (id: string) => Promise<VideoRecord | null>);
  const removeFile = deps.trashFile ?? Desktop.trashFile;
  const removeWords = deps.deleteWords ?? (async (id: string) => removeFile(await Desktop.cacheFilePath(id, 'words')));
  const chosenVoice = voice || voiceForRecord(record);

  let generatedAudioPath: string | undefined;
  let wordsWritten = false;
  const cleanupGenerated = async () => {
    const tasks: Promise<unknown>[] = [];
    if (generatedAudioPath) {
      const p = generatedAudioPath;
      generatedAudioPath = undefined;
      tasks.push(removeFile(p).catch(() => {}));
    }
    if (wordsWritten) {
      wordsWritten = false;
      tasks.push(removeWords(record.id).catch(() => {}));
      invalidateWordsCache(record.id);
    }
    if (tasks.length > 0) await Promise.allSettled(tasks);
  };

  const res = await synthesize(record.id, lines, chosenVoice, '+0%', onProgress);
  if (res?.audioPath) generatedAudioPath = res.audioPath;

  // Check before remapping cards: deleted during synthesis -> clean up mp3, exit untouched (a failed read rejects as-is).
  if (!(await getRecord(record.id))) {
    await cleanupGenerated();
    throw new Error('article:deleted');
  }

  const newSubs = parseSRT(res.srt);
  if (!res.audioPath || newSubs.length === 0) {
    await cleanupGenerated();
    throw new Error('tts:empty_result');
  }

  const pairs: RemapPair[] = oldSubs.slice(0, newSubs.length).map((oldSub, i) => ({
    fromStart: oldSub.startTime,
    toStart: newSubs[i].startTime,
    toEnd: newSubs[i].endTime,
    toText: newSubs[i].text,
  }));

  const newSubsAt = bumpTs(record.subsAt ?? 0, Date.now());
  const newSubsBy = getSyncDeviceId();
  const nextFileName = `${sanitizeFileNameTitle(record.displayName)}.mp3`;

  const mappedWords = Array.isArray(res.words)
    ? res.words
        .filter(x => x && typeof x.word === 'string' && Number.isFinite(x.start) && Number.isFinite(x.end))
        .map(x => ({ w: x.word, from: Math.round(x.start * 1000), to: Math.round(x.end * 1000) }))
    : [];

  const remap = await remapVideoCards({
    videoId: record.id,
    remapId: crypto.randomUUID(),
    newSubtitleText: res.srt,
    newSubsAt,
    newSubsBy,
    pairs,
    patch: {
      videoPath: res.audioPath,
      videoFileName: nextFileName,
      mediaKind: 'article',
    },
  });

  // From here the record (and any migrated card) may already point at the mp3: only a confirmed
  // deletion cleans up, and never once cards were moved onto it; a failed read just carries on.
  const afterRemap = async (): Promise<VideoRecord | null> => {
    let rec: VideoRecord | null;
    try { rec = await getRecord(record.id); } catch (e) { console.error(e); return null; }
    if (rec) return rec;
    if (remap.remapped === 0) await cleanupGenerated();
    throw new Error('article:deleted');
  };

  await afterRemap();

  if (mappedWords.length > 0) {
    try {
      await writeWords(record.id, JSON.stringify(mappedWords));
      wordsWritten = true;
      invalidateWordsCache(record.id);
    } catch (e) {
      console.error(e);
    }
  }

  // Final check before notifying (cleans mp3 + words.json on a confirmed deletion, see above).
  const current = (await afterRemap()) ?? record;

  const updated: VideoRecord = {
    ...current,
    subtitleText: res.srt,
    totalSubtitles: newSubs.length,
    subsAt: newSubsAt,
    subsBy: newSubsBy,
    videoPath: res.audioPath,
    videoFileName: nextFileName,
    mediaKind: 'article',
  };
  notifyArticleUpdated(updated);
  return updated;
}
