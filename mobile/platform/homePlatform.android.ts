// Android native home/app helpers (swapped for mobile/platform/homePlatform.ts in vite.android.config.ts).
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { readFile } from '@tauri-apps/plugin-fs';
import { callAndroid, isAndroidNative, type ExtractedAudio, type ProbeTracksResult } from './androidBridge';
import {
  pickAndroidMediaFile,
  pickAndroidSrtFile,
  selectDefaultTrack,
  startAndroidLocalImport,
  type LocalImportArgs,
} from './importAndroid';
import { sweepAndroidOrphans } from './deleteAndroid';

export const HOME_PLATFORM: 'web' | 'android' = 'android';

export const pickAndroidMedia = pickAndroidMediaFile;

export async function probeAndroidMediaUri(uri: string): Promise<ProbeTracksResult | null> {
  const probe = await callAndroid<ProbeTracksResult>('media.probeTracks', { input: uri });
  const tracks = Array.isArray(probe?.tracks) ? probe.tracks : [];
  if (tracks.length === 0) throw new Error('audio:no_track');
  const defIdx = typeof probe.defaultTrackIndex === 'number' && probe.defaultTrackIndex >= 0
    ? probe.defaultTrackIndex
    : selectDefaultTrack(tracks);
  if (defIdx < 0) {
    const firstMime = tracks[0]?.mime || 'unknown';
    throw new Error(`audio:unsupported_codec:${firstMime}`);
  }
  return { ...probe, tracks, defaultTrackIndex: defIdx };
}

export const pickAndroidSrt = pickAndroidSrtFile;

export const startAndroidImport = (opts: LocalImportArgs): Promise<string> =>
  startAndroidLocalImport(opts);

export async function extractAndroidRecordAudio(
  id: string,
  uri: string,
  displayName: string,
  trackIndex: number,
): Promise<string> {
  const paths = await invoke<{ mediaDir: string }>('android_paths');
  const jobId = `repick-${id}`;
  await callAndroid('processing.begin', {
    jobId,
    title: displayName || 'Audio',
    detail: '',
    percent: -1,
  });
  try {
    const res = await callAndroid<ExtractedAudio>('processing.runExtract', {
      jobId,
      input: uri,
      outStemPath: `${paths.mediaDir}/${id}`,
      trackIndex,
    });
    return res.path;
  } finally {
    await callAndroid('processing.end', { jobId }).catch(() => {});
  }
}

export async function repickAndroidRecordAudio(id: string, trackIndex = -1): Promise<string | null> {
  const picked = await pickAndroidMediaFile();
  if (!picked) return null;
  const chosenTrack = trackIndex >= 0 ? trackIndex : picked.probe.defaultTrackIndex;
  return extractAndroidRecordAudio(id, picked.uri, picked.probe.displayName, chosenTrack);
}

export async function clearAndroidJobTmp(id: string): Promise<void> {
  await invoke('android_reset_job', { id, clearTmp: true });
}

export const sweepAndroidMediaOrphans = sweepAndroidOrphans;

export async function pickAndroidImage(): Promise<{ blob: Blob; name: string } | null> {
  const selected = await open({
    multiple: false,
    filters: [{ name: 'Image', extensions: ['jpg', 'jpeg', 'png', 'webp', 'heic', 'bmp'] }],
  });
  if (typeof selected !== 'string') return null;
  let localPath = selected;
  let copiedTmp = false;
  if (selected.startsWith('content://') && isAndroidNative()) {
    const { tmpDir } = await invoke<{ tmpDir: string }>('android_paths');
    const copied = await callAndroid<{ path: string }>('media.copyUriToPath', {
      uri: selected,
      destPath: `${tmpDir}/picked-img-${Date.now()}.tmp`,
    });
    localPath = copied.path;
    copiedTmp = true;
  }
  try {
    const raw = await readFile(localPath);
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    // content:// URIs end in opaque ids (e.g. image%3A1234), not a file name — leave the name blank so it defaults to today's date.
    const label = selected.startsWith('content://') ? '' : selected.split(/[/\\]/).pop()?.replace(/\.[a-z0-9]+$/i, '') ?? '';
    return { blob: new Blob([copy]), name: label };
  } finally {
    if (copiedTmp && isAndroidNative()) {
      await callAndroid('media.removeFile', { path: localPath }).catch(() => {});
    }
  }
}
