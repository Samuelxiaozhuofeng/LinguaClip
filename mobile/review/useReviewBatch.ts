// Hook managing phone review queue loading, language chip filtering, batch slicing,
// next-batch computation, and listen-only preference (docs/android.md「碎片复习与长音频定位」).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VideoRecord } from '../../types';
import { cardLangs, type DeckLang } from '../../utils/deckLang';
import { getAllVideosFromDB } from '../../utils/fileSystemAccess';
import { hasKana, loadJa } from '../../utils/japanese';
import { deckCounts, getAllCards, subscribeCards, type ReviewCard } from '../../utils/review';
import type { LangFilter, LangPill } from './cardFilter';
import {
  allDueOrdered,
  buildDueLangPills,
  getReviewBatchPref,
  getReviewLangPref,
  getReviewListenOnlyPref,
  planNextBatch,
  planReviewQueue,
  setReviewLangPref,
  setReviewListenOnlyPref,
  type NextBatchPlan,
} from './reviewBatch';
import { resolveContinueRecord } from './useReviewClip';

async function ensureJaIfNeeded(cards: ReviewCard[], langs: Map<string, DeckLang>): Promise<void> {
  if (cards.some(c => c.deck === 'line' && (hasKana(c.text) || langs.get(c.id) === 'ja'))) {
    await loadJa();
  }
}

export function useReviewBatch(
  writesRef: React.MutableRefObject<Promise<unknown>[]>,
  idx: number,
  restored: number,
) {
  const batchPref = useMemo(getReviewBatchPref, []);
  const [queue, setQueue] = useState<ReviewCard[] | null | 'error'>(null);
  const [langs, setLangs] = useState<Map<string, DeckLang>>(() => new Map());
  const [pills, setPills] = useState<LangPill[]>([]);
  const [activeLang, setActiveLang] = useState<LangFilter>(getReviewLangPref);
  const [listenOnly, setListenOnlyState] = useState<boolean>(getReviewListenOnlyPref);
  const [continueRec, setContinueRec] = useState<VideoRecord | null>(null);
  const [totalDue, setTotalDue] = useState(0);
  const [nextPlan, setNextPlan] = useState<NextBatchPlan | null>(null);
  const [cardsRev, setCardsRev] = useState(0);

  const list = Array.isArray(queue) ? queue : [];
  const card = list[idx] as ReviewCard | undefined;
  const done = Array.isArray(queue) && idx >= list.length;
  const hasList = list.length > 0;

  const recordsRef = useRef<VideoRecord[]>([]);
  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  const activeLangRef = useRef<LangFilter>(activeLang);
  activeLangRef.current = activeLang;

  useEffect(() => {
    aliveRef.current = true;
    const seq = ++seqRef.current;
    Promise.all([getAllCards(), getAllVideosFromDB().catch(() => [])]).then(async ([all, recs]) => {
      if (!aliveRef.current || seqRef.current !== seq) return;
      recordsRef.current = recs;
      const counts = deckCounts(all);
      setTotalDue(counts.line.due + counts.word.due);
      const langOf = cardLangs(all, recs);
      setLangs(langOf);
      void resolveContinueRecord(recs).then(r => { if (aliveRef.current) setContinueRec(r); }, () => {});
      const plan = planReviewQueue(all, langOf, getReviewLangPref(), batchPref);
      await ensureJaIfNeeded(plan.allDue, langOf);
      if (!aliveRef.current || seqRef.current !== seq) return;
      setPills(plan.pills);
      setActiveLang(plan.lang);
      setQueue(plan.batch);
    }, e => {
      console.error(e);
      if (aliveRef.current && seqRef.current === seq) setQueue('error');
    });

    const unsub = subscribeCards(() => {
      getAllCards().then(all => {
        if (!aliveRef.current) return;
        const counts = deckCounts(all);
        setTotalDue(counts.line.due + counts.word.due);
        const langOf = cardLangs(all, recordsRef.current);
        setLangs(langOf);
        setPills(buildDueLangPills(allDueOrdered(all), langOf));
        setCardsRev(n => n + 1); // a round summary on screen re-plans its "again" batch from fresh cards
      }, console.error);
    });
    return () => { aliveRef.current = false; unsub(); };
  }, [batchPref]);

  // Round finished: recompute remaining due cards & next batch after pending writes settle.
  useEffect(() => {
    if (!done || !hasList) return;
    let cancelled = false;
    setNextPlan(null);
    Promise.allSettled(writesRef.current)
      .then(() => getAllCards())
      .then(all => {
        if (cancelled || !aliveRef.current) return;
        const langOf = cardLangs(all, recordsRef.current);
        setLangs(langOf);
        const plan = planNextBatch(all, langOf, activeLangRef.current, batchPref);
        setPills(plan.pills);
        setNextPlan(plan);
      })
      .catch(e => {
        console.error(e);
        if (!cancelled && aliveRef.current) {
          setNextPlan({
            nextLang: activeLangRef.current,
            nextBatch: [],
            totalRemaining: 0,
            switchedToAll: false,
            pills: [],
            showLangChips: false,
          });
        }
      });
    return () => { cancelled = true; };
  }, [done, hasList, restored, batchPref, writesRef, cardsRev]);

  const setListenOnly = useCallback((next: boolean) => {
    setListenOnlyState(next);
    setReviewListenOnlyPref(next);
  }, []);

  const switchLang = useCallback((nextLang: LangFilter, onReset: () => void) => {
    if (nextLang === activeLangRef.current && !done) return;
    setReviewLangPref(nextLang);
    activeLangRef.current = nextLang;
    setActiveLang(nextLang);
    const seq = ++seqRef.current;
    const pending = [...writesRef.current];
    Promise.allSettled(pending)
      .then(() => getAllCards())
      .then(async all => {
        if (!aliveRef.current || seqRef.current !== seq) return;
        const counts = deckCounts(all);
        setTotalDue(counts.line.due + counts.word.due);
        const langOf = cardLangs(all, recordsRef.current);
        const plan = planReviewQueue(all, langOf, nextLang, batchPref);
        await ensureJaIfNeeded(plan.batch, langOf);
        if (!aliveRef.current || seqRef.current !== seq) return;
        setLangs(langOf);
        setPills(plan.pills);
        setActiveLang(plan.lang);
        setNextPlan(null);
        onReset();
        setQueue(plan.batch);
      })
      .catch(console.error);
  }, [batchPref, done, writesRef]);

  const startAnotherRound = useCallback((onReset: () => void) => {
    if (!nextPlan?.nextBatch.length) return;
    setActiveLang(nextPlan.nextLang);
    setPills(nextPlan.pills);
    setQueue(nextPlan.nextBatch);
    setNextPlan(null);
    onReset();
  }, [nextPlan]);

  return {
    batchPref,
    queue,
    setQueue,
    list,
    card,
    done,
    langs,
    pills,
    activeLang,
    listenOnly,
    setListenOnly,
    continueRec,
    totalDue,
    nextPlan,
    switchLang,
    startAnotherRound,
  };
}
