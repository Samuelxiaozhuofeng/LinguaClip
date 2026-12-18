// 安卓构建的保留原声命令（docs/keep-audio.md §8）：手机不切片、不释放（那几条仍报不支持），但接收电脑发来的原声：
// 列出 / 删除 kept-audio/ 里的片段、片段路径、流式下载并校验（src-tauri/src/sync_keep_audio.rs，安卓同样注册）；
// 恢复备份时跟电脑同一条路：核对条目、解到暂存、逐个解码（安卓没有 ffmpeg，走 Symphonia：backup_kept_decode）、再安全发布。
import { invoke } from '@tauri-apps/api/core';
import type { KeepCommit, KeepCut, KeepFile, KeepIdent, KeepIdentOnly, KeepProbe, KeepVerify, KeepWhereAll } from '../../utils/keepAudioTypes';
import type { KeptCheck, KeptRef } from '../../utils/keepAudioRefs';
import type { WebDavConfig } from '../../utils/syncConfig';

const unsupported = (): Promise<never> => Promise.reject(new Error('keep:unsupported'));
let ownDir: Promise<string> | null = null;
const own = () => ownDir ??= invoke<{ ownDir: string }>('android_paths').then(p => p.ownDir).catch(e => { ownDir = null; throw e; });

export const keepAudioProbe = (_path: string): Promise<KeepProbe> => unsupported();
export const keepAudioIdent = (_path: string): Promise<KeepIdentOnly> => unsupported();
export const keepVisualMake = (..._a: unknown[]): Promise<{ file: string; bytes: number; reused: boolean }> => unsupported();
export const keepAudioCut = (_src: string, _track: number, _from: number, _to: number, _ident: KeepIdent): Promise<KeepCut> => unsupported();
export const keepAudioCancel = (): Promise<void> => Promise.resolve();
export const keepAudioVerify = (file: string, expectDur: number) => invoke<KeepVerify>('backup_kept_decode', { file, expectDur, staged: false });
export const keepAudioCommit = (_part: string, _sha256: string): Promise<KeepCommit> => unsupported();
export const keepAudioCleanParts = (olderMs?: number) => invoke<number>('keep_audio_clean_parts', { olderMs: olderMs ?? null });
export const keepAudioList = () => invoke<KeepFile[]>('keep_audio_list');
export const keepAudioRemove = (names: string[]) => invoke<number>('keep_audio_remove', { names });
export const backupKeptAudio = (): Promise<string[] | null> => unsupported();
export const backupKeptCheck = (path: string | null, entries: KeptRef[]) => invoke<KeptCheck[]>('backup_kept_check', { path, entries });
export const backupWriteKept = (_dest: string | null, _kind: 'auto' | 'pre', _manifest: string, _data: string, _images: string[] | undefined, _kept: KeptRef[]): Promise<{ path: string; kept: KeptCheck[] }> => unsupported();
export const backupKeptStage = (path: string, entries: KeptRef[]) => invoke<KeptCheck[]>('backup_kept_stage', { path, entries });
export const backupKeptPromote = (names: string[]) => invoke<number>('backup_kept_promote', { names });
export const keepAudioVerifyStaged = (file: string, expectDur: number) => invoke<KeepVerify>('backup_kept_decode', { file, expectDur, staged: true });
export const keptAudioPath = async (file: string): Promise<string> => `${await own()}/kept-audio/${file}`;
export const keepAudioWhere = (_paths: string[]): Promise<KeepWhereAll> => unsupported();
export const keepAudioAuthorize = (_path: string, _ident: KeepIdent, _digest: string): Promise<string> => unsupported();
export const keepAudioTrash = (_grant: string, _digest: string): Promise<void> => unsupported();
export const keepAudioPresence = (_path: string): Promise<'present' | 'absent' | 'unknown'> => unsupported();
export const syncKeepUpload = (_config: WebDavConfig, _relPath: string, _name: string): Promise<void> => unsupported();
export const syncKeepDownload = (config: WebDavConfig, relPath: string, name: string, sha256: string, minDur: number) =>
  invoke<number>('sync_keep_download', { config, relPath, name, sha256, minDur });
