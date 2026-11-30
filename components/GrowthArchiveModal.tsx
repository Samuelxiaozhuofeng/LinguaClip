// 桌面端跨语言终身成长档案弹窗（B2.2）：按语种筛选、听读写说累计时长、「看得懂 / 听得出」双曲线与纯事实里程碑（零连胜/积分/排行）。
import React, { useEffect, useMemo, useState } from 'react';
import { Check, X } from 'lucide-react';
import { Btn, Card, Seg } from './ui';
import { langName, type DeckLang } from '../utils/deckLang';
import { useLang, useT, type DictKey } from '../utils/i18n';
import {
  computeFactualMilestones, computeVocabTrend, getLedgerCache, listLedgerLanguages,
  subscribeLedger, summarizeLedger, syncVocabMonthlyFromReviewMeta,
  type FactualMilestone, type LedgerSnapshotData,
} from '../utils/growthLedger';

const formatDur = (sec: number, t: ReturnType<typeof useT>): string => {
  if (sec >= 3600) return t('archive.unitHours', { n: (sec / 3600).toFixed(1) });
  return t('archive.unitMins', { n: Math.floor(sec / 60) });
};

const pickDisplayMilestones = (all: FactualMilestone[]): FactualMilestone[] => {
  const byKind = new Map<string, FactualMilestone[]>();
  for (const m of all) {
    const arr = byKind.get(m.kind) ?? [];
    arr.push(m);
    byKind.set(m.kind, arr);
  }
  const shown: FactualMilestone[] = [];
  for (const list of byKind.values()) {
    const reached = list.filter(m => m.reached);
    const next = list.find(m => !m.reached);
    shown.push(...reached);
    if (next) shown.push(next);
  }
  return shown;
};

const GrowthArchiveModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const t = useT();
  const uiLang = useLang();
  const [data, setData] = useState<LedgerSnapshotData>(getLedgerCache);
  const [liveVocab, setLiveVocab] = useState<Record<string, [number, number]>>({});
  const [langFilter, setLangFilter] = useState<string>('all');

  useEffect(() => {
    let alive = true;
    const sync = () => {
      syncVocabMonthlyFromReviewMeta()
        .then(res => { if (alive) { setData(res.data); setLiveVocab(res.currentVocab); } })
        .catch(console.error);
    };
    sync();
    const unsub = subscribeLedger(() => { if (alive) setData(getLedgerCache()); });
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => { alive = false; unsub(); window.removeEventListener('keydown', onKey, true); };
  }, [onClose]);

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
      return {
        known: Math.max(latest?.known ?? 0, lv?.[0] ?? 0),
        listenKnown: Math.max(latest?.listenKnown ?? 0, lv?.[1] ?? 0),
      };
    }
    let liveK = 0, liveL = 0;
    for (const [k, l] of Object.values(liveVocab)) { liveK += k; liveL += l; }
    return {
      known: Math.max(latest?.known ?? 0, liveK),
      listenKnown: Math.max(latest?.listenKnown ?? 0, liveL),
    };
  }, [vocabTrend, liveVocab, activeLang]);

  const milestones = useMemo(() => pickDisplayMilestones(computeFactualMilestones(summary, currentVocab)), [summary, currentVocab]);
  const recentMonths = summary.monthly.slice(-12);
  const topMonthSec = Math.max(...recentMonths.map(m => m.totalSec), 1);
  const recentVocab = vocabTrend.slice(-12);
  const topVocab = Math.max(...recentVocab.map(p => Math.max(p.known, p.listenKnown)), 1);
  const hasAny = summary.totalSec > 0 || summary.linesDone > 0 || summary.wordsRead > 0 || summary.spokenLines > 0 || currentVocab.known > 0 || currentVocab.listenKnown > 0;

  const langLabel = (code: string) =>
    code === 'all' ? t('archive.allLangs') : langName(code as DeckLang, uiLang, t('deck.unsorted'));

  return (
    <div className="fixed inset-0 z-[90] bg-black/40 flex items-center justify-center p-4 fade-in" onClick={onClose}>
      <Card
        role="dialog"
        aria-modal="true"
        aria-label={t('archive.title')}
        onClick={e => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[86vh] flex flex-col overflow-hidden shadow-lift"
      >
        <div className="px-6 pt-5 pb-4 border-b border-line flex items-start justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <h2 className="text-xl font-semibold leading-tight text-ink">{t('archive.title')}</h2>
            <p className="mt-1 text-xs text-mute">{t('archive.sub')}</p>
          </div>
          <Btn square size="sm" flat onClick={onClose} aria-label={t('common.close')}>
            <X size={16} />
          </Btn>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-5 space-y-6">
          {languages.length > 0 && (
            <Seg<string>
              size="sm"
              className="flex-wrap"
              value={activeLang}
              onChange={setLangFilter}
              options={['all', ...languages].map(l => ({ value: l, label: langLabel(l) }))}
            />
          )}

          {!hasAny ? (
            <p className="py-10 text-center text-sm text-mute leading-relaxed">{t('archive.empty')}</p>
          ) : (
            <>
              <section className="space-y-3">
                <div className="flex items-baseline justify-between gap-4">
                  <div>
                    <span className="text-xs text-mute">{t('archive.totalHours')}</span>
                    <div className="mt-0.5 text-3xl font-semibold tracking-tight text-ink tabular-nums">
                      {formatDur(summary.totalSec, t)}
                    </div>
                  </div>
                  {summary.activeMonths > 0 && (
                    <span className="text-xs text-mute tabular-nums">
                      {t('archive.activeMonths', { n: summary.activeMonths })}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                  {[
                    [t('archive.skillListen'), formatDur(summary.listeningTotalSec, t)],
                    [t('archive.skillRead'), formatDur(summary.readSec, t)],
                    [t('archive.skillSpeak'), formatDur(summary.speakSec, t)],
                    [t('archive.skillReview'), formatDur(summary.reviewSec, t)],
                  ].map(([label, val]) => (
                    <div key={label} className="rounded-xl bg-shade px-3.5 py-2.5">
                      <div className="text-xs text-mute truncate">{label}</div>
                      <div className="mt-1 text-base font-semibold text-ink tabular-nums">{val}</div>
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-mute tabular-nums pt-0.5">
                  <span>{t('archive.linesDone')} · <strong className="font-medium text-ink">{summary.linesDone.toLocaleString()}</strong></span>
                  <span>{t('archive.wordsRead')} · <strong className="font-medium text-ink">{summary.wordsRead.toLocaleString()}</strong></span>
                  <span>{t('archive.spokenLines')} · <strong className="font-medium text-ink">{summary.spokenLines.toLocaleString()}</strong></span>
                </div>
              </section>

              {recentMonths.length > 0 && (
                <section className="space-y-2.5 pt-1 border-t border-line">
                  <h3 className="text-xs font-semibold tracking-wider text-mute uppercase">{t('archive.monthlyHours')}</h3>
                  <div className="flex items-end gap-2 h-24 pt-2">
                    {recentMonths.map((m, i) => {
                      const h = Math.max(4, Math.round((m.totalSec / topMonthSec) * 72));
                      const latest = i === recentMonths.length - 1;
                      return (
                        <div key={m.month} title={`${m.month} · ${formatDur(m.totalSec, t)}`} className="flex-1 min-w-0 flex flex-col items-center gap-1.5">
                          <div className="w-full h-[72px] flex items-end justify-center">
                            <span className={`w-full max-w-[20px] rounded-t-sm ${latest ? 'bg-accent' : 'bg-mute/45'}`} style={{ height: h }} />
                          </div>
                          <span className="text-[10px] text-mute tabular-nums truncate w-full text-center">{m.month.slice(2)}</span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              <section className="space-y-2.5 pt-1 border-t border-line">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-xs font-semibold tracking-wider text-mute uppercase">{t('archive.vocabTrend')}</h3>
                  <div className="flex items-center gap-4 text-xs text-mute tabular-nums">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-2.5 h-2.5 rounded-sm bg-ink" />
                      {t('archive.vocabRead')} {currentVocab.known.toLocaleString()}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-2.5 h-2.5 rounded-sm bg-accent" />
                      {t('archive.vocabListen')} {currentVocab.listenKnown.toLocaleString()}
                    </span>
                  </div>
                </div>
                {recentVocab.length === 0 ? (
                  <p className="text-xs text-mute leading-relaxed py-2">{t('archive.vocabEmpty')}</p>
                ) : (
                  <div className="flex items-end gap-2.5 h-28 pt-2">
                    {recentVocab.map(p => {
                      const kh = Math.max(3, Math.round((p.known / topVocab) * 80));
                      const lh = p.listenKnown > 0 ? Math.max(3, Math.round((p.listenKnown / topVocab) * 80)) : 2;
                      return (
                        <div
                          key={p.month}
                          title={`${p.month} · ${t('archive.vocabRead')} ${p.known} / ${t('archive.vocabListen')} ${p.listenKnown}`}
                          className="flex-1 min-w-0 flex flex-col items-center gap-1.5"
                        >
                          <div className="h-[80px] flex items-end justify-center gap-1 w-full">
                            <span className="w-2.5 rounded-t-sm bg-ink/80" style={{ height: kh }} />
                            <span className="w-2.5 rounded-t-sm bg-accent" style={{ height: lh }} />
                          </div>
                          <span className="text-[10px] text-mute tabular-nums truncate w-full text-center">{p.month.slice(2)}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section className="space-y-2.5 pt-1 border-t border-line">
                <h3 className="text-xs font-semibold tracking-wider text-mute uppercase">{t('archive.milestones')}</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {milestones.map(m => {
                    const pct = Math.min(100, Math.round((m.current / Math.max(1, m.threshold)) * 100));
                    return (
                      <div key={m.id} className="rounded-xl border border-line px-3.5 py-2.5 flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className={m.reached ? 'font-medium text-ink' : 'text-mute'}>
                            {t(`archive.ms_${m.kind}` as DictKey, { n: m.threshold.toLocaleString() })}
                          </span>
                          {m.reached ? (
                            <span className="inline-flex items-center gap-1 text-ink shrink-0">
                              <Check size={13} className="text-accent" /> {t('archive.msReached')}
                            </span>
                          ) : (
                            <span className="text-mute tabular-nums shrink-0">
                              {m.current.toLocaleString()} / {m.threshold.toLocaleString()}
                            </span>
                          )}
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
              </section>
            </>
          )}
        </div>
      </Card>
    </div>
  );
};

export default GrowthArchiveModal;
