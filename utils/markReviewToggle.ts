// 回听「加入复习 / 复习中 ✓」的判定与读写（docs/relisten.md「回听里的求助入口」）：只调 utils/review.ts 现有函数（依赖注入，便于测）；
// 移出走 reviewSafeDelete 的条件删除（读、核、删在同一事务，核不过什么都不写），撤销期间按住片段文件；
// 迟到结果（换了条 / 卸载了 / 有更新的操作）由 createOpGate 判过期，过期的移出当场放开片段。
import type { AddLineResult, LineRef, Removed, ReviewCard } from './review';
import { isNew } from './reviewSchedule';
import type { SafeRemove } from './reviewSafeDelete';
import type { ExplicitAdd } from './reviewFocus';

export type ReviewBtnState = 'none' | 'in' | 'mastered';
// 'mastered' = 卡在，但在复习里标过「听懂了」（不在复习中）；停止复习的卡算不在复习里（点「加入复习」= 恢复）
export const reviewBtnState = (card: ReviewCard | null): ReviewBtnState => (!card || card.stopped ? 'none' : card.mastered ? 'mastered' : 'in');

// 确定从没复习过 = 新卡、reps 为 0、没有 mastered（「听懂了」不打分，光看新卡不够）。
export type RemoveVerdict =
  | { kind: 'fresh' }
  | { kind: 'reviewed'; reps: number } // 复习过 N 次
  | { kind: 'mastered' }              // 没打过分，但标过听懂了
  | { kind: 'touched' };              // 不是新卡也没打分记录（异常状态）：一样不删
export function removeVerdict(card: Pick<ReviewCard, 'fsrs' | 'mastered'>): RemoveVerdict {
  if (card.fsrs.reps > 0) return { kind: 'reviewed', reps: card.fsrs.reps };
  if (card.mastered) return { kind: 'mastered' };
  if (!isNew(card as ReviewCard)) return { kind: 'touched' };
  return { kind: 'fresh' };
}

export interface MarkReviewDeps {
  getCard: (id: string) => Promise<ReviewCard | null>;
  // 显式加入（reviewFocus.addLineToReview）：加原因、恢复停止、必要时去掉听懂了在同一事务（恢复锁内），交回撤销所需的前状态。
  addLineToReview: (ref: LineRef) => Promise<ExplicitAdd | null>;
  undoAddLine: (res: AddLineResult, reason: 'saved') => Promise<unknown>; // 撤销连停止状态一起还（reviewFocus.undoAddLineToReview）
  removeIfNeverReviewed: (id: string) => Promise<SafeRemove>;
  restoreCard: (r: Removed) => Promise<void>;
  holdClips: (card: Pick<ReviewCard, 'clip'>) => () => void;
  fillClips: () => Promise<void>;
}

export type Held = Removed & { release: () => void };

export type AddOutcome =
  | { kind: 'added'; res: AddLineResult; undoable: boolean } // undoable: 这次真的建了卡 / 加了原因 / 点亮了 saved
  | { kind: 'mastered' }   // 卡在但标过听懂了（且没停止）：不动它
  | { kind: 'refused' };   // generated 素材、恢复挂起、写失败
// 停止的卡（含停止且听懂了）= 恢复复习（docs/relisten.md 不变量 3）；判定在写入事务里做，不另读一次。
export async function addToReview(d: MarkReviewDeps, _id: string, ref: LineRef): Promise<AddOutcome> {
  const out = await d.addLineToReview(ref);
  if (!out) return { kind: 'refused' };
  if (out.kind === 'mastered') return { kind: 'mastered' };
  const res = out.res;
  return { kind: 'added', res, undoable: res.created || res.addedReason || res.prevSaved === false || res.prevStopped !== undefined };
}

export type RemoveOutcome =
  | { kind: 'removed'; held: Held }
  | { kind: 'kept'; verdict: Exclude<RemoveVerdict, { kind: 'fresh' }> }
  | { kind: 'gone' }; // 已经没有这张卡
export async function removeIfFresh(d: MarkReviewDeps, id: string): Promise<RemoveOutcome> {
  const before = await d.getCard(id);
  if (!before) return { kind: 'gone' };
  const v = removeVerdict(before);
  if (v.kind !== 'fresh') return { kind: 'kept', verdict: v };
  // Files held from before the delete, so no clip sweep slips in between; the deleted card's own clip then takes over.
  const pre = d.holdClips(before);
  let r: SafeRemove;
  try { r = await d.removeIfNeverReviewed(id); } catch (e) { pre(); throw e; }
  if (r.kind !== 'removed') {
    pre();
    if (r.kind === 'gone') return { kind: 'gone' };
    const again = removeVerdict(r.card);
    return { kind: 'kept', verdict: again.kind === 'fresh' ? { kind: 'touched' } : again };
  }
  const release = d.holdClips(r.removed.card);
  pre();
  return { kind: 'removed', held: { ...r.removed, release } };
}

// Results that come back after the button moved on (another line, unmounted, a newer action) are stale:
// a removal's files are let go at once (it can no longer be undone from here, and nothing is said);
// anything else is dropped.
export function createOpGate(key: string) {
  let seq = 0, open = true, cur = key;
  return {
    setKey(k: string) { if (k !== cur) { cur = k; seq++; } },
    start(): () => boolean { const my = ++seq, k = cur; return () => open && my === seq && k === cur; },
    open() { open = true; },
    close() { open = false; seq++; },
  };
}
export function settleRemove(out: RemoveOutcome, fresh: boolean): RemoveOutcome | null {
  if (fresh) return out;
  if (out.kind === 'removed') out.held.release();
  return null;
}

// Undo a removal: back whole (restoreCard never overwrites a card written since), files held until a
// clip pass has seen it again.
export async function undoRemove(d: MarkReviewDeps, held: Held): Promise<void> {
  try { await d.restoreCard(held); } catch (e) { held.release(); throw e; }
  void d.fillClips().catch(console.error).finally(held.release);
}
