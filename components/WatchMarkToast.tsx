// 看剧标记顶部提示条（docs/relisten.md「标记」）：字幕隐藏或模糊时不泄露原文，支持改成上一句、这句不加与撤销。
import React from 'react';
import type { MarkToastState } from '../hooks/useWatchMarks';
import { useT } from '../utils/i18n';
import { formatTimeCode, type WatchSubs } from '../utils/storage';
import { truncateMarkText } from '../utils/watchMarksPure';

const btnCls = 'press px-2 py-0.5 rounded-full text-xs font-medium bg-inverse/15 text-inverse hover:bg-inverse/25 whitespace-nowrap';

const WatchMarkToast: React.FC<{
  toast: MarkToastState | null;
  subs: WatchSubs;
  belowTopBar?: boolean;
  onSwitchPrev: () => void;
  onDeclineReview: () => void;
  onUndo: () => void;
  onHoverChange: (hovered: boolean) => void;
}> = ({ toast, subs, belowTopBar, onSwitchPrev, onDeclineReview, onUndo, onHoverChange }) => {
  const t = useT();
  if (!toast) return null;

  let label = '';
  if (toast.kind === 'error') {
    label = t(toast.errorKey ?? 'watch.markSaveFailed');
  } else if (toast.kind === 'added') {
    label = subs === 'show'
      ? t('watch.markToast', { text: truncateMarkText(toast.text ?? '') })
      : t('watch.markToastHidden', { time: formatTimeCode(toast.start ?? 0) });
  } else if (toast.kind === 'added_review') {
    label = t('watch.markToastReview');
  } else if (toast.kind === 'added_no_review') {
    label = t('watch.markToastNoReview');
  } else if (toast.kind === 'requeued') {
    label = t('watch.markToastRequeued');
  } else if (toast.kind === 'removed') {
    label = t('watch.markToastRemoved');
  } else if (toast.kind === 'prev_already') {
    label = t('watch.markToastPrevAlready');
  } else if (toast.kind === 'already') {
    label = t('watch.markToastAlready');
  }

  return (
    <div
      key={toast.opId}
      data-mark-toast
      role="status"
      aria-live="polite"
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      className={`absolute left-1/2 -translate-x-1/2 ${belowTopBar ? 'top-[72px]' : 'top-5'} transition-[top] duration-150 z-30 fade-in max-w-[min(92%,560px)]`}
    >
      <div className="inline-flex items-center gap-2 pl-3.5 pr-2 py-1.5 rounded-full bg-ink text-inverse shadow-lift text-sm">
        <span className="truncate">{label}</span>
        {toast.kind === 'added_review' && toast.cardRes && (
          <button type="button" onClick={e => { e.currentTarget.blur(); onDeclineReview(); }} className={btnCls}>
            {t('watch.markSkipReview')}
          </button>
        )}
        {toast.kind === 'added' && toast.canSwitchPrev && (
          <button type="button" onClick={e => { e.currentTarget.blur(); onSwitchPrev(); }} className={btnCls}>
            {t('watch.markSwitchPrev')}
          </button>
        )}
        {toast.undo && (
          <button type="button" onClick={e => { e.currentTarget.blur(); onUndo(); }} className={btnCls}>
            {t('studio.undo')}
          </button>
        )}
      </div>
    </div>
  );
};

export default WatchMarkToast;
