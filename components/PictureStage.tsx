// 看图学词画面区：<img> + 绝对定位物品框（零 canvas）、点击命中、改框拖动/缩放/删除/画新框、小物件特写与自由缩放。
import React, { useEffect, useRef, useState } from 'react';
import { ImageOff, Loader2, RefreshCw, RotateCcw } from 'lucide-react';
import type { PictureBox, PictureItem } from '../types';
import { usePictureZoom } from '../hooks/usePictureZoom';
import { useT } from '../utils/i18n';
import { formatPictureError } from '../utils/picture/errors';
import { hitItem } from '../utils/picture/judge';
import { boxAreaRanks } from '../utils/picture/nav';
import {
  IDENTITY_VIEW,
  applyBoxDrag,
  clientToImage1000,
  computeAutoCloseup,
  drawBoxFromClients,
  viewToCssTransform,
} from '../utils/picture/zoom';
import { getPictureAutoZoom } from '../utils/storage';
import PictureMinimap from './PictureMinimap';
import { Btn } from './ui';

export type PicturePracticeMode = 'explore' | 'tap' | 'type';

export interface PictureStageProps {
  imgSrc: string | null;
  imageMissing: boolean;
  items: readonly PictureItem[]; // active (non-gone) items
  mode: PicturePracticeMode;
  editing: boolean;
  drawing: boolean;
  selectedSlot: number | null;
  targetSlot: number | null;
  tapFocusSlot?: number | null;
  answered: boolean;
  wrongSlot: number | null;
  detecting: boolean;
  /** Waiting in the batch detect queue (shown as 「排队识图中…」). */
  detectQueued?: boolean;
  detectError?: string;
  onImageError: () => void;
  onRepickImage: () => void;
  onRetryDetect: () => void;
  onEnterEdit: () => void;
  onStageClick: (x1000: number, y1000: number) => void;
  onSelectSlot: (slot: number) => void;
  onMoveBox: (slot: number, box: PictureBox) => void;
  onDeleteBox: (slot: number) => void;
  onAddBox: (box: PictureBox) => void;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const boxStyle = (b: PictureBox): React.CSSProperties => ({
  top: `${b[0] / 10}%`,
  left: `${b[1] / 10}%`,
  height: `${(b[2] - b[0]) / 10}%`,
  width: `${(b[3] - b[1]) / 10}%`,
});

const PictureStage: React.FC<PictureStageProps> = ({
  imgSrc,
  imageMissing,
  items,
  mode,
  editing,
  drawing,
  selectedSlot,
  targetSlot,
  tapFocusSlot = null,
  answered,
  wrongSlot,
  detecting,
  detectQueued = false,
  detectError,
  onImageError,
  onRepickImage,
  onRetryDetect,
  onEnterEdit,
  onStageClick,
  onSelectSlot,
  onMoveBox,
  onDeleteBox,
  onAddBox,
}) => {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [dragBox, setDragBox] = useState<{ slot: number; box: PictureBox } | null>(null);
  const [drawBox, setDrawBox] = useState<PictureBox | null>(null);
  const [showFull, setShowFull] = useState(false);
  const dragMoved = useRef(false);
  const boxGestureRef = useRef(false);
  const cancelDragRef = useRef<(() => void) | null>(null);
  const cancelDrawRef = useRef<(() => void) | null>(null);

  const freeZoomEnabled = editing || mode === 'explore';
  const freeZoom = usePictureZoom({ viewportRef: wrapRef, enabled: freeZoomEnabled, lockedRef: boxGestureRef, resetKey: imgSrc });
  useEffect(() => { setShowFull(false); }, [targetSlot, imgSrc, mode, editing]);
  useEffect(() => { if (!drawing) cancelDrawRef.current?.(); }, [drawing]);
  useEffect(() => { if (!editing) cancelDragRef.current?.(); }, [editing]);
  useEffect(() => () => {
    cancelDragRef.current?.();
    cancelDrawRef.current?.();
  }, []);

  const targetItem = !editing && mode === 'type' && targetSlot !== null
    ? items.find(it => it.slot === targetSlot) ?? null
    : null;
  const closeupView = targetItem && getPictureAutoZoom() ? computeAutoCloseup(targetItem.box) : null;
  const activeView = freeZoomEnabled
    ? freeZoom.view
    : (closeupView && !showFull ? closeupView : IDENTITY_VIEW);
  const canvasTransform = viewToCssTransform(activeView);
  const invScale = activeView.scale > 1.001 ? `scale(${(1 / activeView.scale).toFixed(4)})` : undefined;

  const toCoords = (clientX: number, clientY: number): [number, number] | null => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r) return null;
    return clientToImage1000(clientX, clientY, r, activeView);
  };

  const handleWrapClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (freeZoom.consumePanMoved()) return;
    if (editing || drawing || dragMoved.current) {
      dragMoved.current = false;
      return;
    }
    const pt = toCoords(e.clientX, e.clientY);
    if (pt) onStageClick(pt[0], pt[1]);
  };

  const startBoxDrag = (e: React.PointerEvent<HTMLElement>, item: PictureItem, kind: 'move' | 'resize') => {
    if (!editing || drawing) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'touch' && !e.isPrimary) return;
    if ((e.target as HTMLElement).closest('[data-box-del]')) return;
    e.stopPropagation();
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return;

    cancelDragRef.current?.();
    // When clicking overlapping boxes in edit mode, pick the smallest box at the pointer (matches Explore/hitItem).
    let activeItem = item;
    if (kind === 'move') {
      const pt = clientToImage1000(e.clientX, e.clientY, r, activeView);
      if (pt) activeItem = hitItem(items, pt[0], pt[1]) ?? item;
    }

    onSelectSlot(activeItem.slot);
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const b0: PictureBox = [...activeItem.box];
    const view0 = activeView;
    let latest: PictureBox = b0;
    let moved = false;

    boxGestureRef.current = true;
    const target = e.currentTarget;
    try { target.setPointerCapture(pointerId); } catch {}

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('pointerdown', onSecondTouchDown, true);
      try { if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId); } catch {}
      boxGestureRef.current = false;
      if (cancelDragRef.current === cleanup) cancelDragRef.current = null;
      setDragBox(null);
    };

    const onSecondTouchDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch' && ev.pointerId !== pointerId) cleanup();
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dxPx = ev.clientX - startX;
      const dyPx = ev.clientY - startY;
      if (Math.abs(dxPx) > 2 || Math.abs(dyPx) > 2) moved = true;
      latest = applyBoxDrag(b0, kind, dxPx, dyPx, r, view0);
      setDragBox({ slot: activeItem.slot, box: latest });
    };

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
      if (moved) {
        dragMoved.current = true;
        onMoveBox(activeItem.slot, latest);
      }
    };

    cancelDragRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    if (e.pointerType === 'touch') window.addEventListener('pointerdown', onSecondTouchDown, true);
  };

  const startDrawBox = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!editing || !drawing) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'touch' && !e.isPrimary) return;
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r) return;
    const pt = clientToImage1000(e.clientX, e.clientY, r, activeView);
    if (!pt) return;
    e.stopPropagation();
    e.preventDefault();
    cancelDrawRef.current?.();
    const pointerId = e.pointerId;
    const startClient = { x: e.clientX, y: e.clientY };
    const view0 = activeView;
    let latest: PictureBox = [Math.round(pt[1]), Math.round(pt[0]), Math.round(pt[1]), Math.round(pt[0])];
    boxGestureRef.current = true;
    setDrawBox(latest);
    const el = e.currentTarget;
    try { el.setPointerCapture(pointerId); } catch {}

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('pointerdown', onSecondTouchDown, true);
      try { if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId); } catch {}
      boxGestureRef.current = false;
      if (cancelDrawRef.current === cleanup) cancelDrawRef.current = null;
      setDrawBox(null);
    };

    const onSecondTouchDown = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch' && ev.pointerId !== pointerId) cleanup();
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const curRect = wrapRef.current?.getBoundingClientRect() ?? r;
      const box = drawBoxFromClients(startClient, { x: ev.clientX, y: ev.clientY }, curRect, view0);
      if (!box) return;
      latest = box;
      setDrawBox(latest);
    };

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
      if (latest[2] - latest[0] >= 15 && latest[3] - latest[1] >= 15) {
        onAddBox(latest);
      }
    };

    cancelDrawRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    if (e.pointerType === 'touch') window.addEventListener('pointerdown', onSecondTouchDown, true);
  };

  if (imageMissing || !imgSrc) {
    return (
      <div className="rounded-2xl border border-line bg-shade min-h-[280px] p-8 flex flex-col items-center justify-center text-center">
        <ImageOff size={32} className="text-mute mb-3" />
        <p className="text-base font-semibold text-ink">{t('picture.imageMissingTitle')}</p>
        <p className="mt-1.5 text-sm text-mute max-w-md leading-relaxed">{t('picture.imageMissingBody')}</p>
        <Btn tone="accent" size="sm" className="mt-5" onClick={onRepickImage}>{t('picture.imageRepick')}</Btn>
      </div>
    );
  }

  const tagSlot = !editing && answered && targetSlot !== null
    ? targetSlot
    : !editing && mode === 'tap' && wrongSlot !== null
      ? wrongSlot
      : null;
  const tagItem = tagSlot !== null ? items.find(it => it.slot === tagSlot) ?? null : null;
  const displayItems = dragBox
    ? items.map(it => (it.slot === dragBox.slot ? { ...it, box: dragBox.box } : it))
    : items;
  const areaRanks = boxAreaRanks(displayItems);
  const selectedEditItem = editing && selectedSlot !== null
    ? displayItems.find(it => it.slot === selectedSlot) ?? null
    : null;

  return (
    <div className="relative rounded-2xl bg-black/90 flex items-center justify-center overflow-hidden select-none">
      <div
        ref={wrapRef}
        data-testid="picture-stage"
        onClick={handleWrapClick}
        onPointerDown={drawing ? startDrawBox : freeZoomEnabled ? freeZoom.handlePointerDown : undefined}
        onDoubleClick={freeZoomEnabled ? freeZoom.handleDoubleClick : undefined}
        // 改框时拖框 / 画框都是纵向手势，页面不能抢；探索没放大时才让单指上下滑滚页面。
        style={freeZoomEnabled ? { touchAction: editing || freeZoom.isZoomed ? 'none' : 'pan-y' } : undefined}
        className={`relative inline-block max-w-full overflow-hidden ${
          drawing ? 'cursor-crosshair' : freeZoomEnabled && freeZoom.isZoomed ? 'cursor-grab active:cursor-grabbing' : ''
        }`}
      >
        <div
          data-picture-canvas
          data-zoom-scale={activeView.scale.toFixed(2)}
          style={canvasTransform ? { transform: canvasTransform, transformOrigin: '0 0' } : undefined}
          className={`relative isolate ${freeZoomEnabled ? '' : 'transition-transform duration-200 ease-out'}`}
        >
        <img
          src={imgSrc}
          alt=""
          draggable={false}
          onError={onImageError}
          className="block max-w-full max-h-[56vh] w-auto h-auto"
        />

        {displayItems.map(it => {
          const box = it.box;
          const isSelected = editing ? selectedSlot === it.slot : mode === 'explore' && selectedSlot === it.slot;
          const isSpot = !editing && mode === 'type' && !answered && targetSlot === it.slot;
          const isOk = !editing && answered && targetSlot === it.slot;
          const isBad = !editing && mode === 'tap' && !answered && wrongSlot === it.slot;
          const isTapFocus = !editing && mode === 'tap' && !answered && tapFocusSlot === it.slot;
          const rank = areaRanks.get(it.slot) ?? 0;
          const zIndex = isTapFocus
            ? 910
            : isBad
              ? 905
              : isSpot || isOk || (!editing && isSelected)
                ? 900
                : 10 + rank;

          let cls = 'absolute rounded-md transition-colors duration-150 ';
          if (editing) {
            cls += isSelected
              ? 'border-2 border-accent bg-accent/15 cursor-move'
              : 'group/box border-[1.5px] border-dashed border-white/90 hover:border-white bg-black/10 drop-shadow-[0_0_1px_rgba(0,0,0,0.65)] cursor-move';
          } else if (isSpot) {
            cls += 'border-[2.5px] border-white shadow-[0_0_0_9999px_rgba(0,0,0,0.55)] pointer-events-none';
          } else if (isOk) {
            cls += 'border-[2.5px] border-white bg-white/15 pointer-events-none';
          } else if (isBad) {
            cls += 'border-[2.5px] border-accent bg-accent/15 pointer-events-none';
          } else if (isTapFocus) {
            cls += 'border-[2.5px] border-accent bg-accent/15 shadow-[0_0_0_2px_rgba(255,255,255,0.85)] pointer-events-none';
          } else if (isSelected) {
            cls += 'border-[2.5px] border-accent shadow-[0_0_0_9999px_rgba(0,0,0,0.35)] cursor-pointer';
          } else if (mode === 'explore') {
            cls += 'border-[1.5px] border-white/75 bg-black/[0.04] shadow-[0_0_0_1px_rgba(0,0,0,0.38)] hover:border-white hover:bg-white/10 hover:shadow-[0_0_0_1.5px_rgba(0,0,0,0.55)] cursor-pointer';
          } else if (mode === 'tap') {
            cls += 'border-[1.5px] border-transparent cursor-pointer';
          } else {
            cls += 'pointer-events-none';
          }

          return (
            <div
              key={it.slot}
              data-box-slot={it.slot}
              data-box-word={it.word}
              data-tap-focused={isTapFocus ? 'true' : undefined}
              style={{ ...boxStyle(box), zIndex }}
              className={cls}
              onPointerDown={editing && !drawing ? (e) => startBoxDrag(e, it, 'move') : undefined}
            >
              {editing && !isSelected && it.word && (
                <span
                  style={invScale ? { transform: invScale, transformOrigin: 'top left' } : undefined}
                  className="absolute left-1 top-1 px-1.5 py-0.5 rounded bg-black/75 text-white text-[11px] leading-tight pointer-events-none max-w-[95%] truncate opacity-0 group-hover/box:opacity-100 transition-opacity"
                >
                  {it.word}
                </span>
              )}
            </div>
          );
        })}

        {selectedEditItem && !drawing && (
          <div
            style={{ ...boxStyle(selectedEditItem.box), zIndex: 920 }}
            className="absolute pointer-events-none"
          >
            {selectedEditItem.word && (
              <span
                style={invScale ? { transform: invScale, transformOrigin: 'top left' } : undefined}
                className="absolute left-1 top-1 px-1.5 py-0.5 rounded bg-black/80 text-white text-[11px] leading-tight pointer-events-none max-w-[95%] truncate"
              >
                {selectedEditItem.word}
              </span>
            )}
            <button
              type="button"
              tabIndex={-1}
              data-box-del={selectedEditItem.slot}
              aria-label={`Delete ${selectedEditItem.word || selectedEditItem.slot}`}
              style={invScale ? { transform: invScale } : undefined}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); e.currentTarget.blur(); onDeleteBox(selectedEditItem.slot); }}
              className="pointer-events-auto absolute -top-2 -right-2 w-5 h-5 rounded-full bg-accent text-white text-xs leading-none flex items-center justify-center shadow-card hover:scale-110 transition-transform"
            >
              ×
            </button>
            <span
              data-box-resize={selectedEditItem.slot}
              style={invScale ? { transform: invScale } : undefined}
              onPointerDown={(e) => startBoxDrag(e, selectedEditItem, 'resize')}
              className="pointer-events-auto absolute -bottom-1.5 -right-1.5 w-3.5 h-3.5 rounded-sm bg-white border border-accent cursor-nwse-resize shadow-card"
            />
          </div>
        )}

        {drawBox && (
          <div
            style={{ ...boxStyle(drawBox), zIndex: 950 }}
            className="absolute border-2 border-dashed border-accent bg-accent/15 rounded-md pointer-events-none"
          />
        )}

        {tagItem && (
          <div
            data-testid="picture-stage-tag"
            style={{
              left: `${clamp((tagItem.box[1] + tagItem.box[3]) / 20, 8, 92)}%`,
              top: `${Math.max(4, tagItem.box[0] / 10)}%`,
              zIndex: 960,
              ...(invScale ? { transform: `translate(-50%, -100%) ${invScale}`, transformOrigin: 'bottom center' } : {}),
            }}
            className="absolute -translate-x-1/2 -translate-y-full -mt-1 px-2 py-0.5 rounded-md bg-black/80 text-white text-xs font-medium whitespace-nowrap pointer-events-none shadow-card"
          >
            {tagItem.word}
          </div>
        )}
        </div>

        {freeZoomEnabled && freeZoom.isZoomed && (
          <button
            type="button"
            data-testid="picture-zoom-reset"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); e.currentTarget.blur(); freeZoom.reset(); }}
            className="absolute top-2.5 right-2.5 z-30 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-black/75 hover:bg-black/90 text-white text-[11px] font-medium border border-white/25 shadow-card backdrop-blur-sm transition-colors"
          >
            <RotateCcw size={11} />
            <span className="tabular-nums">{activeView.scale.toFixed(1)}× · {t('picture.zoomReset')}</span>
          </button>
        )}

        {closeupView && targetItem && (
          <PictureMinimap
            imgSrc={imgSrc}
            targetBox={targetItem.box}
            view={closeupView}
            zoomed={!showFull}
            onToggle={() => setShowFull(f => !f)}
          />
        )}
      </div>

      {(detecting || (!editing && items.length === 0)) && (
        <div className="absolute inset-x-4 bottom-4 z-30 flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-black/75 text-white text-xs backdrop-blur-sm">
          <div className="flex items-center gap-2 min-w-0">
            {detecting && <Loader2 size={14} className="animate-spin shrink-0" />}
            <span className="truncate">
              {detecting ? t(detectQueued ? 'picture.shelfQueued' : 'picture.detectRunning') : (detectError ? formatPictureError(detectError, t) : t('picture.noItems'))}
            </span>
          </div>
          {!detecting && (
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onRetryDetect}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-white/15 hover:bg-white/25 text-white font-medium"
              >
                <RefreshCw size={12} /> {t('picture.detectRetry')}
              </button>
              <button
                type="button"
                onClick={onEnterEdit}
                className="px-2.5 py-1 rounded-full bg-accent text-white font-medium"
              >
                {t('picture.detectManual')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default PictureStage;
