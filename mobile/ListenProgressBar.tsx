// Whole-episode progress bar for mobile intensive listening (docs/android.md「精听进度条与选段」):
// vermilion played track, section divider ticks, drag-without-seeking with floating target time,
// and snap-to-nearest-sentence-start on release (uses existing engine seek only).
import React, { useMemo, useRef, useState } from 'react';
import type { Subtitle, VideoSection } from '../types';
import { useT } from '../utils/i18n';
import {
  episodeDuration,
  formatTimelineTime,
  sectionTicks,
  snapTimeToLineStart,
} from './listenTimeline';

export interface ListenTimelineProps {
  time: number;
  duration: number;
  lines: Subtitle[];
  sections: VideoSection[];
  disabled?: boolean;
  onSeek: (targetSec: number) => void;
}

export const ListenTimeline: React.FC<ListenTimelineProps> = ({
  time,
  duration,
  lines,
  sections,
  disabled = false,
  onSeek,
}) => {
  const t = useT();
  const trackRef = useRef<HTMLDivElement>(null);
  const dragSecRef = useRef<number | null>(null);
  const [dragSec, setDragSec] = useState<number | null>(null);

  const total = useMemo(() => episodeDuration(duration, lines), [duration, lines]);
  const ticks = useMemo(() => sectionTicks(sections, total), [sections, total]);

  const rawDisplay = dragSec !== null ? dragSec : time;
  const displaySec = total > 0 ? Math.min(total, Math.max(0, rawDisplay)) : Math.max(0, rawDisplay);
  const ratio = total > 0 ? displaySec / total : 0;
  const pct = `${(ratio * 100).toFixed(3)}%`;
  const bubbleLeft = `${(Math.min(0.92, Math.max(0.08, ratio)) * 100).toFixed(2)}%`;

  const secFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || total <= 0) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return dragSecRef.current ?? 0;
    const r = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return r * total;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || total <= 0) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const next = secFromClientX(e.clientX);
    dragSecRef.current = next;
    setDragSec(next);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragSecRef.current === null) return;
    const next = secFromClientX(e.clientX);
    dragSecRef.current = next;
    setDragSec(next);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragSecRef.current === null) return;
    const finalRaw = secFromClientX(e.clientX);
    dragSecRef.current = null;
    setDragSec(null);
    const snapped = snapTimeToLineStart(lines, finalRaw);
    onSeek(snapped.time);
  };

  const onPointerCancel = () => {
    dragSecRef.current = null;
    setDragSec(null);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || total <= 0) return;
    let target: number | null = null;
    // Arrows step whole sentences: a fixed +5 s would snap straight back to the same start on long lines.
    if (e.key === 'ArrowLeft') target = [...lines].reverse().find(l => l.startTime < displaySec - 0.3)?.startTime ?? 0;
    else if (e.key === 'ArrowRight') target = lines.find(l => l.startTime > displaySec + 0.05)?.startTime ?? null;
    else if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = total;
    if (target === null) return;
    e.preventDefault();
    onSeek(snapTimeToLineStart(lines, target).time);
  };

  const timeCls = `shrink-0 text-[11px] tabular-nums leading-none ${total >= 3600 ? 'min-w-[44px]' : 'min-w-[34px]'}`;

  return (
    <div className="px-5 pt-2 pb-0.5 flex items-center gap-2.5 select-none">
      <span
        data-testid="listen-timeline-cur"
        className={`${timeCls} text-left ${dragSec !== null ? 'text-accent font-semibold' : 'text-mute'}`}
      >
        {formatTimelineTime(displaySec)}
      </span>
      <div
        ref={trackRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        data-testid="listen-timeline"
        aria-label={t('listen.timeline')}
        aria-disabled={disabled || undefined}
        aria-valuemin={0}
        aria-valuemax={Math.round(total)}
        aria-valuenow={Math.round(displaySec)}
        aria-valuetext={formatTimelineTime(displaySec)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onKeyDown={onKeyDown}
        className={`relative flex-1 h-8 flex items-center touch-none ${disabled ? 'opacity-50' : 'cursor-pointer'}`}
      >
        {dragSec !== null && (
          <span
            data-testid="listen-timeline-bubble"
            className="pointer-events-none absolute -top-6 -translate-x-1/2 px-2 py-0.5 rounded-full bg-ink text-inverse text-xs font-medium tabular-nums shadow-card whitespace-nowrap"
            style={{ left: bubbleLeft }}
          >
            {formatTimelineTime(displaySec)}
          </span>
        )}
        <div className="absolute inset-x-0 h-1 rounded-full bg-line" />
        <div className="absolute left-0 h-1 rounded-full bg-accent" style={{ width: pct }} />
        {ticks.map(tk => (
          <span
            key={tk.index}
            aria-hidden="true"
            data-testid={`listen-timeline-tick-${tk.index}`}
            className={`pointer-events-none absolute w-[2px] h-2.5 -ml-[1px] rounded-full ${
              tk.ratio <= ratio ? 'bg-paper' : 'bg-mute/50'
            }`}
            style={{ left: `${(tk.ratio * 100).toFixed(3)}%` }}
          />
        ))}
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute w-3.5 h-3.5 -ml-[7px] rounded-full bg-accent ring-[2.5px] ring-paper transition-transform ${
            dragSec !== null ? 'scale-125' : ''
          }`}
          style={{ left: pct }}
        />
      </div>
      <span data-testid="listen-timeline-total" className={`${timeCls} text-right text-mute`}>
        {formatTimelineTime(total)}
      </span>
    </div>
  );
};
