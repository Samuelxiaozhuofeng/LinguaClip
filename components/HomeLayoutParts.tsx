// 首页三种新样式（分组列表 / 双栏画廊 / 左右工作台）共用的条目适配与进度、按钮原语。
import React, { useState } from 'react';
import { Layers, Play } from 'lucide-react';
import type { VideoRecord } from '../types';
import type { BookGroup } from '../utils/bookChapters';
import { isAudioRecord } from '../utils/desktop';
import { useT, type DictKey } from '../utils/i18n';
import { continueModeLabel, type ShelfPos } from '../utils/lastWayCard';
import { isImage, mediaKindOf } from '../utils/mediaKind';
import { seriesProgress } from '../utils/seriesGroup';
import { podcastRate } from '@pro';
import type { UnifiedShelfEntry } from './HomeShelfHelpers';
import { BookCoverBox, BookMoreMenu } from './BookCard';
import { hasPictureJobFooter, isPictureGenActive, isPictureGenPending } from './HomePictureParts';
import { SeriesDrawer } from './SeriesShelfCard';
import VideoCover from './VideoCover';

export interface HomeLayoutProps {
  filterSeg: React.ReactNode;
  leadEntry: UnifiedShelfEntry | undefined;
  shelfEntries: UnifiedShelfEntry[];
  shelfHeading: DictKey;
  onlyOneKey: DictKey;
  remembered: number;
  onOpenArchive: () => void;
  shelfPosition: ReadonlyMap<string, ShelfPos>;
  deletingId: string | null;
  where: (v: VideoRecord) => { text: string; pct: number };
  finished: (v: VideoRecord) => boolean;
  cardMode: (v: VideoRecord) => string;
  prepLine: (v: VideoRecord) => React.ReactNode;
  more: (v: VideoRecord, size?: 'sm' | 'lg') => React.ReactNode;
  jobLabel: (job: NonNullable<VideoRecord['importJob']>) => string;
  jobStatus: (v: VideoRecord) => React.ReactNode;
  onResume: (v: VideoRecord) => void;
  onOpenChapter: (chapter: VideoRecord) => void;
  onOpenToc: (group: BookGroup) => void;
  onDeleteBook: (group: BookGroup) => void;
}

export interface ResolvedEntry {
  key: string;
  dataAttr?: Record<string, string>;
  kicker?: string;
  title: string;
  meta: React.ReactNode;
  pct: number | null; // 0-100 rounded; null on failed import
  importing?: boolean;
  importError?: boolean;
  disabled?: boolean;
  isSeries?: boolean;
  seriesBadge?: string;
  renderCover: (className: string, overlay?: React.ReactNode) => React.ReactNode;
  openLabel: string;
  onOpen: () => void;
  tocAction?: { label: string; onClick: () => void };
  seriesLeadAction?: { label: string; onClick: () => void };
  more: React.ReactNode;
  errorFooter?: React.ReactNode;
  leadPos?: ShelfPos;
}

export const clampPct = (pct: number) => Math.min(100, Math.max(0, Math.round(pct)));

export const ProgressTrack: React.FC<{
  pct: number;
  tone?: 'accent' | 'mute' | 'error';
  className?: string;
}> = ({ pct, tone = 'accent', className = 'h-[3.5px]' }) => {
  const safe = clampPct(pct);
  const track = tone === 'error' ? 'bg-accent-soft' : 'bg-line';
  const fill = tone === 'error' ? 'bg-accent/40 w-full' : tone === 'mute' ? 'bg-mute' : 'bg-accent';
  return (
    <span className={`block rounded-full overflow-hidden ${track} ${className}`}>
      <span className={`block h-full rounded-full ${fill}`} style={tone === 'error' ? undefined : { width: `${safe}%` }} />
    </span>
  );
};

export const LeadTicks: React.FC<{
  pos?: ShelfPos;
  pct: number;
  stretch?: boolean; // V3 vertical card fills full width; V1/V2 horizontal uses compact ticks
}> = ({ pos, pct, stretch = false }) => {
  const maxLines = stretch ? 20 : 12;
  if (!pos || pos.customSec !== undefined || pos.listen || pos.lines <= 0 || pos.lines > maxLines) {
    return <ProgressTrack pct={pct} className={stretch ? 'w-full h-[3.5px]' : 'w-[108px] h-[3.5px] shrink-0'} />;
  }
  return (
    <span className={stretch ? 'flex w-full gap-1' : 'inline-flex items-center gap-[3px] shrink-0'} aria-hidden="true">
      {Array.from({ length: pos.lines }, (_, i) => (
        <span
          key={i}
          className={`${stretch ? 'flex-1' : 'w-[22px]'} h-[3.5px] rounded-full ${i < pos.line ? 'bg-ink' : i === pos.line ? 'bg-accent' : 'bg-line'}`}
        />
      ))}
    </span>
  );
};

export const CoverRing: React.FC<{ rounded?: string }> = ({ rounded = 'rounded-lg' }) => (
  <span aria-hidden="true" className={`pointer-events-none absolute inset-0 ring-1 ring-inset ring-ink/[0.08] ${rounded}`} />
);

export const CoverHoverPlay: React.FC<{ accent?: boolean }> = ({ accent = false }) => (
  <span aria-hidden="true" className="pointer-events-none absolute inset-0 bg-black/30 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-150">
    <span className={`w-[26px] h-[26px] rounded-full flex items-center justify-center shadow-card scale-90 group-hover:scale-100 transition-transform duration-150 ${accent ? 'bg-accent text-white' : 'bg-page/95 text-ink'}`}>
      <Play size={10} fill="currentColor" className="ml-0.5" />
    </span>
  </span>
);

export const SeriesBadge: React.FC<{ label: string; onCover?: boolean }> = ({ label, onCover = false }) => (
  <span className={
    onCover
      ? 'absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-full bg-black/70 text-white text-[10px] font-medium inline-flex items-center gap-1 tabular-nums'
      : 'shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-shade border border-line/70 text-mute text-[11px] font-medium leading-tight tabular-nums'
  }>
    <Layers size={onCover ? 9 : 10} /> {label}
  </span>
);

export const LeadCtaBtn: React.FC<{
  label: string;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
}> = ({ label, disabled, onClick, className = '' }) => (
  <button
    type="button"
    disabled={disabled}
    onClick={e => { onClick(); e.currentTarget.blur(); }}
    aria-label={label}
    title={label}
    className={`press shrink-0 bg-accent text-white font-medium inline-flex items-center justify-center gap-1.5 shadow-card select-none whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed ${className}`}
  >
    <Play size={13} fill="currentColor" className="shrink-0" />
    <span>{label}</span>
  </button>
);

export const EntryShell: React.FC<{
  entry: UnifiedShelfEntry;
  lead?: boolean;
  props: HomeLayoutProps;
  children: (item: ResolvedEntry) => React.ReactNode;
}> = ({ entry, lead = false, props, children }) => {
  const t = useT();
  const [drawerOpen, setDrawerOpen] = useState(false);

  if (entry.kind === 'book') {
    const chapterLabel = t('book.chapterProgress', { current: entry.activeIndex + 1, total: entry.total });
    const vocabLabel = entry.avgVocabPct !== null ? t('vocab.knownPct', { n: entry.avgVocabPct }) : null;
    const meta = [chapterLabel, ...(vocabLabel ? [vocabLabel] : [])].join(' · ');
    const openLabel = t('book.continueChapter', { n: entry.activeIndex + 1 });
    return (
      <>
        {children({
          key: entry.bookId,
          dataAttr: { 'data-book-card': entry.bookId },
          kicker: entry.author,
          title: entry.title,
          meta,
          pct: clampPct(entry.progressPct),
          renderCover: (cls, overlay) => <BookCoverBox bookId={entry.bookId} title={entry.title} className={cls} iconSize={22}>{overlay}</BookCoverBox>,
          openLabel,
          onOpen: () => props.onOpenChapter(entry.activeChapter),
          tocAction: { label: t('book.toc'), onClick: () => props.onOpenToc(entry) },
          more: (
            <BookMoreMenu
              group={entry}
              deleting={props.deletingId === entry.bookId}
              size="sm"
              onOpenChapter={props.onOpenChapter}
              onOpenToc={props.onOpenToc}
              onDeleteBook={props.onDeleteBook}
            />
          ),
        })}
      </>
    );
  }

  if (entry.kind === 'series') {
    const active = entry.activeEpisode;
    const resumeTarget = active.importJob ? (entry.episodes.find(ep => !ep.importJob) ?? active) : active;
    const prog = seriesProgress(entry);
    const badge = t('series.badge', { current: prog.current, total: prog.total });
    const eps = t('series.episodes', { n: entry.episodes.length, done: entry.completedCount });
    const w = resumeTarget.importJob ? null : props.where(resumeTarget);
    const drawer = (
      <SeriesDrawer
        group={entry}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        whereOf={props.where}
        modeOf={props.cardMode}
        moreOf={props.more}
        onResume={props.onResume}
      />
    );
    return (
      <>
        {children({
          key: `series:${entry.id}`,
          dataAttr: { 'data-series-card': entry.id },
          isSeries: true,
          kicker: lead ? `${entry.title} · ${eps}` : undefined,
          title: lead ? resumeTarget.displayName : entry.title,
          seriesBadge: lead ? undefined : badge,
          meta: lead
            ? <>{w?.text ? `${w.text} · ` : ''}{t('series.continueEp', { n: prog.current })} · {props.cardMode(resumeTarget)}</>
            : eps,
          pct: w ? clampPct(w.pct) : 0,
          disabled: lead && !!resumeTarget.importJob,
          renderCover: (cls, overlay) => (
            <VideoCover
              path={resumeTarget.videoPath}
              audio={isAudioRecord(resumeTarget)}
              article={mediaKindOf(resumeTarget) === 'article'}
              image={resumeTarget.podcast?.image}
              className={cls}
            >
              {overlay}
            </VideoCover>
          ),
          openLabel: lead ? t('series.continueEp', { n: prog.current }) : `${entry.title} (${badge})`,
          onOpen: lead ? () => props.onResume(resumeTarget) : () => setDrawerOpen(true),
          seriesLeadAction: lead ? { label: badge, onClick: () => setDrawerOpen(true) } : undefined,
          more: lead ? props.more(resumeTarget, 'sm') : null,
        })}
        {drawer}
      </>
    );
  }

  const v = entry.record;
  const pic = isImage(v);
  const kicker = v.podcast ? [v.podcast.show, podcastRate(v)].filter(Boolean).join(' · ') : undefined;
  const job = v.importJob;
  const importError = !!job?.error;
  const importing = !!job && !importError;
  const picGenPending = isPictureGenPending(v);
  const picGenActive = isPictureGenActive(v);
  const picGenErr = picGenPending && !picGenActive;
  const picErr = hasPictureJobFooter(v);
  const w = job ? null : props.where(v);
  const go = continueModeLabel(v, props.cardMode(v), t);
  const label = lead ? (props.finished(v) ? t('home.finished') : go) : props.cardMode(v);

  return (
    <>
      {children({
        key: v.id,
        kicker,
        title: v.displayName,
        meta: importing
          ? props.jobLabel(job)
          : importError || picGenErr
            ? null
            : pic
              ? <>{w?.text || label}{props.prepLine(v)}</>
              : <>{w?.text && `${w.text} · `}{label}{props.prepLine(v)}</>,
        pct: importError || picGenErr ? null : importing ? clampPct(job.percent ?? 0) : picGenActive ? 0 : clampPct(w?.pct ?? 0),
        importing: importing || picGenActive,
        importError: importError || picGenErr,
        disabled: !!job || picGenPending,
        renderCover: (cls, overlay) => (
          <VideoCover
            path={v.videoPath}
            audio={isAudioRecord(v)}
            article={mediaKindOf(v) === 'article'}
            isPicture={pic}
            picture={v.picture?.image}
            image={v.podcast?.image}
            className={`${cls} ${job || picGenPending ? 'opacity-60 grayscale-[0.35]' : ''}`}
          >
            {overlay}
          </VideoCover>
        ),
        openLabel: go,
        onOpen: () => props.onResume(v),
        more: props.more(v, 'sm'),
        errorFooter: importError || picErr ? props.jobStatus(v) : undefined,
        leadPos: lead && !job && !pic ? props.shelfPosition.get(v.id) : undefined,
      })}
    </>
  );
};

/** Screen-reader name for a shelf row's open button: the item's title plus the action ("Friends · 继续听写"). */
export const shelfOpenName = (item: { title: string; openLabel: string }) =>
  item.openLabel.startsWith(item.title) ? item.openLabel : `${item.title} · ${item.openLabel}`;
