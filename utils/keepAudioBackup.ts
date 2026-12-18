// 备份 / 恢复里的保留原声（docs/keep-audio.md §7）：备份时算引用名单；手动备份由原生按完整名单现算哈希打包，报告来自
// 实际打好的 zip；恢复确认时按「清单推导的引用 ∪ manifest 名单」核对；启动入口落库前，先把备份里的片段解到暂存目录、
// 解码核对时长与哈希，全部通过（或只有用户确认过的那几个缺 / 坏）才发布进 kept-audio/，否则什么文件都不动、不落库。
import { backupKeptCheck, backupKeptPromote, backupKeptStage, keepAudioVerify, keepAudioVerifyStaged } from './desktop';
import { affectedVideos, badChecks, keptAudioRefs, keptClosure, type KeptCheck, type KeptRef } from './keepAudioRefs';
import { KEEP_PREFIX } from './keepAudioPure';
import { t } from './i18n';

export interface KeptReport {
  total: number;      // 引用的片段数
  bad: string[];      // 缺失或损坏的片段名
  affected: string[]; // 受影响的集（标题；记录没了用清单里的原片名）
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// videoId → 给人看的集名：记录的标题，没有记录就用清单里的原片文件名，再没有就是 id。
export function episodeNames(ids: readonly string[], videos: readonly Record<string, unknown>[], reviewMeta: readonly unknown[]): string[] {
  const title = new Map<string, string>();
  for (const v of videos) if (isObj(v) && typeof v.id === 'string' && typeof v.displayName === 'string' && v.displayName) title.set(v.id, v.displayName);
  for (const r of reviewMeta) {
    if (!isObj(r) || typeof r.id !== 'string' || !r.id.startsWith(KEEP_PREFIX)) continue;
    const vid = r.id.slice(KEEP_PREFIX.length);
    const name = isObj(r.media) && typeof r.media.name === 'string' ? r.media.name : '';
    if (name && !title.has(vid)) title.set(vid, name);
  }
  return ids.map(id => title.get(id) ?? id);
}

/** 写备份前：引用名单（进 manifest.keptAudio）。名单自相矛盾（同名不同哈希）= 清单数据坏，抛错（备份失败，不写一份说不清的备份）。 */
export function keptRefsForBackup(reviewMeta: readonly unknown[]): KeptRef[] {
  const { refs, problem } = keptAudioRefs(reviewMeta);
  if (problem) throw new Error(problem);
  return refs;
}

/** 手动备份打完之后：原生报的每个条目实际结果 → 报告（没装进 zip 的一律算缺 / 坏，照实说不完整）。 */
export function keptPackReport(refs: readonly KeptRef[], states: readonly KeptCheck[], videos: readonly Record<string, unknown>[], reviewMeta: readonly unknown[]): KeptReport {
  const got = new Map(states.map(c => [c.name, c.state]));
  const bad = refs.filter(r => got.get(r.name) !== 'zip').map(r => r.name);
  return { total: refs.length, bad, affected: episodeNames(affectedVideos(bad, keptAudioRefs(reviewMeta).owners), videos, reviewMeta) };
}

/** 恢复确认时（不碰数据）：清单推导的引用 ∪ manifest 名单，逐个看备份里的条目对不对、不对的本机有没有对的副本。 */
export async function keptRestoreReport(staged: string, manifest: unknown, data: { videos: Record<string, unknown>[]; reviewMeta: unknown[] }): Promise<KeptReport> {
  const { refs, owners, problem } = keptClosure(manifest, data.reviewMeta);
  if (problem) throw new Error(problem);
  if (!refs.length) return { total: 0, bad: [], affected: [] };
  const bad = badChecks(await backupKeptCheck(staged, refs));
  return { total: refs.length, bad, affected: episodeNames(affectedVideos(bad, owners), data.videos, data.reviewMeta) };
}

export class KeptRestoreError extends Error {
  constructor(readonly bad: string[]) { super(`keptAudio: ${bad.length}`); }
}

/**
 * 启动入口、动任何文件之前：清单推导的引用 ∪ manifest 名单逐个落实——
 * 带文件的备份先把条目解到暂存目录（不动 kept-audio/），暂存里的每个都重新解码，实际时长要装下引用它的最长逻辑段、哈希要对；
 * 本机 kept-audio/ 已有同名同哈希的也同样解码核对时长（哈希对 ≠ 放得够长）；其余缺 / 坏。出现用户确认时没列出的（accepted 之外）→ 清空暂存、抛 KeptRestoreError，调用方不落库、不解包；
 * 否则把通过的发布进 kept-audio/。accepted = null：只报不拒（退回「恢复前」那份：那就是恢复前的现状，不能因此卡住）。
 */
export async function keptRestoreFiles(
  path: string, manifest: unknown, data: { reviewMeta: unknown[] }, withFiles: boolean, accepted: readonly string[] | null,
): Promise<string[]> {
  const { refs, need, problem } = keptClosure(manifest, data.reviewMeta);
  if (problem) throw new KeptRestoreError([problem]);
  if (!refs.length) return [];
  const checks = withFiles ? await backupKeptStage(path, refs) : await backupKeptCheck(null, refs);
  const bad = new Set(badChecks(checks));
  const ok: string[] = [];
  for (const c of checks) {
    if (c.state !== 'zip' && c.state !== 'local') continue;
    const ref = refs.find(r => r.name === c.name)!;
    try {
      const verify = c.state === 'zip' ? keepAudioVerifyStaged : keepAudioVerify;
      const v = await verify(c.name, need.get(c.name) ?? 0);
      if (c.state === 'local') { if (v.sha256 !== ref.sha256) bad.add(c.name); continue; } // 本机的不发布（已在原位）
      if (v.sha256 === ref.sha256) ok.push(c.name); else bad.add(c.name);
    } catch (e) {
      console.error('[keepAudio] restore verify:', c.name, e);
      bad.add(c.name);
    }
  }
  const list = [...bad].sort();
  const unexpected = accepted ? list.filter(n => !accepted.includes(n)) : [];
  if (unexpected.length) {
    if (withFiles) await backupKeptPromote([]).catch(e => console.error('[keepAudio] clear staging:', e));
    throw new KeptRestoreError(unexpected);
  }
  if (withFiles) await backupKeptPromote(ok);
  return list;
}

/** 「原声不完整：N 个文件缺失或损坏（受影响：A、B）」——备份结果、恢复确认、恢复失败、恢复完成共用。 */
export function keptIncompleteText(bad: readonly string[], data: { videos: Record<string, unknown>[]; reviewMeta: unknown[] }): string {
  const names = episodeNames(affectedVideos(bad, keptAudioRefs(data.reviewMeta).owners), data.videos, data.reviewMeta);
  return t('keepBackup.incomplete', { n: bad.length, names: names.slice(0, 5).join('、') + (names.length > 5 ? ' …' : '') });
}
