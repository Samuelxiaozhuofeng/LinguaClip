// Listen-only self-assessment face & front-face Dictate/Listen toggle for phone audio sentence cards
// (docs/android.md「碎片复习与长音频定位」).
import React from 'react';
import type { ReviewCard } from '../../utils/review';
import { useT } from '../../utils/i18n';
import { btnPrimary } from '../ui';

export const LineModeToggle: React.FC<{
  listenOnly: boolean;
  onChange: (listenOnly: boolean) => void;
}> = ({ listenOnly, onChange }) => {
  const t = useT();
  return (
    <div
      className="shrink-0 inline-flex p-0.5 rounded-full bg-shade"
      role="radiogroup"
      aria-label={t('m.reviewLineMode')}
    >
      <button
        type="button"
        role="radio"
        aria-checked={!listenOnly}
        onClick={() => onChange(false)}
        className={`min-h-[34px] px-3 rounded-full text-[12px] font-medium whitespace-nowrap ${
          !listenOnly ? 'bg-page text-ink shadow-card' : 'text-mute'
        }`}
      >
        {t('m.reviewModeDictate')}
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={listenOnly}
        onClick={() => onChange(true)}
        className={`min-h-[34px] px-3 rounded-full text-[12px] font-medium whitespace-nowrap ${
          listenOnly ? 'bg-page text-ink shadow-card' : 'text-mute'
        }`}
      >
        {t('m.reviewModeListen')}
      </button>
    </div>
  );
};

export const ListenOnlyFace: React.FC<{
  card: ReviewCard;
  trans: string | null;
  turned: boolean;
  onTurn: () => void;
}> = ({ card, trans, turned, onTurn }) => {
  const t = useT();
  if (!turned) {
    return (
      <div className="flex flex-col gap-4 pt-1">
        <p className="text-[14px] text-mute text-center py-4">{t('m.reviewListenHint')}</p>
        <button type="button" className={`${btnPrimary} w-full`} onClick={onTurn}>
          {t('m.reviewFlip')}
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="font-serif text-[20px] leading-relaxed">{card.text}</p>
      {trans && <><div className="h-px bg-shade" /><p className="text-sm text-mute">{trans}</p></>}
      {card.ai && (
        <p data-card-ai className="text-sm leading-relaxed whitespace-pre-line rounded-xl bg-accent-soft px-3.5 py-2.5">
          {t('ai.notePrefix')}{card.ai}
        </p>
      )}
    </div>
  );
};
