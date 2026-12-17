// 学习页的大封面（docs/stats.md「桌面学习页」）：点封面按主动作走（一键续学），下面一排直达按钮
// （续学 / 看剧 / 回听全部 N 句 / 读字幕），书多一个「目录」，「…」管理。
import React from 'react';
import { BookOpen, Flag, List, Play } from 'lucide-react';
import { Btn } from './ui';
import { EntryShell, ProgressTrack, type HomeLayoutProps } from './HomeLayoutParts';
import type { UnifiedShelfEntry } from './HomeShelfHelpers';
import type { ShelfActBtn } from './useHomeShelf';

const ICON = { resume: Play, watch: Play, replay: Flag, read: BookOpen } as const;

const HomeCover: React.FC<{
  entry: UnifiedShelfEntry;
  acts: ShelfActBtn[]; // first = primary; empty = the entry's own open (books, pictures, articles)
  note?: string; // replaces the progress line (watched)
  props: HomeLayoutProps;
}> = ({ entry, acts, note, props }) => (
  <EntryShell entry={entry} lead props={props}>
    {(item) => {
      const buttons = acts.length ? acts : [{ act: 'resume' as const, label: item.openLabel, run: item.onOpen }];
      const primary = buttons[0];
      return (
        <section {...item.dataAttr} data-focus-lead="">
          <button type="button" disabled={item.disabled} onClick={primary.run} aria-label={`${item.title} · ${primary.label}`}
            className="relative block w-full aspect-[3.2/1] max-h-[clamp(180px,calc(100vh-510px),360px)] rounded-[19px] overflow-hidden shadow-card disabled:cursor-default">
            {item.renderCover('w-full h-full', <>
              <span aria-hidden="true" className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-black/25 to-transparent" />
              <span className="absolute left-6 right-6 bottom-5 sm:left-8 sm:bottom-7 flex flex-col items-start gap-1.5 text-left text-white">
                {item.kicker && <span className="text-xs opacity-85 truncate max-w-full">{item.kicker}</span>}
                <strong className="text-[28px] sm:text-[34px] font-semibold tracking-[-0.02em] leading-tight truncate max-w-full" title={item.title}>{item.title}</strong>
                <span className="text-[13px] opacity-90 truncate max-w-full">{note ?? item.meta}</span>
                {!note && item.pct !== null && <ProgressTrack pct={item.pct} className="mt-1 w-40 h-[3px] !bg-white/30" />}
              </span>
            </>)}
          </button>
          {item.errorFooter && <div className="mt-2 min-w-0">{item.errorFooter}</div>}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {buttons.map((b, i) => {
              const Icon = ICON[b.act];
              return i === 0 ? (
                <button key={b.act} type="button" data-cover-act={b.act} disabled={item.disabled} onClick={e => { e.currentTarget.blur(); b.run(); }}
                  className="press h-11 pl-4 pr-5 rounded-full bg-accent text-white text-[15px] font-medium inline-flex items-center gap-2 shadow-card whitespace-nowrap disabled:opacity-45">
                  <Icon size={14} fill={b.act === 'replay' || b.act === 'read' ? 'none' : 'currentColor'} />{b.label}
                </button>
              ) : (
                <Btn key={b.act} size="lg" data-cover-act={b.act} onClick={b.run} className="!h-11 !px-4 !text-[14px]">
                  <Icon size={14} />{b.label}
                </Btn>
              );
            })}
            {item.tocAction && <Btn size="lg" flat onClick={item.tocAction.onClick} className="!h-11"><List size={14} /> {item.tocAction.label}</Btn>}
            <span className="ml-auto">{item.more}</span>
          </div>
        </section>
      );
    }}
  </EntryShell>
);

export default HomeCover;
