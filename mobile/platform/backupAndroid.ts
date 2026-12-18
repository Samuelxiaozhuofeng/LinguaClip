// Android native .zip / .json backup & restore helpers (split from mobile/platform/desktop.android.ts).
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { readTextFile } from '@tauri-apps/plugin-fs';
import { getAllVideosFromDB } from '../../utils/fileSystemAccess';
import { t } from '../../utils/i18n';
import { exportMobilePictureBackup } from '../../utils/picture/mobileBackup';
import { readAll } from '../../utils/review';
import { BackupProblem, buildAndroidZipPayload } from '../backup';
import { callAndroid, isAndroidNative } from './androidBridge';

export const MAX_JSON_BACKUP_BYTES = 50 * 1024 * 1024;

async function androidTmpDir(): Promise<string> {
  return (await invoke<{ tmpDir: string }>('android_paths')).tmpDir;
}

async function androidOwnDir(): Promise<string> {
  return (await invoke<{ ownDir: string }>('android_paths')).ownDir;
}

export async function exportAndroidBackupZip(
  includeKeys: boolean,
): Promise<{ videos: number; cards: number; path: string; omittedPictures?: number; keptMissing?: number } | null> {
  const [videos, review, appVersion, ownDir, tmpDir, pic] = await Promise.all([
    getAllVideosFromDB(),
    readAll(),
    getVersion().catch(() => '0.10.0'),
    androidOwnDir(),
    androidTmpDir(),
    exportMobilePictureBackup(),
  ]);
  const local: Record<string, string> = {};
  for (const k of Object.keys(localStorage)) {
    const v = localStorage.getItem(k);
    if (v !== null) local[k] = v;
  }
  const createdAt = Date.now();
  const { manifest, data } = buildAndroidZipPayload({
    videos,
    cards: review.cards,
    meta: review.meta,
    local,
    appVersion,
    ownDir,
    includeKeys,
    createdAt,
    ...(pic.backup.scenes.length > 0 ? { mobilePictures: pic.backup } : {}),
  });
  const date = new Date(createdAt).toLocaleDateString('sv-SE');
  // Unique per-export subfolder so a previous FileProvider URI grant can never read a later export
  // (e.g. first sharing without keys, then exporting with keys on the same day).
  const dest = `${tmpDir}/exports/${crypto.randomUUID()}/${t('backup.fileName', { date })}`;
  const zipPath = await invoke<string>('backup_write', {
    dest,
    kind: 'auto',
    manifest: JSON.stringify(manifest),
    data: JSON.stringify(data),
    files: true,
  });
  await callAndroid('system.shareFile', {
    path: zipPath,
    mime: 'application/zip',
    title: t('m.bkExportZip'),
  });
  return {
    videos: manifest.videos,
    cards: manifest.cards,
    path: zipPath,
    ...(pic.omittedScenes > 0 ? { omittedPictures: pic.omittedScenes } : {}),
    // 不打包原声片段：名单在 manifest.keptAudio 里，结果明确告诉用户原声不完整（docs/keep-audio.md §7）
    ...(manifest.keptAudio?.length ? { keptMissing: manifest.keptAudio.length } : {}),
  };
}

export async function stageAndroidZip(
  localPath: string,
): Promise<{ manifest: unknown; data: unknown; stagedZip: string; appVersion: string }> {
  const stagedZip = await invoke<string>('backup_stage', { path: localPath });
  try {
    const raw = await invoke<{ manifest: string; data: string }>('backup_read', { path: stagedZip });
    const appVersion = await getVersion().catch(() => '0.10.0');
    return {
      manifest: JSON.parse(raw.manifest),
      data: JSON.parse(raw.data),
      stagedZip,
      appVersion,
    };
  } catch (e) {
    await cleanupAndroidStagedZip().catch(() => {});
    throw e;
  }
}

export async function pickAndroidBackup(): Promise<
  | { kind: 'zip'; manifest: unknown; data: unknown; stagedZip: string; appVersion: string }
  | { kind: 'json'; text: string }
  | null
> {
  const selected = await open({
    multiple: false,
    filters: [{ name: 'LinguaClip Backup', extensions: ['zip', 'json'] }],
  });
  if (typeof selected !== 'string') return null;
  const tmpDir = await androidTmpDir();
  const isZip = selected.toLowerCase().endsWith('.zip');
  let localPath = selected;
  if (selected.startsWith('content://') && isAndroidNative()) {
    const ext = isZip ? 'zip' : 'tmp';
    const copied = await callAndroid<{ path: string }>('media.copyUriToPath', {
      uri: selected,
      destPath: `${tmpDir}/picked-backup-${Date.now()}.${ext}`,
    });
    localPath = copied.path;
  }
  try {
    const info = await callAndroid<{ exists: boolean; sizeBytes?: number; isZip?: boolean }>('media.fileInfo', { path: localPath });
    if (!info.exists) return null;
    if (info.isZip) {
      const staged = await stageAndroidZip(localPath);
      return { kind: 'zip', ...staged };
    }
    if ((info.sizeBytes ?? 0) > MAX_JSON_BACKUP_BYTES) {
      throw new BackupProblem('bad', 'tooBig');
    }
    return { kind: 'json', text: await readTextFile(localPath) };
  } finally {
    if (localPath !== selected && isAndroidNative()) {
      await callAndroid('media.removeFile', { path: localPath }).catch(() => {});
    }
  }
}

// skipKept: the kept original sound was already checked and published by mobile/keptRestore.ts — leave those entries alone.
export const unpackAndroidZip = (stagedZip: string, skipKept = false): Promise<number> =>
  invoke<number>('backup_unpack', { path: stagedZip, skipKept });

export const cleanupAndroidStagedZip = async (): Promise<void> => {
  await invoke('backup_remove', { names: ['restore-staged.zip'] }).catch(() => {});
};
