// Android 原生文件选择器：音视频选文件与多音轨探测、外挂 .srt 字幕读取与校验。
import { open } from '@tauri-apps/plugin-dialog';
import { readTextFile } from '@tauri-apps/plugin-fs';
import { getTranscribeConfig } from '../../../utils/transcribeConfig';
import { callAndroid, isAndroidNative, type ProbeTracksResult } from '../androidBridge';
import { baseName, selectDefaultTrack, validateAndPrepareSrt } from './helpers';
import { getPaths, removeSafe } from './jobState';
import type { PickedMedia, PickedSrt } from './types';

const MAX_SRT_BYTES = 10 * 1024 * 1024;

export async function pickAndroidMediaFile(): Promise<PickedMedia | null> {
  const selected = await open({
    multiple: false,
    filters: [{
      name: 'Audio / Video',
      extensions: ['mp4', 'mkv', 'mov', 'webm', 'm4v', 'avi', 'mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus'],
    }],
  });
  if (typeof selected !== 'string' || !selected) return null;
  const probe = await callAndroid<ProbeTracksResult>('media.probeTracks', { input: selected });
  const tracks = Array.isArray(probe?.tracks) ? probe.tracks : [];
  if (tracks.length === 0) throw new Error('audio:no_track');
  const defIdx = typeof probe.defaultTrackIndex === 'number' && probe.defaultTrackIndex >= 0
    ? probe.defaultTrackIndex
    : selectDefaultTrack(tracks);
  if (defIdx < 0) {
    throw new Error(`audio:unsupported_codec:${tracks[0]?.mime || 'unknown'}`);
  }
  return { uri: selected, probe: { ...probe, tracks, defaultTrackIndex: defIdx } };
}

export async function pickAndroidSrtFile(): Promise<PickedSrt | null> {
  const selected = await open({
    multiple: false,
    filters: [{ name: 'Subtitles', extensions: ['srt'] }],
  });
  if (typeof selected !== 'string' || !selected) return null;
  let localPath = selected;
  let tempCopy: string | null = null;
  if (selected.startsWith('content://') && isAndroidNative()) {
    const { tmpDir } = await getPaths();
    const copied = await callAndroid<{ path: string }>('media.copyUriToPath', {
      uri: selected,
      destPath: `${tmpDir}/picked-srt-${Date.now()}.srt`,
    });
    localPath = copied.path;
    tempCopy = copied.path;
  }
  try {
    if (isAndroidNative()) {
      const info = await callAndroid<{ exists: boolean; sizeBytes: number }>('media.fileInfo', { path: localPath });
      if (!info.exists || (info.sizeBytes ?? 0) > MAX_SRT_BYTES) throw new Error('srt:empty');
    }
    const raw = await readTextFile(localPath);
    const { text, count } = validateAndPrepareSrt(raw, getTranscribeConfig().splitLong);
    return { name: baseName(selected), text, count };
  } finally {
    if (tempCopy) await removeSafe(tempCopy);
  }
}
