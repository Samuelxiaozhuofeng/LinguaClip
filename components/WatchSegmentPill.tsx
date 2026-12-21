// 看剧页「分段看」顶栏右侧胶囊与进度条段界层（docs/segment-watch.md「看的时候」）。
import React from 'react';
import { useT } from '../utils/i18n';
import { formatSegRemaining, isSegmentDone, segmentRemaining, type WatchSegment } from '../utils/segmentWatch';

export const WatchSegmentPill: React.FC<{
  segment: WatchSegment;
  total: number;
  time: number;
}> = ({ segment, total, time }) => {
  const t = useT();
  const left = formatSegRemaining(segmentRemaining(segment, time));
  return (
    <span
      data-segment-pill=""
      className="h-10 px-3.5 rounded-full bg-page border border-line text-ink text-[13px] tabular-nums whitespace-nowrap inline-flex items-center shrink-0"
    >
      {t('watch.segPill', { current: segment.index + 1, total, left })}
    </span>
  );
};

// 进度条上的段底色与段界细线：当前段浅朱红底、已完成段浅灰底、段与段之间画细线。
export const WatchSegmentTrack: React.FC<{
  segments: readonly WatchSegment[];
  currentIndex: number;
  far: number;
  duration: number;
}> = ({ segments, currentIndex, far, duration }) => {
  if (!duration || segments.length === 0) return null;
  return (
    <>
      {segments.map(seg => {
        const next = segments[seg.index + 1];
        const leftPct = Math.max(0, Math.min(100, (seg.start / duration) * 100));
        const rightSec = next ? next.start : duration;
        const widthPct = Math.max(0, Math.min(100 - leftPct, ((rightSec - seg.start) / duration) * 100));
        const active = seg.index === currentIndex;
        const done = !active && isSegmentDone(seg, far);
        return (
          <React.Fragment key={seg.index}>
            {(active || done) && (
              <span
                aria-hidden="true"
                data-segment-band={active ? 'current' : 'done'}
                className={`absolute -inset-y-0.5 pointer-events-none rounded-[2px] ${active ? 'bg-accent-soft' : 'bg-ink/15'}`}
                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
              />
            )}
            {seg.index > 0 && (
              <span
                aria-hidden="true"
                data-segment-divider={seg.index}
                className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-px h-2.5 bg-ink/40 pointer-events-none z-[1]"
                style={{ left: `${leftPct}%` }}
              />
            )}
          </React.Fragment>
        );
      })}
    </>
  );
};
