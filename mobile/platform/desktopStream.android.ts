// 安卓端 Tauri 流式 AI 与 WebDAV 同步命令收口：拆分自 desktop.android.ts 以保持单文件 ≤ 500 行。
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { callAndroid, isAndroidNative } from './androidBridge';
import type {
  AiStreamErrorCode,
  AiStreamEvent,
  AiStreamRequest,
  DictMetaItem,
  EpubBook,
  EpubChapter,
  FetchArticleResult,
  ImportedPicture,
  MergePackContents,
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

// Cross-device serverless sync (docs/sync.md, same signatures as utils/desktop.ts).
export const syncWebdavSupported = (): boolean => isAndroidNative();
export const syncWebdavTest = (config: WebDavConfig): Promise<WebDavTestResult> =>
  invoke<WebDavTestResult>('sync_webdav_test', { config });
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
export const syncWriteMergePack = (
  dest: string | null,
  snapshotJson: string,
  subs: [string, string][],
  clipFiles: string[],
  vocab?: [string, string][],
  pictureManifest?: [string, string],
  pictureFiles?: string[],
): Promise<string> => invoke<string>('sync_write_merge_pack', {
  dest, snapshotJson, subs, clipFiles,
  ...(vocab?.length ? { vocab } : {}),
  ...(pictureManifest ? { pictureManifest } : {}),
  ...(pictureFiles?.length ? { pictureFiles } : {}),
});
export const syncWriteMergeJson = (dest: string | null, content: string): Promise<string> =>
  invoke<string>('sync_write_merge_json', { dest, content });
export const syncReadMergePack = (path: string): Promise<MergePackContents> =>
  invoke<MergePackContents>('sync_read_merge_pack', { path });
export const syncReadMergePackPicture = (path: string, imageName: string): Promise<string | null> =>
  invoke<string | null>('sync_read_merge_pack_picture', { path, imageName });
export const syncUnpackMergePack = (path: string, wantedFiles: string[]): Promise<string[]> =>
  invoke<string[]>('sync_unpack_merge_pack', { path, wantedFiles });
export const syncRekeyFiles = (fromId: string, toId: string): Promise<{ moved: number; mediaPaths: [string, string][] }> =>
  invoke<{ moved: number; mediaPaths: [string, string][] }>('sync_rekey_files', { fromId, toId });

export async function syncClipNetworkOk(wifiOnly: boolean): Promise<boolean> {
  if (!wifiOnly || !isAndroidNative()) return true;
  const res = await callAndroid<{ wifi?: boolean; metered?: boolean }>('system.networkState').catch(() => null);
  return !!res?.wifi;
}

export const pickSyncPackDest = async (_defaultName: string, _ext?: 'zip' | 'json'): Promise<string | null> => null;

export async function ttsArticle(
  id: string,
  lines: string[],
  voice: string,
  rate = '+0%',
  onProgress?: (p: TtsArticleProgress) => void,
  voices?: string[],
): Promise<TtsArticleResult> {
  const core = await import('@tauri-apps/api/core');
  const dispatch = (p: TtsArticleProgress) => onProgress?.(p);
  const channel = typeof core.Channel === 'function'
    ? new core.Channel<TtsArticleProgress>(dispatch)
    : ({ onmessage: dispatch } as unknown);
  return invoke<TtsArticleResult>('tts_article', {
    id, lines, voice, voices: voices?.length ? voices : null, rate, onProgress: channel,
  });
}

export async function fetchArticleHtml(url: string): Promise<FetchArticleResult> {
  const res = await invoke<FetchArticleResult | string>('fetch_article_html', { url });
  return typeof res === 'string'
    ? { finalUrl: url, html: res }
    : { finalUrl: res?.finalUrl || url, html: res?.html ?? '' };
}

export const dictFreqBatch = (lang: string, keys: string[]): Promise<Record<string, DictMetaItem[]>> =>
  invoke<Record<string, DictMetaItem[]>>('dict_freq_batch', { lang, keys }).catch(() => ({}));

let shadowJobSeq = 0;
const nextShadowJobId = () => `shadow-${Date.now()}-${++shadowJobSeq}`;
const makeAbortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });

export const shadowCancel = (jobId: string): Promise<void> =>
  invoke<void>('shadow_cancel', { jobId });

export async function shadowTranscribe(args: ShadowTranscribeArgs): Promise<ShadowTranscript> {
  const { signal } = args;
  if (signal?.aborted) throw makeAbortError();
  const jobId = args.jobId || nextShadowJobId();
  const raw = invoke<ShadowTranscript>('shadow_transcribe', {
    wavBytes: Array.from(args.wavBytes),
    lang: args.lang,
    engine: args.engine,
    apiKey: args.apiKey ?? null,
    apiUrl: args.apiUrl ?? null,
    model: args.model ?? null,
    gpu: args.gpu ?? false,
    gpuName: args.gpuName ?? null,
    jobId,
  });
  if (!signal) return raw;

  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      void shadowCancel(jobId).catch(() => {});
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // Suppress unhandled rejection if Rust returns Err("cancelled") after abort promise already rejected.
  raw.catch(() => {});
  try {
    return await Promise.race([raw, aborted]);
  } catch (err) {
    if (signal.aborted) throw makeAbortError();
    throw err;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export const epubSupported = (): boolean => isAndroidNative();
export const parseEpub = (path: string, bookId: string): Promise<EpubBook> =>
  invoke<EpubBook>('parse_epub', { path, bookId });
export async function resolveBookCoverSrc(bookId: string): Promise<string | null> {
  if (!bookId || /[/\\]|\.\./.test(bookId) || !isAndroidNative()) return null;
  const { ownDir } = await invoke<{ ownDir: string }>('android_paths');
  for (const ext of ['png', 'jpg', 'jpeg', 'webp'] as const) {
    const path = `${ownDir}/covers/${bookId}.${ext}`;
    const info = await callAndroid<{ exists: boolean }>('media.fileInfo', { path }).catch(() => null);
    if (info?.exists) return convertFileSrc(path);
  }
  return null;
}

const ANDROID_NO_DAEMON: WhisperDaemonStatus = {
  available: false, running: false, endpoint: null, model: null, serverPath: null, idleTimeoutSecs: 300,
};
export const whisperDaemonStatus = async (_model?: string): Promise<WhisperDaemonStatus> => ANDROID_NO_DAEMON;
export const whisperDaemonStart = async (_model?: string): Promise<WhisperDaemonStatus> => { throw new Error('whisper_daemon:desktop_only'); };
export const whisperDaemonStop = async (): Promise<WhisperDaemonStatus> => ANDROID_NO_DAEMON;

// Picture-word image import is desktop-only; Android receives read-only copies via sync/packs.
const desktopOnlyPicture = () => Promise.reject(new Error('picture:desktop_only'));
export const pictureImportPath = (_src: string): Promise<ImportedPicture> => desktopOnlyPicture();
export const pictureImportBytes = (_b64: string): Promise<ImportedPicture> => desktopOnlyPicture();
export const pictureFile = async (_name: string): Promise<string | null> => null;
export const pictureB64 = (_name: string, _maxSide?: number): Promise<string> => desktopOnlyPicture();
export const picturePackImport = (_packId: string): Promise<ImportedPicture> => desktopOnlyPicture();
export const pickPicturePaths = async (): Promise<string[]> => [];

// Custom TTS is desktop-only (docs/tts-providers.md): Android keeps its own Edge/dict pipeline.
export const ttsCustomSupported = (): boolean => false;
export const ttsCacheGet = async (_key: string, _ext?: string): Promise<TtsCacheHit | null> => null;
export const ttsCachePut = async (_key: string, _ext: string, _b64: string): Promise<void> => {};
