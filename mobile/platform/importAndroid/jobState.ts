// Android 导入任务状态与原生事件单例：活跃/取消/中断集合、订阅通知、记录状态补丁与临时文件清理。
import { invoke } from '@tauri-apps/api/core';
import type { VideoRecord } from '../../../types';
import { getAllVideosFromDB } from '../../../utils/fileSystemAccess';
import { androidCloudArgs, getTranscribeConfig } from '../../../utils/transcribeConfig';
import * as VideoStorage from '../../../utils/videoStorage';
import { callAndroid, isAndroidNative, onAndroidEvent } from '../androidBridge';
import type { AndroidPaths } from './types';

const listeners = new Set<() => void>();
export const activeJobs = new Set<string>();
export const cancelledJobs = new Set<string>();
export const interruptedJobs = new Set<string>();
let nativeListenersInstalled = false;

export const notify = () => listeners.forEach(fn => {
  try { fn(); } catch (e) { console.error('[importAndroid listener]', e); }
});

export const setJob = (id: string, patch: Partial<NonNullable<VideoRecord['importJob']>>) =>
  VideoStorage.updateVideoWith(id, r => {
    if (!r.importJob) return null;
    const next = { ...r.importJob, ...patch };
    if (patch.error === undefined && 'error' in patch) delete next.error;
    return { ...r, importJob: next };
  });

export function ensureNativeEventListeners() {
  if (nativeListenersInstalled || !isAndroidNative()) return;
  nativeListenersInstalled = true;
  onAndroidEvent<{ jobId?: string }>('processingCancelled', payload => {
    const id = payload?.jobId;
    if (!id) return;
    cancelledJobs.add(id);
    invoke('android_cancel_job', { id, permanent: false }).catch(() => {});
    setJob(id, { error: 'cancelled' }).then(notify, console.error);
  });
  onAndroidEvent<{ jobIds?: string[] }>('processingTimeout', payload => {
    const ids = Array.isArray(payload?.jobIds) ? payload.jobIds : [...activeJobs];
    for (const id of ids) {
      interruptedJobs.add(id);
      invoke('android_cancel_job', { id, permanent: false }).catch(() => {});
      setJob(id, { error: 'interrupted' }).then(notify, console.error);
    }
  });
}

export function notifyAndroidImports(): void {
  notify();
}

export function subscribeAndroidImports(fn: () => void): () => void {
  ensureNativeEventListeners();
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function requireCloudConfig() {
  const cfg = getTranscribeConfig();
  const args = androidCloudArgs(cfg);
  if (args) return args;
  if (cfg.mode === 'custom' && !cfg.customUrl.trim()) {
    throw new Error('cloud:missing-url');
  }
  throw new Error('cloud:nokey');
}

export async function getPaths(): Promise<AndroidPaths> {
  return invoke<AndroidPaths>('android_paths');
}

export async function fileExistsNonEmpty(path: string, minBytes = 1): Promise<boolean> {
  try {
    const info = await callAndroid<{ exists: boolean; sizeBytes: number }>('media.fileInfo', { path });
    return !!info.exists && (info.sizeBytes ?? 0) >= minBytes;
  } catch {
    return false;
  }
}

export async function removeSafe(path: string): Promise<void> {
  await callAndroid('media.removeFile', { path }).catch(() => {});
}

export async function cleanupJobTmpFiles(id: string, tmpDir: string, pieceCount: number): Promise<void> {
  const paths = [
    `${tmpDir}/${id}.wav`,
    `${tmpDir}/${id}.wav.tmp`,
    `${tmpDir}/${id}.plan.json`,
    `${tmpDir}/${id}.plan.json.tmp`,
    `${tmpDir}/${id}.collapse.srt.tmp`,
  ];
  for (let i = 0; i < pieceCount; i++) {
    paths.push(
      `${tmpDir}/${id}.piece.${i}.m4a`,
      `${tmpDir}/${id}.piece.${i}.m4a.tmp`,
      `${tmpDir}/${id}.piece.${i}.json`,
      `${tmpDir}/${id}.piece.${i}.json.tmp`,
    );
  }
  await Promise.all(paths.map(removeSafe));
}

export async function cancelAndroidImport(id?: string, permanent = false): Promise<void> {
  const targets = id ? [id] : [...activeJobs];
  for (const jobId of targets) {
    cancelledJobs.add(jobId);
    await callAndroid('processing.cancel', { jobId }).catch(() => {});
    await invoke('android_cancel_job', { id: jobId, permanent }).catch(() => {});
    if (!permanent) {
      await setJob(jobId, { error: 'cancelled' }).catch(() => {});
    }
  }
  notify();
}

export async function markAndroidInterrupted(): Promise<void> {
  ensureNativeEventListeners();
  const records = await getAllVideosFromDB() as VideoRecord[];
  let changed = false;
  for (const r of records) {
    if (!r.importJob || r.importJob.error || activeJobs.has(r.id)) continue;
    await VideoStorage.updateVideoWith(r.id, x =>
      x.importJob && !x.importJob.error && !activeJobs.has(x.id)
        ? { ...x, importJob: { ...x.importJob, error: 'interrupted' } }
        : null,
    );
    changed = true;
  }
  if (changed) notify();
  if (isAndroidNative()) {
    await callAndroid('processing.reconcile', { keepIds: [...activeJobs] }).catch(() => {});
  }
}
