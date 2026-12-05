// 首页样式 V2「双栏画廊」：紧凑左图右文分屏主卡 + 下方两列横卡网格（窄屏自动退成一列）。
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

const HomeGalleryView: React.FC<HomeLayoutProps> = (props) => {
  const t = useT();
  return (
    <div>
      {props.leadEntry && (
        <EntryShell entry={props.leadEntry} lead props={props}>
          {(item) => (
            <section
              {...item.dataAttr}
              className="group relative z-[25] grid grid-cols-1 md:grid-cols-[270px_minmax(0,1fr)] bg-page border border-line rounded-[20px] shadow-card hover:border-faint hover:-translate-y-px transition-all"
            >
              <div className="relative h-[168px] md:h-auto md:min-h-[148px] rounded-t-[19px] md:rounded-t-none md:rounded-l-[19px] overflow-hidden bg-shade">
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden="true"
                  disabled={item.disabled}
                  onClick={item.onOpen}
                  className="block w-full h-full disabled:cursor-default"
                >
                  {item.renderCover('w-full h-full rounded-none', <CoverRing rounded="rounded-t-[19px] md:rounded-t-none md:rounded-l-[19px]" />)}
                </button>
              </div>
              <div className="px-5 py-4 md:px-6 md:py-[18px] flex flex-col justify-between gap-3.5 min-w-0">
                <div className="flex items-start justify-between gap-3 min-w-0">
                  <button
                    type="button"
                    disabled={item.disabled}
                    onClick={item.onOpen}
                    className="min-w-0 flex-1 text-left disabled:cursor-default"
                  >
                    {item.kicker && <p className="mb-1 text-xs font-medium text-mute truncate">{item.kicker}</p>}
                    <h2 className="text-xl font-semibold tracking-[-0.022em] leading-snug text-ink truncate" title={item.title}>
                      {item.title}
                    </h2>
                  </button>
                  {item.more}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex items-center gap-3 min-w-0 text-[12.5px] text-mute">
                    <LeadTicks pos={item.leadPos} pct={item.pct ?? 0} />
                    <span className="truncate">{item.meta}</span>
                  </div>
                  {item.errorFooter && <div className="w-full min-w-0 [&>p]:mt-0">{item.errorFooter}</div>}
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
                      className="h-[38px] px-[18px] pl-3.5 rounded-full text-[13px]"
                    />
                  </div>
                </div>
              </div>
            </section>
          )}
        </EntryShell>
      )}

      <div className="mt-7 mb-3 flex items-baseline justify-between gap-4 text-[13px] text-mute">
        <span className="text-[13.5px] font-semibold text-ink tracking-[-0.01em]">{t(props.shelfHeading)}</span>
        <WeekStats remembered={props.remembered} onOpenArchive={props.onOpenArchive} />
      </div>

      {props.shelfEntries.length === 0 ? (
        <p className="py-2 text-sm text-mute">{t(props.onlyOneKey)}</p>
      ) : (
        <ul className="grid grid-cols-1 lg:grid-cols-2 gap-3 list-none">
          {props.shelfEntries.map(entry => (
            <EntryShell key={entry.kind === 'book' ? entry.bookId : entry.kind === 'series' ? `series:${entry.id}` : entry.record.id} entry={entry} props={props}>
              {(item) => (
                <li
                  {...item.dataAttr}
                  className={`group relative flex items-center gap-3.5 p-[11px] pr-3 bg-page border border-line rounded-[15px] shadow-card transition-all hover:z-10 focus-within:z-20 ${item.disabled ? 'opacity-90' : 'hover:-translate-y-0.5 hover:border-faint'}`}
                >
                  <div className="relative w-[112px] h-[64px] shrink-0">
                    {item.isSeries && <span aria-hidden="true" className="absolute -top-1 left-2.5 right-2.5 h-1.5 rounded-t bg-faint/70" />}
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-hidden="true"
                      disabled={item.disabled}
                      onClick={item.onOpen}
                      className="relative block w-full h-full rounded-[9px] overflow-hidden disabled:cursor-default"
                    >
                      {item.renderCover('w-full h-full rounded-[9px]', <>
                        <CoverRing rounded="rounded-[9px]" />
                        {item.seriesBadge && <SeriesBadge label={item.seriesBadge} onCover />}
                        {!item.disabled && <CoverHoverPlay />}
                      </>)}
                    </button>
                  </div>
                  <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <button
                        type="button"
                        disabled={item.disabled}
                        onClick={item.onOpen}
                        aria-label={shelfOpenName(item)}
                        className="min-w-0 flex-1 text-left disabled:cursor-default"
                      >
                        {item.kicker && <p className="text-[11px] text-mute truncate mb-0.5">{item.kicker}</p>}
                        <p className={`text-sm leading-snug truncate ${item.disabled ? 'font-medium text-mute' : 'font-semibold text-ink tracking-[-0.01em]'}`} title={item.title}>
                          {item.title}
                        </p>
                      </button>
                      {item.more && (
                        <div className="-mt-1 -mr-1 opacity-35 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0">
                          {item.more}
                        </div>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-2 min-w-0">
                      {item.errorFooter
                        ? <div className="min-w-0 flex-1 [&>p]:mt-0">{item.errorFooter}</div>
                        : <span className="text-[11.5px] text-mute truncate">{item.meta}</span>}
                      {item.tocAction && (
                        <button
                          type="button"
                          onClick={item.tocAction.onClick}
                          className="shrink-0 px-2 py-0.5 rounded-md bg-shade hover:bg-line text-[11.5px] font-medium text-mute hover:text-ink transition-colors"
                        >
                          {item.tocAction.label}
                        </button>
                      )}
                    </div>
                    <div className="mt-1.5">
                      <ProgressTrack
                        pct={item.pct ?? 0}
                        tone={item.importError ? 'error' : item.importing ? 'mute' : 'accent'}
                        className="w-full h-[2.5px]"
                      />
                    </div>
                  </div>
                </li>
              )}
            </EntryShell>
          ))}
        </ul>
      )}
    </div>
  );
};

export default HomeGalleryView;
