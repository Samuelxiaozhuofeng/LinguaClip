// 保留原声的 Tauri 命令封装（src-tauri/src/keep_audio.rs；拆自 utils/desktop.ts 以保持 ≤500 行，只经 desktop.ts 转导出）。
import { invoke } from '@tauri-apps/api/core';
import type { KeepCommit, KeepCut, KeepFile, KeepIdent, KeepIdentOnly, KeepProbe, KeepVerify, KeepWhereAll } from './keepAudioTypes';
import type { KeptCheck, KeptRef } from './keepAudioRefs';
import type { WebDavConfig } from './syncConfig';

export const keepAudioProbe = (path: string) => invoke<KeepProbe>('keep_audio_probe', { path });
// 只读身份（大小 / mtime / dev / ino / 首尾哈希），不要 ffmpeg：核对「还是不是原片」都走它。
export const keepAudioIdent = (path: string) => invoke<KeepIdentOnly>('keep_audio_ident', { path });
export const keepAudioCut = (src: string, track: number, from: number, to: number, ident: KeepIdent) =>
  invoke<KeepCut>('keep_audio_cut', { src, track, from, to, ident });
export const keepAudioCancel = () => invoke<void>('keep_audio_cancel');
// 保留画面（docs/keep-audio.md §4.1）：截图 / 视频片段写进 kept-audio/<key 前 32 位>.jpg|mp4，同名已有就复用。
export const keepVisualMake = (src: string, ident: KeepIdent, kind: 'shot' | 'low' | 'full', track: number, from: number, to: number, key: string) =>
  invoke<{ file: string; bytes: number; reused: boolean }>('keep_visual_make', { src, ident, kind, track, from, to, key });
// file = kept-audio/ 里的名字（<32 hex>.part 或 .m4a）。
export const keepAudioVerify = (file: string, expectDur: number) => invoke<KeepVerify>('keep_audio_verify', { file, expectDur });
export const keepAudioCommit = (part: string, sha256: string) => invoke<KeepCommit>('keep_audio_commit', { part, sha256 });
// olderMs 给了 = 只删比它旧的 .part（启动时的中断恢复）；不给 = 全删（每集任务开始时）。
export const keepAudioCleanParts = (olderMs?: number) => invoke<number>('keep_audio_clean_parts', { olderMs: olderMs ?? null });
// kept-audio/ 里的普通文件（.m4a 与 .part）；显式清理删 .m4a（docs/keep-audio.md §7，src-tauri/src/keep_audio_files.rs）。
export const keepAudioList = () => invoke<KeepFile[]>('keep_audio_list');
export const keepAudioRemove = (names: string[]) => invoke<number>('keep_audio_remove', { names });
// 自动 / 恢复前 / staged 备份 manifest 引用的原声片段；null = 有一份读不出（src-tauri/src/backup_kept.rs）。
export const backupKeptAudio = () => invoke<string[] | null>('backup_kept_audio');
// 逐个核对片段：path 给 = 先看 backups/ 里那份 zip 的条目，再看本机；不给 = 只看本机（手动备份前的引用闭包）。
export const backupKeptCheck = (path: string | null, entries: KeptRef[]) => invoke<KeptCheck[]>('backup_kept_check', { path, entries });
// 手动备份带原声：原生按完整引用名单现算哈希、打包、在临时 zip 上核对后才发布；kept = 每个条目实际结果（zip = 已装进且字节对）。
export const backupWriteKept = (dest: string | null, kind: 'auto' | 'pre', manifest: string, data: string, images: string[] | undefined, kept: KeptRef[]) =>
  invoke<{ path: string; kept: KeptCheck[] }>('backup_write_kept', { dest, kind, manifest, data, ...(images ? { images } : {}), kept });
// 桌面恢复：先把备份里对的片段解到暂存目录（zip），本机已有对的（local），都没有（missing / bad）；不动 kept-audio/。
export const backupKeptStage = (path: string, entries: KeptRef[]) => invoke<KeptCheck[]>('backup_kept_stage', { path, entries });
// 暂存里解码校验过的片段发布进 kept-audio/，然后清空暂存；names = [] 只清空。
export const backupKeptPromote = (names: string[]) => invoke<number>('backup_kept_promote', { names });
// 校验暂存目录里的片段（同 keepAudioVerify：解码实测时长 ≥ expectDur）。
export const keepAudioVerifyStaged = (file: string, expectDur: number) => invoke<KeepVerify>('keep_audio_verify', { file, expectDur, staged: true });
// 释放原片（docs/keep-audio.md §6，src-tauri/src/keep_audio_trash.rs / keep_audio_grant.rs）：文件真实位置 + 第一条所在盘的可用空间；
// 向原生要一张一次性、短时有效、绑定路径 / 身份 / 计划摘要的授权（进程内存，重启即失效）；用户确认后消费它：
// 同一次调用里逐级复核路径无链接、身份不变，只进系统废纸篓（绝不永久删除），之后确认原路径已不在。
export const keepAudioWhere = (paths: string[]) => invoke<KeepWhereAll>('keep_audio_where', { paths });
export const keepAudioAuthorize = (path: string, ident: KeepIdent, digest: string) => invoke<string>('keep_audio_authorize', { path, ident, digest });
export const keepAudioTrash = (grant: string, digest: string) => invoke<void>('keep_audio_trash', { grant, digest });
// 原片在不在（三态）：present / absent（父目录在、文件明确不在）/ unknown（无权限、卷没挂上、读出错）。只有 absent 才能写「已移走」。
export const keepAudioPresence = (path: string) => invoke<'present' | 'absent' | 'unknown'>('keep_audio_presence', { path });
// 保留原声发到手机（docs/keep-audio.md §8，src-tauri/src/sync_keep_audio.rs）：电脑把 kept-audio/<name> 流式传到 keep/<devId>/<name>；
// 手机流式下载到 kept-audio/<sha32>.part，核对 sha256 + 解码后改名。
export const syncKeepUpload = (config: WebDavConfig, relPath: string, name: string) => invoke<void>('sync_keep_upload', { config, relPath, name });
// minDur：解码出来的实际时长至少这么多秒（= 用到这个文件的最长逻辑段），不够 = keep:decode short，不落地。
export const syncKeepDownload = (config: WebDavConfig, relPath: string, name: string, sha256: string, minDur: number) =>
  invoke<number>('sync_keep_download', { config, relPath, name, sha256, minDur });
