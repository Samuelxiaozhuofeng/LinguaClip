// 桌面端离线同步合并包读写、路径选择与文件重键 Tauri 包装（拆分自 utils/desktop.ts 以保持单文件 ≤ 500 行；仅供 desktop.ts 转导出）。
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile } from '@tauri-apps/plugin-fs';

export type MergePackContents = {
  snapshotJson: string;
  subs: [string, string][];
  clipNames: string[];
  vocab?: [string, string][];
  pictureManifests?: [string, string][];
  pictureImageNames?: string[];
};

export type RekeyFilesResult = {
  moved: number;
  mediaPaths: [string, string][];
};

export const syncWriteMergePack = (
  dest: string | null,
  snapshotJson: string,
  subs: [string, string][],
  clipFiles: string[],
  vocab?: [string, string][],
  pictureManifest?: [string, string],
  pictureFiles?: string[],
): Promise<string> =>
  invoke<string>('sync_write_merge_pack', {
    dest,
    snapshotJson,
    subs,
    clipFiles,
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

export const syncRekeyFiles = (fromId: string, toId: string): Promise<RekeyFilesResult> =>
  invoke<RekeyFilesResult>('sync_rekey_files', { fromId, toId });

export const syncClipNetworkOk = async (_wifiOnly: boolean): Promise<boolean> => true;

const SYNC_PACK_OPEN_FILTER = { name: 'LinguaClip Sync', extensions: ['zip', 'json'] };

export async function pickSyncPackDest(
  defaultName: string,
  ext: 'zip' | 'json' = 'zip',
): Promise<string | null> {
  return save({
    defaultPath: defaultName,
    filters: [{ name: 'LinguaClip Sync', extensions: [ext] }],
  });
}

export async function pickSyncPackFile(): Promise<
  | { kind: 'zip'; path: string; cleanup?: () => Promise<void> }
  | { kind: 'json'; text: string }
  | null
> {
  const selected = await open({ multiple: false, filters: [SYNC_PACK_OPEN_FILTER] });
  if (typeof selected !== 'string') return null;
  if (selected.toLowerCase().endsWith('.json')) {
    return { kind: 'json', text: await readTextFile(selected) };
  }
  return { kind: 'zip', path: selected };
}

export const shareSyncPackFile = async (
  _path: string,
  _title: string,
  _mime?: string,
): Promise<void> => {};
