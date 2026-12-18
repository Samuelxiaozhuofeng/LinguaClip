// 释放原片的执行链（docs/keep-audio.md §6，依赖全注入，test-keep-audio-release.mjs 守着；真实依赖在 keepAudioReleaseRun.ts）：
// 预检 → 生成（构建流水线）→ 强制只用片段播放校验 → 用最新引用核对清单完整覆盖 → 向原生要一次性授权并发令牌 → 用户确认 → 立即复核
// （身份、引用、覆盖需求、清单内容、任务 planId、片段哈希）→ 消费原生授权进系统废纸篓 / 外部文件手动移走 → 记结果、撤销所有权证据。
// 令牌只在内存：重启、同步合入、恢复都清空；确认时先取出删掉，重复提交拿不到第二次。原生授权另有自己的有效期与一次性（keep_audio_grant.rs）。
// 确认全程持有释放锁（deps.exclusive：与标记 / 清单写入、同步合入、恢复互斥）；失效代数（清空令牌、引用写入通知都会推进）在取出令牌时记下
// （令牌另带签发时的全局代），排队等锁期间的撤销也算，进锁后、每次异步核对之后、调原生之前都比；引用核对在最后一次片段核对之后再整轮读一遍。
import { preflightOf, type KeepPreflight, type PreflightIn } from './keepAudioPreflight';
import { sha256Hex, srtHash } from './syncClock';
import { coverGaps, needKeyOf, newRequests, requestsOf, rowKeyOf } from './keepAudioCover';
import { sameIdent, type KeepIdent } from './keepAudioTypes';
import type { KeepBuildResult, KeepFailCode, KeepSegFailure } from './keepAudioBuild';
import type { KeepJob } from './keepAudioJobs';
import type { KeepAudioRow } from './keepAudioPure';
import { rowBytes } from './keepVisual';

export interface PlayCheckBad { start: number; text: string; why: string }

export interface ReleaseDeps {
  gather(videoId: string): Promise<PreflightIn>;
  build(videoId: string, opts: { signal?: AbortSignal; track?: number; onProgress?: (done: number, total: number) => void }): Promise<KeepBuildResult>;
  playCheck(row: KeepAudioRow): Promise<PlayCheckBad[]>; // 空 = 每条覆盖行首尾都在片段里解码出声音
  checkFiles(row: KeepAudioRow): Promise<string[]>;     // 清单引用的片段里此刻缺失 / 哈希不对的文件名（空 = 都在且对）
  readJob(videoId: string): KeepJob | undefined;
  setJob(videoId: string, job: KeepJob): void;
  authorize(path: string, ident: KeepIdent, digest: string): Promise<string>; // 原生一次性授权（keep_audio_authorize）
  trash(grant: string, digest: string): Promise<void>;                        // 消费授权、复核后进系统废纸篓（keep_audio_trash）
  presence(path: string): Promise<'present' | 'absent' | 'unknown'>;           // 只有 absent 是「明确不存在」
  markReleased(videoId: string, how: 'trash' | 'external', at: number): Promise<void>;
  forgetMade(path: string): void;                                               // 撤销这条路径的所有权证据
  now(): number;
  /** 释放锁：确认的核对 + 原生移走在它里面跑（真实依赖 = 恢复锁的独占模式；标记 / 清单写入、同步合入、恢复都要它的共享 / 独占）。不给 = 不加锁。 */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>;
}

interface Token {
  videoId: string; planId: string; path: string; ident: KeepIdent; refsKey: string; external: boolean;
  track: number; needKey: string; rowKey: string; reqs: string[]; digest: string; grant: string | null;
  gen: number; // 签发时的全局失效代：之后清空过授权（同步合入 / 恢复）= 这枚令牌作废
}
const tokens = new Map<string, Token>();
let seq = 0;
const newTokenId = () => `t${Date.now().toString(36)}${(++seq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// 失效代数：清空令牌推进全局代；引用写入通知（标记 / 清单按集，卡片 / 记录不分集）推进对应的代。确认从取出令牌起反复比，不同 = 作废。
let gen = 0;
const vidGen = new Map<string, number>();
const genOf = (videoId: string) => `${gen}:${vidGen.get(videoId) ?? 0}`;
/** 重启（模块重载）、同步合入、恢复时调用：所有授权作废，正在确认的也作废。 */
export const clearReleaseTokens = () => { tokens.clear(); gen++; };
/** 引用写入了（给 videoId = 只这一集；不给 = 不知道是哪集，所有集）：正在确认的那一集作废。 */
export const noteReleaseRefWrite = (videoId?: string) => {
  if (videoId) vidGen.set(videoId, (vidGen.get(videoId) ?? 0) + 1); else gen++;
};
export const releaseTokenCount = () => tokens.size;

export const preflightRelease = async (videoId: string, deps: ReleaseDeps, opts: { track?: number } = {}): Promise<KeepPreflight> =>
  preflightOf({ ...(await deps.gather(videoId)), ...(opts.track !== undefined ? { track: opts.track } : {}) });

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Want { planId: string; needKey: string; rowKey: string; track: number; reqs: string[] }
const reqsNow = (g: PreflightIn) =>
  requestsOf(g.rec.id, g.rec.videoPath ?? null, srtHash(g.rec.subtitleText ?? ''), g.marks.marks, g.cards);
/**
 * 此刻的引用是否仍被这份清单完整覆盖（签发与确认都跑一遍）：清单在、内容与构建结果 / 令牌一致、任务 planId 一致、
 * 最新引用没有构建开始时没有的请求（新增 / 改句尾 / 改听辨范围）、最新引用算出的覆盖需求指纹不变、计划里每个必要行都被精确覆盖。
 * 返回第一个不符的原因，null = 全对。
 */
function coverWhy(pf: KeepPreflight, g: PreflightIn, want: Want, job: KeepJob | undefined): string | null {
  if (g.keep.status !== 'ok') return 'keep';
  const row = g.keep.row;
  if (rowKeyOf(row) !== want.rowKey) return 'row';
  if (!job || job.planId !== want.planId) return 'plan';
  if (g.marks.status !== 'ok' || newRequests(reqsNow(g), want.reqs).length) return 'refs';
  if (pf.track !== want.track || !pf.needKey || pf.needKey !== want.needKey || !pf.plan || !pf.ident) return 'need';
  if (coverGaps(pf.plan.lines, row, srtHash(g.rec.subtitleText ?? ''), pf.ident.head, want.track).length) return 'cover';
  return null;
}

/** 清单引用的片段都在且哈希对吗（读不出也算不对）。 */
async function filesWhy(row: KeepAudioRow, deps: ReleaseDeps): Promise<string | null> {
  try { return (await deps.checkFiles(row)).length ? 'files' : null; } catch (e) { return `files: ${msg(e)}`; }
}

export type PrepareResult =
  | { status: 'ready'; token: string; row: KeepAudioRow; pf: KeepPreflight; actualBytes: number; covered: number }
  | { status: 'blocked'; pf: KeepPreflight }
  | { status: 'skipped'; reason: string }
  | { status: 'cancelled' }
  | { status: 'failed'; code: KeepFailCode | 'playCheck' | 'changed'; err?: string; failures?: KeepSegFailure[]; bad?: PlayCheckBad[] };

const patchJob = (deps: ReleaseDeps, videoId: string, patch: Partial<KeepJob>) => {
  const cur = deps.readJob(videoId);
  deps.setJob(videoId, { ...(cur ?? { phase: 'failed', planId: '' }), ...patch, at: deps.now() } as KeepJob);
};
const safePatch = (deps: ReleaseDeps, videoId: string, patch: Partial<KeepJob>) => {
  try { patchJob(deps, videoId, patch); } catch (e) { console.error('[keepAudio] job log:', e); }
};

/** 预检通过的一集：生成 → 片段播放校验 → 记 verified → 重新读一遍引用、发令牌。生成阶段不会进入移走。 */
export async function prepareRelease(
  pf: KeepPreflight, deps: ReleaseDeps,
  opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; onVerifying?: () => void } = {},
): Promise<PrepareResult> {
  if (pf.status !== 'ready' || !pf.path || !pf.ident || pf.track === null) return { status: 'blocked', pf };
  const track = pf.track;
  const built = await deps.build(pf.videoId, { signal: opts.signal, onProgress: opts.onProgress, track });
  if (built.status === 'cancelled') return { status: 'cancelled' };
  if (built.status === 'skipped') return { status: 'skipped', reason: built.reason };
  if (built.status === 'failed') return { status: 'failed', code: built.code, err: built.err, failures: built.failures };
  if (opts.signal?.aborted) return { status: 'cancelled' };
  opts.onVerifying?.();
  let bad: PlayCheckBad[];
  try { bad = await deps.playCheck(built.row); } catch (e) { bad = [{ start: -1, text: '', why: e instanceof Error ? e.message : String(e) }]; }
  if (bad.length) {
    safePatch(deps, pf.videoId, { phase: 'failed', err: `playCheck: ${bad.length}` });
    return { status: 'failed', code: 'playCheck', bad };
  }
  const want: Want = {
    planId: built.planId, track, rowKey: rowKeyOf(built.row), reqs: built.reqs,
    needKey: needKeyOf(built.plan.lines, built.row.srt, built.row.media.head, built.row.media.track),
  };
  const fileWhy = await filesWhy(built.row, deps);
  if (fileWhy) {
    safePatch(deps, pf.videoId, { phase: 'failed', err: `changed: ${fileWhy}` });
    return { status: 'failed', code: 'changed', err: fileWhy };
  }
  // 校验完再读一遍：此刻的身份、引用都要被刚建好的这份清单完整覆盖（构建期间新增标记 / 改句尾或范围 / 清单被删改 → 重新准备）。
  const g = await deps.gather(pf.videoId);
  const now = preflightOf({ ...g, track });
  if (now.status !== 'ready' || !now.ident || !sameIdent(now.ident, pf.ident) || now.path !== pf.path) {
    return { status: 'failed', code: 'changed', err: now.blockers.map(b => b.code).join(',') || 'ident' };
  }
  const why = coverWhy(now, g, want, deps.readJob(pf.videoId));
  if (why) {
    safePatch(deps, pf.videoId, { phase: 'failed', err: `changed: ${why}` });
    return { status: 'failed', code: 'changed', err: why };
  }
  const external = now.owner.kind !== 'app';
  // 原生计划摘要：计划、覆盖需求、清单内容、引用指纹与构建时的请求集合、路径、身份，任何一项不同都是另一份授权。
  const digest = sha256Hex(JSON.stringify([pf.videoId, want.planId, want.needKey, want.rowKey, now.refsKey, sha256Hex(JSON.stringify(want.reqs)), now.path, now.ident]));
  let grant: string | null = null;
  if (!external) {
    try { grant = await deps.authorize(now.path!, now.ident, digest); } catch (e) { return { status: 'failed', code: 'changed', err: `authorize: ${msg(e)}` }; }
  }
  patchJob(deps, pf.videoId, { phase: 'verified', err: undefined });
  const token = newTokenId();
  tokens.set(token, { videoId: pf.videoId, path: now.path!, ident: now.ident, refsKey: now.refsKey, external, digest, grant, gen, ...want });
  const live = built.row.lines.filter(l => !l.lost);
  return { status: 'ready', token, row: built.row, pf: now, actualBytes: rowBytes(built.row), covered: live.length };
}

export type ConfirmResult =
  | { status: 'trashed'; logPending?: true }
  | { status: 'external'; path: string }
  | { status: 'noToken' }
  | { status: 'stale'; why: string }
  | { status: 'trashFailed'; err: string };

/** 这一轮读到的东西还对得上令牌吗（确认时在片段核对前后各跑一遍）。返回不符的原因，null = 对。 */
function staleWhy(tk: Token, g: PreflightIn, job: KeepJob | undefined): string | null {
  const pf = preflightOf({ ...g, track: tk.track });
  // 身份变了优先报 ident（换了文件也会触发预检的 swapped，那是它的结果，不是更准的原因）
  return pf.ident && !sameIdent(pf.ident, tk.ident) ? 'ident'
    : pf.status !== 'ready' ? (pf.blockers.map(b => b.code).join(',') || pf.status)
    : !pf.ident ? 'ident'
      : pf.path !== tk.path ? 'path'
        : pf.refsKey !== tk.refsKey ? 'refs'
          : (pf.owner.kind !== 'app') !== tk.external ? 'owner'
            : job?.phase !== 'verified' ? 'job'
              : coverWhy(pf, g, tk, job);
}

/**
 * 用户确认：令牌一次性；持有释放锁，立即复核身份、引用、覆盖需求、清单内容、任务 planId、片段哈希，片段核对之后再整轮读一遍引用，
 * 最后比失效代数，任一不符就作废；App 管理的消费原生授权进系统废纸篓，外部文件转手动移走。读不出直接抛（调用方各自按失败处理）。
 */
export async function confirmRelease(tokenId: string, deps: ReleaseDeps): Promise<ConfirmResult> {
  const tk = tokens.get(tokenId);
  tokens.delete(tokenId);
  if (!tk) return { status: 'noToken' };
  // 取出令牌的同一刻记失效代数：之后排队等锁期间的清空授权 / 引用写入通知（已清不到这枚令牌）也能让它作废。
  const g0 = genOf(tk.videoId);
  const dead = () => tk.gen !== gen || genOf(tk.videoId) !== g0;
  if (dead()) return { status: 'stale', why: 'gen' };
  const locked = deps.exclusive ? deps.exclusive.bind(deps) : <T>(fn: () => Promise<T>) => fn();
  const r = await locked(async (): Promise<ConfirmResult | { status: 'moved' }> => {
    if (dead()) return { status: 'stale', why: 'gen' };
    const g1 = await deps.gather(tk.videoId);
    if (dead()) return { status: 'stale', why: 'gen' };
    const why = staleWhy(tk, g1, deps.readJob(tk.videoId))
      ?? (g1.keep.status === 'ok' ? await filesWhy(g1.keep.row, deps) : 'keep');
    if (why) return { status: 'stale', why };
    if (dead()) return { status: 'stale', why: 'gen' };
    // 片段核对是最后一次长的异步：它期间引用可能又变了，整轮再读一遍；然后比失效代数（同步合入 / 引用写入通知）。
    const g2 = await deps.gather(tk.videoId);
    const why2 = staleWhy(tk, g2, deps.readJob(tk.videoId));
    if (why2) return { status: 'stale', why: why2 };
    if (dead()) return { status: 'stale', why: 'gen' };
    if (tk.external) {
      patchJob(deps, tk.videoId, { phase: 'confirmed', how: 'external', err: undefined });
      return { status: 'external', path: tk.path };
    }
    patchJob(deps, tk.videoId, { phase: 'confirmed', how: 'trash', err: undefined });
    patchJob(deps, tk.videoId, { phase: 'trashing', how: 'trash' });
    try {
      if (!tk.grant) throw new Error('keep:grant none');
      if (dead()) throw new Error('keep:grant gen');
      await deps.trash(tk.grant, tk.digest);
    } catch (e) {
      const err = msg(e);
      safePatch(deps, tk.videoId, { phase: 'verified', err });
      if (err.includes('keep:ident')) return { status: 'stale', why: 'ident' };
      return err.includes('keep:grant') ? { status: 'stale', why: err } : { status: 'trashFailed', err };
    }
    return { status: 'moved' };
  });
  // 写 released 走清单写入（要释放锁的共享模式）：放在锁外。
  return r.status === 'moved' ? finishReleased(tk.videoId, tk.path, 'trash', deps) : r;
}

async function finishReleased(videoId: string, path: string, how: 'trash' | 'external', deps: ReleaseDeps): Promise<ConfirmResult> {
  // 原片已不在这条路径：这条路径的所有权证据作废（之后同路径再出现的文件一律外部）。
  try { deps.forgetMade(path); } catch (e) { console.error('[keepAudio] forget made:', e); }
  try {
    await deps.markReleased(videoId, how, deps.now());
  } catch (e) {
    // 原片已移走但清单没写上：日志停在 trashing / confirmed，下次启动的中断恢复会补写 released。
    console.error('[keepAudio] mark released:', e);
    return { status: 'trashed', logPending: true };
  }
  safePatch(deps, videoId, { phase: 'done', err: undefined });
  return { status: 'trashed' };
}

/** 废纸篓失败或用户选择自己移走：改走外部流程（只在已校验 / 已确认的集上）。 */
export function switchToManual(videoId: string, deps: ReleaseDeps): boolean {
  const job = deps.readJob(videoId);
  if (!job || !(job.phase === 'verified' || job.phase === 'confirmed')) return false;
  patchJob(deps, videoId, { phase: 'confirmed', how: 'external', err: undefined });
  return true;
}

export type RecheckResult = { status: 'released' } | { status: 'still' } | { status: 'notReady' } | { status: 'failed'; err: string };

/** 「我已移走，重新检查」：原生明确说「不存在」（父目录在、文件不在）才写 released（how external）；说不清（无权限、卷没挂上）不写。 */
export async function recheckExternal(videoId: string, path: string, deps: ReleaseDeps): Promise<RecheckResult> {
  const job = deps.readJob(videoId);
  if (!job || job.phase !== 'confirmed' || job.how !== 'external') return { status: 'notReady' };
  let here: 'present' | 'absent' | 'unknown';
  try { here = await deps.presence(path); } catch (e) { return { status: 'failed', err: msg(e) }; }
  if (here === 'present') return { status: 'still' };
  if (here !== 'absent') return { status: 'failed', err: 'unknown' };
  const r = await finishReleased(videoId, path, 'external', deps);
  return r.status === 'trashed' && !r.logPending ? { status: 'released' } : { status: 'failed', err: 'markReleased' };
}
