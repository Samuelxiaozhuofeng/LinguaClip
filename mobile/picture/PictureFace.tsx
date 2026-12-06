// 手机端看图学词复习卡面：有本地副本且物品仍在时展示带图高亮面，否则无感降级为文字 WordFace。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Volume2 } from 'lucide-react';
import type { WordFront } from '../../types';
import type { ReviewCard } from '../../utils/review';
import { getCrossAppear, getPictureAutoZoom } from '../../utils/storage';
import { useT } from '../../utils/i18n';
import { sentenceParts } from '../../utils/textTokenizer';
import { barePictureWord } from '../../utils/picture/article';
import { validBox } from '../../utils/picture/boxes';
import {
  findVisiblePictureScene,
  subscribePictureCopies,
  type LocalPictureScene,
} from '../../utils/picture/localCopies';
import CrossAppearRow from '../../components/CrossAppearRow';
import { Html, WordFace } from '../ReviewFaces';
import { btnPrimary } from '../ui';
import { usePictureImageUrl } from './PictureShelf';
import { PictureStage } from './PictureStage';

export const PictureFace: React.FC<{
  card: ReviewCard;
  front: WordFront;
  turned: boolean;
  onTurn: () => void;
  onReplay: (() => void) | null;
  onSpeakWord?: (() => void) | null;
  speaking?: boolean;
}> = ({ card, front, turned, onTurn, onReplay, onSpeakWord, speaking }) => {
  const t = useT();
  const hasSlot = Number.isInteger(card.start) && card.start >= 0;
  const [scene, setScene] = useState<LocalPictureScene | null | 'loading'>(hasSlot ? 'loading' : null);

  const load = useCallback(() => {
    if (!hasSlot) {
      setScene(null);
      return;
    }
    findVisiblePictureScene(card.videoId)
      .then(found => setScene(found))
      .catch(() => setScene(null));
  }, [card.videoId, hasSlot]);

  useEffect(() => {
    if (!hasSlot) {
      setScene(null);
      return;
    }
    setScene('loading');
    load();
    return subscribePictureCopies(load);
  }, [load, hasSlot]);

  const activeScene = hasSlot && scene && scene !== 'loading' ? scene : null;
  const imgUrl = usePictureImageUrl(activeScene?.image);
  const item = useMemo(
    () => {
      if (!hasSlot) return null;
      const found = activeScene?.items.find(it => it.slot === card.start) ?? null;
      return found && validBox(found.box) ? found : null;
    },
    [activeScene, card.start, hasSlot],
  );
  const word = card.word ?? '';
  const bareWord = useMemo(
    () => barePictureWord(word, card.videoId, activeScene?.lang),
    [word, card.videoId, activeScene?.lang],
  );
  const lineParts = useMemo(
    () => (card.text && card.text.trim() !== word.trim() && card.text.trim() !== bareWord.trim()
      ? sentenceParts(card.text, bareWord).flatMap(g => g.pieces)
      : null),
    [card.text, word, bareWord],
  );

  if (scene === 'loading') {
    return <div className="h-44 rounded-2xl bg-shade/60 animate-pulse" />;
  }

  // Fallback cleanly to standard text WordFace when copy, blob, or item is missing.
  if (!activeScene || !item || !imgUrl) {
    return (
      <WordFace
        card={card}
        front={front}
        turned={turned}
        onTurn={onTurn}
        onReplay={onReplay}
        onSpeakWord={onSpeakWord}
        speaking={speaking}
      />
    );
  }

  const speakerBtn = onSpeakWord ? (
    <button
      type="button"
      data-testid="picture-review-speak-btn"
      onClick={onSpeakWord}
      aria-label={t('review.playWord')}
      title={t('review.playWord')}
      className={`shrink-0 min-w-[44px] min-h-[44px] px-3 rounded-full flex items-center justify-center gap-1.5 text-[13px] ${
        speaking ? 'bg-accent-soft text-accent' : 'bg-shade text-ink active:bg-line'
      }`}
    >
      <Volume2 size={18} />
      <span className="sr-only">{t('review.playWord')}</span>
    </button>
  ) : null;

  if (!turned) {
    return (
      <div data-testid="picture-review-front" className="flex flex-col items-center gap-4 text-center">
        <div className="w-full flex items-center justify-between gap-2 text-[12px] text-mute">
          <span>{t('pictureSync.reviewTapToReveal')}</span>
          <span className="truncate">{card.videoName}</span>
        </div>
        <PictureStage
          imgUrl={imgUrl}
          alt={card.videoName}
          spotlightBox={item.box}
          autoCloseup={getPictureAutoZoom()}
          maxHeightClass="max-h-[34vh]"
        />
        <button type="button" className={`${btnPrimary} w-full`} onClick={onTurn}>
          {t('review.show')}
        </button>
      </div>
    );
  }

  return (
    <div data-testid="picture-review-back" className="flex flex-col gap-3.5">
      <PictureStage
        imgUrl={imgUrl}
        alt={card.videoName}
        spotlightBox={item.box}
        maxHeightClass="max-h-[26vh]"
      />
      <div className="flex items-center gap-2.5">
        <p className="flex-1 min-w-0 font-serif text-[32px] font-semibold leading-tight break-all">{word}</p>
        {speakerBtn}
      </div>
      <Html html={card.definition} className="text-[16px] leading-relaxed" />
      {card.ai && (
        <p className="text-sm leading-relaxed whitespace-pre-line rounded-xl bg-accent-soft px-3.5 py-2.5">
          {t('ai.notePrefix')}{card.ai}
        </p>
      )}
      {lineParts && (
        <div className="px-4 py-3 rounded-2xl bg-shade">
          <p className="font-serif text-[17px] leading-relaxed">
            {lineParts.map((p, k) => (
              <span key={k} className={p.target ? 'text-accent font-semibold' : undefined}>{p.s}</span>
            ))}
          </p>
        </div>
      )}
      <Html html={card.example} className="text-sm leading-relaxed text-mute" />
      {bareWord && getCrossAppear() && (
        <CrossAppearRow word={bareWord} excludeVideoId={card.videoId} fallbackText={card.text} compact />
      )}
    </div>
  );
};
