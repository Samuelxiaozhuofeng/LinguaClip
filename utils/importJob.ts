import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { VideoRecord } from '../types';
import { dialog } from '../components/Dialog';
import { fileNameFromPath, isAudioPath, needsConvert, onYouTubePick, onYouTubeRetry, pathExists, trashFile, youtubePickDone, youtubePickError } from './desktop';
import { IS_WINDOWS } from './platform';
import { loadImportLang, saveImportLang } from './importLangs';
import { getYouTubeQuality } from './youtube';
import { getLibraryFilter, saveLibraryFilter } from './storage';
import { getLang, t } from './i18n';
import { getAIConfig } from './aiConfig';
import { canCloze } from './aiDrills';
import { prepareBreakdowns } from './breakdownPrep';
import { keywordsOn, prepareKeywords } from './keywordPrep';
import { linesOf, prepareCloze } from './clozePrep';
import { jaCheckOn, prepareSegments } from './jaSegments';
import { hasKana } from './japanese';
import { parseSRT } from './srtParser';
import { resegment, Word } from './resegment';
import { splitLongLines } from './splitLong';
import { engineArgs, getTranscribeConfig } from './transcribeConfig';
import * as VideoStorage from './videoStorage';
import { getAllVideosFromDB } from './fileSystemAccess';
import { maybeQueueAutoAudioSync } from './syncAudio';

type ImportProgressPayload = {
  id: string;
  stage: 'queued' | 'setup' | 'download' | 'ytSetup' | 'convertSetup' | 'convert' | 'extract' | 'transcribe' | 'cloud' | 'retranscribe' | 'done' | 'error';
  percent?: number;
  error?: string;
  videoPath?: string;
  subtitleText?: string;
  words?: Word[];
};

const listeners = new Set<() => void>();

export function subscribeImportJobs(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function notify(): void {
  listeners.forEach(fn => fn());
}

/** Notify library subscribers (e.g. Home shelf) after non-import local record additions like AI Story Studio. */
export const notifyLibraryChanged = (): void => notify();

export const IMPORT_QUALITIES = [1080, 720, 480] as const;
export type ImportQuality = (typeof IMPORT_QUALITIES)[number];

export type QualitySizes = Record<ImportQuality, number | null>;

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const matchesDomain = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

function httpHostOf(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.hostname.toLowerCase().replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

export function isYouTubeUrl(input: string): boolean {
  const host = httpHostOf(input);
  return !!host && (matchesDomain(host, 'youtube.com') || host === 'youtu.be');
}

export function isSupportedVideoUrl(input: string): boolean {
  const host = httpHostOf(input);
  if (!host) return false;
  return matchesDomain(host, 'youtube.com') || host === 'youtu.be'
    || matchesDomain(host, 'bilibili.com') || host === 'b23.tv'
    || matchesDomain(host, 'ted.com') || matchesDomain(host, 'vimeo.com');
}

export function youtubeVideoIdFromUrl(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    let id: string | null = null;
    if (host === 'youtu.be') {
      id = /^\/([^/]+)\/?$/.exec(u.pathname)?.[1] ?? null;
    } else if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      if (u.pathname === '/watch') id = u.searchParams.get('v');
      else id = /^\/shorts\/([^/]+)(?:\/|$)/.exec(u.pathname)?.[1] ?? null;
    }
    return id && YT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

// YouTube's bot gate has several wordings; they all mean "cookies missing or stale".
export function isCookieError(raw: string): boolean {
  return /Sign in to confirm|needs to be reloaded|confirm you.re not a bot|not a bot/i.test(raw);
}

// Only the Mac can sign in (its own Chrome profile); Windows has no way yet (docs/youtube.md「登录」).
export const canYouTubeLogin = (raw: string) => isCookieError(raw) && !IS_WINDOWS;

export async function openYouTubeLogin(): Promise<void> {
  await invoke('open_youtube_login');
}

// Records store the RAW error and translate here at render time, so switching
// language re-translates it. Pre-existing records already hold a translated
// sentence; it matches nothing below and falls through unchanged.
export function formatImportError(raw: string): string {
  if (isCookieError(raw)) return t(IS_WINDOWS ? 'import.needCookiesWindows' : 'import.needCookies');
  if (raw.startsWith('missing-model:')) {
    return t('import.missingModel', { name: raw.slice('missing-model:'.length) });
  }
  if (raw.startsWith('missing:')) {
    return t('import.missingTool', { name: raw.slice('missing:'.length) });
  }
  if (raw.startsWith('ytSetup:')) {
    return t('import.failedYtSetup', { detail: raw.slice('ytSetup:'.length) });
  }
  if (raw.startsWith('convertSetup:')) {
    return t('import.failedConvertSetup', { detail: raw.slice('convertSetup:'.length) });
  }
  if (raw.startsWith('setup:')) {
    return t('import.failedSetup', { detail: raw.slice('setup:'.length) });
  }
  if (raw === 'podcast:format') return t('import.podcastFormat');
  if (raw === 'bad-lang') return t('import.badLang');
  if (raw.startsWith('download:')) {
    return t('import.failedDownload', { detail: raw.slice('download:'.length) });
  }
  // Codecs our Windows decoder lacks (Opus, AC-3…): the raw text is jargon.
  if (/^extract:.*unsupported codec/.test(raw)) return t('import.extractCodec');
  if (raw === 'extract:no audio track') return t('import.extractNoAudio');
  if (raw === 'convert:nosubs') return t('import.convertNoSubs');
  if (raw.startsWith('convert:')) return t('import.failedConvert', { detail: raw.slice('convert:'.length) });
  if (raw.startsWith('extract:')) {
    return t('import.failedExtract', { detail: raw.slice('extract:'.length) });
  }
  if (raw === 'cloud:key') return t('import.cloudKey');
  if (raw === 'cloud:toolarge') return t('import.cloudTooLarge');
  if (raw === 'cloud:empty') return t('import.cloudEmpty');
  if (raw.startsWith('cloud:quota:')) return t('import.cloudQuota', { detail: raw.slice('cloud:quota:'.length) });
  if (raw.startsWith('cloud:network:')) return t('import.cloudNetwork', { detail: raw.slice('cloud:network:'.length) });
  if (raw.startsWith('cloud:denied:')) return t('import.cloudDenied', { detail: raw.slice('cloud:denied:'.length) });
  if (raw.startsWith('cloud:')) return t('import.cloudFailed', { detail: raw.slice('cloud:'.length) });
  if (raw.startsWith('transcribe:')) {
    return t('import.failedTranscribe', { detail: raw.slice('transcribe:'.length) });
  }
  return raw;
}

// A local import's extras (all optional; none = convert only what will not play, transcribe).
export type LocalImportOptions = {
  // Subtitles the user brought: track N inside the video, or their own .srt.
  subs?: number | { text: string; fileName: string; count: number };
  trashOriginal?: boolean;
};

// A podcast episode: its record id is picked first.
export type PodcastImport = { id: string; title: string; audio: string; lang: string; podcast: NonNullable<VideoRecord['podcast']> };

function pendingRecord(
  id: string,
  source: string,
  fromUrl: boolean,
  lang: string,
  quality: ImportQuality,
  opts: LocalImportOptions = {},
  episode?: PodcastImport,
): VideoRecord {
  const now = Date.now();
  const label = episode?.title ?? (fromUrl ? source : fileNameFromPath(source));
  const own = typeof opts.subs === 'object' ? opts.subs : null;
  return {
    id,
    displayName: label,
    videoFileName: label,
    subtitleFileName: own?.fileName ?? '',
    subtitleText: own?.text ?? '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: own?.count ?? 0,
    completionRate: 0,
    dateAdded: now,
    lastPracticed: now,
    totalPracticeTime: 0,
    ...(episode && { podcast: episode.podcast }),
    importJob: {
      stage: fromUrl ? 'download' : 'extract',
      percent: 0,
      source,
      lang,
      quality,
      ...(opts.subs !== undefined && { subs: own ? 'own' as const : opts.subs as number }),
      ...(opts.trashOriginal && { trashOriginal: true }),
    },
  };
}

// start_import's arguments for a job's own choices.
const jobArgs = (job: NonNullable<VideoRecord['importJob']>) => ({
  convert: !!job.convert,
  subs: job.subs === undefined ? null : String(job.subs),
});

function notifyYouTubeError(source: string, rawErr: string): void {
  const ytId = youtubeVideoIdFromUrl(source);
  if (!ytId) return;
  const kind = isCookieError(rawErr) ? (IS_WINDOWS ? 'winLogin' : 'needLogin') : 'dlError';
  youtubePickError(ytId, kind, formatImportError(rawErr)).catch(() => {});
}

async function startImport(
  source: string,
  lang: string,
  fromUrl: boolean,
  quality: ImportQuality,
  opts: LocalImportOptions = {},
  episode?: PodcastImport,
): Promise<boolean> {
  const id = episode?.id ?? crypto.randomUUID();
  const record = pendingRecord(id, source, fromUrl, lang, quality, opts, episode);
  await VideoStorage.updateVideoRecord(record);
  notify();
  try {
    await invoke('start_import', { id, source, lang, quality, ...engineArgs(), ...jobArgs(record.importJob!), name: episode?.podcast.name ?? null });
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    await VideoStorage.updateVideoWith(id, rec => rec.importJob
      ? { ...rec, importJob: { ...rec.importJob, error: formatImportError(detail) } }
      : null);
    notify();
    notifyYouTubeError(source, detail);
    return false;
  }
}

// Stops a queued or running import (the record is being deleted). Nothing to
// stop is fine: the job may have just finished.
export function cancelImport(id: string): Promise<void> {
  return invoke('cancel_import', { id });
}

export function startUrlImport(url: string, lang: string, quality: ImportQuality = 1080): Promise<boolean> {
  return startImport(url.trim(), lang, true, quality);
}

export function startLocalImport(path: string, lang: string, opts: LocalImportOptions = {}): Promise<boolean> {
  return startImport(path, lang, false, 1080, opts);
}

// Resolves once the card is saved (the import itself goes on in the background). `subs`: a
// starter episode's own transcript (docs/starter.md) — downloaded only, nothing transcribed.
export async function startPodcastImport(episode: PodcastImport, subs?: LocalImportOptions['subs']): Promise<boolean> {
  const ok = await startImport(episode.audio, episode.lang, true, 1080, subs ? { subs } : {}, episode);
  if (ok && getLibraryFilter() !== 'all' && getLibraryFilter() !== 'podcast') saveLibraryFilter('all');
  return ok;
}

// A local video whose sound could not be read: converting it to a plain mp4
// usually fixes that. Not offered when it was converted already.
export function canConvertRetry(job: NonNullable<VideoRecord['importJob']>): boolean {
  return !!job.error?.startsWith('extract:') && job.error !== 'extract:video not found'
    && !job.convert && !/^https?:\/\//i.test(job.source) && !needsConvert(job.source) && !isAudioPath(job.source);
}

// Retry a failed import on the same record: no second card in the history, and the
// language and quality the user originally picked are reused. Two clicks in the
// moment before the card repaints would start two runs writing the same file, so a
// click is ignored while its retry is in flight.
const retrying = new Map<string, Promise<boolean>>();

// `convert`: the "convert and retry" button, for a video whose sound could not be read.
export function retryImport(id: string, convert = false): Promise<boolean> {
  const inflight = retrying.get(id);
  if (inflight) return inflight;
  const run = (async (): Promise<boolean> => {
    const rec = await VideoStorage.getVideoRecord(id);
    const job = rec?.importJob;
    if (!rec || !job) return false;
    const lang = job.lang ?? 'en';
    const quality = (job.quality ?? 1080) as ImportQuality;
    const stage = isSupportedVideoUrl(job.source) || rec.podcast ? 'download' as const : 'extract' as const;
    // Everything the user chose at the start (own subtitles, conversion, trashing
    // the original) carries over; only the progress starts again.
    const next = { ...job, stage, percent: 0, error: undefined, lang, quality, ...(convert && { convert: true }) };
    delete next.error;
    // Already converted: start from that mp4. Not when a subtitle track is still to
    // be read out of the original.
    const reuse = !!next.converted && typeof next.subs !== 'number' && await pathExists(next.converted);
    if (!reuse) delete next.converted;
    const source = reuse ? next.converted! : job.source;
    const args = reuse ? { convert: false, subs: jobArgs(next).subs } : jobArgs(next);
    // Deleted while we looked for the converted file: nothing to retry.
    const saved = await VideoStorage.updateVideoWith(id, r => r.importJob ? { ...r, importJob: next } : null)
      .catch(err => { console.error(err); return null; });
    if (!saved) return false;
    notify();
    try {
      // Uses the engine picked in Settings now, not the one this card started
      // with: switching to the cloud after a failed download is a way out.
      await invoke('start_import', { id, source, lang, quality, ...engineArgs(), ...args, name: rec.podcast?.name ?? null });
      return true;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await VideoStorage.updateVideoWith(id, r => r.importJob ? { ...r, importJob: { ...r.importJob, error: detail } } : null);
      notify();
      notifyYouTubeError(job.source, detail);
      return false;
    }
  })().finally(() => { retrying.delete(id); });
  retrying.set(id, run);
  return run;
}

export type ImportTools = { whisper: boolean; youtube: boolean };

// whisper: the transcription parts for the model picked in Settings are on this
// machine (else the first local import downloads them). youtube: yt-dlp is
// installed by hand, so the link box is worth showing.
export async function importTools(): Promise<ImportTools> {
  const { model, gpu } = engineArgs();
  return invoke('import_tools', { model: model ?? getTranscribeConfig().localModel, gpu });
}

export async function probeImportSizes(url: string): Promise<QualitySizes> {
  return invoke('probe_import_sizes', { url: url.trim() });
}

function srtNameFromVideo(videoPath: string): string {
  const name = fileNameFromPath(videoPath);
  return name.replace(/\.[^.]+$/, '') + '.srt';
}

let applyChain: Promise<void> = Promise.resolve();

async function applyProgress(payload: ImportProgressPayload): Promise<void> {
  const rec = await VideoStorage.getVideoRecord(payload.id);
  if (!rec) return;
  if (!rec.importJob) return;

  if (payload.stage === 'done') {
    const videoPath = payload.videoPath;
    if (!videoPath) return;
    // Last step of an import: re-cut whisper's lines into short, sensible ones.
    // It can fail (no router, model hiccup); then we keep what whisper gave us.
    await VideoStorage.updateVideoWith(rec.id, r => r.importJob
      ? { ...r, importJob: { ...r.importJob, stage: 'segment', percent: undefined } }
      : null);
    notify();
    const recut = payload.words ? await resegment(payload.words) : null;
    // Their own .srt came with the record and stays as it is (cut in AddVideo already); a track
    // read out of the video gets its over-long lines cut here, when Settings says so.
    const own = rec.importJob.subs === 'own';
    const track = typeof rec.importJob.subs === 'number' && getTranscribeConfig().splitLong && payload.subtitleText
      ? splitLongLines(payload.subtitleText) : payload.subtitleText;
    const name = fileNameFromPath(videoPath);
    // The re-cut can take a minute; a record deleted meanwhile must stay deleted.
    const finished = await VideoStorage.updateVideoWith(rec.id, r => {
      if (!r.importJob) return null;
      const subtitleText = own ? r.subtitleText : recut ?? track ?? '';
      const rest = { ...r };
      delete rest.importJob;
      return {
        ...rest,
        displayName: r.podcast ? r.displayName : name, // an episode keeps its title
        videoFileName: name,
        videoPath,
        subtitleText,
        subtitleFileName: own ? r.subtitleFileName : srtNameFromVideo(videoPath),
        totalSubtitles: parseSRT(subtitleText).length,
        lastPracticed: Date.now(),
      };
    });
    if (!finished) return;
    const { subtitleText } = finished;
    if (rec.importJob.trashOriginal) await trashOriginal(rec.id, rec.importJob.source, videoPath);
    // Opted-in AI prep starts in the background; the shelf shows its progress.
    const ai = getAIConfig();
    if (ai.autoBreakdown && canCloze()) prepareBreakdowns(rec.id, subtitleText, getLang()).catch(err => console.error(err));
    if (keywordsOn() && canCloze()) prepareKeywords(rec.id, subtitleText).catch(err => console.error(err));
    if (ai.autoCloze && canCloze()) prepareCloze(rec.id, linesOf(subtitleText)).catch(err => console.error(err));
    // Japanese: the AI check of phrase splits (auto blanks above wait for it anyway).
    else if (jaCheckOn() && hasKana(subtitleText)) {
      prepareSegments(rec.id, linesOf(subtitleText)).catch(err => console.error(err));
    }
    if (!finished.podcast) maybeQueueAutoAudioSync(finished);
    return;
  }

  if (payload.stage === 'error') {
    const err = payload.error ?? '';
    const updated = await VideoStorage.updateVideoWith(rec.id, r => r.importJob
      ? { ...r, importJob: { ...r.importJob, error: err } }
      : null);
    if (updated) notifyYouTubeError(rec.importJob.source, err);
    return;
  }

  const stage = payload.stage;
  await VideoStorage.updateVideoWith(rec.id, r => r.importJob ? {
    ...r,
    importJob: {
      ...r.importJob,
      stage,
      percent: payload.percent ?? r.importJob.percent,
      // The last conversion event carries the new mp4.
      ...(stage === 'convert' && payload.videoPath && { converted: payload.videoPath }),
    },
  } : null);
}

// Only once the whole import has succeeded, and never while any other record
// (finished or still importing) uses the same file.
async function trashOriginal(id: string, source: string, videoPath: string): Promise<void> {
  if (!source || source === videoPath) return;
  // The throwing read: an unreadable list must not pass for "no one else uses it".
  const records = await getAllVideosFromDB().catch(err => { console.error(err); return null; });
  if (!records) return;
  const inUse = records.some(r => r.id !== id && (r.videoPath === source || r.importJob?.source === source || r.importJob?.converted === source));
  if (inUse) return;
  try {
    await trashFile(source);
  } catch (err) {
    console.error(err);
    dialog.alert(t('import.trashFailTitle'), t('import.trashFailBody', { name: fileNameFromPath(source) }));
  }
}

function enqueueProgress(payload: ImportProgressPayload): void {
  const run = applyChain
    .then(() => applyProgress(payload))
    .then(() => notify())
    .catch(err => console.error(err));
  // Finishing an import waits on the re-cut, which can take a minute. It still
  // runs after everything already queued, but a second import's progress must
  // not queue up behind it.
  if (payload.stage !== 'done') applyChain = run;
}

// Also takes the YouTube window's picks: only this (main) window writes records.
export async function startImportListener(): Promise<() => void> {
  const offProgress = await listen<ImportProgressPayload>('import-progress', event => {
    enqueueProgress(event.payload);
  });
  // Reuse an in-flight or failed YouTube import for the same video id so retries from
  // either window (or re-clicking the pill) never create a duplicate card.
  const startOrReuseYouTube = async (ytId: string, url: string, lang: string): Promise<boolean> => {
    const records = await VideoStorage.getAllVideoRecords();
    const matching = records
      .filter(r => r.importJob && youtubeVideoIdFromUrl(r.importJob.source) === ytId)
      .sort((a, b) => b.dateAdded - a.dateAdded);
    const active = matching.find(r => r.importJob && r.importJob.error === undefined);
    if (active) return true;
    const failed = matching.find(r => r.importJob && r.importJob.error !== undefined);
    if (failed) return retryImport(failed.id);
    return startUrlImport(url, lang, getYouTubeQuality());
  };
  const offPick = await onYouTubePick(({ id, url, lang }) => {
    const done = (ok: boolean) => youtubePickDone(id, ok).catch(err => console.error(err));
    if (!isYouTubeUrl(url)) { done(false); return; }
    saveImportLang(lang);
    startOrReuseYouTube(id, url, lang).then(
      ok => { if (ok) { if (getLibraryFilter() === 'podcast') saveLibraryFilter('all'); done(true); } },
      err => { console.error('YouTube pick failed:', err); done(false); },
    );
  }).catch(err => { console.error(err); return () => {}; });
  const offRetry = await onYouTubeRetry(ytId => {
    const done = (ok: boolean) => youtubePickDone(ytId, ok).catch(err => console.error(err));
    if (!YT_ID.test(ytId)) { done(false); return; }
    startOrReuseYouTube(ytId, `https://www.youtube.com/watch?v=${ytId}`, loadImportLang()).then(
      ok => { if (ok) done(true); },
      err => { console.error('YouTube retry failed:', err); done(false); },
    );
  }).catch(err => { console.error(err); return () => {}; });
  return () => { offProgress(); offPick(); offRetry(); };
}

export async function markInterruptedJobs(): Promise<void> {
  const records = await VideoStorage.getAllVideoRecords();
  let changed = false;
  for (const rec of records) {
    if (!rec.importJob || rec.importJob.error) continue;
    await VideoStorage.updateVideoWith(rec.id, r => r.importJob && !r.importJob.error
      ? { ...r, importJob: { ...r.importJob, error: t('import.errorInterrupted') } }
      : null);
    changed = true;
  }
  if (changed) notify();
}
