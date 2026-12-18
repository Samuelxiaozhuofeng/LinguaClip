/**
 * Tauri desktop helpers: pick files, read subtitles, check paths, listen for drops.
 */
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { homeDir, join } from '@tauri-apps/api/path';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { exists, readFile, readTextFile } from '@tauri-apps/plugin-fs';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import { getVersion } from '@tauri-apps/api/app';
import { IS_WINDOWS } from './platform';
import type { WebDavConfig } from './syncConfig';

// What the player opens as is; the rest of VIDEO_EXTS gets converted to mp4 on
// import (src-tauri/src/convert.rs `plays_natively` must agree on the first list).
// Sound-only files play too: a podcast episode, or an mp3 of one.
const AUDIO = ['mp3', 'm4a'];
const PLAYABLE = ['mp4', 'mov', 'm4v', ...AUDIO];
export const VIDEO_EXTS = [...PLAYABLE, 'mkv', 'avi', 'webm', 'wmv', 'flv', 'rmvb', 'rm', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'vob', '3gp', 'ogv'];
const extOf = (path: string) => (/\.([^./\\]+)$/.exec(path)?.[1] ?? '').toLowerCase();
export const isVideoFile = (path: string) => VIDEO_EXTS.includes(extOf(path));
export const needsConvert = (path: string) => isVideoFile(path) && !PLAYABLE.includes(extOf(path));
export const isAudioPath = (path: string) => AUDIO.includes(extOf(path));
// No picture to show: a podcast episode or a sound file. The one place that decides.
export const isAudioRecord = (r: { podcast?: unknown; videoPath?: string; videoFileName: string }) =>
  !!r.podcast || isAudioPath(r.videoPath || r.videoFileName);
const SUBTITLE_FILTER = { name: 'Subtitles', extensions: ['srt'] }; // parseSRT reads nothing else

export function fileNameFromPath(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

export function videoSrcFromPath(path: string): string {
  return convertFileSrc(path);
}

// `any`: also the formats an import converts. Re-linking a record's video takes
// only what plays as is, since nothing converts it there.
export async function pickVideoPath(any = false): Promise<string | null> {
  const selected = await open({ multiple: false, filters: [{ name: 'Video', extensions: any ? VIDEO_EXTS : PLAYABLE }] });
  return typeof selected === 'string' ? selected : null;
}

export async function pickSubtitlePath(): Promise<string | null> {
  const selected = await open({ multiple: false, filters: [SUBTITLE_FILTER] });
  return typeof selected === 'string' ? selected : null;
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    return await exists(path);
  } catch {
    return false;
  }
}

export async function readSubtitleFile(path: string): Promise<File> {
  const text = await readTextFile(path);
  return new File([text], fileNameFromPath(path), { type: 'text/plain' });
}

export async function readBinaryFile(path: string): Promise<Uint8Array> {
  return readFile(path);
}

// Japanese word-splitting dictionary (src-tauri/src/ja_dict.rs).
export type JaDictStatus = { installed: boolean; dir: string; bytes: number };
export const jaDictStatus = () => invoke<JaDictStatus>('ja_dict_status');
export const installJaDict = () => invoke<void>('install_ja_dict');
export const removeJaDict = () => invoke<void>('remove_ja_dict');
export const onJaDictProgress = (fn: (pct: number) => void) => listen<number>('ja-dict-progress', e => fn(e.payload));

// Local dictionaries (src-tauri/src/dicts.rs, docs/yomitan.md). Every change returns the new list.
export type LocalDict = {
  id: string; title: string; revision: string; lang: string | null; enabled: boolean; order: number;
  bytes: number; attribution: string; downloadUrl: string | null; broken: boolean; needsReimport: boolean;
};
export type DictCheck = { title: string; revision: string; same: LocalDict | null };
export type DictProgress = { stage: 'download' | 'import'; pct: number };
export const dictList = () => invoke<LocalDict[]>('dict_list');
export const dictCheck = (path: string) => invoke<DictCheck>('dict_check', { path });
export const dictImport = (path: string, replace?: string) => invoke<LocalDict[]>('dict_import', { path, replace });
export const dictDownload = (urls: string[], replace?: string) => invoke<LocalDict[]>('dict_download', { urls, replace });
export const dictUpdate = (id: string, change: { enabled?: boolean; lang?: string }) => invoke<LocalDict[]>('dict_update', { id, ...change });
export const dictMove = (id: string, dirStep: -1 | 1) => invoke<LocalDict[]>('dict_move', { id, dirStep });
export const dictRemove = (id: string) => invoke<LocalDict[]>('dict_remove', { id });
export type DictMetaItem =
  | [string, string, unknown]
  | { k?: string; key?: string; dict?: string; dictId?: string; mode: string; data: unknown };
export const dictLookup = <R>(ids: string[], keys: string[]) => invoke<R[]>('dict_lookup', { ids, keys });
export const dictFreqBatch = (lang: string, keys: string[]): Promise<Record<string, DictMetaItem[]>> =>
  invoke<Record<string, DictMetaItem[]>>('dict_freq_batch', { lang, keys }).catch(() => ({}));
export const onDictProgress = (fn: (p: DictProgress) => void) => listen<DictProgress>('dict-import-progress', e => fn(e.payload));
export async function pickDictZip(): Promise<string | null> {
  const selected = await open({ multiple: false, filters: [{ name: 'Yomitan', extensions: ['zip'] }] });
  return typeof selected === 'string' ? selected : null;
}

// The video converter (ffmpeg): path = the one in use, null = not downloaded yet.
export type ConvertToolStatus = { path: string | null; dir: string; bytes: number };
export const convertToolStatus = () => invoke<ConvertToolStatus>('convert_tool_status');
export const installConvertTool = () => invoke<void>('install_convert_tool');
export const onConvertToolProgress = (fn: (pct: number) => void) => listen<number>('convert-tool-progress', e => fn(e.payload));

// The in-app YouTube window and the parts it downloads (docs/youtube.md).
export type YouTubeToolStatus = { ready: boolean; path: string | null; dir: string; bytes: number };
export type YouTubePillText = {
  practice: string; langHint: string; confirmTitle: string; confirmBody: string; install: string; notNow: string;
  installing: string; failed: string; retry: string; adding: string; added: string; notAdded: string;
  tryAgain: string; backHome: string;
  needLoginTitle: string; needLoginBody: string; loginBtn: string; loginOpenedBody: string; noChromeBody: string;
  winLoginTitle: string; winLoginBody: string; downloadFailedTitle: string; retrying: string; dismiss: string;
};
// `video` (+ its playlist): open on that video instead of YouTube's home (a playlist's 「预览」).
export const openYouTubeWindow = (lang: string, langs: { code: string; label: string }[], text: YouTubePillText, video?: { id: string; list?: string }) =>
  invoke<void>('open_youtube_window', { lang, langs, text, video: video?.id ?? null, list: video?.list ?? null });
export type YouTubePlaylistVideo = { id: string; title: string; duration: number | null; channel: string | null };
export type YouTubePlaylist = { id: string; title: string; channel: string | null; count: number; mix: boolean; truncated: boolean; videos: YouTubePlaylistVideo[] };
export const readYouTubePlaylist = (url: string) => invoke<YouTubePlaylist>('youtube_playlist', { url });
export const youtubeToolStatus = () => invoke<YouTubeToolStatus>('youtube_tool_status');
export const installYouTubeTool = () => invoke<void>('install_youtube_tool');
export const onYouTubeToolProgress = (fn: (pct: number) => void) => listen<number>('youtube-tool-progress', e => fn(e.payload));
export type YouTubePick = { id: string; url: string; lang: string };
export const onYouTubePick = (fn: (pick: YouTubePick) => void) => listen<YouTubePick>('youtube-pick', e => fn(e.payload));
// Tells the YouTube window whether the picked video's card was saved.
export const youtubePickDone = (id: string, ok: boolean) => invoke<void>('youtube_pick_done', { id, ok });
export type YouTubeErrorKind = 'needLogin' | 'winLogin' | 'dlError';
export const youtubePickError = (id: string, kind: YouTubeErrorKind, detail?: string) =>
  invoke<void>('youtube_pick_error', { id, kind, detail: detail ?? null });
export const onYouTubeRetry = (fn: (id: string) => void) =>
  listen<{ id: string }>('youtube-retry', e => fn(e.payload.id));
// index: among the subtitle tracks only. text: false for picture subtitles (unreadable).
// Review cards' own clips (src-tauri/src/clips.rs), in <own dir>/clips.
export const cutClip = (src: string, from: number, to: number, name: string, kind: 'video' | 'audio') =>
  invoke<{ file: string; image: string | null }>('cut_clip', { src, from, to, name, kind });
export const sweepClips = (keep: string[]) => invoke<number>('sweep_clips', { keep });
export const clipsInfo = () => invoke<{ dir: string; bytes: number }>('clips_info');
export const clipPath = async (file: string) => join(await ownDir(), 'clips', file);
// Kept original sound (docs/keep-audio.md): <own dir>/kept-audio/<sha32>.m4a; the commands are in desktopKeep.ts.
export const keptAudioPath = async (file: string) => join(await ownDir(), 'kept-audio', file);
export * from './desktopKeep';
export async function resolveCardClipSrc(clipFile: string): Promise<string | null> {
  if (!clipFile || clipFile.includes('/') || clipFile.includes('\\') || clipFile.includes('..')) return null;
  const full = await clipPath(clipFile);
  return (await pathExists(full)) ? videoSrcFromPath(full) : null;
}

// Backups (src-tauri/src/backup.rs, docs/backup.md). `dest` set = a backup the user saves by hand;
// unset = into <own dir>/backups as today's automatic one ("auto") or a before-restore one ("pre").
export const backupWrite = (dest: string | null, kind: 'auto' | 'pre', manifest: string, data: string, files: boolean, images?: string[], kept?: string[]) =>
  invoke<string>('backup_write', { dest, kind, manifest, data, files, ...(images ? { images } : {}), ...(kept ? { kept } : {}) });
export const backupStage = (path: string) => invoke<string>('backup_stage', { path });
export const backupList = () => invoke<{ path: string; manifest: string }[]>('backup_list');
export const backupRead = (path: string) => invoke<{ manifest: string; data: string }>('backup_read', { path });
export const backupUnpack = (path: string, skipKept?: boolean) => invoke<number>('backup_unpack', { path, ...(skipKept ? { skipKept } : {}) });
export const backupKeptClips = () => invoke<string[] | null>('backup_kept_clips');
export const backupRemove = (names: string[]) => invoke<void>('backup_remove', { names });
const BACKUP_FILTER = { name: 'LinguaClip', extensions: ['zip'] };
export async function pickBackupDest(name: string): Promise<string | null> {
  return save({ defaultPath: name, filters: [BACKUP_FILTER] });
}
export async function pickBackupFile(): Promise<string | null> {
  const selected = await open({ multiple: false, filters: [BACKUP_FILTER] });
  return typeof selected === 'string' ? selected : null;
}

// Stable per-computer id (hash of the hardware UUID) + display name, for license seats.
// Graphics cards Vulkan sees, for Settings → 用哪块显卡 (Windows; elsewhere empty).
export const listGpus = () => invoke<{ name: string; discrete: boolean }[]>('list_gpus');

export const deviceInfo = () => invoke<{ id: string; name: string }>('device_info');

export type SubTrack = { index: number; lang: string | null; title: string | null; codec: string; text: boolean };
export type VideoProbe = { duration: number | null; video: string | null; audio: string | null; subtitles: SubTrack[] };
export const probeVideo = (path: string) => invoke<VideoProbe>('probe_video', { path });

export type DragDropHandler = {
  onHover?: () => void;
  onLeave?: () => void;
  onDrop?: (paths: string[]) => void;
};

export async function listenDragDrop(handler: DragDropHandler): Promise<UnlistenFn> {
  return getCurrentWebview().onDragDropEvent((event) => {
    const { type } = event.payload;
    if (type === 'enter' || type === 'over') handler.onHover?.();
    else if (type === 'leave') handler.onLeave?.();
    else if (type === 'drop') handler.onDrop?.(event.payload.paths);
  });
}

// phrasework: phrases found so far, batch by batch (utils/phrasePrep.ts); never synced.
export type CacheKind = 'words' | 'cloze' | 'breakdown' | 'segments' | 'levels' | 'trans' | 'keywords' | 'phrases' | 'phrasework' | 'topics';

// ~/Movies/LinguaClip on macOS, ~/Videos/LinguaClip on Windows; must match
// own_dir() in src-tauri/src/paths.rs.
export async function ownDir(): Promise<string> {
  return join(await homeDir(), IS_WINDOWS ? 'Videos' : 'Movies', 'LinguaClip');
}

export async function cacheFilePath(id: string, kind: CacheKind): Promise<string> {
  return join(await ownDir(), `${id}.${kind}.json`);
}

export async function readCacheText(id: string, kind: CacheKind): Promise<string | null> {
  try {
    const path = await cacheFilePath(id, kind);
    if (!(await exists(path))) return null;
    return await readTextFile(path);
  } catch {
    return null;
  }
}

export async function writeCacheText(id: string, kind: CacheKind, text: string): Promise<void> {
  await invoke('write_cache', { id, kind, text });
}

// One cache file gone for good (not to the Trash): a missing one is fine.
export async function removeCacheText(id: string, kind: CacheKind): Promise<void> {
  await invoke('remove_cache', { id, kind });
}

// Files that belong to a record besides the video: its .srt (generated ones sit
// in ~/Movies/LinguaClip, hand-picked ones usually beside the video) and our
// word/cloze/breakdown/segments/levels/trans/keywords/phrases caches. Only paths that exist.
export async function relatedFilePaths(id: string, videoPath: string, subtitleFileName: string): Promise<string[]> {
  const ours = await ownDir();
  const videoDir = videoPath.slice(0, Math.max(videoPath.lastIndexOf('/'), videoPath.lastIndexOf('\\')));
  return existing([
    ...await cachePaths(id),
    ...(subtitleFileName ? [await join(ours, subtitleFileName), await join(videoDir, subtitleFileName)] : []),
  ]);
}

// Just our word/cloze/breakdown/segments/levels/trans/keywords/phrases caches for a record, the ones that exist.
export async function cacheFilePaths(id: string): Promise<string[]> {
  return existing(await cachePaths(id));
}

const cachePaths = (id: string) => Promise.all((['words', 'cloze', 'breakdown', 'segments', 'levels', 'trans', 'keywords', 'phrases', 'phrasework', 'topics'] as const).map(k => cacheFilePath(id, k)));

async function existing(paths: string[]): Promise<string[]> {
  const unique = [...new Set(paths)];
  const found = await Promise.all(unique.map(pathExists));
  return unique.filter((_, i) => found[i]);
}

// Moves the file to the Trash / Recycle Bin (user can put it back).
export async function trashFile(path: string): Promise<void> {
  await invoke('trash_file', { path });
}

// Edge "Read aloud" voice through Rust (src-tauri/src/tts.rs). MP3 bytes, or
// null when it fails (offline, blocked, Microsoft changed the check).
export async function synthesizeSpeech(text: string, voice: string): Promise<ArrayBuffer | null> {
  try {
    const bytes = await invoke<ArrayBuffer | null>('tts', { text, voice });
    return bytes && bytes.byteLength > 0 ? bytes : null;
  } catch {
    return null;
  }
}

// AnkiConnect through Rust (src-tauri/src/anki.rs), which skips the system
// proxy. Resolves to the raw response text; rejects with "HTTP 502: …" etc.
export async function ankiRequest(url: string, body: string): Promise<string> {
  return invoke<string>('anki_request', { url, body });
}

// A web page in the user's browser (e.g. where to get a Groq key).
export async function openExternal(url: string): Promise<void> {
  await openUrl(url);
}

// Finder / Explorer with the file selected.
export async function revealInFolder(path: string): Promise<void> {
  await revealItemInDir(path);
}

// Where local transcription keeps its parts, and the model file this size
// actually uses (null = not downloaded yet). src-tauri/src/whisper_setup.rs.
export async function transcribeLocation(model: string): Promise<{ dir: string; model: string | null }> {
  return invoke('transcribe_location', { model });
}

// Window fullscreen (watch mode). The window's own, not the page's: Esc stays with the page.
export const isFullscreen = (): Promise<boolean> => getCurrentWindow().isFullscreen();
export const setFullscreen = (on: boolean): Promise<void> => getCurrentWindow().setFullscreen(on);

// One-click update (docs/update.md): the manifest is linguaclipapp.com/download/latest.json.
export type { Update };
export const appVersion = (): Promise<string> => getVersion();
export const checkForUpdate = (): Promise<Update | null> => check({ timeout: 20000 });
export const relaunchApp = (): Promise<void> => relaunch();

// Cross-device serverless sync (docs/sync.md, src-tauri/src/sync_webdav.rs & sync_packs.rs).
export type WebDavTestResult = { ok: boolean; remoteRoot: string; existingDevices: number };
export type RemoteEntry = { name: string; etag?: string | null; size?: number | null };
export type UploadedSyncAudio = { file: string; sha256: string; bytes: number; durSec: number };

export const syncWebdavSupported = (): boolean => true;
export const syncWebdavTest = (config: WebDavConfig): Promise<WebDavTestResult> =>
  invoke<WebDavTestResult>('sync_webdav_test', { config });
export type SyncWebdavListSubpath = 'devices' | 'subs' | 'caches' | 'clip-packs' | 'audio' | 'vocab' | 'pictures' | `pictures/${string}` | 'keep' | `keep/${string}`;
export const syncWebdavList = (
  config: WebDavConfig,
  subpath: SyncWebdavListSubpath,
): Promise<RemoteEntry[]> => invoke<RemoteEntry[]>('sync_webdav_list', { config, subpath });
export const syncWebdavGetGz = (config: WebDavConfig, relPath: string): Promise<string> =>
  invoke<string>('sync_webdav_get_gz', { config, relPath });
export const syncWebdavPutGz = (config: WebDavConfig, relPath: string, content: string): Promise<string | null> =>
  invoke<string | null>('sync_webdav_put_gz', { config, relPath, content });
export const syncWebdavDelete = (config: WebDavConfig, relPath: string): Promise<void> =>
  invoke<void>('sync_webdav_delete', { config, relPath });
export const syncUploadPicture = (config: WebDavConfig, relPath: string, imageName: string): Promise<string | null> =>
  invoke<string | null>('sync_upload_picture', { config, relPath, imageName });
export const syncWebdavGetBytes = (config: WebDavConfig, relPath: string): Promise<string> =>
  invoke<string>('sync_webdav_get_bytes', { config, relPath });
export const syncUploadAudio = (
  config: WebDavConfig,
  srcPath: string,
  relPath: string,
  maxBytes?: number,
): Promise<UploadedSyncAudio> => invoke<UploadedSyncAudio>('sync_upload_audio', { config, srcPath, relPath, maxBytes });
export const syncDownloadAudio = (
  config: WebDavConfig,
  relPath: string,
  videoId: string,
  expectedSha256: string,
): Promise<string> => invoke<string>('sync_download_audio', { config, relPath, videoId, expectedSha256 });
export const syncUploadClipPack = (
  config: WebDavConfig,
  relPath: string,
  files: string[],
  maxBytes?: number,
  maxFileBytes?: number,
): Promise<string[]> => invoke<string[]>('sync_upload_clip_pack', { config, relPath, files, maxBytes, maxFileBytes });
export const syncDownloadClipPack = (
  config: WebDavConfig,
  relPath: string,
  wantedFiles: string[],
): Promise<string[]> => invoke<string[]>('sync_download_clip_pack', { config, relPath, wantedFiles });
export {
  syncWriteMergePack,
  syncWriteMergeJson,
  syncReadMergePack,
  syncReadMergePackPicture,
  syncUnpackMergePack,
  syncRekeyFiles,
  syncClipNetworkOk,
  pickSyncPackDest,
  pickSyncPackFile,
  shareSyncPackFile,
  type MergePackContents,
  type RekeyFilesResult,
} from './desktopSyncPack';

// AI SSE streaming through Rust (src-tauri/src/ai_stream.rs). Dynamic import of Channel avoids
// breaking existing tests whose @tauri-apps/api/core stub omits Channel.
export type AiStreamErrorCode = 'http_fallback' | 'aborted' | 'http' | 'network' | 'timeout';
export type AiStreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'usage'; input: number; output: number }
  | { type: 'activity' } // raw bytes arrived (no text yet): renews the idle timeout
  | { type: 'done' }
  | { type: 'error'; code: AiStreamErrorCode | string; status?: number; message: string };
export type AiStreamRequest = {
  requestId: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
};

export async function streamAiChat(
  req: AiStreamRequest,
  onEvent: (event: AiStreamEvent) => void,
): Promise<void> {
  const core = await import('@tauri-apps/api/core');
  if (req.signal?.aborted) {
    onEvent({ type: 'error', code: 'aborted', message: 'aborted' });
    return;
  }
  let settled = false;
  let resolveDone: (() => void) | null = null;
  const donePromise = new Promise<void>(r => { resolveDone = r; });
  const dispatch = (ev: AiStreamEvent) => {
    if (ev.type === 'done' || ev.type === 'error') {
      settled = true;
      resolveDone?.();
    }
    onEvent(ev);
  };
  const channel = typeof core.Channel === 'function'
    ? new core.Channel<AiStreamEvent>(dispatch)
    : ({ onmessage: dispatch } as unknown);
  await invoke<void>('ai_chat_stream', {
    requestId: req.requestId,
    url: req.url,
    headers: req.headers,
    body: req.body,
    onEvent: channel,
  });
  if (!settled) {
    // WebView IPC can deliver the final Channel frame a tick after invoke resolves.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      donePromise,
      new Promise<void>(r => { timer = setTimeout(r, 200); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  }
}

export async function abortAiChat(requestId: string): Promise<void> {
  await invoke<void>('ai_chat_abort', { requestId });
}

export {
  ttsArticle, fetchArticleHtml, shadowTranscribe,
  whisperDaemonStatus, whisperDaemonStart, whisperDaemonStop,
  type TtsArticleProgress, type TtsArticleWord, type TtsArticleResult, type FetchArticleResult,
  type ShadowWord, type ShadowTranscript, type ShadowTranscribeArgs, type WhisperDaemonStatus,
} from './desktopMedia';

export {
  startImportCommand, cancelImportCommand, openYouTubeLoginCommand,
  importToolsCommand, probeImportSizesCommand, onImportProgress,
  type ImportTools, type StartImportArgs,
} from './desktopImport';

// EPUB import & on-demand local book covers (src-tauri/src/epub.rs).
export type EpubChapter = { title: string; paragraphs: string[] };
export type EpubBook = { title: string; author?: string | null; lang?: string | null; coverPath?: string | null; chapters: EpubChapter[] };
export const epubSupported = (): boolean => true;
export const parseEpub = (path: string, bookId: string) => invoke<EpubBook>('parse_epub', { path, bookId });
export const pickEpubFile = async (): Promise<string | null> => { const s = await open({ multiple: false, filters: [{ name: 'EPUB', extensions: ['epub'] }] }); return typeof s === 'string' ? s : null; };
export const pickAudioPath = async (): Promise<string | null> => { const s = await open({ multiple: false, filters: [{ name: 'Audio', extensions: AUDIO }] }); return typeof s === 'string' ? s : null; };
export async function resolveBookCoverSrc(bookId: string): Promise<string | null> {
  if (!bookId || /[/\\]|\.\./.test(bookId)) return null;
  const dir = await join(await ownDir(), 'covers');
  for (const ext of ['png', 'jpg', 'jpeg', 'webp'] as const) {
    const p = await join(dir, `${bookId}.${ext}`);
    if (await pathExists(p)) return videoSrcFromPath(p);
  }
  return null;
}

// Picture-word scenes: normalize, store, and read images under <ownDir>/images (src-tauri/src/picture.rs).
export type ImportedPicture = { name: string; w: number; h: number };
export const pictureImportPath = (src: string): Promise<ImportedPicture> =>
  invoke<ImportedPicture>('picture_import_path', { src });
export const pictureImportBytes = (b64: string): Promise<ImportedPicture> =>
  invoke<ImportedPicture>('picture_import_bytes', { b64 });
export const pictureFile = (name: string): Promise<string | null> =>
  invoke<string | null>('picture_file', { name });
export const pictureB64 = (name: string, maxSide = 1024): Promise<string> =>
  invoke<string>('picture_b64', { name, maxSide });
export const picturePackImport = (packId: string): Promise<ImportedPicture> =>
  invoke<ImportedPicture>('picture_pack_import', { packId });

// Paid/custom TTS disk cache & desktop platform flag (src-tauri/src/tts_cache.rs, docs/tts-providers.md).
export type TtsCacheHit = { ext: string; b64: string };
export const ttsCustomSupported = (): boolean => true;
export const ttsCacheGet = (key: string, ext?: string): Promise<TtsCacheHit | null> =>
  invoke<TtsCacheHit | null>('tts_cache_get', { key, ext: ext ?? null }).catch(() => null);
export const ttsCachePut = (key: string, ext: string, b64: string): Promise<void> =>
  invoke<void>('tts_cache_put', { key, ext, b64 }).catch(() => {});
export const PICTURE_EXTS = IS_WINDOWS
  ? ['jpg', 'jpeg', 'png', 'webp']
  : ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'];
const ALL_PICTURE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'];
export const isPictureFile = (path: string): boolean => ALL_PICTURE_EXTS.includes(extOf(path));
export async function pickPicturePath(): Promise<string | null> {
  const selected = await open({ multiple: false, filters: [{ name: 'Image', extensions: PICTURE_EXTS }] });
  return typeof selected === 'string' ? selected : null;
}
export async function pickPicturePaths(): Promise<string[]> {
  const selected = await open({ multiple: true, filters: [{ name: 'Image', extensions: PICTURE_EXTS }] });
  if (Array.isArray(selected)) return selected.filter((p): p is string => typeof p === 'string' && p.length > 0);
  return typeof selected === 'string' && selected ? [selected] : [];
}
