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
import ListenReviewCard from './ListenReviewCard';

// A review round: one card at a time over the whole window (clip on top, a white
// sheet below, like the practice page). A sentence card is dictated, a word card is
// thought about then turned; either ends on the four FSRS buttons, and "Again" comes
// back at the end of the round. Also opened on top of the practice page, so it owns its keys.

export { clipOf, useClip } from '../hooks/useClip';

// `langOf` (from a library page): each card's language deck. Then lookups use the card's
// own language, and "more" after the round stays in the deck the round came from.
// onFinish: the done screen's button, when finishing leads on (the listening page's next section); quitting stays onClose.
const ReviewSession: React.FC<{
  cards: ReviewCard[];
  onClose: () => void;
  onFinish?: () => void;
  langOf?: (c: ReviewCard) => DeckLang;
  lang?: DeckLang | 'all';
  deck?: Deck | 'all';
  resume?: { name: string; label: string; onClick: () => void };
}> = ({ cards, onClose, onFinish, langOf, lang = 'all', deck, resume }) => {
  const t = useT();
  const [queue, setQueue] = useState(cards);
  const [round, setRound] = useState(0);
  const [idx, setIdx] = useState(0);
  const [mode, setMode] = useState<PracticeMode>(PracticeMode.INPUT);
  const [more, setMore] = useState<ReviewCard[] | null>(null);
  const [turned, setTurned] = useState(false); // word card: answer showing
  const [suggest, setSuggest] = useState<Grade | undefined>(); // sentence card: what the dictation says
  const [at, setAt] = useState(0); // when the buttons came up: shown days and kept days share it
  const front = useMemo(getWordFront, []);
  const masteredBtn = useMemo(getMasteredBtn, []);
  const repeats = useRef(new Set<string>()); // cards already graded "Again" this round
  const removed = useRef(new Set<string>()); // taken out this round (deleted or stopped): not counted as done
  const [restored, setRestored] = useState(0); // an undone take-out: work out "one more round" again
  const writes = useRef<Promise<unknown>[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const shotRef = useRef<HTMLImageElement>(null);
  const blankEmptyRef = useRef(true);

  useEffect(() => registerSyncBusyScope(), []);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
    window.dispatchEvent(new CustomEvent('linguaclip-review-overlay', { detail: { delta: 1 } }));
    return () => { window.dispatchEvent(new CustomEvent('linguaclip-review-overlay', { detail: { delta: -1 } })); };
  }, []);
  const card = queue[idx] as ReviewCard | undefined;
  const done = idx >= queue.length;
  const isWord = card?.deck === 'word';
  const isPic = !!card && isPictureId(card.videoId);

  const { splitsReady, splitVersion, dictLang, around, cardRec, expectAudio, silent } = useReviewCardMeta(queue, card, langOf);
  const listenFace = !isWord && !isPic && !silent && hasListenFace(card); // docs/relisten.md 3b: judge by ear first, then turn
  usePracticeClock('review', dictLang);
  const reviewPic = useReviewPicture(card, cardRec?.id === card?.id ? cardRec.rec : null);
  const { def, lookup, explain, closeDef } = useLookup(dictLang, card?.text ?? '', around);
  useEffect(closeDef, [card]); // eslint-disable-line react-hooks/exhaustive-deps

  const {
    clip, source, path, loop, timedWords, clearLoop, playCard, toggleLoop, playWord, canPlayWord, relink, videoPathOf,
  } = useReviewAudio({ card, isWord, isPic, silent, expectAudio, mode, dictLang, listen: listenFace });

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
      if (res === 'saved' && isPicOther) {
        keepOrphans([wordCardId(card.videoId, refStart, word)]);
      }
      return res;
    }).catch(e => { console.error(e); return 'saved' as const; });
  };

  // 没打分就离开（跳过 / 退出时正显示的那张）：下次排到后面；本轮重来过的不算。听辨卡选过了就在离开时写下那次打分，
  // 已写过 / 作废的什么都不做（leaveAction 只看打分状态，docs/relisten.md 3b）。
  const deferNow = () => {
    const act = leaveAction({ card: !!card && !done, grade: listenFace ? lc.state() : null, repeated: !!card && repeats.current.has(card.id) });
    if (act === 'commit') lc.commit(); else if (act === 'defer') deferCard(card!.id);
  };
  const skip = () => { deferNow(); next(); };
  // 退出与卸载共用一次性标记：退出时处理过，随后的卸载不再处理第二遍。
  const left = useRef(false);
  const leave = () => { if (left.current) return; left.current = true; deferNow(); };
  const quit = () => { leave(); onClose(); };
  // 别的路径卸载（如键盘切到底层导航）也算退出；延到下一拍，StrictMode 的假卸载随即重挂会取消它。
  const leaving = useRef(leave);
  leaving.current = leave;
  const unmountTimer = useRef(0);
  useEffect(() => { window.clearTimeout(unmountTimer.current); return () => { unmountTimer.current = window.setTimeout(() => leaving.current()); }; }, []);
  // Window closing: try to land a listening card's choice (may not make it; then that one grade is lost).
  const committing = useRef(() => {});
  committing.current = () => { if (listenFace) lc.commit(); };
  useEffect(() => { const f = () => committing.current(); window.addEventListener('pagehide', f); return () => window.removeEventListener('pagehide', f); }, []);
  const next = () => { clip.stop(); blankEmptyRef.current = true; setMode(PracticeMode.INPUT); setTurned(false); setSuggest(undefined); setAt(0); setIdx(i => i + 1); };

  // Round over: anything still due in this deck? Waits for the grades to land first.
  useEffect(() => {
    if (!done) return;
    let cancelled = false;
    const moreDeck = deck ?? queue[0]?.deck ?? 'line';
    setMore(null);
    Promise.allSettled(writes.current)
      .then(() => getAllCards())
      .then(all => { if (!cancelled) setMore(dueQueue(lang === 'all' || !langOf ? all : all.filter(c => langOf(c) === lang), moreDeck)); })
      .catch(e => { console.error(e); if (!cancelled) setMore([]); });
    return () => { cancelled = true; };
  }, [done, queue, restored, deck]);

  const missing = !done && expectAudio === true && source === null;
  const ready = !!card && splitsReady && !done && (silent || !!path);
  const flipCard = isWord || silent;
  const grading = ready && (flipCard ? turned : mode === PracticeMode.FEEDBACK);
  useEffect(() => { if (grading) setAt(Date.now()); }, [grading, card]);
  // A card the scheduler can't read still gets its buttons, just without the days.
  const due = useMemo(() => { try { return card && at ? previewDue(card, at) : null; } catch (e) { console.error(e); return null; } }, [card, at]);

  const turn = () => {
    setTurned(true);
    if (source) playCard();
    else if (shouldAutoPlayWordOnFlip({ isPic, isWord: !!isWord, hasSource: !!source })) playWord();
  };
  const complete = () => { if (mode === PracticeMode.INPUT) setMode(PracticeMode.FEEDBACK); };
  const replay = (_auto?: boolean, fromRatio?: number, toRatio?: number) => playCard(undefined, fromRatio, toRatio);

  // Recorded with the moment the buttons came up, so the days kept are the days shown.
  const recordGrade = (g: Grade, when: number) => {
    if (!card || !when) return;
    const videoPath = videoPathOf(card);
    writes.current.push(recordOutcome({ ...card, videoPath }, g, when).catch(console.error));
    if (!isWord && !repeats.current.has(card.id)) countLine();
    if (g === Rating.Again) {
      repeats.current.add(card.id);
      try {
        const again = { ...card, videoPath, fsrs: schedule(card, g, when).fsrs };
        setQueue(q => [...q, again]);
      } catch (e) { console.error(e); } // unreadable schedule: no second pass, but the round goes on
    }
  };
  const grade = (g: Grade) => { if (!card || !at) return; recordGrade(g, at); next(); };
  // Listening card: the choice is written once, here (or on leaving), with the last pick; 1 = Again, 3 = Good.
  const lc = useListenCard({ card, active: listenFace, source, clip, onRecord: (g, when) => recordGrade(g as Grade, when) });
  const listenNext = () => { if (lc.commit() !== null) next(); };

  // The note at the top with its undo: "got it", or 移出复习 (hooks/useTakeOutUndo.ts; undo re-counts "one more round").
  const { undo, master: masterCard, takeOut, takeBack } = useTakeOutUndo(writes, (id, kind) => {
    setRestored(n => n + 1); // drops a "one more round" worked out before, and waits for this write
    if (kind !== 'mastered') removed.current.delete(id);
  });
  // "Got it" (docs/review.md): out of review from now on; counts like a grade. Undo = the same switch off.
  const master = () => {
    if (!card) return;
    lc.drop();
    masterCard(card.id);
    if (!repeats.current.has(card.id)) countLine();
    next();
  };
  // 移出复习 (docs/relisten.md 3b, docs/review.md「复习里移出」): never reviewed = deleted, else stopped; gone from this
  // round at once with its repeats; undo puts it back (a deleted card whole, clip files held meanwhile).
  const remove = () => {
    if (!card) return;
    lc.drop();
    takeOut(card.id);
    setQueue(q => q.filter((c, i) => i <= idx || c.id !== card.id));
    removed.current.add(card.id);
    next();
  };
  const canMaster = masteredBtn && !isWord;
  const fastPass = () => {
    if (!card || silent || !path || !splitsReady || isWord || listenFace || grading || !canMaster) return;
    clearLoop(); setMode(PracticeMode.FEEDBACK); setAt(Date.now()); setSuggest(Rating.Good);
  };

  const again = () => {
    if (!more?.length) return;
    writes.current = [];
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
  };

  // Own keys only: Esc closes the definition, else quits; Space turns a word card; 1–4 grade,
  // Enter takes the suggested grade; nothing reaches the page underneath.
  const defOpen = def.word !== null;
  const front0 = flipCard && !turned && ready;
  const canRemove = !!card && !done;
  const maskId = done || silent || missing || front0 ? null : card?.videoId; // the mask shows on this card's picture (docs/subtitle-mask.md)
  useEffect(() => setPeek(false), [card?.id, idx]); // lifted for one card only (idx: "Again" on the last card re-queues the same id)
  useReviewKeys({
    rootRef, blankEmptyRef, quit, done, defOpen, closeDef, front0, grading, suggest, grade,
    turn, playCard, toggleLoop, master, canMaster, fastPass, remove, canRemove, isWord, playWord, maskId,
    listen: listenFace && ready ? { pick: lc.pick, flip: lc.flip, again: lc.playAll, next: listenNext, flipped: lc.flipped } : null,
  });

  const hidden = done || silent || missing || front0 || (listenFace && !lc.flipped);

  return (
    <div ref={rootRef} data-review-session onKeyDown={e => e.stopPropagation()} className={`fixed inset-0 z-50 ${silent ? 'bg-page' : 'bg-black'} flex flex-col fade-in`}>
      {/* Same room as practice for audio/video cards; silent cards drop the black video box, picture cards show their highlighted scene. */}
      {silent ? (
        !done && reviewPic ? (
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
          {/* A sound-only clip: its still stands in for the picture. */}
          {!hidden && source?.image && <img ref={shotRef} src={videoSrcFromPath(source.image)} alt="" className="absolute inset-0 w-full h-full object-contain" />}
          {!hidden && card && <SubtitleMask videoId={card.videoId} media={source?.image ? shotRef : clip.ref} edit={false} />}
          {front0 && <p className="absolute text-[13px] text-mute">{t('review.hidden')}</p>}
          <ReviewHeader done={done} canRemove={canRemove} current={idx + 1} total={queue.length} onQuit={quit} onRemove={remove} />
        </div>
      )}

      <section className={`relative ${silent && !(!done && reviewPic) ? 'flex-1' : '-mt-6 min-h-[340px] rounded-t-3xl'} bg-page flex flex-col`} style={silent && !(!done && reviewPic) ? undefined : { flex: listenFace ? '72 1 0' : isWord && turned ? '55 1 0' : '40 1 0' }}>
        {!done && <ReviewProgress idx={idx} total={queue.length} videoName={card?.videoName} />}

        <div className="flex-1 min-h-0 overflow-y-auto px-6 lg:px-24 py-5 flex flex-col">
          <div className="mt-[5vh] w-full max-w-4xl mx-auto flex flex-col items-center gap-6 text-center">
            {done ? (
              <ReviewDone
                doneCount={new Set(queue.map(c => c.id).filter(id => !removed.current.has(id))).size}
                moreCount={more?.length ?? 0}
                resume={resume} onAgain={again} onFinish={onFinish} onClose={onClose}
              />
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

        {!(listenFace && ready) && <ReviewFooter
          front0={front0} grading={grading} at={at} hidden={hidden} hasPath={!!path}
          isWord={isWord} due={due} suggest={suggest} canMaster={canMaster} loop={loop}
          onTurn={turn} onSkip={skip} onPlay={() => playCard()} onToggleLoop={toggleLoop} onGrade={grade} onMaster={master}
        />}
      </section>
      {undo?.shown && <ReviewUndoToast key={undo.n} text={t(undo.shown === 'mastered' ? 'review.masteredToast' : undo.shown === 'removed' ? 'cards.removedToast' : undo.shown === 'stopped' ? 'cards.stoppedToast' : 'cards.resumedToast')} onUndo={takeBack} />}
      {defOpen && <DefinitionPanel key={def.word} def={def} onClose={closeDef} onExplain={explain} onKeepWord={keepWord}
        at={card ? { videoId: card.videoId, start: card.start, ...(isPic && card.word ? { slotWord: card.word } : {}) } : null}
        say={card && (source || isPic) ? { videoId: card.videoId, text: card.text, start: card.start, end: card.end, source: isPic ? null : source } : null} />}
    </div>
  );
};

export default ReviewSession;
