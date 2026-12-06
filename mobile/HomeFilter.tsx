// Search input (>=8 records) and language filter pills (>=2 distinct languages)
// for the phone Home "My materials" list (docs/android.md「碎片复习与长音频定位」).
import React from 'react';
import { Search, X } from 'lucide-react';
import { getLang, useT } from '../utils/i18n';
import { phoneLangName, type HomeLangFilter } from './homeHelpers';
import { sheet } from './ui';

interface HomeFilterProps {
  showSearch: boolean;
  query: string;
  onQueryChange: (next: string) => void;
  pills: readonly HomeLangFilter[];
  lang: HomeLangFilter;
  onLangChange: (next: HomeLangFilter) => void;
  pictureCount?: number;
  canCapturePicture?: boolean;
  scope?: 'all' | 'picture';
  onScopeChange?: (next: 'all' | 'picture') => void;
}

export const HomeFilter: React.FC<HomeFilterProps> = ({
  showSearch,
  query,
  onQueryChange,
  pills,
  lang,
  onLangChange,
  pictureCount = 0,
  canCapturePicture = false,
  scope = 'all',
  onScopeChange,
}) => {
  const t = useT();
  const ui = getLang();
  const showPictures = (pictureCount > 0 || canCapturePicture) && !!onScopeChange;

  if (!showSearch && pills.length === 0 && !showPictures) return null;

  return (
    <div className="flex flex-col gap-2.5" data-testid="home-filter">
      {showPictures && (
        <div className="flex gap-1.5" role="radiogroup" aria-label={t('pictureSync.shelfTitle')} data-testid="home-scope-pills">
          <button
            type="button"
            role="radio"
            aria-checked={scope === 'all'}
            data-testid="home-filter-all"
            onClick={() => onScopeChange('all')}
            className={`shrink-0 min-h-[40px] px-3.5 rounded-full text-[13px] ${scope === 'all' ? 'bg-ink text-inverse font-medium' : 'bg-page text-ink shadow-card'}`}
          >
            {t('cards.all')}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={scope === 'picture'}
            data-testid="home-filter-picture"
            onClick={() => onScopeChange('picture')}
            className={`shrink-0 min-h-[40px] px-3.5 rounded-full text-[13px] ${scope === 'picture' ? 'bg-ink text-inverse font-medium' : 'bg-page text-ink shadow-card'}`}
          >
            {t('pictureSync.tabPictures')} ({pictureCount})
          </button>
        </div>
      )}
      {scope !== 'picture' && showSearch && (
        <div className="relative flex items-center">
          <Search size={16} className="absolute left-3.5 text-mute pointer-events-none" />
          <input
            type="text"
            inputMode="search"
            value={query}
            onChange={e => onQueryChange(e.target.value)}
            placeholder={t('m.homeSearchPlaceholder')}
            aria-label={t('m.homeSearchPlaceholder')}
            data-testid="home-search-input"
            className="w-full h-11 pl-10 pr-11 rounded-xl bg-page border border-line text-[15px] text-ink placeholder:text-mute outline-none focus:border-ink"
          />
          {query && (
            <button
              type="button"
              aria-label={t('m.clearSearch')}
              onClick={() => onQueryChange('')}
              className="absolute right-0 w-11 h-11 flex items-center justify-center text-mute"
            >
              <X size={16} />
            </button>
          )}
        </div>
      )}

      {scope !== 'picture' && pills.length > 0 && (
        <div
          className="flex gap-1.5 overflow-x-auto pb-0.5"
          role="radiogroup"
          aria-label={t('deck.videoLang')}
          data-testid="home-lang-pills"
        >
          {pills.map(p => {
            const active = p === lang;
            const label = p === 'all'
              ? t('cards.all')
              : p === 'other'
                ? t('deck.unsorted')
                : phoneLangName(p, ui);
            return (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => onLangChange(p)}
                className={`shrink-0 min-h-[44px] px-3.5 rounded-full text-[13px] ${active ? 'bg-ink text-inverse font-medium' : 'bg-page text-ink shadow-card'}`}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const HomeFilterEmpty: React.FC<{ onClear: () => void }> = ({ onClear }) => {
  const t = useT();
  return (
    <div
      role="status"
      data-testid="home-filter-empty"
      className={`${sheet} shadow-card px-4 py-2 flex items-center justify-between gap-2 text-[14px] text-mute`}
    >
      <span>{t('m.homeNoMatch')}</span>
      <button
        type="button"
        onClick={onClear}
        className="min-h-[44px] px-2 text-[14px] font-medium text-accent shrink-0"
      >
        {t('m.homeClearFilter')}
      </button>
    </div>
  );
};
