import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PracticeMode } from '../types';
import { Rating, type Grade } from 'ts-fsrs';
import { Deck, ReviewCard, recordOutcome, getAllCards, dueQueue, gradeOf, previewDue, schedule, keepOrphans, wordCardId } from '../utils/review';
import { saveWordGuarded } from '../utils/storyStudio';
import { deferCard } from '../utils/reviewDefer';
import { getWordFront, getMasteredBtn } from '../utils/storage';
import { videoSrcFromPath } from '../utils/desktop';
import DictationLine from './DictationLine';
import DefinitionPanel from './DefinitionPanel';
import { WordFace } from './WordReview';
import { useLookup } from '../hooks/useLookup';
import type { DeckLang } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { useT } from '../utils/i18n';
import { countLine, usePracticeClock } from '../utils/today';
import SubtitleMask from './SubtitleMask';
import { setPeek } from '../utils/subtitleMask';
import { registerSyncBusyScope } from './SyncHost';
import { useReviewKeys } from '../hooks/useReviewKeys';
import { useReviewAudio } from '../hooks/useReviewAudio';
import { useReviewCardMeta } from '../hooks/useReviewCardMeta';
import { ReviewDone, ReviewFooter, ReviewHeader, ReviewMissing, ReviewProgress, ReviewUndoToast, SilentLineFace } from './ReviewStates';
import { ReviewPictureFront, ReviewPictureStage, useReviewPicture } from './ReviewPicture';
import { isSameLookupWord, keepPictureLookupWord } from '../hooks/useWordMarks';
import { PICTURE_EXAMPLE_SLOT } from '../utils/picture/cards';
import { shouldAutoPlayWordOnFlip } from '../utils/picture/crossModule';
import { isPictureId } from '../utils/picture/ids';
import { hasListenFace, leaveAction } from '../utils/listenFocusUi';
import { useListenCard } from '../hooks/useListenCard';
import { useTakeOutUndo } from '../hooks/useTakeOutUndo';
import { canRetry, skipItem, useExprItem, type StepUndo } from '../hooks/useExprWrite';
import { exprKeyAction } from '../utils/exprWrite/keys';
import { ExprStepUndoBar, ExprWriteBody, ExprWriteFooter } from './ExprWriteParts';
import { doneCountOf, exprDeferKey, exprDueQueue, exprLangOf, exprMixActive, exprStoreReadable, interleaveReview, type MixedItem } from '../utils/exprWrite/mixQueue';
import { cueMeaning } from '../utils/exprWrite/scene';
import { exprState, loadExpr } from '../utils/speakDrill/exprStore';
import { newRoundId } from '../utils/speakDrill/turnSession';
import type { Expr } from '../utils/speakDrill/exprModel';
import { useToast } from './ui';
import ListenReviewCard from './ListenReviewCard';

// A review round: one card (or mixed expression-writing prompt) at a time over the whole window.
// Sentence cards are dictated, word cards are recalled then turned, and expression items (desktop Today's review
// only, when `exprs` / `mixExpr` are passed from ReviewPage) use the AI teacher with isolated media & shortcuts.

export { clipOf, useClip } from '../hooks/useClip';

const ReviewSession: React.FC<{
  cards: ReviewCard[];
  exprs?: Expr[];
  mixExpr?: boolean;
  onClose: () => void;
  onFinish?: () => void;
  langOf?: (c: ReviewCard) => DeckLang;
  lang?: DeckLang | 'all';
  deck?: Deck | 'all';
  resume?: { name: string; label: string; onClick: () => void };
}> = ({ cards, exprs = [], mixExpr = false, onClose, onFinish, langOf, lang = 'all', deck, resume }) => {
  const t = useT();
  const toast = useToast();
  const [queue, setQueue] = useState<MixedItem[]>(() => interleaveReview(cards, exprs));
  const [round, setRound] = useState(0);
  const [idx, setIdx] = useState(0);
  const [mode, setMode] = useState<PracticeMode>(PracticeMode.INPUT);
  const [more, setMore] = useState<MixedItem[] | null>(null);
  const [turned, setTurned] = useState(false); // word card: answer showing
  const [suggest, setSuggest] = useState<Grade | undefined>(); // sentence card: what the dictation says
  const [at, setAt] = useState(0); // when the buttons came up: shown days and kept days share it
  const [stepUndo, setStepUndo] = useState<StepUndo | null>(null);
  const front = useMemo(getWordFront, []);
  const masteredBtn = useMemo(getMasteredBtn, []);
  const repeats = useRef(new Set<string>()); // cards already graded "Again" this round
  const removed = useRef(new Set<string>()); // taken out this round (deleted or stopped): not counted as done
  const skipped = useRef(new Set<string>()); // expressions skipped (推后) this round: not counted as done either
  const [restored, setRestored] = useState(0); // an undone take-out: work out "one more round" again
  const writes = useRef<Promise<unknown>[]>([]);
  const roundIdRef = useRef(newRoundId());
  const restoringIdx = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const shotRef = useRef<HTMLImageElement>(null);
  const blankEmptyRef = useRef(true);

  useEffect(() => registerSyncBusyScope(), []);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
    window.dispatchEvent(new CustomEvent('linguaclip-review-overlay', { detail: { delta: 1 } }));
    return () => { window.dispatchEvent(new CustomEvent('linguaclip-review-overlay', { detail: { delta: -1 } })); };
  }, []);

  const done = idx >= queue.length;
  const curItem = done ? undefined : queue[idx];
  const isExpr = curItem?.kind === 'expr';
  const curExpr = curItem?.kind === 'expr' ? curItem.expr : undefined;
  const card = curItem?.kind === 'card' ? curItem.card : undefined;
  const isWord = card?.deck === 'word';
  const isPic = !!card && isPictureId(card.videoId);
  const cardOnlyQueue = useMemo(() => queue.flatMap(it => (it.kind === 'card' ? [it.card] : [])), [queue]);
  const showKind = mixExpr || queue.some(it => it.kind === 'expr');

  const exprCtrl = useExprItem({
    onReportFail: () => toast.say(t('expr.reportFail')),
    onWrite: p => writes.current.push(p),
  });

  // Open (or clear) the expression controller when moving to / from an expression item; skip after undo restore.
  useEffect(() => {
    if (restoringIdx.current === idx) { restoringIdx.current = null; return; }
    if (isExpr && curExpr) exprCtrl.open(curExpr, roundIdRef.current);
    else exprCtrl.open(null, roundIdRef.current);
  }, [round, idx, curItem?.id, isExpr]); // eslint-disable-line react-hooks/exhaustive-deps

  const { splitsReady, splitVersion, dictLang, around, cardRec, expectAudio, silent: cardSilent } = useReviewCardMeta(cardOnlyQueue, card, langOf);
  const silent = isExpr || cardSilent;
  const listenFace = !isExpr && !isWord && !isPic && !cardSilent && hasListenFace(card);
  const exprClockLang: DictLang | null = curExpr ? (exprLangOf(curExpr) === 'other' ? null : (exprLangOf(curExpr) as DictLang)) : null;
  usePracticeClock('review', isExpr ? exprClockLang : dictLang);
  const reviewPic = useReviewPicture(card, card && cardRec?.id === card.id ? cardRec.rec : null);
  const { def, lookup, explain, closeDef } = useLookup(dictLang, card?.text ?? '', around);
  useEffect(closeDef, [card?.id, isExpr]); // eslint-disable-line react-hooks/exhaustive-deps

  const {
    clip, source, path, loop, timedWords, clearLoop, playCard, toggleLoop, playWord, canPlayWord, relink, videoPathOf,
  } = useReviewAudio({ card, isWord, isPic, silent, expectAudio: isExpr ? undefined : expectAudio, mode, dictLang, listen: listenFace });

  useEffect(() => { if (isExpr) { clearLoop(); clip.stop(); } }, [isExpr, idx]); // eslint-disable-line react-hooks/exhaustive-deps

  const keepWord = (word: string, definition: string, example: string, ai: string) => {
    if (!card) return;
    if (isPictureId(card.videoId) && card.start >= 0 && (!card.word || isSameLookupWord(word, card.word, dictLang))) {
      return keepPictureLookupWord({
        videoId: card.videoId, videoName: card.videoName, slot: card.start,
        slotWord: card.word,
        word, definition, example, ai, sentence: card.text, lang: dictLang,
      }).catch(e => { console.error(e); return 'saved' as const; });
    }
    const videoPath = videoPathOf(card);
    const isPicOther = isPictureId(card.videoId);
    const refStart = isPicOther ? PICTURE_EXAMPLE_SLOT : card.start;
    const refEnd = isPicOther ? PICTURE_EXAMPLE_SLOT : card.end;
    return saveWordGuarded({
      ref: { videoId: card.videoId, videoName: card.videoName, videoPath, text: card.text, start: refStart, end: refEnd },
      word, definition, example, ai,
      generated: cardRec?.rec?.generated,
      lang: dictLang,
    }).then(res => {
      if (res === 'saved' && isPicOther) keepOrphans([wordCardId(card.videoId, refStart, word)]);
      return res;
    }).catch(e => { console.error(e); return 'saved' as const; });
  };

  // Deferring un-graded items on skip / quit / unmount (cards & expressions share the same store via `expr:` prefix).
  const deferNow = () => {
    if (isExpr && curExpr) {
      // a first answer whose result is in is done, whatever its extra try did (a ref: the screen may not show it yet)
      if (!exprCtrl.settled()) deferCard(exprDeferKey(curExpr.id));
      return;
    }
    const act = leaveAction({ card: !!card && !done, grade: listenFace ? lc.state() : null, repeated: !!card && repeats.current.has(card.id) });
    if (act === 'commit') lc.commit(); else if (act === 'defer') deferCard(card!.id);
  };
  const next = () => { clip.stop(); blankEmptyRef.current = true; setMode(PracticeMode.INPUT); setTurned(false); setSuggest(undefined); setAt(0); setIdx(i => i + 1); };
  // An expression whose result is already in (screen not updated yet): the skip is ignored and the feedback shows (skipItem).
  const skip = () => {
    if (isExpr && curItem) {
      if (!skipItem(exprCtrl, () => { deferNow(); skipped.current.add(curItem.id); })) return;
    } else deferNow();
    setStepUndo(null);
    next();
  };
  const left = useRef(false);
  const leave = () => { if (left.current) return; left.current = true; deferNow(); };
  const quit = () => { leave(); onClose(); };
  const leaving = useRef(leave);
  leaving.current = leave;
  const unmountTimer = useRef(0);
  useEffect(() => { window.clearTimeout(unmountTimer.current); return () => { unmountTimer.current = window.setTimeout(() => leaving.current()); }; }, []);
  const committing = useRef(() => {});
  // window closed / reloaded (no unmount first): an expression not yet graded is deferred like quit; a listen card commits
  committing.current = () => { if (isExpr) deferNow(); else if (listenFace) lc.commit(); };
  useEffect(() => { const f = () => committing.current(); window.addEventListener('pagehide', f); return () => window.removeEventListener('pagehide', f); }, []);

  const langOfRef = useRef(langOf);
  langOfRef.current = langOf;
  const cardOnlyQueueRef = useRef(cardOnlyQueue);
  cardOnlyQueueRef.current = cardOnlyQueue;
  // Round over: wait for card grades, expression attempts & difficulty writes, then recompute 「再来一轮」.
  // Read `langOf` from a ref so ReviewPage re-rendering on store updates never cancels this effect in a loop.
  useEffect(() => {
    if (!done) return;
    let cancelled = false;
    const moreDeck = deck ?? cardOnlyQueueRef.current[0]?.deck ?? 'all';
    const wantMix = mixExpr && moreDeck === 'all' && exprMixActive();
    setMore(null);
    Promise.allSettled(writes.current)
      .then(() => Promise.all([getAllCards(), wantMix ? loadExpr().catch(() => null) : Promise.resolve(null)]))
      .then(([all]) => {
        if (cancelled) return;
        const now = Date.now();
        const lo = langOfRef.current;
        const nextCards = dueQueue(lang === 'all' || !lo ? all : all.filter(c => lo(c) === lang), moreDeck, now);
        const st = wantMix && exprMixActive() ? exprState() : null;
        const nextExprs = st && exprStoreReadable(st) ? exprDueQueue(Object.values(st.exprs), st.logs, now, { lang }) : [];
        setMore(interleaveReview(nextCards, nextExprs));
      })
      .catch(e => { console.error(e); if (!cancelled) setMore([]); });
    return () => { cancelled = true; };
  }, [done, queue, restored, deck, mixExpr, lang]);

  const missing = !done && !isExpr && expectAudio === true && source === null;
  const ready = !done && !isExpr && !!card && splitsReady && (silent || !!path);
  const flipCard = !isExpr && (isWord || cardSilent);
  const grading = !isExpr && ready && (flipCard ? turned : mode === PracticeMode.FEEDBACK);
  useEffect(() => { if (grading) setAt(Date.now()); }, [grading, card]);
  const due = useMemo(() => { try { return card && at ? previewDue(card, at) : null; } catch (e) { console.error(e); return null; } }, [card, at]);

  const turn = () => {
    setTurned(true);
    if (source) playCard();
    else if (shouldAutoPlayWordOnFlip({ isPic, isWord: !!isWord, hasSource: !!source })) playWord();
  };
  const complete = () => { if (mode === PracticeMode.INPUT) setMode(PracticeMode.FEEDBACK); };
  const replay = (_auto?: boolean, fromRatio?: number, toRatio?: number) => playCard(undefined, fromRatio, toRatio);

  const recordGrade = (g: Grade, when: number) => {
    if (!card || !when) return;
    setStepUndo(null);
    const videoPath = videoPathOf(card);
    writes.current.push(recordOutcome({ ...card, videoPath }, g, when).catch(console.error));
    if (!isWord && !repeats.current.has(card.id)) countLine();
    if (g === Rating.Again) {
      repeats.current.add(card.id);
      try {
        const again = { ...card, videoPath, fsrs: schedule(card, g, when).fsrs };
        setQueue(q => [...q, { kind: 'card', id: again.id, card: again }]);
      } catch (e) { console.error(e); }
    }
  };
  const grade = (g: Grade) => { if (!card || !at) return; recordGrade(g, at); next(); };
  const lc = useListenCard({ card, active: listenFace, source, clip, onRecord: (g, when) => recordGrade(g as Grade, when) });
  const listenNext = () => { if (lc.commit() !== null) next(); };

  const { undo, master: masterCard, takeOut, takeBack } = useTakeOutUndo(writes, (id, kind) => {
    setRestored(n => n + 1);
    if (kind !== 'mastered') removed.current.delete(id);
  });
  const master = () => {
    if (!card) return;
    setStepUndo(null);
    lc.drop();
    masterCard(card.id);
    if (!repeats.current.has(card.id)) countLine();
    next();
  };
  const remove = () => {
    if (!card) return;
    setStepUndo(null);
    lc.drop();
    takeOut(card.id);
    setQueue(q => q.filter((it, i) => i <= idx || it.id !== card.id));
    removed.current.add(card.id);
    next();
  };
  const canMaster = !isExpr && masteredBtn && !isWord;
  const fastPass = () => {
    if (!card || cardSilent || !path || !splitsReady || isWord || listenFace || grading || !canMaster) return;
    clearLoop(); setMode(PracticeMode.FEEDBACK); setAt(Date.now()); setSuggest(Rating.Good);
  };

  // Expression actions inside mixed review (shared with standalone ExprWriteSession).
  const exprAdvance = () => {
    const u = exprCtrl.commit(idx);
    setStepUndo(u);
    next();
  };
  const exprUndoStep = () => {
    if (!stepUndo) return;
    const u = stepUndo;
    setStepUndo(null);
    restoringIdx.current = u.idx;
    setIdx(u.idx);
    exprCtrl.undoCommit(u);
  };
  const onExprAnswer = (s: string) => { if (s) setStepUndo(null); exprCtrl.setAnswer(s); };
  // Keys while an expression is showing (window capture, before anything else): one decision in keys.ts.
  // true = handled here; false = let it go on (Esc with nothing to close → quit; a pick card / follow-up box closes itself).
  const onExprKey = (ev: KeyboardEvent): boolean => {
    const it = exprCtrl.item;
    const act = exprKeyAction(ev, {
      phase: it?.phase ?? null, retry: it?.phase === 'graded' ? it.retry?.phase ?? null : null,
      canRetry: canRetry(it), askOpen: !!rootRef.current?.querySelector('[data-ew-ask]'),
    });
    if (!act || act === 'quit' || act === 'closeAsk') return false;
    if (act === 'next') exprAdvance();
    else if (act === 'submit') exprCtrl.submit();
    else if (act === 'submitRetry') exprCtrl.submitRetry();
    else if (act === 'retry') exprCtrl.startRetry();
    else if (act === 'leaveRetry') exprCtrl.leaveRetry();
    return true;
  };

  const again = () => {
    if (!more?.length) return;
    writes.current = [];
    roundIdRef.current = newRoundId();
    restoringIdx.current = null;
    setStepUndo(null);
    setQueue(more);
    setRound(r => r + 1);
    setIdx(0);
    blankEmptyRef.current = true;
    setMode(PracticeMode.INPUT);
    setTurned(false);
    setSuggest(undefined);
    setAt(0);
    repeats.current.clear();
    removed.current.clear();
    skipped.current.clear();
  };

  const defOpen = !isExpr && def.word !== null;
  const front0 = flipCard && !turned && ready;
  const canRemove = !isExpr && !!card && !done;
  const maskId = done || isExpr || silent || missing || front0 ? null : card?.videoId;
  useEffect(() => setPeek(false), [curItem?.id, idx]);
  useReviewKeys({
    rootRef, blankEmptyRef, quit, done, defOpen, closeDef, front0, grading, suggest, grade,
    turn, playCard, toggleLoop, master, canMaster, fastPass, remove, canRemove, isWord, isExpr, playWord, maskId, exprKey: onExprKey,
    listen: listenFace && ready ? { pick: lc.pick, flip: lc.flip, again: lc.playAll, next: listenNext, flipped: lc.flipped } : null,
  });

  const hidden = done || isExpr || silent || missing || front0 || (listenFace && !lc.flipped);
  const kindLabel = isExpr ? t('ew.kindExpr') : showKind ? t(isWord ? 'review.deckWord' : 'review.deckLine') : undefined;
  const eIt = isExpr ? exprCtrl.item : null;
  const exprOrig = eIt?.expr.sources.find(x => !x.off);
  const exprCue = eIt ? cueMeaning(eIt.expr.meaning, { base: eIt.expr.base, text: eIt.expr.text, line: exprOrig?.text }) : '';
  const plainFrame = silent || (done && cardOnlyQueue.length === 0);

  return (
    <div ref={rootRef} data-review-session data-review-item-kind={done ? 'done' : isExpr ? 'expr' : card?.deck} onKeyDown={e => e.stopPropagation()} className={`fixed inset-0 z-50 ${plainFrame ? 'bg-page' : 'bg-black'} flex flex-col fade-in`}>
      {plainFrame ? (
        !done && !isExpr && reviewPic ? (
          <ReviewPictureStage pic={reviewPic} turned={turned}>
            <ReviewHeader done={done} canRemove={canRemove} current={idx + 1} total={queue.length} onQuit={quit} onRemove={remove} />
          </ReviewPictureStage>
        ) : (
          <div className="relative h-16 shrink-0">
            <ReviewHeader done={done} canRemove={canRemove} current={idx + 1} total={queue.length} onQuit={quit} onRemove={remove} />
          </div>
        )
      ) : (
        <div className="relative min-h-0 flex items-center justify-center" style={{ flex: listenFace ? '28 1 0' : isWord && turned ? '45 1 0' : '60 1 0' }}>
          {clip.video(`block w-full h-full object-contain ${hidden ? 'invisible' : ''}`)}
          {!hidden && source?.image && <img ref={shotRef} src={videoSrcFromPath(source.image)} alt="" className="absolute inset-0 w-full h-full object-contain" />}
          {!hidden && card && <SubtitleMask videoId={card.videoId} media={source?.image ? shotRef : clip.ref} edit={false} />}
          {front0 && <p className="absolute text-[13px] text-mute">{t('review.hidden')}</p>}
          <ReviewHeader done={done} canRemove={canRemove} current={idx + 1} total={queue.length} onQuit={quit} onRemove={remove} />
        </div>
      )}

      <section className={`relative ${plainFrame && !(!done && !isExpr && reviewPic) ? 'flex-1 min-h-0' : '-mt-6 min-h-[340px] rounded-t-3xl'} bg-page flex flex-col`} style={plainFrame && !(!done && !isExpr && reviewPic) ? undefined : { flex: listenFace ? '72 1 0' : isWord && turned ? '55 1 0' : '40 1 0' }}>
        {!done && <ReviewProgress idx={idx} total={queue.length} kindLabel={kindLabel} videoName={isExpr ? undefined : card?.videoName} />}

        <div className="flex-1 min-h-0 overflow-y-auto px-6 lg:px-24 py-5 flex flex-col">
          <div className={`${isExpr ? 'mt-[3vh] max-w-xl' : 'mt-[5vh] max-w-4xl'} w-full mx-auto flex flex-col items-center gap-6 text-center`}>
            {stepUndo && !isExpr && <ExprStepUndoBar undo={stepUndo} onUndo={exprUndoStep} className="self-center" />}
            {done ? (
              <ReviewDone
                doneCount={doneCountOf(queue, removed.current, skipped.current)}
                moreCount={more?.length ?? 0}
                resume={resume} onAgain={again} onFinish={onFinish} onClose={onClose}
              />
            ) : isExpr && eIt ? (
              <>
                {stepUndo && <ExprStepUndoBar undo={stepUndo} onUndo={exprUndoStep} className="self-start" />}
                <ExprWriteBody it={eIt} cue={exprCue} onAnswer={onExprAnswer} onHint={exprCtrl.showHint} onFlip={exprCtrl.flip}
                  onRetry={exprCtrl.startRetry} onRetryAnswer={exprCtrl.setRetryAnswer} />
              </>
            ) : missing ? (
              <ReviewMissing videoName={card!.videoName} onRelink={() => { relink().catch(console.error); }} onSkip={skip} />
            ) : ready && card ? (
              isWord ? (
                !turned && reviewPic ? (
                  <ReviewPictureFront key={`${round}-${idx}`} />
                ) : (
                  <WordFace
                    key={`${round}-${idx}`}
                    card={card}
                    front={front}
                    turned={turned}
                    onLookup={lookup}
                    onReplay={source ? () => playCard() : null}
                    onPlayWord={canPlayWord ? playWord : undefined}
                  />
                )
              ) : silent ? (
                <SilentLineFace key={`${round}-${idx}`} card={card} turned={turned} onLookup={lookup} />
              ) : listenFace ? (
                <ListenReviewCard key={`${round}-${idx}`} card={card} lc={lc} canMaster={canMaster} onNext={listenNext} onSkip={skip} onMaster={master} />
              ) : (
                <>
                  <DictationLine
                    key={`${round}-${idx}`}
                    targetText={card.text}
                    mode={mode}
                    splitVersion={splitVersion}
                    hideNext inReview
                    onComplete={complete} onReplay={replay}
                    timedWords={timedWords}
                    onLookup={lookup}
                    onResult={o => setSuggest(gradeOf(o))}
                    onFastPass={canMaster ? fastPass : undefined}
                    onEmptyChange={empty => { blankEmptyRef.current = empty; }}
                  />
                  {mode === PracticeMode.FEEDBACK && card.ai && (
                    <p data-card-ai className="w-full max-w-3xl text-left text-[14px] leading-relaxed whitespace-pre-line rounded-xl bg-accent-soft px-4 py-2.5 fade-in">
                      {t('ai.notePrefix')}{card.ai}
                    </p>
                  )}
                </>
              )
            ) : null}
          </div>
        </div>

        {isExpr && eIt ? (
          <footer className="shrink-0 border-t border-line px-6 lg:px-24 py-3.5">
            <div className="max-w-xl mx-auto">
              <ExprWriteFooter
                it={eIt}
                onText={s => onExprAnswer(eIt.answer.trim() ? `${eIt.answer.trim()} ${s}` : s)}
                onSkip={skip} onSubmit={exprCtrl.submit} onNext={exprAdvance} onToggleLevel={exprCtrl.toggleLevel}
                onRetry={exprCtrl.startRetry} onLeaveRetry={exprCtrl.leaveRetry} onSubmitRetry={exprCtrl.submitRetry}
                onRetryText={s => exprCtrl.setRetryAnswer(eIt.retry?.answer.trim() ? `${eIt.retry.answer.trim()} ${s}` : s)}
              />
            </div>
          </footer>
        ) : !(listenFace && ready) && <ReviewFooter
          front0={front0} grading={grading} at={at} hidden={hidden} hasPath={!!path}
          isWord={isWord} due={due} suggest={suggest} canMaster={canMaster} loop={loop}
          onTurn={turn} onSkip={skip} onPlay={() => playCard()} onToggleLoop={toggleLoop} onGrade={grade} onMaster={master}
        />}
      </section>
      {undo?.shown && <ReviewUndoToast key={undo.n} text={t(undo.shown === 'mastered' ? 'review.masteredToast' : undo.shown === 'removed' ? 'cards.removedToast' : undo.shown === 'stopped' ? 'cards.stoppedToast' : 'cards.resumedToast')} onUndo={takeBack} />}
      {defOpen && <DefinitionPanel key={def.word} def={def} onClose={closeDef} onExplain={explain} onKeepWord={keepWord}
        at={card ? { videoId: card.videoId, start: card.start, ...(isPic && card.word ? { slotWord: card.word } : {}) } : null}
        say={card && (source || isPic) ? { videoId: card.videoId, text: card.text, start: card.start, end: card.end, source: isPic ? null : source } : null} />}
      {toast.view}
    </div>
  );
};

export default ReviewSession;
