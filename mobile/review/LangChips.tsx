// Language filter chips shown at the top of phone Review when >=2 languages have due cards
// (docs/android.md「碎片复习与长音频定位」).
import React from 'react';
import { langName } from '../../utils/deckLang';
import { useLang, useT } from '../../utils/i18n';
import type { LangFilter, LangPill } from './cardFilter';

export const LangChips: React.FC<{
  pills: LangPill[];
  value: LangFilter;
  onChange: (lang: LangFilter) => void;
}> = ({ pills, value, onChange }) => {
  const t = useT();
  const ui = useLang();
  if (pills.length < 3) return null;
  return (
    <div
      className="px-4 pb-2 flex gap-1.5 overflow-x-auto"
      role="radiogroup"
      aria-label={t('deck.videoLang')}
    >
      {pills.map(p => {
        const active = p.lang === value;
        const label = p.lang === 'all' ? t('cards.all') : langName(p.lang, ui, t('deck.unsorted'));
        return (
          <button
            key={p.lang}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(p.lang)}
            className={`shrink-0 min-h-[38px] px-3 rounded-full text-[13px] flex items-center gap-1.5 ${
              active ? 'bg-ink text-inverse font-medium' : 'bg-page text-ink shadow-card'
            }`}
          >
            <span>{label}</span>
            <span className={`text-[12px] tabular-nums ${active ? 'text-inverse/75' : 'text-mute'}`}>
              {p.count}
            </span>
          </button>
        );
      })}
    </div>
  );
};
