// 全局后台批量识图队列浮动进度条：显示当前序号与场景名、支持停止后续、仅在可见且启用看图时 5 秒自动淡出或保留失败汇总。
import React, { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import { usePictureDetectQueue } from '../hooks/usePictureJobs';
import { useT } from '../utils/i18n';
import { cancelPendingDetectQueue, dismissDetectQueue } from '../utils/picture/jobs';
import { getPictureWords, subscribePracticeConfig } from '../utils/storage';
import { subscribeSyncApplied } from '../utils/syncEngine';
import { Btn } from './ui';

const AUTO_DISMISS_MS = 5000;

export const PictureQueueBar: React.FC<{ hidden?: boolean }> = ({ hidden = false }) => {
  const t = useT();
  const q = usePictureDetectQueue();
  const [pictureWordsOn, setPictureWordsOn] = useState(getPictureWords);
  const [reviewCount, setReviewCount] = useState(() =>
    (typeof document !== 'undefined' ? document.querySelectorAll('[data-review-session]').length : 0),
  );

  useEffect(() => {
    const sync = () => setPictureWordsOn(getPictureWords());
    sync();
    const offCfg = subscribePracticeConfig(sync);
    const offSync = subscribeSyncApplied(sync);
    const onReviewOverlay = (e: Event) => {
      const delta = Number((e as CustomEvent<{ delta?: number }>).detail?.delta ?? 0);
      setReviewCount(c => Math.max(0, c + delta));
    };
    window.addEventListener('linguaclip-review-overlay', onReviewOverlay);
    return () => {
      offCfg();
      offSync();
      window.removeEventListener('linguaclip-review-overlay', onReviewOverlay);
    };
  }, []);

  const isHidden = hidden || !pictureWordsOn || reviewCount > 0;

  useEffect(() => {
    if (isHidden || q.active || !q.finished || q.failed > 0 || q.total === 0) return;
    const timer = window.setTimeout(() => dismissDetectQueue(), AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [isHidden, q.active, q.finished, q.failed, q.total]);

  if (isHidden || q.total === 0 || (!q.active && !q.finished)) return null;

  const doneCount = q.done + q.failed;
  const current = Math.min(doneCount + 1, q.total);
  const pct = q.active
    ? Math.max(8, Math.min(99, Math.round((doneCount / Math.max(1, q.total)) * 100)))
    : 100;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="picture-queue-bar"
      className="fixed bottom-5 right-5 z-40 w-[320px] max-w-[calc(100vw-2.5rem)] rounded-xl bg-page border border-line shadow-card p-3.5 text-ink fade-in space-y-2"
    >
      {q.active ? (
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-xs font-medium text-ink min-w-0">
              <Loader2 size={14} className="animate-spin text-accent shrink-0" />
              <span className="shrink-0 tabular-nums">
                {t('picture.queueRunning', { current, total: q.total })}
              </span>
              {q.currentName && (
                <span className="text-mute truncate" title={q.currentName}>· {q.currentName}</span>
              )}
            </span>
            {q.pendingIds.length > 0 && (
              <Btn size="sm" flat onClick={() => { cancelPendingDetectQueue(); }} className="!h-7 !px-2 shrink-0">
                {t('picture.queueStopRest')}
              </Btn>
            )}
          </div>
          <div className="h-1.5 rounded-full bg-shade overflow-hidden">
            <div className="h-full bg-accent transition-all duration-300" style={{ width: `${pct}%` }} />
          </div>
        </>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 text-xs font-medium min-w-0">
            {q.failed > 0
              ? <AlertCircle size={14} className="text-accent shrink-0" />
              : <CheckCircle2 size={14} className="text-accent shrink-0" />}
            <span className="truncate">
              {q.failed > 0
                ? t('picture.queueDonePartial', { done: q.done, failed: q.failed })
                : t('picture.queueDone', { done: q.done })}
            </span>
          </span>
          <Btn square size="sm" flat onClick={dismissDetectQueue} aria-label={t('common.close')} className="!h-7 !w-7 shrink-0">
            <X size={14} />
          </Btn>
        </div>
      )}
    </div>
  );
};

export default PictureQueueBar;
