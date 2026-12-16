// 复习卡「确定没复习过才删」的条件删除（docs/relisten.md「回听里的求助入口」· 加入复习）：同一个读写事务里读最新卡、核、删卡 + 同步墓碑 + forget；核不过什么都不写，把最新卡交回。
import {
  migrateSavedLines, notifyReviewChanged, openReviewDb, REVIEW_META, REVIEW_STORE, txFinished,
  type Removed, type ReviewCard,
} from './review';
import { hasReviewTrace } from './reviewSchedule';
import type { CardSyncMeta } from './syncTypes';
import { forget } from './reviewLegacy';
import { META_SYNC_CARDS, metaOnDeleteCards, notifySyncDirty, touchCardMetaInTx } from './syncMeta';

// Never reviewed, for sure: the one check (hasReviewTrace) on the card plus its sync metadata. A missing field never counts as yes.
export const neverReviewed = (c: Pick<ReviewCard, 'fsrs' | 'mastered' | 'focus' | 'stopped'>, meta?: CardSyncMeta | null): boolean =>
  !hasReviewTrace(c, meta);

export type SafeRemove =
  | { kind: 'removed'; removed: Removed } // gone; hand to restoreCard to undo
  | { kind: 'kept'; card: ReviewCard }    // reviewed (or otherwise touched): nothing written, here it is as it stands
  | { kind: 'gone' };                     // no such card

// Same shape as removeCard (the old-bookmark move is told to skip it, sync gets a tombstone), but the
// check runs on the card the delete itself reads: a review landing first means nothing is deleted, so
// its log, savedAt and unmasteredAt are never dropped and rebuilt.
export const removeIfNeverReviewed = async (id: string): Promise<SafeRemove> => {
  await migrateSavedLines().catch(console.error);
  const t = (await openReviewDb()).transaction([REVIEW_STORE, REVIEW_META], 'readwrite');
  const s = t.objectStore(REVIEW_STORE), m = t.objectStore(REVIEW_META);
  let out = { kind: 'gone' } as SafeRemove;
  const g = m.get('deleted'), mv = m.get('migrated'), mr = m.get(META_SYNC_CARDS), r = s.get(id);
  r.onsuccess = () => {
    const cur = r.result as ReviewCard | undefined;
    if (!cur) return;
    if (!neverReviewed(cur, mr.result?.map?.[id])) { out = { kind: 'kept', card: cur }; return; }
    const removed: Removed = { card: cur, listed: !!g.result?.ids?.includes(id), pending: !mv.result };
    out = { kind: 'removed', removed };
    s.delete(id);
    touchCardMetaInTx(m, (cards, tomb) => {
      if (cards[id]) removed.meta = { ...cards[id] };
      metaOnDeleteCards(cards, tomb, [cur]);
    });
    forget(t, [id], REVIEW_META);
  };
  await txFinished(t);
  if (out.kind === 'removed') { notifyReviewChanged(); notifySyncDirty(); }
  return out;
};
