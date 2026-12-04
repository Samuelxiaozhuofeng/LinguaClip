// End-of-round summary view for phone Review (docs/android.md「碎片复习与长音频定位」):
// shows completed/unfinished counts, next batch CTA ("Another 10 (N left)"), continue study, and library.
import React from 'react';
import type { VideoRecord } from '../../types';
import { useT } from '../../utils/i18n';
import { btnPlain, btnPrimary } from '../ui';
import type { RoundSummaryCounts } from './cardFilter';
import { batchLimitOf, type NextBatchPlan, type ReviewBatchPref } from './reviewBatch';

export const ReviewDone: React.FC<{
  summary: RoundSummaryCounts;
  batchPref: ReviewBatchPref;
  nextPlan: NextBatchPlan | null;
  continueRec: VideoRecord | null;
  onStartNext: () => void;
  onOpenRecord?: (id: string) => void;
  onOpenLibrary?: () => void;
}> = ({ summary, batchPref, nextPlan, continueRec, onStartNext, onOpenRecord, onOpenLibrary }) => {
  const t = useT();

  const nextBatchLabel = (() => {
    if (!nextPlan || !nextPlan.nextBatch.length) return null;
    const left = nextPlan.totalRemaining;
    const limit = batchLimitOf(batchPref);
    if (nextPlan.switchedToAll) {
      return batchPref !== 'all' && left > limit
        ? t('m.reviewNextOtherBatch', { batch: limit, left })
        : t('m.reviewNextOther', { n: left });
    }
    if (batchPref === 'all') return t('session.doneMore', { n: left });
    return left >= limit
      ? t('m.reviewNextBatch', { batch: limit, left })
      : t('m.reviewNextLast', { n: left });
  })();

  return (
    <div className="pt-10 flex flex-col items-center gap-3 text-center">
      <h2 className="text-2xl font-semibold">{t('session.doneTitle')}</h2>
      <p className="text-sm text-mute leading-relaxed">
        {summary.completed > 0 ? t('session.doneBody', { n: summary.completed }) : t('m.w1DoneZero')}
      </p>
      {summary.unfinished > 0 && (
        <p className="text-sm text-mute">{t('m.w1DoneUnfinished', { n: summary.unfinished })}</p>
      )}
      <div className="pt-3 flex flex-col gap-2.5 w-full max-w-xs">
        {nextBatchLabel && (
          <button type="button" onClick={onStartNext} className={`${btnPrimary} w-full px-4`}>
            {nextBatchLabel}
          </button>
        )}
        {continueRec && onOpenRecord && (
          <button
            type="button"
            onClick={() => onOpenRecord(continueRec.id)}
            className={`${nextBatchLabel ? btnPlain : btnPrimary} w-full px-4 truncate`}
          >
            {t('m.w1ContinueStudy', { name: continueRec.displayName })}
          </button>
        )}
        {onOpenLibrary && (
          <button type="button" onClick={onOpenLibrary} className={`${btnPlain} w-full`}>
            {t('m.cardLib')}
          </button>
        )}
      </div>
    </div>
  );
};
