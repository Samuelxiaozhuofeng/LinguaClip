// 手机端看图学词图片画布（<img> + 0–1000 归一化坐标叠加框，不用 <canvas>；支持探索自由缩放平移、听音点图、看图打词小物件特写与复习卡高亮）。
import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { PictureBox, PictureItem } from '../../types';
import { usePictureZoom } from '../../hooks/usePictureZoom';
import { useT } from '../../utils/i18n';
import { IDENTITY_VIEW, clientToImage1000, computeAutoCloseup, viewToCssTransform } from '../../utils/picture/zoom';
import PictureMinimap from '../../components/PictureMinimap';

export interface BoxHighlight {
  box: PictureBox;
  tone: 'accent' | 'wrong' | 'muted';
  label?: string;
}

const boxStyle = (box: PictureBox): React.CSSProperties => {
  const [ymin, xmin, ymax, xmax] = box;
  return {
    top: `${ymin / 10}%`,
    left: `${xmin / 10}%`,
    width: `${(xmax - xmin) / 10}%`,
    height: `${(ymax - ymin) / 10}%`,
  };
};

export const PictureStage: React.FC<{
  imgUrl: string | null;
  alt: string;
  items?: readonly PictureItem[];
  activeSlot?: number | null;
  showAllOutlines?: boolean;
  spotlightBox?: PictureBox | null;
  autoCloseup?: boolean;
  freeZoom?: boolean;
  flash?: BoxHighlight | null;
  maxHeightClass?: string;
  onTapCoords?: (x1000: number, y1000: number) => void;
}> = ({
  imgUrl,
  alt,
  items = [],
  activeSlot = null,
  showAllOutlines = false,
  spotlightBox = null,
  autoCloseup = false,
  freeZoom = false,
  flash = null,
  maxHeightClass = 'max-h-[42vh]',
  onTapCoords,
}) => {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [showFull, setShowFull] = useState(false);

  const freeZoomActive = freeZoom && !spotlightBox;
  const zoom = usePictureZoom({ viewportRef: wrapRef, enabled: freeZoomActive, resetKey: imgUrl });

  const spotKey = spotlightBox ? spotlightBox.join(',') : '';
  useEffect(() => { setShowFull(false); }, [imgUrl, spotKey, autoCloseup]);

  const closeup = autoCloseup && spotlightBox ? computeAutoCloseup(spotlightBox) : null;
  const activeView = freeZoomActive
    ? zoom.view
    : (closeup && !showFull ? closeup : IDENTITY_VIEW);
  const canvasTransform = viewToCssTransform(activeView);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (freeZoomActive && zoom.consumePanMoved()) return;
    if (!onTapCoords || !wrapRef.current) return;
    const pt = clientToImage1000(e.clientX, e.clientY, wrapRef.current.getBoundingClientRect(), activeView);
    if (pt) onTapCoords(pt[0], pt[1]);
  };

  if (!imgUrl) {
    return (
      <div className="w-full h-44 rounded-2xl bg-shade flex items-center justify-center text-[13px] text-mute">
        {alt}
      </div>
    );
  }

  return (
    <div className="w-full flex justify-center">
      <div
        ref={wrapRef}
        data-testid="picture-stage"
        onClick={onTapCoords ? handleClick : undefined}
        onPointerDown={freeZoomActive ? zoom.handlePointerDown : undefined}
        onDoubleClick={freeZoomActive ? zoom.handleDoubleClick : undefined}
        style={freeZoomActive ? { touchAction: zoom.isZoomed ? 'none' : 'pan-y' } : undefined}
        className={`relative inline-block max-w-full rounded-2xl overflow-hidden bg-shade shadow-card select-none ${onTapCoords ? 'cursor-pointer' : ''}`}
      >
        <div
          data-picture-canvas
          data-zoom-scale={activeView.scale.toFixed(2)}
          style={canvasTransform ? { transform: canvasTransform, transformOrigin: '0 0' } : undefined}
          className={`relative isolate ${freeZoomActive ? '' : 'transition-transform duration-200 ease-out'}`}
        >
        <img
          src={imgUrl}
          alt={alt}
          draggable={false}
          className={`block max-w-full w-auto ${maxHeightClass} object-contain`}
        />

        {showAllOutlines && items.map(it => {
          const isActive = activeSlot === it.slot;
          return (
            <div
              key={it.slot}
              data-box-slot={it.slot}
              data-active={isActive || undefined}
              style={boxStyle(it.box)}
              className={`pointer-events-none absolute rounded-md transition-all ${
                isActive
                  ? 'border-[2.5px] border-accent bg-accent/15 shadow-[0_0_0_2px_rgba(255,255,255,0.65)] z-10'
                  : 'border border-white/65 bg-black/5 shadow-[0_0_0_1px_rgba(0,0,0,0.28)]'
              }`}
            />
          );
        })}

        {spotlightBox && (
          <div
            data-testid="picture-spotlight"
            style={{
              ...boxStyle(spotlightBox),
              boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.48)',
            }}
            className="pointer-events-none absolute rounded-md border-[2.5px] border-accent z-10"
          />
        )}

        {flash && (
          <div
            data-testid="picture-flash-box"
            style={boxStyle(flash.box)}
            className={`pointer-events-none absolute rounded-md border-[2.5px] z-20 ${
              flash.tone === 'accent'
                ? 'border-accent bg-accent/20'
                : flash.tone === 'wrong'
                  ? 'border-white bg-black/35'
                  : 'border-white/70 bg-white/10'
            }`}
          >
            {flash.label && (
              <span className="absolute -top-7 left-1/2 -translate-x-1/2 whitespace-nowrap px-2 py-0.5 rounded-full bg-black/80 text-white text-[12px] font-medium shadow">
                {flash.label}
              </span>
            )}
          </div>
        )}
        </div>

        {freeZoomActive && zoom.isZoomed && (
          <button
            type="button"
            data-testid="picture-zoom-reset"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); e.currentTarget.blur(); zoom.reset(); }}
            className="absolute top-2 right-2 z-30 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-black/75 active:bg-black/90 text-white text-[11px] font-medium border border-white/25 shadow-card backdrop-blur-sm"
          >
            <RotateCcw size={11} />
            <span className="tabular-nums">{activeView.scale.toFixed(1)}× · {t('picture.zoomReset')}</span>
          </button>
        )}

        {closeup && spotlightBox && (
          <PictureMinimap
            compact
            imgSrc={imgUrl}
            targetBox={spotlightBox}
            view={closeup}
            zoomed={!showFull}
            onToggle={() => setShowFull(f => !f)}
          />
        )}
      </div>
    </div>
  );
};
