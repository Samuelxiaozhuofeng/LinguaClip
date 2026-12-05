import React, { useMemo, useState } from 'react';
import { Play, RotateCcw } from 'lucide-react';
import { VideoRecord } from '../types';
import { ReviewCard, dueQueue, inReview } from '../utils/review';
import { useDueSnapshot } from '../hooks/useDueSnapshot';
import { DeckLang, cardLangs } from '../utils/deckLang';
import { getAllVideosFromDB } from '../utils/fileSystemAccess';
import { getRelistenOn, getTodayBar } from '../utils/storage';
import { persistSkipRelisten, pickComfortMaterial, pickDueRelisten } from '../utils/relisten';
import { continueModeLabel } from '../utils/lastWayCard';
import { useT } from '../utils/i18n';
import { Btn } from './ui';
import ReviewSession from './ReviewSession';

// The Learn home's quiet 3-row "Today" bar (docs/stats.md, B2.2):
// 1. Due review (or quiet all-done note), 2. Spaced relisten suggestion (toggleable via relistenOn),
// 3. Continue or comfortable 75%–95% known-% material. Switched off in settings it reads nothing
// and renders only `right` (e.g. the shelf filter).
const TodayBar: React.FC<{
  lead?: VideoRecord;
  records?: VideoRecord[];
  vocabPcts?: ReadonlyMap<string, number>;
  mode: (v: VideoRecord) => string;
  onResume: (v: VideoRecord) => void;
  onChanged?: () => void;
  right?: React.ReactNode;
}> = ({ lead, records, vocabPcts, mode, onResume, onChanged, right }) => {
  const t = useT();
  const on = getTodayBar();
  const relistenOn = getRelistenOn();
  const [skippedIds, setSkippedIds] = useState<Set<string>>(() => new Set());
  // The top bar's snapshot (same cards, same `now`); null = not read yet, or unreadable: no review cell.
  const due = useDueSnapshot(on);
  const [session, setSession] = useState<{ cards: ReviewCard[]; langOf?: (c: ReviewCard) => DeckLang } | null>(null);

  const start = async () => {
    if (!due) return;
    const { cards } = due;
    const queue = dueQueue(cards, 'all', due.now);
    const recordsList = await getAllVideosFromDB().catch(() => null);
    const langs = recordsList ? cardLangs(cards, recordsList) : null;
    setSession({ cards: queue, langOf: langs ? c => langs.get(c.id) ?? cardLangs([c], recordsList!).get(c.id)! : undefined });
  };

  const dueRelisten = useMemo(() => {
    if (!on || !relistenOn || !records?.length) return null;
    const eligible = skippedIds.size > 0 ? records.filter(r => !skippedIds.has(r.id)) : records;
    return pickDueRelisten(eligible, Date.now(), true);
  }, [on, relistenOn, records, skippedIds]);

  const comfort = useMemo(() => {
    if (!on || !records?.length || !vocabPcts || vocabPcts.size === 0) return null;
    const exclude = new Set<string>();
    if (dueRelisten) exclude.add(dueRelisten.id);
    if (lead) exclude.add(lead.id);
    return pickComfortMaterial(records, vocabPcts, exclude.size > 0 ? exclude : undefined);
  }, [on, records, vocabPcts, dueRelisten, lead]);

  const skipDue = (id: string) => {
    setSkippedIds(prev => new Set(prev).add(id));
    void persistSkipRelisten(id).then(() => onChanged?.()).catch(console.error);
  };

  const what = on && due ? [due.line && t(due.line === 1 ? 'home.reviewLineOne' : 'home.reviewLine', { n: due.line }), due.word && t(due.word === 1 ? 'home.reviewWordOne' : 'home.reviewWord', { n: due.word })].filter(Boolean).join(' · ') : '';
  const hasReviewRow = on && !!due && (!!what || due.cards.some(inReview));
  const showRows = on && (hasReviewRow || !!dueRelisten || !!comfort);
  if (!showRows && !right && !session) return null;

  const resume = lead ? {
    name: lead.displayName,
    label: continueModeLabel(lead, mode(lead), t),
    onClick: () => { setSession(null); onResume(lead); },
  } : undefined;

  return (
    <>
      {(showRows || right) && (
        <div className="mb-5 flex flex-col gap-2.5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-3 min-w-0">
            {showRows ? (
              <span className="shrink-0 text-[13px] font-medium text-mute">{t('home.todayLabel')}</span>
            ) : <span />}
            {right}
          </div>
          {showRows && (
            <section
              aria-label={t('home.todayLabel')}
              className="rounded-xl bg-page border border-line divide-y divide-line overflow-hidden"
            >
              {hasReviewRow && (
                <div className="px-3.5 py-2 flex items-center justify-between gap-3 min-w-0">
                  <span className="text-[13px] text-mute truncate">
                    {what ? t('nav.review') : t('home.todayAllDone')}
                  </span>
                  {what && (
                    <Btn tone="accent" size="sm" onClick={start} className="shrink-0">
                      <Play size={13} fill="currentColor" /> {t('home.reviewDue', { what })}
                    </Btn>
                  )}
                </div>
              )}
              {dueRelisten && (
                <div className="px-3.5 py-2 flex items-center justify-between gap-3 min-w-0" data-testid="today-relisten-row">
                  <div className="flex items-center gap-2 min-w-0 text-[13px]">
                    <RotateCcw size={13} className="shrink-0 text-accent" />
                    <span className="shrink-0 text-mute">{t('relisten.label')}</span>
                    <span className="font-medium text-ink truncate" title={dueRelisten.displayName}>{dueRelisten.displayName}</span>
                    <span className="shrink-0 text-mute">
                      · {dueRelisten.relisten!.lastMissed > 0
                        ? t('relisten.dueNote', { n: dueRelisten.relisten!.lastMissed })
                        : t('relisten.dueClean')}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Btn size="sm" flat onClick={() => skipDue(dueRelisten.id)}>{t('relisten.skip')}</Btn>
                    <Btn size="sm" onClick={() => onResume(dueRelisten)}>{t('relisten.start')}</Btn>
                  </div>
                </div>
              )}
              {comfort && (
                <div className="px-3.5 py-2 flex items-center justify-between gap-3 min-w-0" data-testid="today-comfort-row">
                  <div className="flex items-center gap-2 min-w-0 text-[13px]">
                    <span className="shrink-0 text-mute">{t('today.comfortLabel')}</span>
                    <span className="font-medium text-ink truncate" title={comfort.record.displayName}>
                      {comfort.record.displayName}
                    </span>
                    <span className="shrink-0 text-mute">
                      · {t('today.comfortPct', { n: comfort.pct })}
                    </span>
                  </div>
                  <Btn size="sm" flat onClick={() => onResume(comfort.record)} className="shrink-0">
                    {t('today.open')}
                  </Btn>
                </div>
              )}
            </section>
          )}
        </div>
      )}
      {session && <ReviewSession cards={session.cards} deck="all" resume={resume} onClose={() => setSession(null)} langOf={session.langOf} />}
    </>
  );
};

export default TodayBar;
