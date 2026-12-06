// Android native local media & podcast import pipeline (M1.2):
// - Media/SRT file picking & multi-track probing via Kotlin MediaBridge
// - Foreground dataSync service protection (MediaProcessingService) with notification progress & cancel
// - Resumable chunked cloud ASR (transcribe_plan / transcribe_piece / transcribe_finalize)
// - Own .srt attachment fast-path (skips cloud ASR & saves quota)
import { invoke } from '@tauri-apps/api/core';
import type { VideoRecord } from '../../types';
import type { PodcastImport } from '../../utils/importJob';
import { parseSRT } from '../../utils/srtParser';
import * as VideoStorage from '../../utils/videoStorage';
import { baseName } from './importAndroid/helpers';
import { activeJobs, ensureNativeEventListeners, notify, requireCloudConfig } from './importAndroid/jobState';
import { runAndroidJob } from './importAndroid/pipeline';
import type { LocalImportArgs } from './importAndroid/types';

export type {
  CutPiece,
  LocalImportArgs,
  PickedMedia,
  PickedSrt,
  TranscribePlan,
} from './importAndroid/types';

export {
  computePendingPieces,
  formatAndroidImportError,
  parseAndroidImportError,
  selectDefaultTrack,
  validateAndPrepareSrt,
} from './importAndroid/helpers';

export {
  cancelAndroidImport,
  markAndroidInterrupted,
  notifyAndroidImports,
  subscribeAndroidImports,
} from './importAndroid/jobState';

export {
  pickAndroidMediaFile,
  pickAndroidSrtFile,
} from './importAndroid/pickers';

// ---- Public import launchers -----------------------------------------------

export async function startAndroidLocalImport(opts: LocalImportArgs): Promise<string> {
  ensureNativeEventListeners();
  const hasOwnSrt = !!opts.srtText && opts.srtText.trim().length > 0;
  if (!hasOwnSrt) requireCloudConfig();

  const id = crypto.randomUUID();
  const now = Date.now();
  const srtCount = hasOwnSrt ? parseSRT(opts.srtText!).length : 0;
  if (hasOwnSrt && srtCount === 0) throw new Error('srt:empty');

  const rec: VideoRecord = {
    id,
    displayName: opts.displayName || baseName(opts.uri),
    videoFileName: opts.displayName || baseName(opts.uri),
    subtitleFileName: hasOwnSrt ? `${id}.srt` : '',
    subtitleText: hasOwnSrt ? opts.srtText! : '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: srtCount,
    completionRate: 0,
    dateAdded: now,
    lastPracticed: now,
    totalPracticeTime: 0,
    importJob: {
      stage: 'extract',
      source: opts.uri,
      lang: opts.lang || 'auto',
      trackIndex: opts.trackIndex,
      ...(hasOwnSrt ? { subs: 'own' as const } : {}),
    },
  };
  await VideoStorage.updateVideoRecord(rec);
  notify();
  void runAndroidJob(id, { isRetry: false });
  return id;
}

export async function startAndroidEpisodeImport(
  ep: PodcastImport,
  downloadFn?: (id: string, url: string) => Promise<string>,
): Promise<string> {
  ensureNativeEventListeners();
  requireCloudConfig();

  const now = Date.now();
  const rec: VideoRecord = {
    id: ep.id,
    displayName: ep.title,
    videoFileName: ep.title,
    subtitleFileName: '',
    subtitleText: '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 0,
    completionRate: 0,
    dateAdded: now,
    lastPracticed: now,
    totalPracticeTime: 0,
    podcast: ep.podcast,
    importJob: {
      stage: 'download',
      source: ep.audio,
      lang: ep.lang || 'auto',
    },
  };
  await VideoStorage.updateVideoRecord(rec);
  notify();
  void runAndroidJob(ep.id, { isRetry: false, downloadFn });
  return ep.id;
}

export async function retryAndroidImport(id: string): Promise<void> {
  ensureNativeEventListeners();
  if (activeJobs.has(id)) return;
  await invoke('android_reset_job', { id, clearTmp: false }).catch(() => {});
  await runAndroidJob(id, { isRetry: true });
}
