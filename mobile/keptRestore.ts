// 安卓恢复里的保留原声（docs/keep-audio.md §7「安卓恢复」）：跟电脑同一条路——选好备份时核对、确认框写「原声不完整」，
// 用户确认后标记里记下 manifest 名单 + 当时认了的缺 / 坏；重启落库前先解到暂存、逐个解码核对、只发布通过的，
// 出现确认时没列出的问题就停手（不解包、不落库，失败页可重试 / 回到恢复前），最后解包其余文件时跳过原声条目。
import { keptIncompleteText, keptRestoreFiles, keptRestoreReport } from '../utils/keepAudioBackup';
import type { KeptRef } from '../utils/keepAudioRefs';
import type { KeptPending } from './backup';

export interface PickedKept { pending: KeptPending; text: string }

/** 选好 zip、确认框打开前（不碰数据）：核对一遍，返回要写进标记的东西和确认框里那句「原声不完整」（完整 = 空串）。 */
export async function checkPickedKept(
  zip: string, manifest: unknown, data: { videos: Record<string, unknown>[]; reviewMeta: unknown[] },
  report = keptRestoreReport,
): Promise<PickedKept> {
  const r = await report(zip, manifest, data);
  const listed = typeof manifest === 'object' && manifest !== null ? (manifest as { keptAudio?: unknown }).keptAudio : undefined;
  const refs = Array.isArray(listed) ? (listed as KeptRef[]) : [];
  return { pending: { refs, accepted: r.bad }, text: r.bad.length ? keptIncompleteText(r.bad, data) : '' };
}

export interface UnpackDeps {
  restoreFiles: typeof keptRestoreFiles;
  unpack: (zip: string, skipKept: boolean) => Promise<number>;
}

/**
 * 落库前：原声先过一遍（暂存 → 解码核对 → 发布），过了才解包其余文件（跳过原声条目，绝不直接覆盖 kept-audio/）。
 * kept 没有 = 升级前留下的标记：只报不拒（accepted = null），但仍不直接解包原声。KeptRestoreError 原样抛给失败页。
 */
export async function unpackZipWithKept(zip: string, kept: KeptPending | undefined, reviewMeta: unknown[], deps: UnpackDeps): Promise<string[]> {
  const bad = await deps.restoreFiles(zip, { keptAudio: kept?.refs }, { reviewMeta }, true, kept ? kept.accepted : null);
  await deps.unpack(zip, true);
  return bad;
}
