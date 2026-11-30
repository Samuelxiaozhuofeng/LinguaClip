// Phone home's "Today" 3-row recommendations & clickable "This week" stats card (B2.2, docs/stats.md).
// Controlled by practice_config.todayBar, relistenOn, and weekStats; switched off = renders nothing.
import React, { useEffect, useMemo, useState } from 'react';
import type { VideoRecord } from '../types';
import { useLang, useT } from '../utils/i18n';
import { getAllCards, subscribeCards } from '../utils/review';
import { parseSRT } from '../utils/srtParser';
import { getRelistenOn, getTodayBar, getWeekStats } from '../utils/storage';
import { getDays, getToday } from '../utils/today';
import { getLedgerCache, loadLedger, subscribeLedger } from '../utils/growthLedger';
import { persistSkipRelisten, pickComfortMaterial, pickDueRelisten } from '../utils/relisten';
import { useRecordsVocabPct } from '../utils/vocabBrain';
import { isWeekEmpty, reviewedToday } from './homeHelpers';
import { lineNumberAt, WAY_LABEL_KEY } from './phoneWays';
import { resumeSecOf, resumeWayOf } from './resumePos';
import { sheet } from './ui';

export const TodayPanel: React.FC<{
  due: number;
  last?: VideoRecord;
  records?: VideoRecord[];
  emptyLibrary?: boolean;
  onReview: () => void;
  onOpen: (id: string) => void;
  onPodcast: () => void;
  onChanged?: () => void;
}> = ({ due, last, records, emptyLibrary, onReview, onOpen, onPodcast, onChanged }) => {
  const t = useT();
  const on = getTodayBar();
  const relistenOn = getRelistenOn();
  const [doneReviewToday, setDoneReviewToday] = useState(false);
  const [skippedIds, setSkippedIds] = useState<Set<string>>(() => new Set());
  const vocabPcts = useRecordsVocabPct(on && records?.length ? records : null);

  useEffect(() => {
    if (!on) return;
    let alive = true;
    const check = () => {
      getAllCards().then(
        cards => { if (alive) setDoneReviewToday(reviewedToday(cards)); },
        () => { if (alive) setDoneReviewToday(false); },
      );
    };
    check();
    const unsub = subscribeCards(check);
    const onVis = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', check);
    return () => {
      alive = false;
      unsub();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', check);
    };
  }, [on, due]);

  const dueRelisten = useMemo(() => {
    if (!on || !relistenOn || !records?.length) return null;
    const eligible = skippedIds.size > 0 ? records.filter(r => !skippedIds.has(r.id)) : records;
    return pickDueRelisten(eligible, Date.now(), true);
  }, [on, relistenOn, records, skippedIds]);

  const comfort = useMemo(() => {
    if (!on || !records?.length || vocabPcts.size === 0) return null;
    const exclude = dueRelisten ? new Set([dueRelisten.id]) : undefined;
    return pickComfortMaterial(records, vocabPcts, exclude);
  }, [on, records, vocabPcts, dueRelisten]);

  const lastLines = useMemo(() => (last?.subtitleText ? parseSRT(last.subtitleText) : []), [last?.id, last?.subtitleText]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!on) return null;
  if (emptyLibrary && due === 0 && !doneReviewToday) return null;

  const today = getToday();
  const todayMin = Math.floor(today.sec / 60);
  const reviewMin = Math.max(1, Math.ceil(due * 0.5));
  const lastWay = last ? resumeWayOf(last) : null;
  const lastLineNum = last ? lineNumberAt(lastLines, resumeSecOf(last, lastLines)) : 0;
  const canShowLast = !!last && !!lastWay && (!dueRelisten || last.id !== dueRelisten.id);
  const lastUnfinished = canShowLast && (last!.completionRate ?? 0) < 100;
  const showComfort = !!comfort && !lastUnfinished;
  const lastKnownPct = last ? vocabPcts.get(last.id) : undefined;

  const skipRelistenNow = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setSkippedIds(prev => new Set(prev).add(id));
    void persistSkipRelisten(id).then(() => onChanged?.()).catch(console.error);
  };

  return (
    <section aria-label={t('home.todayLabel')} className="flex flex-col gap-2">
      <p className="text-[13px] text-mute tabular-nums">
        {t('m.todayHead', { min: todayMin, lines: today.lines })}
      </p>
      <div className={`${sheet} shadow-card flex flex-col divide-y divide-shade overflow-hidden`}>
        {due > 0 ? (
          <button
            type="button"
            onClick={onReview}
            className="w-full min-h-[56px] px-4 py-3 text-left flex items-center gap-3 active:bg-shade/60"
          >
            <span className="w-2 h-2 rounded-full bg-accent shrink-0" aria-hidden />
            <span className="flex-1 min-w-0 flex flex-col gap-0.5">
              <span className="text-[15px] font-medium text-ink truncate">
                {t('m.todayReview', { n: due, min: reviewMin })}
              </span>
              <span className="text-[13px] text-mute truncate">{t('m.todayReviewSub')}</span>
            </span>
            <span className="text-lg text-mute shrink-0" aria-hidden>›</span>
          </button>
        ) : doneReviewToday ? (
          <div data-testid="today-review-done" className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3">
            <span className="text-[15px] font-medium text-ink">{t('m.w3TodayReviewDone')}</span>
          </div>
        ) : null}

        {dueRelisten && (
          <div
            data-testid="today-relisten-row"
            className="w-full min-h-[56px] px-4 py-3 flex items-center gap-2.5"
          >
            <button
              type="button"
              onClick={() => onOpen(dueRelisten.id)}
              className="flex-1 min-w-0 text-left flex flex-col gap-0.5 active:opacity-70"
            >
              <span className="text-[15px] font-medium text-ink truncate">
                {t('relisten.label')} · {dueRelisten.displayName}
              </span>
              <span className="text-[13px] text-mute truncate">
                {dueRelisten.relisten!.lastMissed > 0
                  ? t('relisten.dueNote', { n: dueRelisten.relisten!.lastMissed })
                  : t('relisten.dueClean')}
              </span>
            </button>
            <button
              type="button"
              onClick={e => skipRelistenNow(e, dueRelisten.id)}
              className="min-h-[36px] px-2.5 rounded-lg bg-shade text-xs text-mute shrink-0 active:bg-line"
            >
              {t('relisten.skip')}
            </button>
            <button
              type="button"
              onClick={() => onOpen(dueRelisten.id)}
              className="text-lg text-mute shrink-0 px-1"
              aria-label={t('relisten.start')}
            >
              ›
            </button>
          </div>
        )}

        {showComfort ? (
          <button
            type="button"
            onClick={() => onOpen(comfort!.record.id)}
            className="w-full min-h-[56px] px-4 py-3 text-left flex items-center gap-3 active:bg-shade/60"
          >
            <span className="flex-1 min-w-0 flex flex-col gap-0.5">
              <span className="text-[15px] font-medium text-ink truncate">
                {t('today.comfortLabel')} · {comfort!.record.displayName}
              </span>
              <span className="text-[13px] text-mute truncate">
                {t('today.comfortPct', { n: comfort!.pct })}
              </span>
            </span>
            <span className="text-lg text-mute shrink-0" aria-hidden>›</span>
          </button>
        ) : canShowLast && last && lastWay ? (
          <button
            type="button"
            onClick={() => onOpen(last.id)}
            className="w-full min-h-[56px] px-4 py-3 text-left flex items-center gap-3 active:bg-shade/60"
          >
            <span className="flex-1 min-w-0 flex flex-col gap-0.5">
              <span className="text-[15px] font-medium text-ink truncate">
                {t('m.todayContinue', { name: last.displayName })}
              </span>
              <span className="text-[13px] text-mute truncate">
                {[
                  lastLineNum > 0 ? t('m.todayContinueLine', { way: t(WAY_LABEL_KEY[lastWay]), n: lastLineNum }) : t(WAY_LABEL_KEY[lastWay]),
                  lastKnownPct !== undefined && lastKnownPct >= 75 && lastKnownPct <= 95 ? t('today.comfortPct', { n: lastKnownPct }) : '',
                ].filter(Boolean).join(' · ')}
              </span>
            </span>
            <span className="text-lg text-mute shrink-0" aria-hidden>›</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={onPodcast}
            className="w-full min-h-[56px] px-4 py-3 text-left flex items-center gap-3 active:bg-shade/60"
          >
            <span className="flex-1 min-w-0 flex flex-col gap-0.5">
              <span className="text-[15px] font-medium text-ink truncate">{t('m.todayNew')}</span>
              <span className="text-[13px] text-mute truncate">{t('m.todayNewSub')}</span>
            </span>
            <span className="text-lg text-mute shrink-0" aria-hidden>›</span>
          </button>
        )}
      </div>
    </section>
  );
};

export const WeekCard: React.FC<{ remembered: number; onOpenArchive?: () => void }> = ({ remembered, onOpenArchive }) => {
  const t = useT();
  const lang = useLang();
  const on = getWeekStats();
  const days = getDays(7);
  const weekEmpty = isWeekEmpty(days, remembered);
  const [hasHistory, setHasHistory] = useState(() => {
    const c = getLedgerCache();
    return Object.keys(c.ledger).length > 0 || Object.keys(c.vocabMonthly).length > 0;
  });

  useEffect(() => {
    if (!on || !weekEmpty || !onOpenArchive) return;
    let alive = true;
    const sync = (d: ReturnType<typeof getLedgerCache>) => {
      if (alive) setHasHistory(Object.keys(d.ledger).length > 0 || Object.keys(d.vocabMonthly).length > 0);
    };
    loadLedger().then(sync).catch(() => {});
    return subscribeLedger(() => sync(getLedgerCache()));
  }, [on, weekEmpty, onOpenArchive]);

  if (!on) return null;
  if (weekEmpty) {
    if (!hasHistory || !onOpenArchive) return null;
    return (
      <button
        type="button"
        onClick={onOpenArchive}
        aria-label={t('archive.openTip')}
        className={`${sheet} shadow-card px-4 py-3 w-full text-left flex items-center justify-between gap-2 active:bg-shade/60`}
      >
        <span className="text-[14px] font-medium text-ink">{t('archive.title')}</span>
        <span className="text-xs text-mute inline-flex items-center gap-1">
          {t('archive.openTip')} <span aria-hidden>›</span>
        </span>
      </button>
    );
  }

  const practised = days.filter(d => d.sec >= 60).length;
  const top = Math.max(...days.map(d => d.sec), 0);
  const labelFmt = new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en', { weekday: lang === 'zh' ? 'narrow' : 'short' });
  const tipFmt = new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en', { weekday: 'short' });

  const inner = (
    <>
      <div className="flex items-baseline justify-between gap-2 w-full">
        <span className="text-[13px] font-medium text-ink inline-flex items-center gap-1">
          {t('m.weekTitle')}
          {onOpenArchive && <span className="text-mute" aria-hidden>›</span>}
        </span>
        <span className="text-[13px] text-mute tabular-nums">
          {t('m.weekSummary', { days: practised, n: remembered })}
        </span>
      </div>
      <div className="grid grid-cols-7 gap-2 items-end pt-1 w-full">
        {days.map((d, i) => {
          const [y, m, day] = d.date.split('-').map(Number);
          const date = new Date(y, m - 1, day);
          const isToday = i === days.length - 1;
          const mins = Math.floor(d.sec / 60);
          const h = top > 0 && d.sec > 0 ? Math.max(8, Math.round((d.sec / top) * 48)) : 4;
          const barColor = isToday ? 'bg-accent' : d.sec > 0 ? 'bg-faint' : 'bg-line';
          return (
            <div
              key={d.date}
              title={t('home.dayTip', { day: tipFmt.format(date), min: mins, lines: d.lines })}
              className="flex flex-col items-center gap-1.5"
            >
              <div className="h-12 w-full flex items-end justify-center">
                <span className={`w-2.5 rounded-full ${barColor}`} style={{ height: h }} />
              </div>
              <span className={`text-xs leading-none ${isToday ? 'text-ink font-semibold' : 'text-mute'}`}>
                {labelFmt.format(date)}
              </span>
            </div>
          );
        })}
      </div>
    </>
  );

  return onOpenArchive ? (
    <button
      type="button"
      onClick={onOpenArchive}
      aria-label={t('archive.openTip')}
      className={`${sheet} shadow-card p-4 w-full text-left flex flex-col gap-3 active:bg-shade/60`}
    >
      {inner}
    </button>
  ) : (
    <section aria-label={t('m.weekTitle')} className={`${sheet} shadow-card p-4 flex flex-col gap-3`}>
      {inner}
    </section>
  );
};
