// 首页样式「大封面」：保留原样大画面主卡与下方 2–4 列封面墙网格。
import React from 'react';
import type { VideoRecord } from '../types';
import { useT } from '../utils/i18n';
import { continueModeLabel } from '../utils/lastWayCard';
import BookCard from './BookCard';
import { hasPictureJobFooter, isPictureGenActive } from './HomePictureParts';
import HomeRecordCard from './HomeRecordCard';
import SeriesShelfCard from './SeriesShelfCard';
import WeekStats from './WeekStats';
import type { HomeLayoutProps } from './HomeLayoutParts';

const Line: React.FC<{ pct: number; className?: string }> = ({ pct, className = '' }) => (
  <div className={`h-[2px] bg-line ${className}`}>
    <div className="h-full bg-mute" style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
  </div>
);

const HomeCoverView: React.FC<HomeLayoutProps> = (props) => {
  const t = useT();
  const { leadEntry, shelfEntries, shelfHeading, onlyOneKey, remembered, onOpenArchive, shelfPosition, deletingId, where, finished, cardMode, prepLine, more, jobLabel, jobStatus, onResume, onOpenChapter, onOpenToc, onDeleteBook } = props;

  const ticks = (v: VideoRecord) => {
    const pos = shelfPosition.get(v.id);
    if (!pos || pos.customSec !== undefined || pos.listen || pos.lines > 32) return <Line pct={where(v).pct} className="w-[160px]" />;
    return (
      <span className="flex gap-[3px]">
        {Array.from({ length: pos.lines }, (_, i) => (
          <span key={i} className={`w-[18px] h-1 rounded-sm ${i < pos.line ? 'bg-ink' : i === pos.line ? 'bg-accent' : 'bg-line'}`} />
        ))}
      </span>
    );
  };

  return (
    <>
      {leadEntry?.kind === 'book' ? (
        <BookCard variant="lead" group={leadEntry} deleting={deletingId === leadEntry.bookId}
          onOpenChapter={onOpenChapter} onOpenToc={onOpenToc} onDeleteBook={onDeleteBook} />
      ) : leadEntry?.kind === 'series' ? (
        <SeriesShelfCard variant="lead" group={leadEntry} whereOf={where} modeOf={cardMode} moreOf={more} onResume={onResume} />
      ) : leadEntry && (() => {
        const lead = leadEntry.record, w = where(lead), go = continueModeLabel(lead, cardMode(lead), t);
        return <HomeRecordCard v={lead} lead where={w} label={finished(lead) ? t('home.finished') : go} openLabel={go} prepLine={prepLine(lead)}
          ticks={ticks(lead)} more={more(lead, 'lg')} jobFooter={hasPictureJobFooter(lead) ? jobStatus(lead) : undefined} onOpen={() => onResume(lead)} />;
      })()}
      <div className="mt-7 mb-3.5 flex items-baseline justify-between gap-4 text-[13px] text-mute">
        <span className="font-medium text-ink">{t(shelfHeading)}</span>
        <WeekStats remembered={remembered} onOpenArchive={onOpenArchive} />
      </div>
      {shelfEntries.length === 0 ? (
        <p className="py-2 text-sm text-mute">{t(onlyOneKey)}</p>
      ) : (
        <ul className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-x-5 gap-y-7">
          {shelfEntries.map(entry => {
            if (entry.kind === 'book') {
              return <BookCard key={entry.bookId} variant="grid" group={entry} deleting={deletingId === entry.bookId}
                onOpenChapter={onOpenChapter} onOpenToc={onOpenToc} onDeleteBook={onDeleteBook} />;
            }
            if (entry.kind === 'series') {
              return <SeriesShelfCard key={`series:${entry.id}`} group={entry} whereOf={where} modeOf={cardMode} moreOf={ep => more(ep)} onResume={onResume} />;
            }
            const v = entry.record;
            const picErr = hasPictureJobFooter(v);
            const picGenActive = isPictureGenActive(v);
            return <HomeRecordCard key={v.id} v={v} where={v.importJob ? null : where(v)} label={cardMode(v)} prepLine={prepLine(v)} more={more(v)}
              jobLabel={v.importJob && !v.importJob.error ? jobLabel(v.importJob) : picGenActive ? t('picture.shelfGenerating') : undefined}
              jobFooter={v.importJob ? jobStatus(v) ?? <Line pct={v.importJob.percent ?? 0} className="mt-2" /> : picErr ? jobStatus(v) : undefined}
              onOpen={() => onResume(v)} />;
          })}
        </ul>
      )}
    </>
  );
};

export default HomeCoverView;
