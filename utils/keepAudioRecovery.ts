// 保留原声的中断恢复（docs/keep-audio.md §6）：App 启动时跑一次，按本机任务日志收拾上次被打断的集。
// 只做三件事：清超过 1 小时的 .part；cutting → failed（可重试，已验证段留着）；trashing → 原片还在回 verified（不重试删除）、
// 已不在写 released 并撤销这条路径的所有权证据。读日志失败什么都不动；单集读不出（记录 / 清单 / 探测）这一集不动。真实依赖在 keepAudioRecoveryRun.ts。
import type { KeepJob } from './keepAudioJobs';
import type { KeepLoad } from './keepAudioStore';

export const PART_MAX_AGE_MS = 3600_000;

export interface KeepRecoveryDeps {
  readJobs(): Record<string, KeepJob>;           // 抛错 = 日志读不出
  setJob(videoId: string, job: KeepJob): void;
  cleanOldParts(olderMs: number): Promise<number>;
  videoPath(videoId: string): Promise<string | null>; // 抛错 = 读不出；null = 没记录 / 没路径
  exists(path: string): Promise<boolean>;         // 抛错 = 不知道
  loadKeep(videoId: string): Promise<KeepLoad>;
  markReleased(videoId: string, how: 'trash' | 'external', at: number): Promise<unknown>;
  forgetMade(path: string): void;                 // 撤销这条路径的所有权证据（原片已不在：之后同路径出现的文件一律外部）
  now(): number;
}

export type KeepRecoveryAction = 'retry' | 'verified' | 'released' | 'skip';
export type KeepRecoveryResult =
  | { status: 'unknown'; why: string }
  | { status: 'ok'; parts: number; actions: Record<string, KeepRecoveryAction>; errors: string[] };

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function recoverKeepJobs(deps: KeepRecoveryDeps): Promise<KeepRecoveryResult> {
  let jobs: Record<string, KeepJob>;
  try { jobs = deps.readJobs(); } catch (e) { return { status: 'unknown', why: msg(e) }; }
  const errors: string[] = [];
  let parts = 0;
  try { parts = await deps.cleanOldParts(PART_MAX_AGE_MS); } catch (e) { errors.push(`parts: ${msg(e)}`); }
  const actions: Record<string, KeepRecoveryAction> = {};
  for (const [videoId, job] of Object.entries(jobs)) {
    if (job.phase === 'cutting') {
      try {
        deps.setJob(videoId, { ...job, phase: 'failed', err: 'interrupted', at: deps.now() });
        actions[videoId] = 'retry';
      } catch (e) { errors.push(`${videoId}: ${msg(e)}`); actions[videoId] = 'skip'; }
      continue;
    }
    if (job.phase !== 'trashing') continue; // built / verified / confirmed / done / failed：不碰任何文件
    try {
      const path = await deps.videoPath(videoId);
      if (!path) { actions[videoId] = 'skip'; errors.push(`${videoId}: no path`); continue; }
      if (await deps.exists(path)) {
        deps.setJob(videoId, { ...job, phase: 'verified', err: 'interrupted', at: deps.now() });
        actions[videoId] = 'verified';
        continue;
      }
      const load = await deps.loadKeep(videoId);
      if (load.status !== 'ok') { actions[videoId] = 'skip'; errors.push(`${videoId}: keep ${load.status}`); continue; }
      const at = deps.now();
      await deps.markReleased(videoId, job.how ?? 'trash', at);
      // 与正常完成同样撤销证据（keepAudioRelease.finishReleased）；撤销失败只记下，不挡收尾。
      try { deps.forgetMade(path); } catch (e) { errors.push(`${videoId}: forget ${msg(e)}`); }
      deps.setJob(videoId, { ...job, phase: 'done', err: undefined, at });
      actions[videoId] = 'released';
    } catch (e) {
      actions[videoId] = 'skip';
      errors.push(`${videoId}: ${msg(e)}`);
    }
  }
  return { status: 'ok', parts, actions, errors };
}
