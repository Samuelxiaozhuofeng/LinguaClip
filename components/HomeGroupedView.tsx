// 首页样式 V1「分组列表」：920px 居中单栏、紧凑横卡主推与朱红主钮、下方带内缩细线的白纸分组清单与右侧对齐进度列。
import React from 'react';
import { List } from 'lucide-react';
import { useT } from '../utils/i18n';
import { Btn } from './ui';
import WeekStats from './WeekStats';
import { CoverRing, EntryShell, LeadCtaBtn, LeadTicks, type HomeLayoutProps } from './HomeLayoutParts';
import ShelfList from './HomeShelfList';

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
        <ShelfList entries={props.shelfEntries} props={props} label={t(props.shelfHeading)} />
      )}
    </div>
  );
};

export default HomeGroupedView;
