// 阅读器原生可拖拽、可缩放、自动记忆位置与大小的悬浮画中画小窗。
import React, { useEffect, useRef, useState } from 'react';
import { GripHorizontal, Pause, Play, RotateCcw, X } from 'lucide-react';
import type { Subtitle } from '../types';
import { Btn } from '../components/ui';
import { useT } from '../utils/i18n';
import { getWatchPrefs, type ReaderPip as PipRect, saveWatchPrefs } from '../utils/storage';
import type { ReaderClip } from './useReaderClip';

export type PipCorner = 'nw' | 'ne' | 'sw' | 'se';

export const PIP_MIN_W = 260;
export const PIP_MAX_W = 720;
export const PIP_DEFAULT_W = 380;
export const PIP_BAR_H = 44;
export const PIP_TOP_SAFE = 80;
export const PIP_MARGIN = 16;

export const pipHeightOf = (w: number): number => Math.round((w * 9) / 16) + PIP_BAR_H;

export function clampPipRect(rect: PipRect, vw: number, vh: number): PipRect {
  const maxByW = Math.max(180, Math.min(PIP_MAX_W, vw - PIP_MARGIN * 2));
  const availVideoH = Math.max(96, vh - PIP_TOP_SAFE - PIP_MARGIN - PIP_BAR_H);
  const maxByH = Math.max(180, Math.floor((availVideoH * 16) / 9));
  const maxW = Math.min(maxByW, maxByH);
  const minW = Math.min(PIP_MIN_W, maxW);
  const w = Math.round(Math.min(maxW, Math.max(minW, rect.w)));
  const h = pipHeightOf(w);
  const maxX = Math.max(PIP_MARGIN, vw - w - PIP_MARGIN);
  const maxY = Math.max(PIP_TOP_SAFE, vh - h - PIP_MARGIN);
  return {
    x: Math.round(Math.min(maxX, Math.max(PIP_MARGIN, rect.x))),
    y: Math.round(Math.min(maxY, Math.max(PIP_TOP_SAFE, rect.y))),
    w,
  };
}

export function defaultPipRect(vw: number, vh: number): PipRect {
  const h = pipHeightOf(PIP_DEFAULT_W);
  return clampPipRect({ x: vw - PIP_DEFAULT_W - 24, y: vh - h - 24, w: PIP_DEFAULT_W }, vw, vh);
}

export function resizePipRect(
  start: PipRect,
  corner: PipCorner,
  dx: number,
  dy: number,
  vw: number,
  vh: number,
): PipRect {
  const anchorLeft = corner === 'ne' || corner === 'se';
  const anchorTop = corner === 'sw' || corner === 'se';
  const dirX = anchorLeft ? 1 : -1;
  const dirY = anchorTop ? 1 : -1;
  const rawDeltaW = Math.abs(dx) >= Math.abs((dy * 16) / 9) ? dx * dirX : (dy * dirY * 16) / 9;

  const startH = pipHeightOf(start.w);
  const right = start.x + start.w;
  const bottom = start.y + startH;

  const availW = anchorLeft ? vw - PIP_MARGIN - start.x : right - PIP_MARGIN;
  const availVideoH = anchorTop
    ? vh - PIP_MARGIN - start.y - PIP_BAR_H
    : bottom - PIP_TOP_SAFE - PIP_BAR_H;
  const maxByAnchorH = Math.floor((Math.max(96, availVideoH) * 16) / 9);
  const maxW = Math.max(180, Math.min(PIP_MAX_W, availW, maxByAnchorH));
  const minW = Math.min(PIP_MIN_W, maxW);
  const nextW = Math.round(Math.min(maxW, Math.max(minW, start.w + rawDeltaW)));
  const nextH = pipHeightOf(nextW);

  const nextX = anchorLeft ? start.x : right - nextW;
  const nextY = anchorTop ? start.y : bottom - nextH;
  return clampPipRect({ x: nextX, y: nextY, w: nextW }, vw, vh);
}

const viewportSize = () => ({
  vw: typeof window !== 'undefined' ? window.innerWidth : 1280,
  vh: typeof window !== 'undefined' ? window.innerHeight : 800,
});

type DragMode =
  | { kind: 'move'; pointerId: number; startX: number; startY: number; startRect: PipRect; moved: boolean; onVideo: boolean }
  | { kind: 'resize'; pointerId: number; corner: PipCorner; startX: number; startY: number; startRect: PipRect };

const ReaderPip: React.FC<{
  visible: boolean;
  clip: ReaderClip | null;
  paused: boolean;
  done: boolean;
  status: string;
  video: (className?: string) => React.ReactNode;
  onClosePlayer: () => void;
  onTogglePause: () => void;
  onPlayOn: (line: Subtitle) => void;
}> = ({ visible, clip, paused, done, status, video, onClosePlayer, onTogglePause, onPlayOn }) => {
  const t = useT();
  const [savedRect, setSavedRect] = useState<PipRect>(() => {
    const saved = getWatchPrefs().readerPip;
    if (saved) return saved;
    const { vw, vh } = viewportSize();
    return defaultPipRect(vw, vh);
  });
  const [vp, setVp] = useState(viewportSize);
  const [activeDrag, setActiveDrag] = useState<DragMode['kind'] | null>(null);
  const dragRef = useRef<DragMode | null>(null);
  const liveRectRef = useRef<PipRect>(clampPipRect(savedRect, vp.vw, vp.vh));

  const displayRect = clampPipRect(savedRect, vp.vw, vp.vh);
  liveRectRef.current = displayRect;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setVp(viewportSize());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const startMove = (e: React.PointerEvent<HTMLElement>, onVideo: boolean) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, [data-pip-resize]')) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const startRect = liveRectRef.current;
    dragRef.current = { kind: 'move', pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startRect, moved: false, onVideo };
    setActiveDrag('move');
  };

  const startResize = (corner: PipCorner) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const startRect = liveRectRef.current;
    dragRef.current = { kind: 'resize', pointerId: e.pointerId, corner, startX: e.clientX, startY: e.clientY, startRect };
    setActiveDrag('resize');
  };

  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    const { vw, vh } = viewportSize();
    if (d.kind === 'move') {
      if (!d.moved && Math.hypot(dx, dy) >= 4) d.moved = true;
      if (!d.moved) return;
      const next = clampPipRect({ x: d.startRect.x + dx, y: d.startRect.y + dy, w: d.startRect.w }, vw, vh);
      liveRectRef.current = next;
      setSavedRect(next);
    } else {
      const next = resizePipRect(d.startRect, d.corner, dx, dy, vw, vh);
      liveRectRef.current = next;
      setSavedRect(next);
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLElement>, cancelled: boolean) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setActiveDrag(null);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const cur = liveRectRef.current;
    const changed = cur.x !== d.startRect.x || cur.y !== d.startRect.y || cur.w !== d.startRect.w;
    if (d.kind === 'move') {
      if (!cancelled && d.moved && changed) {
        saveWatchPrefs({ readerPip: cur });
      } else if (!cancelled && !d.moved && d.onVideo) {
        onTogglePause();
      }
    } else if (!cancelled && changed) {
      saveWatchPrefs({ readerPip: cur });
    }
  };

  const corners: { corner: PipCorner; cls: string }[] = [
    { corner: 'nw', cls: 'top-0 left-0 cursor-nwse-resize' },
    { corner: 'ne', cls: 'top-0 right-0 cursor-nesw-resize' },
    { corner: 'sw', cls: 'bottom-0 left-0 cursor-nesw-resize' },
    { corner: 'se', cls: 'bottom-0 right-0 cursor-nwse-resize' },
  ];

  return (
    <div
      data-reader-pip
      style={visible ? { left: displayRect.x, top: displayRect.y, width: displayRect.w } : undefined}
      className={
        visible
          ? `fixed z-30 rounded-2xl border border-line bg-page/95 backdrop-blur-md shadow-2xl overflow-hidden select-none ${activeDrag === 'move' ? 'cursor-grabbing' : ''}`
          : 'hidden'
      }
    >
      <div
        className="group/pip relative aspect-video bg-ink dark:bg-inverse cursor-grab active:cursor-grabbing"
        title={t('reader.pipDragTitle')}
        onPointerDown={e => startMove(e, true)}
        onPointerMove={onPointerMove}
        onPointerUp={e => finishDrag(e, false)}
        onPointerCancel={e => finishDrag(e, true)}
      >
        {video('absolute inset-0 w-full h-full object-contain pointer-events-none')}
        <div className="pointer-events-none absolute top-2 left-2 px-1.5 py-0.5 rounded-md bg-black/45 text-white/90 opacity-0 group-hover/pip:opacity-100 transition-opacity inline-flex items-center">
          <GripHorizontal size={14} />
        </div>
        <button
          type="button"
          onClick={onClosePlayer}
          title={t('reader.closePlayer')}
          aria-label={t('reader.closePlayer')}
          className="absolute top-2.5 right-3 z-30 w-8 h-8 rounded-lg bg-black/45 text-white inline-flex items-center justify-center hover:bg-black/70"
        >
          <X size={16} />
        </button>
      </div>

      <div
        className="relative px-3 py-2 flex items-center gap-2 bg-page/95 border-t border-line cursor-grab active:cursor-grabbing"
        onPointerDown={e => startMove(e, false)}
        onPointerMove={onPointerMove}
        onPointerUp={e => finishDrag(e, false)}
        onPointerCancel={e => finishDrag(e, true)}
      >
        <span className="flex-1 min-w-0 text-xs text-mute truncate">{status}</span>
        <Btn
          size="sm"
          square
          onClick={onTogglePause}
          title={t(done || paused ? 'reader.resume' : 'reader.pause')}
          aria-label={t(done || paused ? 'reader.resume' : 'reader.pause')}
        >
          {done ? <RotateCcw size={14} /> : paused ? <Play size={14} /> : <Pause size={14} />}
        </Btn>
        {clip?.kind === 'line' && (
          <Btn size="sm" tone="accent-soft" onClick={() => onPlayOn(clip.line!)}>
            {t('reader.playOn')}
          </Btn>
        )}
      </div>

      {corners.map(({ corner, cls }) => (
        <div
          key={corner}
          data-pip-resize={corner}
          title={t('reader.pipResizeTitle')}
          aria-label={t('reader.pipResizeTitle')}
          onPointerDown={startResize(corner)}
          onPointerMove={onPointerMove}
          onPointerUp={e => finishDrag(e, false)}
          onPointerCancel={e => finishDrag(e, true)}
          className={`absolute z-20 w-4 h-4 ${cls}`}
        >
          {corner === 'se' && (
            <svg viewBox="0 0 12 12" className="w-2.5 h-2.5 absolute right-1 bottom-1 text-mute/70 pointer-events-none" aria-hidden="true">
              <path d="M10.5 3.5L3.5 10.5M10.5 7.5L7.5 10.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          )}
        </div>
      ))}
    </div>
  );
};

export default ReaderPip;
