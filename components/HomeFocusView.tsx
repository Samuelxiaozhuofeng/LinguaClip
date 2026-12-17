// 学习页首页「一键续学」（docs/stats.md）：只摆「上次学习」一张大卡 + 朱红「继续…」+「…」，
// 导入 / 生图中的条目在下方小清单里看进度与重试，最下面一个低调的「全部素材 N ›」入口。
import React from 'react';
import { ChevronRight, List } from 'lucide-react';
import { useT } from '../utils/i18n';
import { Btn } from './ui';
import { CoverRing, EntryShell, LeadCtaBtn, ProgressTrack, type HomeLayoutProps } from './HomeLayoutParts';
import { entryRecord, type UnifiedShelfEntry } from './HomeShelfHelpers';
import ShelfList from './HomeShelfList';

const HomeFocusView: React.FC<{
  lead: UnifiedShelfEntry | undefined;
  pending: UnifiedShelfEntry[]; // importing / failed / picture still generating: never the lead
  thumbs: UnifiedShelfEntry[];
  total: number;
  props: HomeLayoutProps;
  onOpenLibrary: () => void;
  extraLink?: React.ReactNode; // beside 「全部素材」: the YouTube playlists entry (docs/youtube.md「播放清单」)
}> = ({ lead, pending, thumbs, total, props, onOpenLibrary, extraLink }) => {
  const t = useT();
  const heading = !lead ? 'home.focusPreparing'
    : lead.kind === 'single' && props.finished(entryRecord(lead)) ? 'home.focusAgain' : 'home.focusLast';

  return (
    <div className="max-w-[1000px] mx-auto pt-2">
      <h1 className="mb-4 text-[22px] font-semibold tracking-[-0.02em] text-ink">{t(heading)}</h1>
      {lead && (
        <EntryShell entry={lead} lead props={props}>
          {(item) => (
            <section {...item.dataAttr} data-focus-lead="" className="relative bg-page border border-line rounded-[19px] shadow-card">
              <button
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                disabled={item.disabled}
                onClick={item.onOpen}
                className="relative block w-full aspect-[21/9] max-h-[380px] rounded-t-[19px] overflow-hidden disabled:cursor-default"
              >
                {item.renderCover('w-full h-full', <>
                  <CoverRing rounded="rounded-t-[19px]" />
                  {item.pct !== null && <span className="absolute inset-x-0 bottom-0"><ProgressTrack pct={item.pct} className="h-1 !rounded-none" /></span>}
                </>)}
              </button>
              <div className="flex flex-col sm:flex-row sm:items-center gap-4 px-6 sm:px-7 py-5">
                <div className="min-w-0 flex-1">
                  <button type="button" disabled={item.disabled} onClick={item.onOpen} tabIndex={-1} className="block w-full min-w-0 text-left disabled:cursor-default">
                    {item.kicker && <p className="mb-1 text-xs text-mute truncate">{item.kicker}</p>}
                    <h2 className="text-[24px] font-semibold tracking-[-0.02em] leading-snug text-ink truncate" title={item.title}>{item.title}</h2>
                    {item.meta && <p className="mt-1 text-[13px] text-mute truncate">{item.meta}</p>}
                  </button>
                  {item.errorFooter && <div className="min-w-0">{item.errorFooter}</div>}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {item.tocAction && <Btn size="sm" flat onClick={item.tocAction.onClick}><List size={14} /> {item.tocAction.label}</Btn>}
                  {item.unvisitedMarks && item.onReplayMarks && (
                    <Btn size="lg" onClick={item.onReplayMarks} className="!h-12 !px-5 !text-[14px]">
                      {t('home.replayMarksBtn', { n: item.unvisitedMarks })}
                    </Btn>
                  )}
                  <LeadCtaBtn label={item.openLabel} disabled={item.disabled} onClick={item.onOpen} className="h-12 px-6 pl-5 rounded-full text-[15px]" />
                  {item.more}
                </div>
              </div>
            </section>
          )}
        </EntryShell>
      )}
      {pending.length > 0 && (
        <div className={lead ? 'mt-5' : ''}>
          <ShelfList entries={pending} props={props} label={t('home.focusPreparing')} />
        </div>
      )}
      <div className="mt-8 flex flex-wrap items-center justify-center gap-2">
        <button
          type="button"
          onClick={onOpenLibrary}
          className="press inline-flex items-center gap-3 h-11 pl-2 pr-3 rounded-full text-sm font-medium text-ink hover:bg-shade transition-colors"
        >
          {thumbs.length > 0 && (
            <span className="flex -space-x-2" aria-hidden="true">
              {thumbs.map(e => (
                <EntryShell key={e.kind === 'book' ? e.bookId : e.record.id} entry={e} props={props}>
                  {(item) => <span className="block w-10 h-[26px] rounded-md overflow-hidden ring-2 ring-paper">{item.renderCover('w-full h-full rounded-md')}</span>}
                </EntryShell>
              ))}
            </span>
          )}
          {t('home.allMaterials')}
          <span className="text-mute tabular-nums">{total}</span>
          <ChevronRight size={15} className="text-mute" />
        </button>
        {extraLink}
      </div>
    </div>
  );
};

export default HomeFocusView;
