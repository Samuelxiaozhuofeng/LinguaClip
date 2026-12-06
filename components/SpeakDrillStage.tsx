// 开口练单卡上方画面与顶栏（照 ReviewSession「画面在上、白面板在下」版式）：
// - 视频句：题面定格句首静音，有硬字幕遮挡块则照用，否则画面下方 1/3 模糊；翻面去模糊连声播放。
// - 播客 / 有声文章：有封面才展示封面，没有就不占位。
// - 始终保留 <video crossOrigin="anonymous">（防止截图/音频跨域失效）。
import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { DrillItem } from '../utils/speakDrill/contract';
import type { DrillMediaSource } from '../hooks/useDrillMedia';
import { videoSrcFromPath } from '../utils/desktop';
import { useT } from '../utils/i18n';
import { validBox } from '../utils/picture/boxes';
import { IS_WINDOWS } from '../utils/platform';
import { getSubtitleMaskOn } from '../utils/storage';
import { fitBox, useMaskState, type Box } from '../utils/subtitleMask';
import SubtitleMask from './SubtitleMask';

export interface SpeakDrillStageProps {
  item: DrillItem;
  index: number;
  total: number;
  revealed: boolean;
  source: DrillMediaSource | null | undefined;
  videoSrc: string | undefined;
  hasVideoVisual: boolean;
  pictureSrc?: string;
  hasPictureVisual?: boolean;
  onPictureError?: () => void;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  onLoadedMetadata: () => void;
  onExit: () => void;
}

const SpeakDrillStage: React.FC<SpeakDrillStageProps> = ({
  item,
  index,
  total,
  revealed,
  source,
  videoSrc,
  hasVideoVisual,
  pictureSrc,
  hasPictureVisual,
  onPictureError,
  videoRef,
  onLoadedMetadata,
  onExit,
}) => {
  const t = useT();
  const shotRef = useRef<HTMLImageElement | null>(null);
  const picStageRef = useRef<HTMLDivElement | null>(null);
  const { mask } = useMaskState(item.videoId);
  const hasHardMask = !!item.videoId && getSubtitleMaskOn() && !!mask?.on;
  const [coverBroken, setCoverBroken] = useState(false);
  const [picBox, setPicBox] = useState<Box | null>(null);
  const [picStageSize, setPicStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [picNat, setPicNat] = useState<{ src: string; w: number; h: number } | null>(null);

  useEffect(() => {
    setCoverBroken(false);
  }, [item.coverUrl, item.key]);

  useEffect(() => {
    if (!hasPictureVisual || !pictureSrc) return;
    const el = picStageRef.current;
    if (!el) return;
    const update = () => setPicStageSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasPictureVisual, pictureSrc]);

  // 量出视频 / 截图在容器里的实际画面位置（同 SubtitleMask.tsx），让下方 1/3 模糊紧贴画面而不是盖黑边
  useEffect(() => {
    if (!hasVideoVisual || hasHardMask || revealed) {
      setPicBox(null);
      return;
    }
    const el = source?.image ? shotRef.current : videoRef.current;
    if (!el) {
      setPicBox(null);
      return;
    }
    const measure = () => {
      const [vw, vh] = el instanceof HTMLVideoElement
        ? [el.videoWidth, el.videoHeight]
        : [el.naturalWidth, el.naturalHeight];
      const fit = fitBox(el.clientWidth, el.clientHeight, vw, vh);
      const next = fit ? { ...fit, left: fit.left + el.offsetLeft, top: fit.top + el.offsetTop } : null;
      setPicBox(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const evs = ['loadedmetadata', 'load', 'resize', 'emptied'];
    evs.forEach(n => el.addEventListener(n, measure));
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      evs.forEach(n => el.removeEventListener(n, measure));
      window.removeEventListener('resize', measure);
    };
  }, [hasVideoVisual, hasHardMask, revealed, source?.image, videoSrc, videoRef]);

  const showCover = !hasVideoVisual && !!item.coverUrl && !coverBroken;

  const header = (
    <header
      className={`absolute inset-x-0 top-0 z-20 h-16 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-4 lg:pr-6 flex items-center justify-between gap-3 text-[13px]`}
      data-tauri-drag-region="deep"
    >
      <button
        type="button"
        onClick={e => { e.currentTarget.blur(); onExit(); }}
        className="press h-[40px] pl-3.5 pr-4 rounded-full bg-page border border-line text-ink flex items-center gap-1.5"
      >
        <X size={15} />
        <span>{t('speakDrillCard.exit')}</span>
        <span className="ml-0.5 text-[11px] text-mute">Esc</span>
      </button>
      <span className="h-[40px] px-4 rounded-full bg-page border border-line text-ink flex items-center tabular-nums">
        {t('speakDrillCard.progress', { current: index + 1, total })}
      </span>
    </header>
  );

  // 始终挂载同一个 <video crossOrigin="anonymous">：有画面时展示，纯音频/AI 句隐藏用于播放原声
  const videoEl = (
    <video
      ref={videoRef}
      crossOrigin="anonymous"
      preload="auto"
      playsInline
      src={videoSrc}
      onLoadedMetadata={onLoadedMetadata}
      className={hasVideoVisual ? 'block w-full h-full object-contain' : 'hidden'}
    />
  );

  if (hasVideoVisual) {
    return (
      <div className="relative min-h-[180px] bg-black flex items-center justify-center overflow-hidden" style={{ flex: '44 1 0' }}>
        {videoEl}
        {source?.image && (
          <img
            ref={shotRef}
            src={videoSrcFromPath(source.image)}
            alt=""
            className="absolute inset-0 w-full h-full object-contain"
          />
        )}
        {hasHardMask && item.videoId && (
          <SubtitleMask videoId={item.videoId} media={source?.image ? shotRef : videoRef} edit={false} />
        )}
        {!hasHardMask && !revealed && (
          <div
            data-drill-blur
            aria-hidden="true"
            className={
              picBox
                ? 'absolute pointer-events-none backdrop-blur-lg bg-black/30 transition-opacity duration-200'
                : 'absolute inset-x-0 bottom-0 h-1/3 pointer-events-none backdrop-blur-lg bg-black/30 transition-opacity duration-200'
            }
            style={
              picBox
                ? {
                    left: picBox.left,
                    top: picBox.top + picBox.height * (2 / 3),
                    width: picBox.width,
                    height: picBox.height / 3,
                  }
                : undefined
            }
          />
        )}
        {header}
      </div>
    );
  }

  if (hasPictureVisual && pictureSrc) {
    const natOk = picNat && picNat.src === pictureSrc && picNat.w > 0 && picNat.h > 0;
    let picFrameStyle: React.CSSProperties | undefined;
    if (natOk && picStageSize.w > 0 && picStageSize.h > 0) {
      const scale = Math.min(picStageSize.w / picNat.w, picStageSize.h / picNat.h);
      picFrameStyle = {
        width: Math.max(1, Math.floor(picNat.w * scale)),
        height: Math.max(1, Math.floor(picNat.h * scale)),
      };
    }
    const highlightBox = validBox(item.pictureBox) ? item.pictureBox : null;
    return (
      <div
        data-speak-picture=""
        className="relative min-h-[180px] bg-shade flex items-center justify-center overflow-hidden"
        style={{ flex: '44 1 0' }}
      >
        {videoEl}
        <div className="w-full h-full pt-16 pb-8 px-6 flex min-h-0">
          <div ref={picStageRef} className="w-full h-full min-h-0 flex items-center justify-center">
            <div
              className="relative overflow-hidden rounded-2xl border border-line shadow-card max-w-full max-h-full"
              style={picFrameStyle}
            >
              <img
                src={pictureSrc}
                alt={item.sourceTitle}
                draggable={false}
                onLoad={e => setPicNat({ src: pictureSrc, w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                onError={onPictureError}
                className={picFrameStyle ? 'block w-full h-full select-none' : 'block max-w-full max-h-full w-auto h-auto select-none'}
              />
              {highlightBox && (
                <div
                  data-speak-picture-box=""
                  aria-hidden="true"
                  className="pointer-events-none absolute rounded-lg border-[2.5px] border-accent"
                  style={{
                    top: `${highlightBox[0] / 10}%`,
                    left: `${highlightBox[1] / 10}%`,
                    width: `${(highlightBox[3] - highlightBox[1]) / 10}%`,
                    height: `${(highlightBox[2] - highlightBox[0]) / 10}%`,
                    boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.52)',
                  }}
                />
              )}
            </div>
          </div>
        </div>
        {header}
      </div>
    );
  }

  if (showCover) {
    return (
      <div className="relative shrink-0 bg-paper border-b border-line pt-16 pb-4 px-6 flex flex-col items-center justify-center gap-2">
        {videoEl}
        <img
          src={item.coverUrl}
          alt={item.sourceTitle}
          onError={() => setCoverBroken(true)}
          className="w-24 h-24 rounded-2xl object-cover shadow-card border border-line"
        />
        {header}
      </div>
    );
  }

  return (
    <div className="relative h-16 shrink-0 bg-page">
      {videoEl}
      {header}
    </div>
  );
};

export default SpeakDrillStage;
