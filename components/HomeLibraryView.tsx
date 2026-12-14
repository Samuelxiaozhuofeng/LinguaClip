// 「一键续学」首页点「全部素材」进入的素材库：类型筛选（沿用记忆的首页筛选）+ 按语言筛选（只在本次打开内有效）+
// 白纸清单，顺序与首页一致（最近练习从新到旧）。点任一条直接开练，「返回学习」回到大卡。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import type { VideoRecord } from '../types';
import { langName } from '../utils/deckLang';
import { useLang, useT } from '../utils/i18n';
import { Btn, Seg } from './ui';
import WeekStats from './WeekStats';
import type { HomeLayoutProps } from './HomeLayoutParts';
import type { UnifiedShelfEntry } from './HomeShelfHelpers';
import { langCounts, langFilterHidesNew, matchesLang, seenOf, type LangFilter, type LangSeen } from './HomeLibraryLang';
import ShelfList from './HomeShelfList';

const HomeLibraryView: React.FC<{
  entries: UnifiedShelfEntry[]; // already narrowed by the type filter
  allEntries: UnifiedShelfEntry[]; // every entry: which languages exist at all
  records: VideoRecord[];
  filterSeg: React.ReactNode;
  props: HomeLayoutProps;
  onBack: () => void;
  onShowAll: () => void; // reset the type filter
  typeEmpty: React.ReactNode; // the picked type has nothing at all: its own empty state (add buttons, podcast picker)
}> = ({ entries, allEntries, records, filterSeg, props, onBack, onShowAll, typeEmpty }) => {
  const t = useT();
  const uiLang = useLang();
  const [lang, setLang] = useState<LangFilter>('all');
  const langs = useMemo(() => langCounts(allEntries).map(([l]) => l), [allEntries]);
  const counts = useMemo(() => new Map(langCounts(entries)), [entries]);
  const activeLang: LangFilter = lang !== 'all' && langs.includes(lang) ? lang : 'all';
  const shown = useMemo(() => entries.filter(e => matchesLang(e, activeLang)), [entries, activeLang]);

  // Same rule as the type filter: a newly added item the language filter would hide brings back "all languages".
  // Also when an import finishes and turns out to be another language than the one picked.
  const seen = useRef<LangSeen | null>(null);
  useEffect(() => {
    if (langFilterHidesNew(seen.current, records, lang)) setLang('all');
    seen.current = seenOf(records);
  }, [records, lang]);

  return (
    <div className="max-w-[920px] mx-auto" data-library-view="">
      <div className="mb-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 min-w-0">
          <Btn size="sm" flat onClick={onBack}><ChevronLeft size={15} /> {t('home.libraryBack')}</Btn>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">{t('home.allMaterials')}</h1>
        </div>
        <span className="text-[13px] text-mute"><WeekStats remembered={props.remembered} onOpenArchive={props.onOpenArchive} /></span>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        {filterSeg}
        {langs.length > 1 && (
          <div role="group" aria-label={t('home.libraryLang')}>
            <Seg<LangFilter> size="sm" value={activeLang} onChange={setLang} options={[
              { value: 'all', label: t('home.libraryLangAll') },
              ...langs.map(l => ({ value: l, label: <span className="inline-flex items-center gap-1.5">{langName(l, uiLang, t('deck.unsorted'))}<span className="text-mute tabular-nums">{counts.get(l) ?? 0}</span></span> })),
            ]} />
          </div>
        )}
      </div>
      {entries.length === 0 ? typeEmpty : shown.length === 0 ? (
        <div className="rounded-2xl bg-page border border-line shadow-card py-14 flex flex-col items-center gap-4 text-center">
          <p className="text-[15px] font-medium text-ink">{t('home.libraryNoMatch')}</p>
          <Btn size="sm" onClick={() => { setLang('all'); onShowAll(); }}>{t('home.libraryShowAll')}</Btn>
        </div>
      ) : (
        <ShelfList entries={shown} props={props} label={t('home.allMaterials')} />
      )}
    </div>
  );
};

export default HomeLibraryView;
