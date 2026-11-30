// 移动端跨语言终身成长档案弹窗（B2.2）：按语种筛选、听读写说累计时长、「看得懂 / 听得出」双趋势与纯事实里程碑（纯 Web/移动端、零连胜/积分）。
import React, { useEffect, useMemo, useState } from 'react';
import { useLang, useT, type DictKey } from '../utils/i18n';
import {
  computeFactualMilestones, computeVocabTrend, getLedgerCache, listLedgerLanguages,
  subscribeLedger, summarizeLedger, syncVocabMonthlyFromReviewMeta,
  type FactualMilestone, type LedgerSnapshotData,
} from '../utils/growthLedger';
import { useBackClose } from './backClose';
import { langName, sheet } from './ui';

const formatDur = (sec: number, t: ReturnType<typeof useT>): string =>
  sec >= 3600 ? t('archive.unitHours', { n: (sec / 3600).toFixed(1) }) : t('archive.unitMins', { n: Math.floor(sec / 60) });

const pickDisplayMilestones = (all: FactualMilestone[]): FactualMilestone[] => {
  const byKind = new Map<string, FactualMilestone[]>();
  for (const m of all) {
    const arr = byKind.get(m.kind) ?? [];
    arr.push(m);
    byKind.set(m.kind, arr);
  }
  const shown: FactualMilestone[] = [];
  for (const list of byKind.values()) {
    shown.push(...list.filter(m => m.reached));
    const next = list.find(m => !m.reached);
    if (next) shown.push(next);
  }
  return shown;
};

export const GrowthArchiveModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const t = useT();
  const uiLang = useLang();
  useBackClose(true, onClose);
  const [data, setData] = useState<LedgerSnapshotData>(getLedgerCache);
  const [liveVocab, setLiveVocab] = useState<Record<string, [number, number]>>({});
  const [langFilter, setLangFilter] = useState<string>('all');

  useEffect(() => {
    let alive = true;
    syncVocabMonthlyFromReviewMeta()
      .then(res => { if (alive) { setData(res.data); setLiveVocab(res.currentVocab); } })
      .catch(console.error);
    const unsub = subscribeLedger(() => { if (alive) setData(getLedgerCache()); });
    return () => { alive = false; unsub(); };
  }, []);

  const languages = useMemo(() => {
    const set = new Set<string>([...listLedgerLanguages(data.ledger, data.vocabMonthly), ...Object.keys(liveVocab)]);
    return Array.from(set).sort((a, b) => (a === 'other' ? 1 : b === 'other' ? -1 : a.localeCompare(b)));
  }, [data, liveVocab]);

  const activeLang = langFilter !== 'all' && !languages.includes(langFilter) ? 'all' : langFilter;
  const summary = useMemo(() => summarizeLedger(data.ledger, activeLang), [data.ledger, activeLang]);
  const vocabTrend = useMemo(() => computeVocabTrend(data.vocabMonthly, activeLang), [data.vocabMonthly, activeLang]);

  const currentVocab = useMemo(() => {
    const latest = vocabTrend.at(-1);
    if (activeLang !== 'all') {
      const lv = liveVocab[activeLang];
      return { known: Math.max(latest?.known ?? 0, lv?.[0] ?? 0), listenKnown: Math.max(latest?.listenKnown ?? 0, lv?.[1] ?? 0) };
    }
    let liveK = 0, liveL = 0;
    for (const [k, l] of Object.values(liveVocab)) { liveK += k; liveL += l; }
    return { known: Math.max(latest?.known ?? 0, liveK), listenKnown: Math.max(latest?.listenKnown ?? 0, liveL) };
  }, [vocabTrend, liveVocab, activeLang]);

  const milestones = useMemo(() => pickDisplayMilestones(computeFactualMilestones(summary, currentVocab)), [summary, currentVocab]);
  const recentMonths = summary.monthly.slice(-8);
  const topMonthSec = Math.max(...recentMonths.map(m => m.totalSec), 1);
  const recentVocab = vocabTrend.slice(-8);
  const topVocab = Math.max(...recentVocab.map(p => Math.max(p.known, p.listenKnown)), 1);
  const hasAny = summary.totalSec > 0 || summary.linesDone > 0 || summary.wordsRead > 0 || summary.spokenLines > 0 || currentVocab.known > 0 || currentVocab.listenKnown > 0;

  const langLabel = (code: string) =>
    code === 'all' ? t('archive.allLangs') : code === 'other' ? t('deck.unsorted') : langName(code, uiLang);

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end" role="dialog" aria-modal="true" aria-label={t('archive.title')}>
      <button type="button" aria-label={t('m.close')} className="absolute inset-0 bg-black/35" onClick={onClose} />
      <div className="relative max-h-[88vh] supports-[height:1dvh]:max-h-[88dvh] bg-paper rounded-t-[22px] shadow-lift flex flex-col overflow-hidden">
        <div className="px-5 pt-4 pb-3 bg-page border-b border-shade flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <h2 className="text-[17px] font-semibold text-ink truncate">{t('archive.title')}</h2>
            <p className="text-xs text-mute truncate">{t('archive.sub')}</p>
          </div>
          <button
            type="button"
            aria-label={t('m.close')}
            onClick={onClose}
            className="w-10 h-10 shrink-0 rounded-full flex items-center justify-center text-xl text-mute active:bg-shade"
          >
            ×
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 pb-[max(24px,env(safe-area-inset-bottom))] flex flex-col gap-4">
          {languages.length > 0 && (
            <div className="flex gap-1.5 overflow-x-auto pb-0.5" role="radiogroup">
              {['all', ...languages].map(l => (
                <button
                  key={l}
                  type="button"
                  role="radio"
                  aria-checked={activeLang === l}
                  onClick={() => setLangFilter(l)}
                  className={`shrink-0 min-h-[38px] px-3.5 rounded-full text-[13px] ${
                    activeLang === l ? 'bg-ink text-inverse font-medium' : 'bg-page text-mute shadow-card'
                  }`}
                >
                  {langLabel(l)}
                </button>
              ))}
            </div>
          )}

          {!hasAny ? (
            <p className={`${sheet} shadow-card p-6 text-center text-sm text-mute leading-relaxed`}>{t('archive.empty')}</p>
          ) : (
            <>
              <div className={`${sheet} shadow-card p-4 flex flex-col gap-3`}>
                <div className="flex items-baseline justify-between gap-2">
                  <div>
                    <p className="text-xs text-mute">{t('archive.totalHours')}</p>
                    <p className="text-2xl font-semibold text-ink tabular-nums">{formatDur(summary.totalSec, t)}</p>
                  </div>
                  {summary.activeMonths > 0 && (
                    <span className="text-xs text-mute tabular-nums">{t('archive.activeMonths', { n: summary.activeMonths })}</span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  {[
                    [t('archive.skillListen'), formatDur(summary.listeningTotalSec, t)],
                    [t('archive.skillRead'), formatDur(summary.readSec, t)],
                    [t('archive.skillSpeak'), formatDur(summary.speakSec, t)],
                    [t('archive.skillReview'), formatDur(summary.reviewSec, t)],
                  ].map(([label, val]) => (
                    <div key={label} className="rounded-xl bg-shade px-3 py-2">
                      <p className="text-[11px] text-mute truncate">{label}</p>
                      <p className="mt-0.5 text-sm font-semibold text-ink tabular-nums">{val}</p>
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-mute tabular-nums">
                  <span>{t('archive.linesDone')} {summary.linesDone.toLocaleString()}</span>
                  <span>{t('archive.wordsRead')} {summary.wordsRead.toLocaleString()}</span>
                  <span>{t('archive.spokenLines')} {summary.spokenLines.toLocaleString()}</span>
                </div>
              </div>

              {recentMonths.length > 0 && (
                <div className={`${sheet} shadow-card p-4 flex flex-col gap-2.5`}>
                  <p className="text-xs font-medium text-mute">{t('archive.monthlyHours')}</p>
                  <div className="flex items-end gap-2 h-20">
                    {recentMonths.map((m, i) => {
                      const h = Math.max(4, Math.round((m.totalSec / topMonthSec) * 56));
                      return (
                        <div key={m.month} className="flex-1 min-w-0 flex flex-col items-center gap-1">
                          <div className="w-full h-14 flex items-end justify-center">
                            <span
                              className={`w-full max-w-[16px] rounded-t-sm ${i === recentMonths.length - 1 ? 'bg-accent' : 'bg-faint'}`}
                              style={{ height: h }}
                            />
                          </div>
                          <span className="text-[10px] text-mute tabular-nums">{m.month.slice(2)}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className={`${sheet} shadow-card p-4 flex flex-col gap-2.5`}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-xs font-medium text-mute">{t('archive.vocabTrend')}</p>
                  <div className="flex items-center gap-3 text-[11px] text-mute tabular-nums">
                    <span className="inline-flex items-center gap-1">
                      <span className="w-2 h-2 rounded-sm bg-ink" /> {currentVocab.known.toLocaleString()}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="w-2 h-2 rounded-sm bg-accent" /> {currentVocab.listenKnown.toLocaleString()}
                    </span>
                  </div>
                </div>
                {recentVocab.length === 0 ? (
                  <p className="text-xs text-mute leading-relaxed">{t('archive.vocabEmpty')}</p>
                ) : (
                  <div className="flex items-end gap-2 h-24">
                    {recentVocab.map(p => (
                      <div key={p.month} className="flex-1 min-w-0 flex flex-col items-center gap-1">
                        <div className="h-16 flex items-end justify-center gap-1 w-full">
                          <span className="w-2 rounded-t-sm bg-ink/80" style={{ height: Math.max(3, Math.round((p.known / topVocab) * 60)) }} />
                          <span className="w-2 rounded-t-sm bg-accent" style={{ height: p.listenKnown > 0 ? Math.max(3, Math.round((p.listenKnown / topVocab) * 60)) : 2 }} />
                        </div>
                        <span className="text-[10px] text-mute tabular-nums">{p.month.slice(2)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className={`${sheet} shadow-card p-4 flex flex-col gap-2.5`}>
                <p className="text-xs font-medium text-mute">{t('archive.milestones')}</p>
                <div className="flex flex-col divide-y divide-shade">
                  {milestones.map(m => {
                    const pct = Math.min(100, Math.round((m.current / Math.max(1, m.threshold)) * 100));
                    return (
                      <div key={m.id} className="py-2 first:pt-0 last:pb-0 flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2 text-[13px]">
                          <span className={m.reached ? 'font-medium text-ink' : 'text-mute'}>
                            {t(`archive.ms_${m.kind}` as DictKey, { n: m.threshold.toLocaleString() })}
                          </span>
                          <span className={m.reached ? 'text-xs text-accent font-medium shrink-0' : 'text-xs text-mute tabular-nums shrink-0'}>
                            {m.reached ? `✓ ${t('archive.msReached')}` : `${m.current.toLocaleString()} / ${m.threshold.toLocaleString()}`}
                          </span>
                        </div>
                        {!m.reached && (
                          <div className="h-1 rounded-full bg-shade overflow-hidden">
                            <div className="h-full rounded-full bg-accent/80" style={{ width: `${pct}%` }} />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
