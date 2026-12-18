// 释放原片 / 重新关联的真实依赖（docs/keep-audio.md §6）：预检要读的一切（记录、别的记录、标记、卡片、清单、任务日志、探测、文件位置、
// 证据表、恢复 / 同步 / 上传忙碌状态）、构建流水线、片段播放校验、系统废纸篓、清单 released 读写。测试注入替身，不走这里。
import { getAllVideosFromDB, subscribeVideos } from './fileSystemAccess';
import { getAllCards, subscribeCards } from './review';
import { loadWatchMarks, subscribeWatchMarks } from './watchMarks';
import { loadKeepAudio, mutateKeepAudio, subscribeKeepAudio } from './keepAudioStore';
import { readKeepJobs, setKeepJob } from './keepAudioJobs';
import { appMadeFor, revokeAppMade } from './keepAudioMade';
import { buildKeepAudio, keepExclusive } from './keepAudioBuild';
import { keepBuildDeps } from './keepAudioBuildDeps';
import { decodeUrl, playCheckRow } from './keepAudioPlayCheck';
import { clearReleaseTokens, noteReleaseRefWrite, type ReleaseDeps } from './keepAudioRelease';
import type { PreflightIn } from './keepAudioPreflight';
import type { RelinkDeps } from './keepAudioRelink';
import { isRestorePending, withExclusiveRestoreLock } from './picture/localLocks';
import { getSyncRuntimeStatus, subscribeSyncApplied } from './syncRuntime';
import { getSyncAudioSnapshot } from './syncAudio';
import { backupKeptCheck, keepAudioAuthorize, keepAudioCleanParts, keepAudioCut, keepAudioIdent, keepAudioList, keepAudioPresence, keepAudioProbe, keepAudioTrash, keepAudioWhere, keptAudioPath, videoSrcFromPath } from './desktop';
import { badChecks, type KeptRef } from './keepAudioRefs';
import type { VideoRecord } from '../types';
import type { KeepIdent } from './keepAudioTypes';
import { getKeepVisualMode, visualOf } from './keepVisual';

// 同步合入后旧授权一律作废（重启本来就清空：令牌只在内存）。
subscribeSyncApplied(clearReleaseTokens);
// 引用写入通知推进失效代数：确认途中这一集的标记 / 清单、或任何卡片 / 记录被写过 → 这次确认作废（docs/keep-audio.md §6）。
subscribeWatchMarks(vid => noteReleaseRefWrite(vid));
subscribeKeepAudio(vid => noteReleaseRefWrite(vid));
subscribeCards(() => noteReleaseRefWrite());
subscribeVideos(() => noteReleaseRefWrite());

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
// 清单引用的物理文件（按文件去重）。
const refsOf = (row: { segs: { file: string; sha256: string; bytes: number }[] }): KeptRef[] =>
  [...new Map(row.segs.map(s => [s.file, { name: s.file, sha256: s.sha256, bytes: s.bytes }])).values()];
const keptUrl = async (file: string) => videoSrcFromPath(await keptAudioPath(file));

export async function gatherPreflight(videoId: string): Promise<PreflightIn> {
  const all = (await getAllVideosFromDB()) as VideoRecord[]; // 读不出就抛：不当成「没人共用」
  const rec = all.find(r => r.id === videoId);
  if (!rec) throw new Error(`keep:noRecord ${videoId}`);
  const others = all.filter(r => r.id !== videoId).map(r => ({
    id: r.id, displayName: r.displayName,
    paths: [...new Set([r.videoPath, r.importJob?.source, r.importJob?.converted].filter((p): p is string => !!p && !/^https?:\/\//i.test(p)))],
  }));
  const [marks, cards, keep] = await Promise.all([
    loadWatchMarks(videoId),
    getAllCards().then(cs => cs.filter(c => c.videoId === videoId)),
    loadKeepAudio(videoId),
  ]);
  let jobs: PreflightIn['jobs'];
  try { jobs = { ok: true, job: readKeepJobs()[videoId] }; } catch (e) { jobs = { ok: false, err: msg(e) }; }
  const path = rec.videoPath;
  let probe: PreflightIn['probe'] = null;
  let where: PreflightIn['where'] = null;
  if (path && !rec.importJob) {
    probe = await keepAudioProbe(path).catch(e => ({ error: msg(e) }));
    where = await keepAudioWhere([path, ...others.flatMap(o => o.paths)]).catch(e => { console.error('[keepAudio] where:', e); return null; });
  }
  return {
    rec, others, marks, cards, keep, jobs, probe, where,
    made: path ? appMadeFor(path, videoId) : null,
    restorePending: isRestorePending(),
    syncing: getSyncRuntimeStatus().syncing,
    uploading: getSyncAudioSnapshot().sendingIds.includes(videoId),
    visual: getKeepVisualMode(),
    keptHere: await keepAudioList().then(fs => new Map(fs.map(f => [f.name, f.bytes])), () => null),
  };
}

export async function markKeepReleased(videoId: string, how: 'trash' | 'external', at: number): Promise<void> {
  const out = await mutateKeepAudio(videoId, cur => (cur ? { ...cur, released: { at, how }, updatedAt: Math.max(at, cur.updatedAt + 1) } : null));
  if (!out) throw new Error(`keep:noRow ${videoId}`);
}

export const releaseDeps = (): ReleaseDeps => ({
  gather: gatherPreflight,
  build: (id, opts) => buildKeepAudio(id, keepBuildDeps(), opts),
  playCheck: row => playCheckRow(row, keptUrl),
  // 只看本机 kept-audio/：名字、大小、完整 sha256 都要对（backup_kept_check 不给 zip）。
  // 画面没有 sha256：在、是普通文件、大小和清单记的一样（播放校验不含画面，docs/keep-audio.md §4.1）。
  checkFiles: async row => {
    const bad = badChecks(await backupKeptCheck(null, refsOf(row)));
    const v = visualOf(row);
    if (v) {
      const here = new Map((await keepAudioList()).map(f => [f.name, f.bytes]));
      v.items.forEach(i => { if (here.get(i.file) !== i.bytes) bad.push(i.file); });
    }
    return bad;
  },
  readJob: id => readKeepJobs()[id],
  setJob: setKeepJob,
  authorize: keepAudioAuthorize,
  trash: keepAudioTrash,
  presence: keepAudioPresence,
  markReleased: markKeepReleased,
  forgetMade: path => revokeAppMade(path),
  now: () => Date.now(),
  // 释放锁 = 恢复锁的独占模式：标记 / 清单写入（共享）、同步合入与恢复（独占）都排在确认之外。确认里只读、不写这些库。
  exclusive: fn => withExclusiveRestoreLock(fn),
});

// 重新关联：新文件同一时间窗切到 kept-audio/<随机>.part 再解码比对，和构建同一个队列（同时只有一个 ffmpeg），比完清掉 .part。
export const relinkDeps = (): RelinkDeps => ({
  probe: keepAudioProbe,
  keptDecoded: async file => decodeUrl(await keptUrl(file)),
  cutDecoded: (path, probe, track, from, to) => keepExclusive(async () => {
    try {
      const c = await keepAudioCut(path, track, from, to, probe.ident);
      return await decodeUrl(await keptUrl(c.part));
    } finally {
      await keepAudioCleanParts().catch(() => 0);
    }
  }),
});

/**
 * 关联成功后：清单去掉 released，media 换成新文件的名字 / 大小 / mtime / 首尾哈希（时长、音轨、片段与覆盖行原样留着），
 * 之后「路径上的文件是不是这个原片」按它核对。读不出新文件身份 → 只去掉 released（核对时按不符走片段模式，宁可保守）。
 */
export async function adoptRelinked(videoId: string, path: string): Promise<void> {
  const ident = await keepAudioIdent(path).then(p => p.ident, e => { console.error('[keepAudio] relink probe:', e); return null; });
  await mutateKeepAudio(videoId, cur => {
    if (!cur) return null;
    const same = !cur.released && (!ident || (cur.media.head === ident.head && cur.media.bytes === ident.size));
    if (same) return null;
    const { released: _r, ...rest } = cur;
    const media = ident ? { ...cur.media, name: path.split(/[\\/]/).pop() || cur.media.name, bytes: ident.size, mtimeMs: ident.mtimeMs, head: ident.head } : cur.media;
    return { ...rest, media, updatedAt: Math.max(Date.now(), cur.updatedAt + 1) };
  });
}

/**
 * 多音轨试听（单集对话框选音轨用）：从原片这条音轨切一小段到 kept-audio/<随机>.part（和构建同一个队列），返回可播放地址；
 * 听完 / 关掉对话框调 dropTrackSamples 清掉（同一个队列里清，不会删到正在构建的那一刀）。
 */
export const trackSample = (path: string, ident: KeepIdent, track: number, from: number, to: number) =>
  keepExclusive(async () => videoSrcFromPath(await keptAudioPath((await keepAudioCut(path, track, from, to, ident)).part)));
export const dropTrackSamples = () => keepExclusive(() => keepAudioCleanParts().catch(() => 0));
