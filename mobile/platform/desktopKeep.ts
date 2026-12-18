// 手机构建（网页版 PWA 与安卓）里保留原声切片命令的桩：手机不切片、不释放（docs/keep-audio.md §8），调用即报不支持，不引 Tauri。
import type { KeepCommit, KeepCut, KeepFile, KeepIdent, KeepIdentOnly, KeepProbe, KeepVerify, KeepWhereAll } from '../../utils/keepAudioTypes';
import type { KeptCheck, KeptRef } from '../../utils/keepAudioRefs';
import type { WebDavConfig } from '../../utils/syncConfig';

const unsupported = (): Promise<never> => Promise.reject(new Error('keep:unsupported'));

export const keepAudioProbe = (_path: string): Promise<KeepProbe> => unsupported();
export const keepAudioIdent = (_path: string): Promise<KeepIdentOnly> => unsupported();
export const keepVisualMake = (..._a: unknown[]): Promise<{ file: string; bytes: number; reused: boolean }> => unsupported();
export const keepAudioCut = (_src: string, _track: number, _from: number, _to: number, _ident: KeepIdent): Promise<KeepCut> => unsupported();
export const keepAudioCancel = (): Promise<void> => Promise.resolve();
export const keepAudioVerify = (_file: string, _expectDur: number): Promise<KeepVerify> => unsupported();
export const keepAudioCommit = (_part: string, _sha256: string): Promise<KeepCommit> => unsupported();
export const keepAudioCleanParts = (_olderMs?: number): Promise<number> => Promise.resolve(0);
export const keepAudioList = (): Promise<KeepFile[]> => unsupported();
export const keepAudioRemove = (_names: string[]): Promise<number> => unsupported();
export const backupKeptAudio = (): Promise<string[] | null> => unsupported();
export const backupKeptCheck = (_path: string | null, _entries: KeptRef[]): Promise<KeptCheck[]> => unsupported();
export const backupWriteKept = (_dest: string | null, _kind: 'auto' | 'pre', _manifest: string, _data: string, _images: string[] | undefined, _kept: KeptRef[]): Promise<{ path: string; kept: KeptCheck[] }> => unsupported();
export const backupKeptStage = (_path: string, _entries: KeptRef[]): Promise<KeptCheck[]> => unsupported();
export const backupKeptPromote = (_names: string[]): Promise<number> => unsupported();
export const keepAudioVerifyStaged = (_file: string, _expectDur: number): Promise<KeepVerify> => unsupported();
export const keptAudioPath = (_file: string): Promise<string> => unsupported();
export const keepAudioWhere = (_paths: string[]): Promise<KeepWhereAll> => unsupported();
export const keepAudioAuthorize = (_path: string, _ident: KeepIdent, _digest: string): Promise<string> => unsupported();
export const keepAudioTrash = (_grant: string, _digest: string): Promise<void> => unsupported();
export const keepAudioPresence = (_path: string): Promise<'present' | 'absent' | 'unknown'> => unsupported();
// 原声发到手机：网页版不收不发（syncWebdavSupported() 为 false，同步根本不跑到这里），调用即报不支持。
export const syncKeepUpload = (_config: WebDavConfig, _relPath: string, _name: string): Promise<void> => unsupported();
export const syncKeepDownload = (_config: WebDavConfig, _relPath: string, _name: string, _sha256: string, _minDur: number): Promise<number> => unsupported();
