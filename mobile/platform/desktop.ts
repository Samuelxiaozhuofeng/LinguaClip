// Stands in for utils/desktop.ts in the mobile build (vite.mobile.config.ts). Only
// what the phone really uses; anything else imported from utils/desktop.ts fails
// the build ("not exported"), on purpose.
import type {
  AiStreamErrorCode,
  AiStreamEvent,
  AiStreamRequest,
  CacheKind,
  DictMetaItem,
  EpubBook,
  EpubChapter,
  FetchArticleResult,
  ImportedPicture,
  MergePackContents,
  RekeyFilesResult,
  RemoteEntry,
  ShadowTranscribeArgs,
  ShadowTranscript,
  ShadowWord,
  SyncWebdavListSubpath,
  TtsArticleProgress,
  TtsArticleResult,
  TtsArticleWord,
  TtsCacheHit,
  UploadedSyncAudio,
  WebDavTestResult,
  WhisperDaemonStatus,
} from '../../utils/desktop';
import type { WebDavConfig } from '../../utils/syncConfig';
import { createSseParser } from '../../utils/aiStream';
import { deleteCache, deleteCacheKind, getAudio, readCache, writeCache } from '../store';
import { blobId } from '../backup';
import { transcribe } from '../transcribe';

export type {
  AiStreamErrorCode,
  AiStreamEvent,
  AiStreamRequest,
  DictMetaItem,
  EpubBook,
  EpubChapter,
  FetchArticleResult,
  ImportedPicture,
  MergePackContents,
  RekeyFilesResult,
  RemoteEntry,
  ShadowTranscribeArgs,
  ShadowTranscript,
  ShadowWord,
  SyncWebdavListSubpath,
  TtsArticleProgress,
  TtsArticleResult,
  TtsArticleWord,
  TtsCacheHit,
  UploadedSyncAudio,
  WebDavTestResult,
  WhisperDaemonStatus,
};

// A record's videoPath on the phone: the episode's web address, or `blob:<id>` for
// an audio file kept in linguaclip_audio. Blob ones need prepareSrc first.
const urls = new Map<string, string>();

export async function prepareSrc(path: string): Promise<void> {
  const id = blobId(path);
  if (!id || urls.has(id)) return;
  const a = await getAudio(id);
  if (!a) throw new Error('audio:missing');
  if (!urls.has(id)) urls.set(id, URL.createObjectURL(a.blob));
}

export function videoSrcFromPath(path: string): string {
  const id = blobId(path);
  if (!id) return path;
  const url = urls.get(id);
  if (!url) throw new Error(`audio not prepared: ${path}`);
  return url;
}

// The record is gone: its object URL too.
export function releaseSrc(id: string): void {
  const url = urls.get(id);
  if (url) URL.revokeObjectURL(url);
  urls.delete(id);
}

// Same contract as the desktop: null when missing or unreadable.
export async function readCacheText(id: string, kind: CacheKind): Promise<string | null> {
  try {
    return await readCache(id, kind);
  } catch {
    return null;
  }
}

export const writeCacheText = (id: string, kind: CacheKind, text: string): Promise<void> => writeCache(id, kind, text);
export const removeCacheText = (id: string, kind: CacheKind): Promise<void> => deleteCacheKind(id, kind);
export const deleteCacheTexts = (id: string): Promise<void> => deleteCache(id);

// The Japanese splitting dictionary: Cache Storage instead of files on disk.
export { jaDictStatus, installJaDict, removeJaDict, onJaDictProgress, readBinaryFile, type JaDictStatus } from './jaDict';

// Android-only native clip / desktop-zip backup & restore hooks (no-ops on web/PWA).
export const resolveCardClipSrc = async (_clipFile: string): Promise<string | null> => null;
export const exportAndroidBackupZip = async (_includeKeys: boolean): Promise<{ videos: number; cards: number; path: string; omittedPictures?: number; keptMissing?: number } | null> => null;
export const pickAndroidBackup = async (): Promise<{ kind: 'zip'; manifest: unknown; data: unknown; stagedZip: string; appVersion: string } | { kind: 'json'; text: string } | null> => null;
export const unpackAndroidZip = async (_stagedZip: string, _skipKept = false): Promise<number> => 0;
export const cleanupAndroidStagedZip = async (): Promise<void> => {};
export const prepareAndroidRestore = async (): Promise<void> => {};

export const dictFreqBatch = async (_lang: string, _keys: string[]): Promise<Record<string, DictMetaItem[]>> => ({});
export const ankiRequest = async (_url: string, _body: string): Promise<string> => { throw new Error('anki:desktop_only'); };

// Cross-device sync stubs for PWA (zero @tauri-apps/* imports; offline JSON merge only).
const unsupportedSync = () => Promise.reject(new Error('sync:unsupported'));
export const syncWebdavSupported = (): boolean => false;
export const syncWebdavTest = (_config: WebDavConfig): Promise<WebDavTestResult> => unsupportedSync();
export const syncWebdavList = (
  _config: WebDavConfig,
  _subpath: SyncWebdavListSubpath,
): Promise<RemoteEntry[]> => unsupportedSync();
export const syncWebdavGetGz = (_config: WebDavConfig, _relPath: string): Promise<string> => unsupportedSync();
export const syncWebdavPutGz = (_config: WebDavConfig, _relPath: string, _content: string): Promise<string | null> =>
  unsupportedSync();
export const syncWebdavDelete = (_config: WebDavConfig, _relPath: string): Promise<void> => unsupportedSync();
export const syncUploadPicture = (_config: WebDavConfig, _relPath: string, _imageName: string): Promise<string | null> =>
  unsupportedSync();
export const syncWebdavGetBytes = (_config: WebDavConfig, _relPath: string): Promise<string> => unsupportedSync();
export const syncUploadAudio = (
  _config: WebDavConfig,
  _srcPath: string,
  _relPath: string,
  _maxBytes?: number,
): Promise<UploadedSyncAudio> => unsupportedSync();
export const syncDownloadAudio = (
  _config: WebDavConfig,
  _relPath: string,
  _videoId: string,
  _expectedSha256: string,
): Promise<string> => unsupportedSync();
export const syncUploadClipPack = (
  _config: WebDavConfig,
  _relPath: string,
  _files: string[],
  _maxBytes?: number,
  _maxFileBytes?: number,
): Promise<string[]> => unsupportedSync();
export const syncDownloadClipPack = (
  _config: WebDavConfig,
  _relPath: string,
  _wantedFiles: string[],
): Promise<string[]> => unsupportedSync();
export const syncWriteMergePack = (
  _dest: string | null,
  _snapshotJson: string,
  _subs: [string, string][],
  _clipFiles: string[],
  _vocab?: [string, string][],
  _pictureManifest?: [string, string],
  _pictureFiles?: string[],
): Promise<string> => unsupportedSync();
export const syncWriteMergeJson = (_dest: string | null, _content: string): Promise<string> => unsupportedSync();
export const syncReadMergePack = (_path: string): Promise<MergePackContents> => unsupportedSync();
export const syncReadMergePackPicture = (_path: string, _imageName: string): Promise<string | null> => unsupportedSync();
export const syncUnpackMergePack = (_path: string, _wantedFiles: string[]): Promise<string[]> => unsupportedSync();
export const syncRekeyFiles = async (_fromId: string, _toId: string): Promise<RekeyFilesResult> => ({ moved: 0, mediaPaths: [] });
export const syncClipNetworkOk = async (_wifiOnly: boolean): Promise<boolean> => true;
export const pickSyncPackDest = async (_defaultName: string, _ext?: 'zip' | 'json'): Promise<string | null> => null;
export const pickSyncPackFile = async (): Promise<
  | { kind: 'zip'; path: string; cleanup?: () => Promise<void> }
  | { kind: 'json'; text: string }
  | null
> => null;
export const shareSyncPackFile = async (_path: string, _title: string, _mime?: string): Promise<void> => {};

// PWA AI SSE streaming via native fetch + ReadableStream + TextDecoder({ stream: true }).
const activeAiStreams = new Map<string, AbortController>();

const hasAcceptHeader = (headers: Record<string, string>): boolean =>
  Object.keys(headers).some(k => k.toLowerCase() === 'accept');

export async function streamAiChat(
  req: AiStreamRequest,
  onEvent: (event: AiStreamEvent) => void,
): Promise<void> {
  const prev = activeAiStreams.get(req.requestId);
  if (prev) prev.abort();

  const ac = new AbortController();
  activeAiStreams.set(req.requestId, ac);
  const onExternalAbort = () => ac.abort();
  if (req.signal?.aborted) {
    ac.abort();
  } else {
    req.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url);
    } catch {
      onEvent({ type: 'error', code: 'network', message: `invalid url: ${req.url}` });
      return;
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      onEvent({ type: 'error', code: 'network', message: 'invalid url: only http and https' });
      return;
    }
    if (ac.signal.aborted) {
      onEvent({ type: 'error', code: 'aborted', message: 'aborted' });
      return;
    }
    const headers: Record<string, string> = hasAcceptHeader(req.headers)
      ? { ...req.headers }
      : { Accept: 'text/event-stream, application/json', ...req.headers };
    const res = await fetch(req.url, {
      method: 'POST',
      headers,
      body: req.body,
      signal: ac.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const snippet = errText.trim().slice(0, 200) || `HTTP ${res.status}`;
      const code = res.status === 400 || res.status === 405 || res.status === 501 ? 'http_fallback' : 'http';
      onEvent({ type: 'error', code, status: res.status, message: snippet });
      return;
    }
    const parser = createSseParser(onEvent);
    if (!res.body) {
      const text = await res.text();
      if (ac.signal.aborted) {
        onEvent({ type: 'error', code: 'aborted', message: 'aborted' });
        return;
      }
      parser.feed(text);
      parser.finish();
      return;
    }
    const reader = res.body.getReader();
    const cancelReader = () => { void reader.cancel().catch(() => {}); };
    ac.signal.addEventListener('abort', cancelReader, { once: true });
    const decoder = new TextDecoder('utf-8');
    try {
      if (ac.signal.aborted) {
        cancelReader();
        onEvent({ type: 'error', code: 'aborted', message: 'aborted' });
        return;
      }
      while (true) {
        const { done, value } = await reader.read();
        if (ac.signal.aborted) {
          onEvent({ type: 'error', code: 'aborted', message: 'aborted' });
          return;
        }
        if (done) break;
        if (value && value.byteLength > 0) {
          onEvent({ type: 'activity' });
          const text = decoder.decode(value, { stream: true });
          if (text) parser.feed(text);
          if (parser.isDone()) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      }
      const tail = decoder.decode();
      if (tail) parser.feed(tail);
      parser.finish();
    } finally {
      ac.signal.removeEventListener('abort', cancelReader);
      reader.releaseLock();
    }
  } catch (err) {
    if (ac.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      onEvent({ type: 'error', code: 'aborted', message: 'aborted' });
    } else if (err instanceof Error && err.name === 'TimeoutError') {
      onEvent({ type: 'error', code: 'timeout', message: err.message });
    } else {
      onEvent({ type: 'error', code: 'network', message: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    req.signal?.removeEventListener('abort', onExternalAbort);
    if (activeAiStreams.get(req.requestId) === ac) activeAiStreams.delete(req.requestId);
  }
}

export async function abortAiChat(requestId: string): Promise<void> {
  const ac = activeAiStreams.get(requestId);
  if (ac) {
    activeAiStreams.delete(requestId);
    ac.abort();
  }
}

export const synthesizeSpeech = async (_text: string, _voice: string): Promise<ArrayBuffer | null> => null;

export async function ttsArticle(
  _id: string,
  _lines: string[],
  _voice: string,
  _rate = '+0%',
  _onProgress?: (p: TtsArticleProgress) => void,
  _voices?: string[],
): Promise<TtsArticleResult> {
  throw new Error('tts:unsupported');
}

const DESKTOP_ONLY_DAEMON: WhisperDaemonStatus = {
  available: false, running: false, endpoint: null, model: null, serverPath: null, idleTimeoutSecs: 300,
};
export const whisperDaemonStatus = async (_model?: string): Promise<WhisperDaemonStatus> => DESKTOP_ONLY_DAEMON;
export const whisperDaemonStart = async (_model?: string): Promise<WhisperDaemonStatus> => { throw new Error('whisper_daemon:desktop_only'); };
export const whisperDaemonStop = async (): Promise<WhisperDaemonStatus> => DESKTOP_ONLY_DAEMON;

export async function fetchArticleHtml(_url: string): Promise<FetchArticleResult> {
  throw new Error('article:pwa_paste_only');
}

// EPUB import is Desktop / Android native only; PWA returns clean unavailable signals.
export const epubSupported = (): boolean => false;
export async function parseEpub(_path: string, _bookId: string): Promise<EpubBook> {
  throw new Error('epub:unsupported');
}
export const pickEpubFile = async (): Promise<string | null> => null;
export const pickAudioPath = async (): Promise<string | null> => null;
export const resolveBookCoverSrc = async (_bookId: string): Promise<string | null> => null;

// Picture-word image import is desktop-only; phone web receives read-only copies via sync/packs.
const desktopOnlyPicture = () => Promise.reject(new Error('picture:desktop_only'));
export const pictureImportPath = (_src: string): Promise<ImportedPicture> => desktopOnlyPicture();
export const pictureImportBytes = (_b64: string): Promise<ImportedPicture> => desktopOnlyPicture();
export const pictureFile = async (_name: string): Promise<string | null> => null;
export const pictureB64 = (_name: string, _maxSide?: number): Promise<string> => desktopOnlyPicture();
export const picturePackImport = (_packId: string): Promise<ImportedPicture> => desktopOnlyPicture();
export const isPictureFile = (_path: string): boolean => false;
export const pickPicturePath = async (): Promise<string | null> => null;
export const pickPicturePaths = async (): Promise<string[]> => [];

// Custom TTS is desktop-only (docs/tts-providers.md): mobile web stays on Edge/system speech.
export const ttsCustomSupported = (): boolean => false;
export const ttsCacheGet = async (_key: string, _ext?: string): Promise<TtsCacheHit | null> => null;
export const ttsCachePut = async (_key: string, _ext: string, _b64: string): Promise<void> => {};

// PWA blind-ASR shadowing diagnosis: reuses mobile/transcribe.ts (Groq, zero prompt).
export async function shadowTranscribe(args: ShadowTranscribeArgs): Promise<ShadowTranscript> {
  const copy = new Uint8Array(args.wavBytes.byteLength);
  copy.set(args.wavBytes);
  const wavBlob = new Blob([copy], { type: 'audio/wav' });
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (args.signal) {
    if (args.signal.aborted) ac.abort();
    else args.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const resp = await transcribe({ file: wavBlob, name: 'shadow.wav' }, args.lang, ac.signal);
    const words: ShadowWord[] = (resp.words ?? [])
      .map(w => {
        const word = (w.word ?? '').trim();
        const start = Number.isFinite(w.start) ? Math.max(0, w.start) : 0;
        const end = Number.isFinite(w.end) ? Math.max(start, w.end) : start;
        return { word, start, end };
      })
      .filter(w => w.word.length > 0);
    const segText = (resp.segments ?? []).map(s => (s.text ?? '').trim()).filter(Boolean).join(' ').trim();
    return { text: segText || words.map(w => w.word).join(' '), words };
  } finally {
    args.signal?.removeEventListener('abort', onAbort);
  }
}

// 保留原声切片：手机不支持（docs/keep-audio.md §8）。
export * from './desktopKeep';
