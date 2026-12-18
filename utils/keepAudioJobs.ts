// 保留原声的本机任务日志（docs/keep-audio.md §2.2）：每集一条 phase / planId / 原片身份 / 已验证但还没进清单的片段，供中断恢复与复用；只属本机（backup.ts LOCAL_ONLY）。
import type { KeepIdent } from './keepAudioTypes';
import type { KeepSeg } from './keepAudioPure';

// localStorage：{ [videoId]: KeepJob }，这台电脑上每集保留原声任务走到哪一步（不进备份、不同步）。
export const KEEP_JOBS_KEY = 'linguaclip_keep_jobs';

export type KeepPhase = 'cutting' | 'built' | 'verified' | 'confirmed' | 'trashing' | 'done' | 'failed';
export const KEEP_PHASES: readonly KeepPhase[] = ['cutting', 'built', 'verified', 'confirmed', 'trashing', 'done', 'failed'];

export interface KeepJob {
  phase: KeepPhase;
  planId: string;
  ident?: KeepIdent;
  at: number;
  err?: string;
  done?: KeepSeg[]; // 本次已验证、已改名发布的片段：失败或取消后下次按 cutKey 复用
  how?: 'trash' | 'external'; // 释放方式（第 4 阶段写）：中断恢复写 released 时照抄
}

export class KeepJobsError extends Error {}

export interface KeepJobStore { get(): string | null; set(v: string): void }
const lsStore: KeepJobStore = {
  get: () => localStorage.getItem(KEEP_JOBS_KEY),
  set: v => localStorage.setItem(KEEP_JOBS_KEY, v),
};

const isJob = (v: unknown): v is KeepJob =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
  && KEEP_PHASES.includes((v as KeepJob).phase) && typeof (v as KeepJob).planId === 'string' && Number.isFinite((v as KeepJob).at);

// 读不出（JSON 坏 / 结构坏）→ 抛错，调用方按「未知」停下，不当成没有任务。
export function readKeepJobs(store: KeepJobStore = lsStore): Record<string, KeepJob> {
  const raw = store.get();
  if (raw === null) return {};
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw new KeepJobsError(`${KEEP_JOBS_KEY}: bad json`); }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new KeepJobsError(`${KEEP_JOBS_KEY}: not an object`);
  for (const [k, job] of Object.entries(v)) if (!isJob(job)) throw new KeepJobsError(`${KEEP_JOBS_KEY}.${k}: bad job`);
  return v as Record<string, KeepJob>;
}

export function setKeepJob(videoId: string, job: KeepJob, store: KeepJobStore = lsStore): void {
  const all = readKeepJobs(store);
  all[videoId] = job;
  store.set(JSON.stringify(all));
}

// 各集日志里已验证但还没进清单的片段名（清理时的持有者）。读不出 → 抛错（调用方按未知停下）。
export const keepJobFiles = (store?: KeepJobStore): string[] =>
  [...new Set(Object.values(readKeepJobs(store)).flatMap(j => (j.done ?? []).map(s => s.file)))];
