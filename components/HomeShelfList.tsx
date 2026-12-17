// 学习页白纸细线清单：首页导入中小清单、最近也在学与素材库共用；每行封面 + 标题 + 进度/导入状态 + 行尾直达动作 + 「…」。
import React from 'react';
import { ChevronRight, List } from 'lucide-react';
import { useT } from '../utils/i18n';
import { CoverHoverPlay, CoverRing, EntryShell, ProgressTrack, type HomeLayoutProps, shelfOpenName } from './HomeLayoutParts';
import type { UnifiedShelfEntry } from './HomeShelfHelpers';

export interface RowAct { label: string; run: () => void }

const ShelfList: React.FC<{
  entries: UnifiedShelfEntry[]; props: HomeLayoutProps; label: string;
  act?: (e: UnifiedShelfEntry) => RowAct | null; // the row's direct action (button at the end; also what the title opens)
  onTitle?: (e: UnifiedShelfEntry) => { run: () => void; title: string } | null; // the title does something else (pick it as the cover)
  tags?: (e: UnifiedShelfEntry) => string | null; // extra state after the meta line (pinned / archived / marks)
}> = ({ entries, props, label, act, onTitle, tags }) => {
  const t = useT();
  return (
  <section className="rounded-2xl bg-page border border-line shadow-card" aria-label={label}>
    <ul className="list-none">
      {entries.map(entry => (
        <EntryShell key={entry.kind === 'book' ? entry.bookId : entry.record.id} entry={entry} props={props}>
          {(item) => { const a = item.disabled ? null : act?.(entry) ?? null; const pick = item.disabled ? null : onTitle?.(entry) ?? null; const open = pick?.run ?? a?.run ?? item.onOpen; const tag = tags?.(entry); return (
            <li
              {...item.dataAttr}
              className="group relative flex items-center gap-4 px-3.5 py-[11px] first:rounded-t-[15px] last:rounded-b-[15px] transition-colors hover:bg-shade/70 focus-within:bg-shade/70 hover:z-10 focus-within:z-20 [&+&]:before:content-[''] [&+&]:before:absolute [&+&]:before:top-0 [&+&]:before:left-[122px] [&+&]:before:right-4 [&+&]:before:h-px [&+&]:before:bg-line/70"
            >
              <div className="relative w-[92px] h-[52px] shrink-0">
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden="true"
                  disabled={item.disabled}
                  onClick={open}
                  className="relative block w-full h-full rounded-lg overflow-hidden disabled:cursor-default"
                >
                  {item.renderCover('w-full h-full rounded-lg', <>
                    <CoverRing rounded="rounded-lg" />
                    {!pick && !item.disabled && <CoverHoverPlay />}
                  </>)}
                </button>
              </div>
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  disabled={item.disabled}
                  onClick={open}
                  title={pick?.title}
                  aria-label={pick?.title ?? (a ? `${item.title} · ${a.label}` : shelfOpenName(item))}
                  className="block w-full min-w-0 text-left disabled:cursor-default"
                >
                  {item.kicker && <p className="text-[11.5px] text-mute truncate">{item.kicker}</p>}
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`text-sm font-medium leading-snug truncate ${item.disabled ? 'text-mute' : 'text-ink'}`} title={item.title}>
                      {item.title}
                    </span>
                  </div>
                  {(item.meta || tag) && <p className="mt-0.5 text-xs text-mute truncate">{item.meta}{item.meta && tag ? ' · ' : ''}{tag}</p>}
                </button>
                {item.errorFooter && <div className="min-w-0 [&>p]:mt-0.5">{item.errorFooter}</div>}
              </div>
              <div className="flex items-center gap-3.5 shrink-0">
                {item.unvisitedMarks && (
                  <span data-marks-pending={item.key} className="text-xs text-mute whitespace-nowrap">
                    {t('home.marksPending', { n: item.unvisitedMarks })}
                  </span>
                )}
                {item.tocAction && (
                  <button
                    type="button"
                    onClick={item.tocAction.onClick}
                    className="h-[26px] px-2.5 rounded-[7px] border border-line bg-transparent text-mute hover:bg-shade hover:text-ink text-[11.5px] font-medium inline-flex items-center gap-1 transition-colors"
                  >
                    <List size={12} /> {item.tocAction.label}
                  </button>
                )}
                {a && (
                  <button type="button" data-row-act="" onClick={e => { e.currentTarget.blur(); a.run(); }}
                    className="press inline-flex items-center gap-0.5 h-8 pl-2.5 pr-1.5 rounded-full text-[13px] font-semibold text-ink hover:bg-shade whitespace-nowrap">
                    {a.label}<ChevronRight size={14} className="text-mute" />
                  </button>
                )}
                {!a && item.pct !== null && (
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
          ); }}
        </EntryShell>
      ))}
    </ul>
  </section>
  );
};

export default ShelfList;
