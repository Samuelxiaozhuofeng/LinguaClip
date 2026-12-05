// 手机端看图学词图片画布（<img> + 0–1000 归一化坐标叠加框，不用 <canvas>；支持探索、听音点图、看图打词聚光灯与复习卡高亮）。
import React, { useRef } from 'react';
import type { PictureBox, PictureItem } from '../../types';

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
  flash = null,
  maxHeightClass = 'max-h-[42vh]',
  onTapCoords,
}) => {
  const wrapRef = useRef<HTMLDivElement>(null);

  const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onTapCoords || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x1000 = Math.max(0, Math.min(1000, ((e.clientX - rect.left) / rect.width) * 1000));
    const y1000 = Math.max(0, Math.min(1000, ((e.clientY - rect.top) / rect.height) * 1000));
    onTapCoords(x1000, y1000);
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
        className={`relative inline-block max-w-full rounded-2xl overflow-hidden bg-shade shadow-card select-none ${onTapCoords ? 'cursor-pointer' : ''}`}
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
                  : 'border border-white/65 bg-black/5'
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
    </div>
  );
};
