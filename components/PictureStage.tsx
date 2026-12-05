// 看图学词画面区：<img> + 绝对定位物品框（零 canvas）、点击命中、改框拖动/缩放/删除/画新框、缺图重选。
import React, { useRef, useState } from 'react';
import { ImageOff, Loader2, RefreshCw } from 'lucide-react';
import type { PictureBox, PictureItem } from '../types';
import { useT } from '../utils/i18n';
import { formatPictureError } from '../utils/picture/errors';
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
  answered: boolean;
  wrongSlot: number | null;
  detecting: boolean;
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
const areaOf = (b: PictureBox) => Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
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
  answered,
  wrongSlot,
  detecting,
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
  const dragMoved = useRef(false);

  const toCoords = (clientX: number, clientY: number): [number, number] | null => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return null;
    return [
      clamp(((clientX - r.left) / r.width) * 1000, 0, 1000),
      clamp(((clientY - r.top) / r.height) * 1000, 0, 1000),
    ];
  };

  const handleWrapClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (editing || drawing || dragMoved.current) {
      dragMoved.current = false;
      return;
    }
    const pt = toCoords(e.clientX, e.clientY);
    if (pt) onStageClick(pt[0], pt[1]);
  };

  const startBoxDrag = (e: React.PointerEvent<HTMLElement>, item: PictureItem, kind: 'move' | 'resize') => {
    if (!editing || drawing) return;
    if ((e.target as HTMLElement).closest('[data-box-del]')) return;
    e.stopPropagation();
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return;

    onSelectSlot(item.slot);
    const startX = e.clientX;
    const startY = e.clientY;
    const b0: PictureBox = [...item.box];
    const h = b0[2] - b0[0];
    const w = b0[3] - b0[1];
    let latest: PictureBox = b0;
    let moved = false;

    const target = e.currentTarget;
    try { target.setPointerCapture(e.pointerId); } catch {}

    const onMove = (ev: PointerEvent) => {
      const dx = ((ev.clientX - startX) / r.width) * 1000;
      const dy = ((ev.clientY - startY) / r.height) * 1000;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
      if (kind === 'move') {
        const ny = clamp(b0[0] + dy, 0, 1000 - h);
        const nx = clamp(b0[1] + dx, 0, 1000 - w);
        latest = [Math.round(ny), Math.round(nx), Math.round(ny + h), Math.round(nx + w)];
      } else {
        const ymax = clamp(b0[2] + dy, b0[0] + 15, 1000);
        const xmax = clamp(b0[3] + dx, b0[1] + 15, 1000);
        latest = [b0[0], b0[1], Math.round(ymax), Math.round(xmax)];
      }
      setDragBox({ slot: item.slot, box: latest });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setDragBox(null);
      if (moved) {
        dragMoved.current = true;
        onMoveBox(item.slot, latest);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const startDrawBox = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!editing || !drawing) return;
    const pt = toCoords(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    const [sx, sy] = pt;
    let latest: PictureBox = [Math.round(sy), Math.round(sx), Math.round(sy), Math.round(sx)];
    setDrawBox(latest);
    const el = e.currentTarget;
    try { el.setPointerCapture(e.pointerId); } catch {}

    const onMove = (ev: PointerEvent) => {
      const cur = toCoords(ev.clientX, ev.clientY);
      if (!cur) return;
      const [cx, cy] = cur;
      latest = [
        Math.round(Math.min(sy, cy)),
        Math.round(Math.min(sx, cx)),
        Math.round(Math.max(sy, cy)),
        Math.round(Math.max(sx, cx)),
      ];
      setDrawBox(latest);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setDrawBox(null);
      if (latest[2] - latest[0] >= 15 && latest[3] - latest[1] >= 15) {
        onAddBox(latest);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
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

  const dimStage = !editing && mode === 'type' && !answered && targetSlot !== null;
  const tagSlot = !editing && answered && targetSlot !== null
    ? targetSlot
    : !editing && mode === 'tap' && wrongSlot !== null
      ? wrongSlot
      : null;
  const tagItem = tagSlot !== null ? items.find(it => it.slot === tagSlot) ?? null : null;

  return (
    <div className="relative rounded-2xl bg-black/90 flex items-center justify-center overflow-hidden select-none">
      <div
        ref={wrapRef}
        data-testid="picture-stage"
        onClick={handleWrapClick}
        onPointerDown={drawing ? startDrawBox : undefined}
        className={`relative inline-block max-w-full overflow-hidden ${drawing ? 'cursor-crosshair' : ''}`}
      >
        <img
          src={imgSrc}
          alt=""
          draggable={false}
          onError={onImageError}
          className={`block max-w-full max-h-[56vh] w-auto h-auto transition-[filter] duration-200 ${dimStage ? 'brightness-[0.45] saturate-[0.6]' : ''}`}
        />

        {items.map(it => {
          const box = dragBox?.slot === it.slot ? dragBox.box : it.box;
          const isSelected = editing ? selectedSlot === it.slot : mode === 'explore' && selectedSlot === it.slot;
          const isSpot = !editing && mode === 'type' && !answered && targetSlot === it.slot;
          const isOk = !editing && answered && targetSlot === it.slot;
          const isBad = !editing && mode === 'tap' && !answered && wrongSlot === it.slot;
          const zIndex = isSelected || isSpot || isOk ? 900 : Math.max(10, 800 - Math.round(areaOf(box) / 1400));

          let cls = 'absolute rounded-md transition-colors duration-150 ';
          if (editing) {
            cls += isSelected
              ? 'border-2 border-accent bg-accent/15 cursor-move'
              : 'border-[1.5px] border-dashed border-white/85 hover:border-white bg-black/10 cursor-move';
          } else if (isSpot) {
            cls += 'border-[2.5px] border-white shadow-[0_0_0_9999px_rgba(0,0,0,0.55)] pointer-events-none';
          } else if (isOk) {
            cls += 'border-[2.5px] border-white bg-white/15 pointer-events-none';
          } else if (isBad) {
            cls += 'border-[2.5px] border-accent bg-accent/15 pointer-events-none';
          } else if (isSelected) {
            cls += 'border-[2.5px] border-accent shadow-[0_0_0_9999px_rgba(0,0,0,0.35)] cursor-pointer';
          } else if (mode === 'explore') {
            cls += 'border-[1.5px] border-transparent hover:border-white/90 hover:bg-white/10 cursor-pointer';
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
              style={{ ...boxStyle(box), zIndex }}
              className={cls}
              onPointerDown={editing && !drawing ? (e) => startBoxDrag(e, it, 'move') : undefined}
            >
              {editing && (
                <>
                  <button
                    type="button"
                    data-box-del={it.slot}
                    aria-label={`Delete ${it.word || it.slot}`}
                    onClick={(e) => { e.stopPropagation(); onDeleteBox(it.slot); }}
                    className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-accent text-white text-xs leading-none flex items-center justify-center shadow-card hover:scale-110 transition-transform"
                  >
                    ×
                  </button>
                  <span
                    onPointerDown={(e) => startBoxDrag(e, it, 'resize')}
                    className="absolute -bottom-1.5 -right-1.5 w-3.5 h-3.5 rounded-sm bg-white border border-accent cursor-nwse-resize shadow-card"
                  />
                  {it.word && (
                    <span className="absolute left-1 top-1 px-1.5 py-0.5 rounded bg-black/75 text-white text-[11px] leading-tight pointer-events-none max-w-[95%] truncate">
                      {it.word}
                    </span>
                  )}
                </>
              )}
            </div>
          );
        })}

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
            }}
            className="absolute -translate-x-1/2 -translate-y-full -mt-1 px-2 py-0.5 rounded-md bg-black/80 text-white text-xs font-medium whitespace-nowrap pointer-events-none shadow-card"
          >
            {tagItem.word}
          </div>
        )}
      </div>

      {(detecting || (!editing && items.length === 0)) && (
        <div className="absolute inset-x-4 bottom-4 z-30 flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-black/75 text-white text-xs backdrop-blur-sm">
          <div className="flex items-center gap-2 min-w-0">
            {detecting && <Loader2 size={14} className="animate-spin shrink-0" />}
            <span className="truncate">
              {detecting ? t('picture.detectRunning') : (detectError ? formatPictureError(detectError, t) : t('picture.noItems'))}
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
