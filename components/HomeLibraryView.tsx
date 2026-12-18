// 学习页「素材库」：语言（贯穿首页的学习范围）× 类型 × 范围（全部 / 有标记 / 已看完 / 已归档）× 标题与字幕搜索；
// 顺序 = 固定在前、最近练习从新到旧；点行或行尾动作直达，「…」管理。筛选只在这一轮学习页内记住（components/homeNav.ts）。
import React, { useMemo, useState } from 'react';
import { ChevronLeft, Search } from 'lucide-react';
import { langName } from '../utils/deckLang';
import { useLang, useT } from '../utils/i18n';
import { Btn, Seg, inputCls } from './ui';
import WeekStats from './WeekStats';
import type { HomeLayoutProps } from './HomeLayoutParts';
import type { UnifiedShelfEntry } from './HomeShelfHelpers';
import { langCounts, type LangFilter } from './HomeLibraryLang';
import ShelfList, { type RowAct } from './HomeShelfList';
import type { LibScope } from './homeNav';
import KeepReleaseBatch from './KeepReleaseBatch';
import { canKeepRelease } from './useKeepRelease';

const SCOPES: LibScope[] = ['all', 'marks', 'done', 'arch', 'kept'];

const HomeLibraryView: React.FC<{
  entries: UnifiedShelfEntry[]; // already narrowed by the type filter
  allEntries: UnifiedShelfEntry[]; // every entry: which languages exist at all
  filterSeg: React.ReactNode;
  lang: LangFilter; scope: LibScope; query: string;
  onChange: (patch: { libLang?: LangFilter; scope?: LibScope; query?: string }) => void;
  matches: (e: UnifiedShelfEntry) => boolean;
  rowAct: (e: UnifiedShelfEntry) => RowAct | null;
  rowTags: (e: UnifiedShelfEntry) => string | null;
  props: HomeLayoutProps;
  hasKept: boolean; // some item only has kept original sound left: offer that scope
  isKept: (id: string) => boolean; // for the bulk "keep original sound, free space" list (docs/keep-audio.md §6)
  onBack: () => void;
  onShowAll: () => void; // every filter back to "all"
  typeEmpty: React.ReactNode; // the picked type has nothing at all: its own empty state (add buttons, podcast picker)
}> = ({ entries, allEntries, filterSeg, lang, scope, query, onChange, matches, rowAct, rowTags, props, hasKept, isKept, onBack, onShowAll, typeEmpty }) => {
  const t = useT();
  const uiLang = useLang();
  const langs = useMemo(() => langCounts(allEntries).map(([l]) => l), [allEntries]);
  const shown = useMemo(() => entries.filter(matches), [entries, matches]);
  const [bulk, setBulk] = useState(false);
  const filterKey = useMemo(() => JSON.stringify([lang, scope, query, entries.map(e => (e.kind === 'single' ? e.record.id : e.bookId))]), [lang, scope, query, entries]);
  const releasable = useMemo(() => shown.flatMap(e => (e.kind === 'single' && canKeepRelease(e.record, isKept(e.record.id)) ? [e.record] : [])), [shown, isKept]);

  return (
    <div className="max-w-[920px] mx-auto" data-library-view="">
      <div className="mb-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 min-w-0">
          <Btn size="sm" flat onClick={onBack}><ChevronLeft size={15} /> {t('home.libraryBack')}</Btn>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">{t('shelf.library')}</h1>
        </div>
        <span className="text-[13px] text-mute"><WeekStats remembered={props.remembered} onOpenArchive={props.onOpenArchive} /></span>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        {langs.length > 1 && (
          <div role="group" aria-label={t('home.libraryLang')}>
            <Seg<LangFilter> size="sm" value={lang} onChange={v => onChange({ libLang: v })} options={[
              { value: 'all', label: t('home.libraryLangAll') },
              ...langs.map(l => ({ value: l, label: langName(l, uiLang, t('deck.unsorted')) })),
            ]} />
          </div>
        )}
        <label className="relative flex-1 min-w-[200px]">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-mute pointer-events-none" />
          <input type="search" value={query} onChange={e => onChange({ query: e.target.value })} placeholder={t('shelf.search')}
            aria-label={t('shelf.search')} data-library-search="" className={`${inputCls} !h-9 !pl-9 w-full`} />
        </label>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        {filterSeg}
        {releasable.length > 0 && !bulk && <Btn size="sm" flat className="ml-auto" data-keep-bulk="" onClick={() => setBulk(true)}>{t('keepRel.batch')}</Btn>}
        <Seg<LibScope> size="sm" value={scope} onChange={v => onChange({ scope: v })} options={SCOPES.filter(s => s !== 'kept' || hasKept || scope === 'kept').map(s => ({ value: s, label: t(`shelf.scope_${s}`) }))} />
      </div>
      {bulk ? <KeepReleaseBatch records={releasable} filterKey={filterKey} onExit={() => setBulk(false)} /> : entries.length === 0 ? typeEmpty : shown.length === 0 ? (
        <div className="rounded-2xl bg-page border border-line shadow-card py-14 flex flex-col items-center gap-4 text-center">
          <p className="text-[15px] font-medium text-ink">{t('shelf.noMatch')}</p>
          <Btn size="sm" onClick={onShowAll}>{t('home.libraryShowAll')}</Btn>
        </div>
      ) : (
        <ShelfList entries={shown} props={props} label={t('shelf.library')} act={rowAct} tags={rowTags} />
      )}
    </div>
  );
};

export default HomeLibraryView;
