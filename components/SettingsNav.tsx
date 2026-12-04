import React, { useRef } from 'react';
import { Search, X } from 'lucide-react';
import { useT } from '../utils/i18n';
import { PAGE_BY_ID, SETTINGS_PAGES, type SettingsIndexItem, type SettingsPageId } from './settingsIndex';
import { SettingsCard } from './SettingsRows';

// Left directory (~156px on >=768px, horizontal scrollable capsules on <768px) + IME-safe search box.
export const SettingsNav: React.FC<{
  activePage: SettingsPageId;
  searching: boolean;
  aiReady: boolean;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onSelectPage: (page: SettingsPageId) => void;
  onQueryChange: (q: string) => void;
  onClearSearch: () => void;
}> = ({ activePage, searching, aiReady, searchInputRef, onSelectPage, onQueryChange, onClearSearch }) => {
  const t = useT();
  const composingRef = useRef(false);

  const dailyPages = SETTINGS_PAGES.filter(p => p.group === 'daily');
  const connectPages = SETTINGS_PAGES.filter(p => p.group === 'connect');

  const renderSidebarBtn = (p: (typeof SETTINGS_PAGES)[number]) => {
    const on = !searching && activePage === p.id;
    return (
      <button
        key={p.id}
        type="button"
        aria-current={on ? 'page' : undefined}
        onClick={() => onSelectPage(p.id)}
        className={`w-full px-2.5 py-2 rounded-xl text-[13px] flex items-center justify-between gap-2 text-left transition-colors ${
          on ? 'bg-page text-ink font-semibold shadow-card' : 'text-ink/80 hover:bg-shade hover:text-ink'
        }`}
      >
        <span className="truncate">{t(p.titleKey)}</span>
        {p.aiDot && !aiReady && (
          <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" title={t('settingsAI.dotTitle')} aria-hidden />
        )}
      </button>
    );
  };

  return (
    <aside className="w-full md:w-[156px] md:shrink-0 md:sticky md:top-4 md:self-start space-y-2.5">
      {/* Uncontrolled input + composition guard: never re-renders while Chinese IME is composing. */}
      <div className="relative">
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" aria-hidden />
        <input
          ref={searchInputRef}
          type="text"
          defaultValue=""
          placeholder={t('settings.searchPlaceholder')}
          aria-label={t('settings.searchPlaceholder')}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={e => {
            composingRef.current = false;
            onQueryChange(e.currentTarget.value);
          }}
          onChange={e => {
            if (!composingRef.current) onQueryChange(e.currentTarget.value);
          }}
          className="flat w-full h-9 pl-8 pr-7 text-xs text-ink placeholder:text-mute focus:border-accent"
        />
        {searching && (
          <button
            type="button"
            onClick={onClearSearch}
            title={t('settings.searchClear')}
            aria-label={t('settings.searchClear')}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-mute hover:text-ink"
          >
            <X size={13} />
          </button>
        )}
      </div>

      {/* Wide screens (>= 768px): grouped vertical directory */}
      <div role="region" aria-label={t('nav.settings')} className="hidden md:block space-y-3">
        <div>
          <div className="px-2.5 pb-1 text-[11px] font-semibold text-mute">{t('settings.nav.daily')}</div>
          <div className="space-y-0.5">{dailyPages.map(renderSidebarBtn)}</div>
        </div>
        <div>
          <div className="px-2.5 pb-1 text-[11px] font-semibold text-mute">{t('settings.nav.connect')}</div>
          <div className="space-y-0.5">{connectPages.map(renderSidebarBtn)}</div>
        </div>
      </div>

      {/* Narrow screens (< 768px): single horizontal scrollable row of capsules */}
      <div role="region" aria-label={t('nav.settings')} className="flex md:hidden items-center gap-1.5 overflow-x-auto pb-1 -mx-1 px-1">
        {SETTINGS_PAGES.map(p => {
          const on = !searching && activePage === p.id;
          return (
            <button
              key={p.id}
              type="button"
              aria-current={on ? 'page' : undefined}
              onClick={() => onSelectPage(p.id)}
              className={`shrink-0 whitespace-nowrap px-3 py-1.5 rounded-full text-xs inline-flex items-center gap-1.5 transition-colors border ${
                on
                  ? 'bg-page text-ink font-semibold shadow-card border-line'
                  : 'bg-shade text-mute hover:text-ink border-transparent'
              }`}
            >
              {t(p.titleKey)}
              {p.aiDot && !aiReady && (
                <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" title={t('settingsAI.dotTitle')} aria-hidden />
              )}
            </button>
          );
        })}
      </div>
    </aside>
  );
};

// Highlight matching substring(s) in result labels without dangerouslySetInnerHTML.
function highlightText(text: string, query: string): React.ReactNode {
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return text;
  const escaped = tokens.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  return parts.map((part, i) =>
    i % 2 === 1
      ? <mark key={i} className="bg-accent-soft text-accent rounded px-0.5">{part}</mark>
      : <React.Fragment key={i}>{part}</React.Fragment>,
  );
}

export const SettingsSearchResults: React.FC<{
  query: string;
  results: SettingsIndexItem[];
  onPick: (item: SettingsIndexItem) => void;
}> = ({ query, results, onPick }) => {
  const t = useT();
  if (results.length === 0) {
    return (
      <SettingsCard className="py-10 text-center">
        <p className="text-sm text-mute">{t('settings.searchEmpty', { q: query.trim() })}</p>
      </SettingsCard>
    );
  }
  return (
    <SettingsCard title={t('settings.searchFound', { n: results.length })}>
      <div className="divide-y divide-line">
        {results.map(item => {
          const pageLabel = t(PAGE_BY_ID[item.page].titleKey);
          const cardLabel = t(item.cardKey);
          const titleLabel = t(item.titleKey);
          const crumb = cardLabel === pageLabel || cardLabel === titleLabel ? pageLabel : `${pageLabel} › ${cardLabel}`;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onPick(item)}
              className="w-full py-3 first:pt-1 last:pb-1 text-left flex items-center justify-between gap-3 group hover:bg-shade/60 -mx-2 px-2 rounded-xl transition-colors"
            >
              <div className="min-w-0">
                <div className="text-xs text-mute">
                  {crumb} · <span className="text-sm font-medium text-ink">{highlightText(titleLabel, query)}</span>
                </div>
                {item.hintKey && !/\{\w+\}/.test(t(item.hintKey)) && (
                  <p className="mt-0.5 text-xs text-mute truncate">{highlightText(t(item.hintKey), query)}</p>
                )}
              </div>
              <span className="text-xs text-mute group-hover:text-accent shrink-0">→</span>
            </button>
          );
        })}
      </div>
    </SettingsCard>
  );
};
