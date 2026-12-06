// 复习单词卡的图片场景画面（原图 + 绝对定位物品高亮框，不用 canvas；翻面前遮住词；原图或物品不在时退回普通文字卡）。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PictureItem, VideoRecord } from '../types';
import type { ReviewCard } from '../utils/review';
import { pictureFile, videoSrcFromPath } from '../utils/desktop';
import { validBox } from '../utils/picture/boxes';
import { isPictureSlotCard } from '../utils/picture/cards';
import { IDENTITY_VIEW, computeAutoCloseup, viewToCssTransform } from '../utils/picture/zoom';
import { useT } from '../utils/i18n';
import { getPictureAutoZoom } from '../utils/storage';
import PictureMinimap from './PictureMinimap';

export interface ReviewPictureState {
  src: string;
  item: PictureItem;
  onError: () => void;
}

/**
 * Resolves the picture + highlighted item for a picture-derived word review card.
 * Returns null when the card isn't a picture word card, the source record/image file is gone,
 * or the item (matched by `card.start === slot`, including `gone` items with a valid box) was deleted.
 */
export function useReviewPicture(
  card: ReviewCard | undefined,
  rec: VideoRecord | null | undefined,
): ReviewPictureState | null {
  const [resolved, setResolved] = useState<{ key: string; src: string } | null>(null);
  const [brokenKey, setBrokenKey] = useState<string | null>(null);

  const isPicWord = !!card && isPictureSlotCard(card);
  const imageName = isPicWord && rec?.mediaKind === 'image' ? rec.picture?.image : undefined;
  const item = isPicWord && rec?.mediaKind === 'image' && rec.picture
    ? rec.picture.items.find(it => it.slot === card.start)
    : undefined;
  const eligible = !!imageName && !!item && validBox(item.box);
  const key = eligible && card ? `${card.id}|${imageName}` : '';

  useEffect(() => {
    if (!eligible || !imageName || !key) {
      setResolved(null);
      return;
    }
    let live = true;
    pictureFile(imageName)
      .then(path => {
        if (!live) return;
        setResolved(path ? { key, src: videoSrcFromPath(path) } : null);
      })
      .catch(() => {
        if (live) setResolved(null);
      });
    return () => { live = false; };
  }, [eligible, imageName, key]);

  if (!eligible || !item || !resolved || resolved.key !== key || brokenKey === key) return null;
  return {
    src: resolved.src,
    item,
    onError: () => setBrokenKey(key),
  };
}

/**
 * Displays the original scene image with an absolute-positioned highlight box around `item.box`.
 * Fits the inner frame to the image's natural aspect ratio so percentage box coordinates never drift.
 */
export const ReviewPictureStage: React.FC<{
  pic: ReviewPictureState;
  turned: boolean;
  children?: React.ReactNode;
}> = ({ pic, turned, children }) => {
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [nat, setNat] = useState<{ src: string; w: number; h: number } | null>(null);
  const [showFull, setShowFull] = useState(false);

  useEffect(() => { setShowFull(false); }, [pic.src, pic.item.slot]);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => setStageSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const [ymin, xmin, ymax, xmax] = pic.item.box;
  const natOk = nat && nat.src === pic.src && nat.w > 0 && nat.h > 0;
  let frameStyle: React.CSSProperties | undefined;
  if (natOk && stageSize.w > 0 && stageSize.h > 0) {
    const scale = Math.min(stageSize.w / nat.w, stageSize.h / nat.h);
    frameStyle = {
      width: Math.max(1, Math.floor(nat.w * scale)),
      height: Math.max(1, Math.floor(nat.h * scale)),
    };
  }

  const closeup = !turned && getPictureAutoZoom() ? computeAutoCloseup(pic.item.box) : null;
  const activeView = closeup && !showFull ? closeup : IDENTITY_VIEW;
  const canvasTransform = viewToCssTransform(activeView);

  return (
    <div
      data-review-picture
      className="relative min-h-0 bg-shade flex items-center justify-center overflow-hidden"
      style={{ flex: turned ? '44 1 0' : '58 1 0' }}
    >
      <div className="w-full h-full pt-16 pb-8 px-6 flex min-h-0">
        <div ref={stageRef} className="w-full h-full min-h-0 flex items-center justify-center">
          <div
            className="relative overflow-hidden rounded-2xl border border-line shadow-card max-w-full max-h-full"
            style={frameStyle}
          >
            <div
              data-review-picture-canvas
              data-zoom-scale={activeView.scale.toFixed(2)}
              className={`${frameStyle ? 'relative w-full h-full' : 'relative'} isolate transition-transform duration-200 ease-out`}
              style={canvasTransform ? { transform: canvasTransform, transformOrigin: '0 0' } : undefined}
            >
              <img
                src={pic.src}
                alt={t('picture.reviewImageAlt')}
                draggable={false}
                onLoad={e => setNat({ src: pic.src, w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                onError={pic.onError}
                className={frameStyle ? 'block w-full h-full select-none' : 'block max-w-full max-h-full w-auto h-auto select-none'}
              />
              <div
                data-review-picture-box
                aria-hidden="true"
                className="pointer-events-none absolute rounded-lg border-[2.5px] border-accent"
                style={{
                  top: `${ymin / 10}%`,
                  left: `${xmin / 10}%`,
                  width: `${(xmax - xmin) / 10}%`,
                  height: `${(ymax - ymin) / 10}%`,
                  boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.52)',
                }}
              />
            </div>
            {closeup && !turned && (
              <PictureMinimap
                imgSrc={pic.src}
                targetBox={pic.item.box}
                view={closeup}
                zoomed={!showFull}
                onToggle={() => setShowFull(f => !f)}
              />
            )}
          </div>
        </div>
      </div>
      {children}
    </div>
  );
};

/** Front face for a picture word card while the image is shown: hides the word until flipped. */
export const ReviewPictureFront: React.FC = () => {
  const t = useT();
  return (
    <div data-review-picture-front className="flex flex-col items-center gap-3 fade-in">
      <p className="text-[15px] text-mute">{t('picture.reviewFrontHint')}</p>
    </div>
  );
};
