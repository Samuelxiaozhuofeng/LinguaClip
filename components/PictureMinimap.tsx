// 看图学词小物件特写角落全景缩略图与「特写 / 全图」一键切换控件（桌面与手机共用，零 Tauri 依赖）。
import React from 'react';
import { Maximize2, ZoomIn } from 'lucide-react';
import type { PictureBox } from '../types';
import { useT } from '../utils/i18n';
import { minimapCornerForBox, visibleBoxOf, type ViewTransform } from '../utils/picture/zoom';

export interface PictureMinimapProps {
  imgSrc: string;
  targetBox: PictureBox;
  view: ViewTransform;
  zoomed: boolean;
  compact?: boolean;
  onToggle: () => void;
}

const pctStyle = (box: PictureBox): React.CSSProperties => ({
  top: `${box[0] / 10}%`,
  left: `${box[1] / 10}%`,
  height: `${Math.max(0, box[2] - box[0]) / 10}%`,
  width: `${Math.max(0, box[3] - box[1]) / 10}%`,
});

const PictureMinimap: React.FC<PictureMinimapProps> = ({
  imgSrc,
  targetBox,
  view,
  zoomed,
  compact = false,
  onToggle,
}) => {
  const t = useT();
  const corner = minimapCornerForBox(targetBox);
  const posCls = corner === 'bottom-left' ? 'left-2.5 bottom-2.5' : 'right-2.5 bottom-2.5';
  const visBox = visibleBoxOf(view);

  if (!zoomed) {
    return (
      <button
        type="button"
        data-testid="picture-closeup-toggle"
        data-closeup-state="full"
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => { e.stopPropagation(); e.currentTarget.blur(); onToggle(); }}
        className={`absolute ${posCls} z-30 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-black/75 hover:bg-black/90 text-white text-[11px] font-medium border border-white/25 shadow-card backdrop-blur-sm transition-colors`}
      >
        <ZoomIn size={12} />
        <span>{t('picture.zoomCloseup')}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      data-testid="picture-closeup-toggle"
      data-closeup-state="closeup"
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => { e.stopPropagation(); e.currentTarget.blur(); onToggle(); }}
      title={t('picture.zoomFull')}
      className={`group absolute ${posCls} z-30 rounded-xl overflow-hidden border border-white/40 bg-black/80 shadow-lift backdrop-blur-sm hover:border-white/75 transition-colors`}
    >
      <div className="relative inline-block overflow-hidden">
        <img
          src={imgSrc}
          alt=""
          draggable={false}
          className={`block w-auto h-auto ${compact ? 'max-w-[88px] max-h-[68px]' : 'max-w-[120px] max-h-[88px]'} opacity-85`}
        />
        <div
          aria-hidden="true"
          style={pctStyle(visBox)}
          className="absolute border border-white/90 bg-white/10 shadow-[0_0_0_999px_rgba(0,0,0,0.45)] pointer-events-none"
        />
        <div
          aria-hidden="true"
          style={pctStyle(targetBox)}
          className="absolute min-w-[4px] min-h-[4px] border-[1.5px] border-accent bg-accent/35 pointer-events-none"
        />
        <span className="absolute right-1 bottom-1 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-black/75 text-white text-[10px] leading-none font-medium">
          <Maximize2 size={9} />
          {t('picture.zoomFull')}
        </span>
      </div>
    </button>
  );
};

export default PictureMinimap;
