// 首页样式 V3「左右工作台」：左侧固定 336px「正在练」竖卡 + 右侧筛选胶囊与清爽无框清单；窄屏（< lg）退成上下排列。
import React from 'react';
import { Layers, List } from 'lucide-react';
import { useT } from '../utils/i18n';
import { Btn } from './ui';
import WeekStats from './WeekStats';
import {
  CoverHoverPlay,
  CoverRing,
  EntryShell,
  LeadCtaBtn,
  LeadTicks,
  ProgressTrack,
  SeriesBadge,
  type HomeLayoutProps,
  shelfOpenName,
} from './HomeLayoutParts';

const HomeWorkbenchView: React.FC<HomeLayoutProps> = (props) => {
  const t = useT();
  return (
    <div>
      <div className={props.leadEntry ? 'grid grid-cols-1 lg:grid-cols-[336px_minmax(0,1fr)] gap-6 lg:gap-9 items-start' : 'flex flex-col'}>
        {props.leadEntry && (
          <aside className="lg:sticky lg:top-4 min-w-0">
            <EntryShell entry={props.leadEntry} lead props={props}>
              {(item) => (
                <section
                  {...item.dataAttr}
                  className="group relative z-[25] flex flex-col sm:flex-row sm:items-center lg:flex-col lg:items-stretch gap-3.5 sm:gap-5 lg:gap-3.5 p-3.5 bg-page border border-line rounded-[20px] shadow-card hover:border-faint transition-all"
                >
                  <div className="w-full sm:w-[184px] lg:w-full aspect-video sm:h-[104px] lg:h-auto shrink-0">
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-hidden="true"
                      disabled={item.disabled}
                      onClick={item.onOpen}
                      className="block w-full h-full rounded-xl overflow-hidden disabled:cursor-default"
                    >
                      {item.renderCover('w-full h-full rounded-xl', <CoverRing rounded="rounded-xl" />)}
                    </button>
                  </div>
                  <div className="flex-1 min-w-0 flex flex-col gap-2 px-0.5">
                    <button
                      type="button"
                      disabled={item.disabled}
                      onClick={item.onOpen}
                      className="block w-full min-w-0 text-left disabled:cursor-default"
                    >
                      {item.kicker && <p className="mb-0.5 text-xs text-mute truncate">{item.kicker}</p>}
                      <h2 className="text-lg lg:text-[19px] font-semibold tracking-[-0.02em] leading-snug text-ink truncate lg:whitespace-normal lg:line-clamp-2" title={item.title}>
                        {item.title}
                      </h2>
                    </button>
                    <div className="flex flex-col gap-1.5 pt-0.5">
                      <LeadTicks pos={item.leadPos} pct={item.pct ?? 0} stretch />
                      <div className="flex items-center justify-between gap-2 text-xs text-mute min-w-0">
                        <span className="truncate">{item.meta}</span>
                        {item.pct !== null && <span className="shrink-0 tabular-nums">{item.pct}%</span>}
                      </div>
                      {item.errorFooter && <div className="min-w-0 [&>p]:mt-0.5">{item.errorFooter}</div>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 lg:w-full lg:pt-0.5">
                    <LeadCtaBtn
                      label={item.openLabel}
                      disabled={item.disabled}
                      onClick={item.onOpen}
                      className="h-10 lg:h-[42px] px-4 lg:flex-1 rounded-full lg:rounded-xl text-[13.5px] lg:text-sm"
                    />
                    {item.tocAction && (
                      <Btn size="sm" flat onClick={item.tocAction.onClick} className="lg:h-[42px] lg:px-3 lg:rounded-xl lg:border lg:border-line">
                        <List size={14} /> {item.tocAction.label}
                      </Btn>
                    )}
                    {item.seriesLeadAction && (
                      <Btn size="sm" flat onClick={item.seriesLeadAction.onClick} className="lg:h-[42px] lg:px-3 lg:rounded-xl lg:border lg:border-line">
                        <Layers size={14} /> {item.seriesLeadAction.label}
                      </Btn>
                    )}
                    {item.more && (
                      <div className="lg:[&>div>button]:h-[42px] lg:[&>div>button]:w-[42px] lg:[&>div>button]:rounded-xl lg:[&>div>button]:border lg:[&>div>button]:border-line">
                        {item.more}
                      </div>
                    )}
                  </div>
                </section>
              )}
            </EntryShell>
          </aside>
        )}

        <section className="min-w-0 flex flex-col" aria-label={t(props.shelfHeading)}>
          {props.filterSeg && (
            <div className="mb-3.5 flex items-center justify-between gap-3 flex-wrap">
              {props.filterSeg}
            </div>
          )}

          <div className="pb-2.5 mb-1.5 border-b border-line/70 flex items-baseline justify-between gap-3 text-[13px] text-mute">
            <span className="font-semibold text-ink">{t(props.shelfHeading)}</span>
            <WeekStats remembered={props.remembered} onOpenArchive={props.onOpenArchive} />
          </div>

          {props.shelfEntries.length === 0 ? (
            <p className="py-2 text-sm text-mute">{t(props.onlyOneKey)}</p>
          ) : (
            <ul className="list-none flex flex-col gap-0.5 -mx-2.5">
              {props.shelfEntries.map(entry => (
                <EntryShell key={entry.kind === 'book' ? entry.bookId : entry.kind === 'series' ? `series:${entry.id}` : entry.record.id} entry={entry} props={props}>
                  {(item) => (
                    <li
                      {...item.dataAttr}
                      className="group relative flex items-center gap-3.5 px-2.5 py-[9px] rounded-xl transition-all hover:bg-page hover:shadow-card focus-within:bg-page focus-within:shadow-card hover:z-10 focus-within:z-20"
                    >
                      <div className="relative w-[88px] h-[50px] shrink-0">
                        {item.isSeries && <span aria-hidden="true" className="absolute -top-[3.5px] left-2 right-2 h-[5px] rounded-t bg-faint/70" />}
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-hidden="true"
                          disabled={item.disabled}
                          onClick={item.onOpen}
                          className="relative block w-full h-full rounded-lg overflow-hidden disabled:cursor-default"
                        >
                          {item.renderCover('w-full h-full rounded-lg', <>
                            <CoverRing rounded="rounded-lg" />
                            {!item.disabled && <CoverHoverPlay accent />}
                          </>)}
                        </button>
                      </div>
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          disabled={item.disabled}
                          onClick={item.onOpen}
                          aria-label={shelfOpenName(item)}
                          className="block w-full min-w-0 text-left disabled:cursor-default"
                        >
                          {item.kicker && <p className="text-[11px] text-mute truncate">{item.kicker}</p>}
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className={`text-sm font-medium leading-snug truncate ${item.disabled ? 'text-mute' : 'text-ink'}`} title={item.title}>
                              {item.title}
                            </span>
                            {item.seriesBadge && <SeriesBadge label={item.seriesBadge} />}
                          </div>
                          {item.meta && <p className="mt-0.5 text-xs text-mute truncate">{item.meta}</p>}
                        </button>
                        {item.errorFooter && <div className="min-w-0 [&>p]:mt-0.5">{item.errorFooter}</div>}
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        {item.tocAction && (
                          <button
                            type="button"
                            onClick={item.tocAction.onClick}
                            className="h-[25px] px-2 rounded-md border border-line bg-transparent text-mute hover:bg-shade hover:text-ink text-[11px] font-medium transition-colors"
                          >
                            {item.tocAction.label}
                          </button>
                        )}
                        {item.pct !== null && (
                          <ProgressTrack pct={item.pct} tone={item.importing ? 'mute' : 'accent'} className="hidden sm:block w-[72px] h-[3.5px] shrink-0" />
                        )}
                        {item.more ? (
                          <div className="opacity-35 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                            {item.more}
                          </div>
                        ) : (
                          <span className="w-8 shrink-0" aria-hidden="true" />
                        )}
                      </div>
                    </li>
                  )}
                </EntryShell>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
};

export default HomeWorkbenchView;
