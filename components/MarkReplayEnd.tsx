// 回听队列结束小白卡（docs/relisten.md「回听模式」）：只列非零统计项，提供回到观看位置与再听还没懂的句子。
import React from 'react';
import { Btn, Card } from './ui';
import type { DictKey } from '../utils/i18n';
import { useT } from '../utils/i18n';
import { nonZeroMarkReplayStats, summarizeMarkReplay, type MarkReplayStatKind } from '../utils/markReplayPure';
import { formatTimeCode } from '../utils/storage';
import type { WatchMark } from '../utils/watchMarksPure';

const STAT_KEYS: Record<MarkReplayStatKind, DictKey> = {
  blind: 'watch.replayStatBlind',
  faded: 'watch.replayStatFaded',
  text: 'watch.replayStatText',
  inReview: 'watch.replayStatReview',
};

const MarkReplayEnd: React.FC<{
  videoId: string;
  queue: WatchMark[];
  inReviewIds: Set<string>;
  savedW: number;
  fromSummary: boolean;
  backKeys?: { bar: DictKey; end: DictKey } | null; // 独立回听：退出与结束都回入口
  onClose: () => void;
  onExit: () => void;
  onReplayRest: (rest: WatchMark[]) => void;
}> = ({ videoId, queue, inReviewIds, savedW, fromSummary, backKeys, onClose, onExit, onReplayRest }) => {
  const t = useT();
  const summary = summarizeMarkReplay(queue, inReviewIds, videoId);
  const stats = nonZeroMarkReplayStats(summary);
  const rest = summary.notUnderstood;
  const primaryLabel = backKeys ? t(backKeys.end) : fromSummary
    ? t('watch.replayEndBackSummary')
    : t('watch.replayEndBackWatch', { time: formatTimeCode(savedW) });

  return (
    <div
      data-mark-replay-end
      className="fixed inset-0 z-30 bg-black/50 flex items-center justify-center p-4 fade-in"
      onClick={onClose}
    >
      <Card
        className="w-full max-w-md p-6 shadow-lift flex flex-col gap-4"
        role="dialog"
        aria-modal="true"
        aria-label={t('watch.replayEndTitle', { n: summary.total })}
        onClick={e => e.stopPropagation()}
      >
        <h3 className="text-xl font-semibold text-ink leading-tight">
          {t('watch.replayEndTitle', { n: summary.total })}
        </h3>
        {stats.length > 0 && (
          <p className="text-sm text-mute leading-relaxed">
            {stats.map(s => t(STAT_KEYS[s.kind], { n: s.count })).join(' · ')}
          </p>
        )}
        <div className="pt-2 flex flex-wrap items-center justify-end gap-2.5">
          {rest.length > 0 && (
            <Btn onClick={() => onReplayRest(rest)}>
              {t('watch.replayEndRest', { n: rest.length })}
            </Btn>
          )}
          <Btn tone="accent" autoFocus onClick={onExit}>
            {primaryLabel}
          </Btn>
        </div>
      </Card>
    </div>
  );
};

export default MarkReplayEnd;
