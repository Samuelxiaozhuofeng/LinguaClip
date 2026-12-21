// 看剧页「分段看」段末自动停小卡（docs/segment-watch.md「段末」）：画面上方正中（顶栏下方），字幕多长都不遮，不用全屏遮罩。
import React from 'react';
import { Btn, Card } from './ui';
import { useT } from '../utils/i18n';
import type { WatchSegment } from '../utils/segmentWatch';

const WatchSegmentEndCard: React.FC<{
  segment: WatchSegment;
  markCount: number;
  onReplayMarks: () => void;
  onReplayAll: () => void;
  onNext: () => void;
  onStopHere: () => void;
}> = ({ segment, markCount, onReplayMarks, onReplayAll, onNext, onStopHere }) => {
  const t = useT();
  const title = t('watch.segEndTitle', { n: segment.index + 1 });

  return (
    <div
      className="fixed inset-x-0 top-[76px] z-20 flex justify-center px-4 pointer-events-none"
    >
      <Card
        role="region"
        aria-label={title}
        data-segment-end-card=""
        data-native-keys=""
        className="pointer-events-auto fade-in w-fit max-w-[min(94vw,640px)] px-5 py-4 border border-line shadow-lift flex flex-col gap-3"
      >
        <div className="min-w-0">
          <h3 className="text-[17px] font-semibold text-ink leading-snug">{title}</h3>
          {markCount > 0 && (
            <p className="mt-0.5 text-xs text-mute">{t('watch.segEndMarks', { n: markCount })}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {markCount > 0 && (
            <Btn size="sm" onClick={onReplayMarks}>
              {t('watch.segEndReplayMarks', { n: markCount })}
            </Btn>
          )}
          <Btn size="sm" onClick={onReplayAll}>{t('watch.segEndReplayAll')}</Btn>
          <Btn size="sm" tone="accent" onClick={onNext}>{t('watch.segEndNext')}</Btn>
          <Btn size="sm" flat onClick={onStopHere}>{t('watch.segEndStop')}</Btn>
        </div>
      </Card>
    </div>
  );
};

export default WatchSegmentEndCard;
