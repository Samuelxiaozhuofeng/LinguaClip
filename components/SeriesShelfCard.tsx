// 首页系列折叠卡片（大封面样式的主推与网格卡），并导出各首页样式共用的分集弹窗 SeriesDrawer（B2.3）。
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Layers, Play, X } from 'lucide-react';
import type { VideoRecord } from '../types';
import { isAudioRecord } from '../utils/desktop';
import { useT } from '../utils/i18n';
import { mediaKindOf } from '../utils/mediaKind';
import { seriesProgress, type SeriesGroup } from '../utils/seriesGroup';
import { Btn, Card } from './ui';
import VideoCover from './VideoCover';

export const SeriesDrawer: React.FC<{
  group: SeriesGroup;
  open: boolean;
  onClose: () => void;
  whereOf: (v: VideoRecord) => { text: string; pct: number };
  modeOf: (v: VideoRecord) => string;
  moreOf: (v: VideoRecord, size?: 'sm' | 'lg') => React.ReactNode;
  onResume: (v: VideoRecord) => void;
}> = ({ group, open, onClose, whereOf, modeOf, moreOf, onResume }) => {
  const t = useT();
  const active = group.activeEpisode;
  const resumeTarget = active.importJob ? (group.episodes.find(ep => !ep.importJob) ?? active) : active;
  const prog = seriesProgress(group);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  const modal = (
    <div className="fixed inset-0 z-[60] bg-black/45 flex items-center justify-center p-4 fade-in" onClick={onClose}>
      <Card
        className="w-full max-w-lg max-h-[84vh] flex flex-col shadow-lift"
        role="dialog"
        aria-modal="true"
        aria-label={group.title}
        onClick={e => e.stopPropagation()}
      >
        <div className="px-6 pt-5 pb-3.5 flex items-start justify-between gap-3 border-b border-line">
          <div className="min-w-0">
            <h3 className="text-lg font-semibold leading-snug truncate" title={group.title}>{group.title}</h3>
            <p className="mt-0.5 text-xs text-mute">
              {t('series.episodes', { n: group.episodes.length, done: group.completedCount })}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Btn size="sm" tone="accent" disabled={!!resumeTarget.importJob} onClick={() => { onClose(); onResume(resumeTarget); }}>
              <Play size={13} fill="currentColor" /> {t('series.continueEp', { n: prog.current })}
            </Btn>
            <Btn square size="sm" flat onClick={onClose} aria-label={t('common.close')}>
              <X size={16} />
            </Btn>
          </div>
        </div>
        <ul className="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-1.5">
          {group.episodes.map((ep, i) => {
            const ew = ep.importJob ? null : whereOf(ep);
            const epNum = ep.series?.index ?? i + 1;
            const isActive = ep.id === active.id;
            return (
              <li
                key={ep.id}
                className={`flex items-center gap-2 px-3 py-2.5 rounded-xl transition-colors ${isActive ? 'bg-accent-soft/60' : 'hover:bg-shade'}`}
              >
                <button
                  type="button"
                  disabled={!!ep.importJob}
                  onClick={() => { onClose(); onResume(ep); }}
                  className="flex-1 min-w-0 text-left disabled:opacity-50"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="shrink-0 px-1.5 py-0.5 rounded bg-shade text-[11px] font-medium text-mute tabular-nums">
                      {t('series.epLabel', { n: epNum })}
                    </span>
                    <span className="text-sm font-medium text-ink truncate">{ep.displayName}</span>
                  </div>
                  <p className="mt-1 text-xs text-mute truncate">
                    {ew?.text ? `${ew.text} · ` : ''}{modeOf(ep)}
                  </p>
                </button>
                {moreOf(ep)}
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};

interface Props {
  group: SeriesGroup;
  variant?: 'lead' | 'grid';
  whereOf: (v: VideoRecord) => { text: string; pct: number };
  modeOf: (v: VideoRecord) => string;
  moreOf: (v: VideoRecord, size?: 'sm' | 'lg') => React.ReactNode;
  onResume: (v: VideoRecord) => void;
}

const SeriesShelfCard: React.FC<Props> = ({ group, variant = 'grid', whereOf, modeOf, moreOf, onResume }) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  const active = group.activeEpisode;
  const resumeTarget = active.importJob ? (group.episodes.find(ep => !ep.importJob) ?? active) : active;
  const prog = seriesProgress(group);
  const w = resumeTarget.importJob ? null : whereOf(resumeTarget);
  const portal = <SeriesDrawer group={group} open={open} onClose={() => setOpen(false)} whereOf={whereOf} modeOf={modeOf} moreOf={moreOf} onResume={onResume} />;

  if (variant === 'lead') {
    return (
      <section className="relative" data-series-card={group.id}>
        <button
          type="button"
          disabled={!!resumeTarget.importJob}
          onClick={() => onResume(resumeTarget)}
          className="block w-full disabled:cursor-default"
          aria-label={t('series.continueEp', { n: prog.current })}
        >
          <VideoCover
            path={resumeTarget.videoPath}
            audio={isAudioRecord(resumeTarget)}
            article={mediaKindOf(resumeTarget) === 'article'}
            image={resumeTarget.podcast?.image}
            className="h-[min(52vh,440px)] rounded-[20px]"
          >
            <span className="absolute top-4 left-4 px-2.5 py-1 rounded-full bg-black/65 text-white text-xs font-medium inline-flex items-center gap-1.5 tabular-nums">
              <Layers size={12} /> {t('series.badge', { current: prog.current, total: prog.total })}
            </span>
          </VideoCover>
        </button>
        <div className="absolute left-6 right-6 bottom-6 flex items-center gap-5 p-4 pl-5 bg-page rounded-2xl shadow-card">
          <button
            type="button"
            disabled={!!resumeTarget.importJob}
            onClick={() => onResume(resumeTarget)}
            title={t('series.continueEp', { n: prog.current })}
            aria-label={t('series.continueEp', { n: prog.current })}
            className="press shrink-0 w-[52px] h-[52px] rounded-full bg-accent text-white flex items-center justify-center disabled:opacity-50"
          >
            <Play size={20} fill="currentColor" className="ml-1" />
          </button>
          <div className="min-w-0 flex-1">
            <p className="mb-0.5 text-xs text-mute truncate">
              {group.title} · {t('series.episodes', { n: group.episodes.length, done: group.completedCount })}
            </p>
            <p className="text-xl font-semibold leading-snug truncate" title={resumeTarget.displayName}>
              {resumeTarget.displayName}
            </p>
            <div className="mt-2 flex items-center gap-3 text-[13px] text-mute min-w-0">
              {w && (
                <div className="h-[2px] w-[160px] bg-line shrink-0">
                  <div className="h-full bg-mute" style={{ width: `${Math.min(100, Math.max(0, w.pct))}%` }} />
                </div>
              )}
              <span className="truncate">
                {w?.text ? `${w.text} · ` : ''}{t('series.continueEp', { n: prog.current })} · {modeOf(resumeTarget)}
              </span>
            </div>
          </div>
          <Btn size="sm" onClick={() => setOpen(true)}>
            <Layers size={14} /> {t('series.badge', { current: prog.current, total: prog.total })}
          </Btn>
          {moreOf(resumeTarget, 'lg')}
        </div>
        {portal}
      </section>
    );
  }

  return (
    <li className="group relative min-w-0 focus-within:z-10 hover:z-10" data-series-card={group.id}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="block w-full text-left"
        aria-label={`${group.title} (${t('series.badge', { current: prog.current, total: prog.total })})`}
      >
        <div className="relative">
          <div aria-hidden className="mx-2 h-1.5 rounded-t-lg bg-line/70 -mb-0.5" />
          <VideoCover
            path={resumeTarget.videoPath}
            audio={isAudioRecord(resumeTarget)}
            article={mediaKindOf(resumeTarget) === 'article'}
            image={resumeTarget.podcast?.image}
          >
            <span className="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-black/65 text-white text-[11px] font-medium inline-flex items-center gap-1 tabular-nums">
              <Layers size={11} /> {t('series.badge', { current: prog.current, total: prog.total })}
            </span>
            {w && (
              <span className="absolute left-2.5 right-2.5 bottom-2 h-[3px] rounded-full bg-white/50">
                <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.min(100, Math.max(0, w.pct))}%` }} />
              </span>
            )}
          </VideoCover>
        </div>
        <p className="mt-2.5 text-[13px] font-medium leading-snug truncate" title={group.title}>{group.title}</p>
      </button>
      <p className="mt-0.5 text-xs text-mute truncate">
        {t('series.episodes', { n: group.episodes.length, done: group.completedCount })}
      </p>
      {portal}
    </li>
  );
};

export default SeriesShelfCard;
