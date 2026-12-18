// 学习页主体编排（docs/stats.md「桌面学习页」）：按学习语言范围、固定 / 移出 / 归档 / 看完挑出大封面与下面的行，
// 在首页与素材库之间切换；新加或刚导入完的素材被当前筛选挡住时，相应筛选自动回「全部」。
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import type { VideoRecord } from '../types';
import { langName } from '../utils/deckLang';
import { useLang, useT } from '../utils/i18n';
import { setHomeLang } from '../utils/homeShelfPrefs';
import { Seg } from './ui';
import type { HomeLayoutProps } from './HomeLayoutParts';
import { entryRecord, type UnifiedShelfEntry } from './HomeShelfHelpers';
import { langCounts, langFilterHidesNew, matchesLang, seenOf, type LangFilter, type LangSeen } from './HomeLibraryLang';
import { fitsWay, idOf, libraryHidesNew, libraryMatches, orderRows, pickCoverLead, wayAct, type LibFilter } from './homeShelfPick';
import type { HomeNav, LibScope } from './homeNav';
import type { useHomeShelf } from './useHomeShelf';
import type { RowAct } from './HomeShelfList';
import HomeFocusView from './HomeFocusView';
import HomeLibraryView from './HomeLibraryView';

const HomeMain: React.FC<{
  shelf: ReturnType<typeof useHomeShelf>;
  nav: HomeNav;
  patchNav: (p: Partial<HomeNav>) => void;
  allEntries: UnifiedShelfEntry[];
  entries: UnifiedShelfEntry[]; // narrowed by the type filter (library only)
  records: VideoRecord[];
  isPending: (e: UnifiedShelfEntry) => boolean;
  finished: (v: VideoRecord) => boolean;
  props: HomeLayoutProps;
  filterSeg: React.ReactNode;
  typeEmpty: React.ReactNode;
  extraLink: React.ReactNode;
  onResetType: () => void;
}> = ({ shelf, nav, patchNav, allEntries, entries, records, isPending, finished, props, filterSeg, typeEmpty, extraLink, onResetType }) => {
  const t = useT();
  const uiLang = useLang();
  const langs = useMemo(() => langCounts(allEntries).map(([l]) => l), [allEntries]);
  const homeLang: LangFilter = langs.length > 1 && shelf.prefs.lang !== 'all' && langs.includes(shelf.prefs.lang) ? shelf.prefs.lang : 'all';
  const libLang: LangFilter = nav.libLang !== 'all' && langs.includes(nav.libLang) ? nav.libLang : 'all';
  const facts = useMemo(() => ({ marks: shelf.marks, done: shelf.done, arch: shelf.arch, kept: shelf.kept }), [shelf.marks, shelf.done, shelf.arch, shelf.kept]);
  const libFilter: LibFilter = { lang: libLang, scope: nav.scope, query: nav.query };

  // Never let a filter hide something just added, or an import that just finished in another language.
  const seen = useRef<LangSeen | null>(null);
  const navRef = useRef(nav);
  navRef.current = nav;
  useEffect(() => {
    const prev = seen.current;
    if (langFilterHidesNew(prev, records, homeLang)) setHomeLang('all');
    if (prev) {
      const fresh = records.filter(v => !prev.ids.has(v.id) || (!v.importJob && !prev.ready.has(v.id)));
      const n = navRef.current;
      if (fresh.length && libraryHidesNew(fresh, { lang: n.libLang, scope: n.scope, query: n.query }, facts)) patchNav({ libLang: 'all', scope: 'all', query: '' });
    }
    seen.current = seenOf(records);
  }, [records]); // eslint-disable-line react-hooks/exhaustive-deps

  const onHome = useMemo(() => allEntries.filter(e => !isPending(e) && !(e.kind === 'single' && shelf.off(e.record.id)) && matchesLang(e, homeLang)),
    [allEntries, isPending, shelf, homeLang]);
  const lead = pickCoverLead(onHome, { picked: nav.picked[homeLang], pinnedAt: shelf.pinnedAt, done: shelf.done, finished, kept: shelf.kept });
  const rows = orderRows(onHome.filter(e => e !== lead), shelf.pinnedAt)
    .filter(e => fitsWay(e, nav.way, shelf.stateOf)).slice(0, nav.way === 'recent' ? 2 : 6);
  const scoped = records.filter(v => homeLang === 'all' || matchesLang({ kind: 'single', record: v, lastPracticed: 0 }, homeLang));

  const rowAct = (only: ReturnType<typeof wayAct>) => (e: UnifiedShelfEntry): RowAct | null => {
    if (e.kind === 'book') return null;
    const a = shelf.actsFor(e.record, only)[0];
    return a ? { label: a.label, run: a.run } : null;
  };
  const rowTags = (e: UnifiedShelfEntry) => {
    if (e.kind === 'book') return null;
    const id = e.record.id, n = shelf.marks(id);
    return [shelf.done(id) ? t(e.record.podcast ? 'shelf.listened' : 'shelf.watched') : '', shelf.pinnedAt(id) !== undefined ? t('shelf.pinnedTag') : '',
      shelf.arch(id) ? t('shelf.archivedTag') : '', n ? t('shelf.marksTag', { n }) : '',
      shelf.keptStates.get(id) === 'kept' ? t('shelf.keptTag') : shelf.keptStates.get(id) === 'unknown' ? t('shelf.keepUnknownTag') : ''].filter(Boolean).join(' · ') || null;
  };
  const matches = useCallback((e: UnifiedShelfEntry) => libraryMatches(e, libFilter, facts), [libFilter.lang, libFilter.scope, libFilter.query, facts]); // eslint-disable-line react-hooks/exhaustive-deps
  const openLibrary = (scope: LibScope) => {
    if (scope !== 'all') onResetType(); // totals on the cover include every type
    patchNav({ library: true, scope, libLang: homeLang, query: '' });
  };

  if (nav.library) {
    return (
      <HomeLibraryView entries={entries} allEntries={allEntries} filterSeg={filterSeg} lang={libLang} scope={nav.scope} query={nav.query}
        onChange={p => patchNav(p)} matches={matches} rowAct={rowAct(nav.scope === 'marks' ? 'replay' : null)} rowTags={rowTags} props={props} hasKept={shelf.keptStates.size > 0} isKept={shelf.kept}
        onBack={() => { if (langs.length > 1) setHomeLang(libLang); patchNav({ library: false }); }}
        onShowAll={() => { onResetType(); patchNav({ libLang: 'all', scope: 'all', query: '' }); }} typeEmpty={typeEmpty} />
    );
  }

  const leadRec = lead?.kind === 'single' ? lead.record : undefined;
  const langSeg = langs.length > 1 ? (
    <div role="group" aria-label={t('shelf.langScope')} data-home-lang="">
      <Seg<LangFilter> size="sm" value={homeLang} onChange={setHomeLang} options={[
        { value: 'all', label: t('shelf.langAll') },
        ...langs.map(l => ({ value: l, label: langName(l, uiLang, t('deck.unsorted')) })),
      ]} />
    </div>
  ) : null;
  return (
    <HomeFocusView
      lead={lead} leadActs={leadRec ? shelf.actsFor(leadRec) : []}
      leadNote={!leadRec ? undefined : shelf.kept(leadRec.id) ? t('shelf.keptTag') // only kept sound left: no「继续看剧」line (docs/keep-audio.md §5)
        : shelf.done(leadRec.id) ? t(leadRec.podcast ? 'shelf.listened' : 'shelf.coverDone') : undefined}
      rows={rows} way={nav.way} picker={nav.picker} onWay={way => patchNav({ way })} onPicker={picker => patchNav({ picker })}
      rowAct={rowAct(wayAct(nav.way))} rowTags={rowTags}
      onTitle={e => (nav.way !== 'recent' ? null : {
        run: () => { patchNav({ picked: { ...nav.picked, [homeLang]: idOf(e) } }); window.scrollTo({ top: 0, behavior: 'smooth' }); },
        title: t('shelf.pickTitle', { title: entryRecord(e).displayName }),
      })}
      pending={allEntries.filter(isPending)} langSeg={langSeg}
      markTotal={scoped.reduce((n, v) => n + shelf.marks(v.id), 0)} archived={scoped.filter(v => shelf.arch(v.id)).length}
      props={props} onOpenLibrary={openLibrary} extraLink={extraLink}
    />
  );
};

export default HomeMain;
