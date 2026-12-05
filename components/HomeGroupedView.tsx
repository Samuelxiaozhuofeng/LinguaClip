// 首页样式 V1「分组列表」：920px 居中单栏、紧凑横卡主推与朱红主钮、下方带内缩细线的白纸分组清单与右侧对齐进度列。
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

const HomeGroupedView: React.FC<HomeLayoutProps> = (props) => {
  const t = useT();
  return (
    <div className="max-w-[920px] mx-auto">
      {props.leadEntry && (
        <EntryShell entry={props.leadEntry} lead props={props}>
          {(item) => (
            <section
              {...item.dataAttr}
              className="group relative z-[25] flex flex-col sm:flex-row sm:items-center gap-4 sm:gap-5 p-3.5 sm:pr-[18px] bg-page border border-line rounded-[18px] shadow-card hover:border-faint hover:-translate-y-px transition-all"
            >
              <div className="w-full sm:w-[184px] aspect-video sm:h-[104px] shrink-0">
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden="true"
                  disabled={item.disabled}
                  onClick={item.onOpen}
                  className="block w-full h-full rounded-[11px] overflow-hidden disabled:cursor-default"
                >
                  {item.renderCover('w-full h-full rounded-[11px]', <CoverRing rounded="rounded-[11px]" />)}
                </button>
              </div>
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  disabled={item.disabled}
                  onClick={item.onOpen}
                  className="block w-full min-w-0 text-left disabled:cursor-default"
                >
                  {item.kicker && <p className="mb-1 text-xs text-mute truncate">{item.kicker}</p>}
                  <h2 className="text-lg font-semibold tracking-[-0.02em] leading-snug text-ink truncate" title={item.title}>
                    {item.title}
                  </h2>
                  <div className="mt-1.5 flex items-center gap-3 min-w-0 text-[12.5px] text-mute">
                    <LeadTicks pos={item.leadPos} pct={item.pct ?? 0} />
                    <span className="truncate">{item.meta}</span>
                  </div>
                </button>
                {item.errorFooter && <div className="min-w-0">{item.errorFooter}</div>}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {item.tocAction && (
                  <Btn size="sm" flat onClick={item.tocAction.onClick}>
                    <List size={14} /> {item.tocAction.label}
                  </Btn>
                )}
                {item.seriesLeadAction && (
                  <Btn size="sm" flat onClick={item.seriesLeadAction.onClick}>
                    <Layers size={14} /> {item.seriesLeadAction.label}
                  </Btn>
                )}
                <LeadCtaBtn
                  label={item.openLabel}
                  disabled={item.disabled}
                  onClick={item.onOpen}
                  className="h-10 px-[18px] pl-[15px] rounded-full text-[13.5px]"
                />
                {item.more}
              </div>
            </section>
          )}
        </EntryShell>
      )}

      <div className="mt-7 mb-2.5 px-0.5 flex items-baseline justify-between gap-4 text-[13px] text-mute">
        <span className="font-semibold text-ink tracking-[-0.01em]">{t(props.shelfHeading)}</span>
        <WeekStats remembered={props.remembered} onOpenArchive={props.onOpenArchive} />
      </div>

      {props.shelfEntries.length === 0 ? (
        <p className="py-2 text-sm text-mute">{t(props.onlyOneKey)}</p>
      ) : (
        <section className="rounded-2xl bg-page border border-line shadow-card" aria-label={t(props.shelfHeading)}>
          <ul className="list-none">
            {props.shelfEntries.map(entry => (
              <EntryShell key={entry.kind === 'book' ? entry.bookId : entry.kind === 'series' ? `series:${entry.id}` : entry.record.id} entry={entry} props={props}>
                {(item) => (
                  <li
                    {...item.dataAttr}
                    className="group relative flex items-center gap-4 px-3.5 py-[11px] first:rounded-t-[15px] last:rounded-b-[15px] transition-colors hover:bg-shade/70 focus-within:bg-shade/70 hover:z-10 focus-within:z-20 [&+&]:before:content-[''] [&+&]:before:absolute [&+&]:before:top-0 [&+&]:before:left-[122px] [&+&]:before:right-4 [&+&]:before:h-px [&+&]:before:bg-line/70"
                  >
                    <div className="relative w-[92px] h-[52px] shrink-0">
                      {item.isSeries && <span aria-hidden="true" className="absolute -top-1 left-2 right-2 h-1.5 rounded-t bg-faint/70" />}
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
                          {!item.disabled && <CoverHoverPlay />}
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
                        {item.kicker && <p className="text-[11.5px] text-mute truncate">{item.kicker}</p>}
                        <div className="flex items-center gap-2 min-w-0">
                          <span className={`text-sm font-medium leading-snug truncate ${item.disabled ? 'text-mute' : 'text-ink'}`} title={item.title}>
                            {item.title}
                          </span>
                          {item.seriesBadge && <SeriesBadge label={item.seriesBadge} />}
                        </div>
                        {item.meta && <p className="mt-0.5 text-xs text-mute truncate">{item.meta}</p>}
                      </button>
                      {item.errorFooter && <div className="min-w-0 [&>p]:mt-0.5">{item.errorFooter}</div>}
                    </div>
                    <div className="flex items-center gap-3.5 shrink-0">
                      {item.tocAction && (
                        <button
                          type="button"
                          onClick={item.tocAction.onClick}
                          className="h-[26px] px-2.5 rounded-[7px] border border-line bg-transparent text-mute hover:bg-shade hover:text-ink text-[11.5px] font-medium inline-flex items-center gap-1 transition-colors"
                        >
                          <List size={12} /> {item.tocAction.label}
                        </button>
                      )}
                      {item.pct !== null && (
                        <div className="hidden sm:flex items-center justify-end gap-2.5 w-[132px]">
                          <ProgressTrack pct={item.pct} tone={item.importing ? 'mute' : 'accent'} className="w-[84px] h-[3.5px] shrink-0" />
                          <span className="w-8 text-right text-[11.5px] text-mute tabular-nums">{item.pct}%</span>
                        </div>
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
        </section>
      )}
    </div>
  );
};

export default HomeGroupedView;
