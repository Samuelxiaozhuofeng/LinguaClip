// Review on the phone (docs/mobile-web.md 8, docs/android-roadmap.md M2.5, docs/review.md,
// docs/android.md「碎片复习与长音频定位」): due sentence cards then word cards (FSRS), filtered by
// language chips (>=2 due languages) and sliced into configurable batches (10 / 20 / all).
// Audio sentence cards offer a front-face Dictate / Listen-only toggle; silent & word cards stay unchanged.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Rating, type Grade } from 'ts-fsrs';
import type { Removed } from '../utils/review';
import {
  gradeOf,
  previewDue,
  recordOutcome,
  removeCard,
  restoreCard,
  schedule,
  setMastered,
} from '../utils/review';
import { deferCard } from '../utils/reviewDefer';
import { detectLang, type DictLang } from '../utils/dictionary';
import { getAudioPaddingConfig, getMasteredBtn, getWordFront } from '../utils/storage';
import { useT } from '../utils/i18n';
import { countLine, usePracticeClock } from '../utils/today';
import { loadWords } from '../utils/wordTimes';
import { CAN_SPEAK_WORD, speakWordAux, stopWordAux } from './platform/wordPlatform';
import { barePictureWord } from '../utils/picture/article';
import { isPictureId } from '../utils/picture/ids';
import { PictureFace } from './picture/PictureFace';
import { speakPictureText, stopPictureVoice, usePictureVoiceAvailable } from './picture/voice';
import { holdCardClips, refillClipsAfterRestore, warmClipsRuntime } from './review/nativeRuntime';
import { removeCardFromQueue, roundSummaryCounts, shouldDeferCard } from './review/cardFilter';
import { useReviewBatch } from './review/useReviewBatch';
import { LangChips } from './review/LangChips';
import { LineModeToggle, ListenOnlyFace } from './review/ListenOnlyFace';
import { ReviewDone } from './review/ReviewDone';
import { findCardMedia, locateWordInLine, useReviewClip, type FoundCardMedia } from './review/useReviewClip';
import { UndoToast } from './review/UndoToast';
import { Dictation, GradeBar, SilentLineFace, WordFace } from './ReviewFaces';
import { btnPlain, btnPrimary } from './ui';

type Held = Removed & { release: () => void };
type UndoState = { id: string; n: number; gone?: Promise<Held | null> };

export const Review: React.FC<{
  onBack?: () => void;
  onOpenLibrary?: () => void;
  onOpenRecord?: (id: string) => void;
}> = ({ onBack, onOpenLibrary, onOpenRecord }) => {
  const t = useT();
  const [round, setRound] = useState(0);
  const [idx, setIdx] = useState(0);
  const [found, setFound] = useState<FoundCardMedia | null>(null);
  const [suggest, setSuggest] = useState<Grade | undefined>();
  const [wrong, setWrong] = useState(0);
  const [turned, setTurned] = useState(false);
  const [at, setAt] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [restored, setRestored] = useState(0);

  const front = useMemo(getWordFront, []);
  const masteredBtn = useMemo(getMasteredBtn, []);
  const repeats = useRef(new Set<string>());
  const graded = useRef(new Set<string>());
  const mastered = useRef(new Set<string>());
  const removed = useRef(new Set<string>());
  const countedLines = useRef(new Set<string>());
  const undone = useRef(new Set<Promise<Held | null>>());
  const writes = useRef<Promise<unknown>[]>([]);
  const clip = useReviewClip();

  const {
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
  } = useReviewBatch(writes, idx, restored);

  useEffect(() => { warmClipsRuntime(); }, []);

  useEffect(() => {
    if (!card) return;
    let live = true;
    setFound(null);
    setSpeaking(false);
    findCardMedia(card).then(
      f => { if (live) setFound(f); },
      () => { if (live) setFound({ id: card.id, src: null, offset: 0, trans: null }); },
    );
    return () => { live = false; stopWordAux(); stopPictureVoice(); };
  }, [card]);

  const here = found?.id === card?.id ? found : null;
  const src = here?.src && here.src !== clip.bad ? here.src : null;
  const missing = !!here && !src;
  const isWord = card?.deck === 'word';
  const isPicCard = !!card && isPictureId(card.videoId);

  const playCard = () => {
    if (!card || !src || !here) return;
    const { startPadding, endPadding } = getAudioPaddingConfig();
    clip.play(
      src,
      Math.max(0, card.start - here.offset - startPadding / 1000),
      Math.max(0.1, card.end - here.offset + endPadding / 1000),
    );
  };

  const shownCard = useRef<string | undefined>(undefined);
  shownCard.current = card?.id;

  // Sentence cards auto-play once when shown; word cards wait until turned.
  useEffect(() => { if (src && card?.deck === 'line') playCard(); }, [src, card?.id, round]); // eslint-disable-line react-hooks/exhaustive-deps

  const cardDictLang = useMemo((): DictLang | null => {
    if (!card) return null;
    const l = langs.get(card.id);
    if (l && l !== 'other') return l;
    return detectLang([card.text, card.word ?? '']);
  }, [card, langs]);
  const picVoiceAvail = usePictureVoiceAvailable(isPicCard ? cardDictLang : null);
  usePracticeClock('review', cardDictLang);

  const countLineOnce = (cardId: string) => {
    if (countedLines.current.has(cardId) || repeats.current.has(cardId)) return;
    countedLines.current.add(cardId);
    countLine(cardDictLang);
  };

  const speakWord = async () => {
    if (!card?.word) return;
    clip.stop();
    setSpeaking(true);
    const id = card.id;
    const stale = () => shownCard.current !== id; // the learner moved on while the sound was fetched
    try {
      if (isPicCard) {
        await speakPictureText(barePictureWord(card.word, card.videoId, cardDictLang), cardDictLang);
        return;
      }
      const ok = await speakWordAux(card.word, cardDictLang);
      if (ok || stale()) return;
      if (!src || !here) return;
      const words = await loadWords(card.videoId).catch(() => null);
      const spot = locateWordInLine({ text: card.text, startTime: card.start, endTime: card.end }, card.word, words);
      if (stale()) return;
      if (spot) {
        clip.play(src, Math.max(0, spot.from - here.offset), Math.max(0.1, spot.to - here.offset));
      } else {
        playCard();
      }
    } finally {
      if (!stale()) setSpeaking(false);
    }
  };

  const canSpeakWord = !!card?.word && (isPicCard ? picVoiceAvail : (CAN_SPEAK_WORD || !!src));
  const silentFace = !isWord && missing && suggest === undefined;
  const listenOnlyFace = !isWord && !missing && listenOnly && suggest === undefined;
  const grading = !!card && !!here && (isWord || silentFace || listenOnlyFace ? turned : suggest !== undefined);
  useEffect(() => { if (grading) setAt(Date.now()); }, [grading, card]);
  const due = useMemo(() => {
    try { return card && at ? previewDue(card, at) : null; }
    catch (e) { console.error(e); return null; }
  }, [card, at]);

  // Defer the currently shown card if left without grading (skip / tab switch / unmount).
  const deferNow = () => {
    if (shouldDeferCard(card, done, repeats.current)) deferCard(card!.id);
  };
  const leaving = useRef(deferNow);
  leaving.current = deferNow;
  const unmountTimer = useRef(0);
  useEffect(() => {
    window.clearTimeout(unmountTimer.current);
    return () => {
      stopWordAux();
      stopPictureVoice();
      unmountTimer.current = window.setTimeout(() => leaving.current());
    };
  }, []);

  // "Today N" counts each card once per visit to this page: a new round or language switch keeps the tally.
  const resetRound = () => {
    clip.stop();
    stopWordAux();
    stopPictureVoice();
    writes.current = [];
    repeats.current.forEach(id => countedLines.current.add(id));
    repeats.current.clear();
    graded.current.clear();
    mastered.current.clear();
    removed.current.clear();
    setRound(r => r + 1);
    setIdx(0);
    setSuggest(undefined);
    setWrong(0);
    setTurned(false);
    setAt(0);
  };

  const advance = () => {
    clip.stop();
    stopWordAux();
    stopPictureVoice();
    setSuggest(undefined);
    setWrong(0);
    setTurned(false);
    setAt(0);
    setIdx(i => i + 1);
  };

  const skip = () => {
    if (!card) return;
    deferNow();
    advance();
  };

  const grade = (g: Grade) => {
    if (!card || !at) return;
    graded.current.add(card.id);
    writes.current.push(recordOutcome(card, g, at).catch(console.error));
    if (!isWord) countLineOnce(card.id);
    if (g === Rating.Again) {
      repeats.current.add(card.id);
      try {
        const again = { ...card, fsrs: schedule(card, g, at).fsrs };
        setQueue(q => (Array.isArray(q) ? [...q, again] : q));
      } catch (e) { console.error(e); }
    }
    advance();
  };

  // "Got it" (docs/review.md): mark mastered, skip grading, show 6s undo bar.
  const master = () => {
    if (!card) return;
    mastered.current.add(card.id);
    writes.current.push(setMastered(card.id, true).catch(console.error));
    countLineOnce(card.id);
    setUndo(u => ({ id: card.id, n: (u?.n ?? 0) + 1 }));
    advance();
  };

  // Delete in review (docs/review.md): immediate delete, hold standalone clips until undo expires.
  const removeCurrent = () => {
    if (!card) return;
    const targetId = card.id;
    const gone = removeCard(targetId)
      .then(async c => (c ? { ...c, release: await holdCardClips(c.card) } : null))
      .catch(e => { console.error(e); return null; });
    writes.current.push(gone);
    setQueue(q => (Array.isArray(q) ? removeCardFromQueue(q, idx, targetId) : q));
    removed.current.add(targetId);
    setUndo(u => ({ id: targetId, n: (u?.n ?? 0) + 1, gone }));
    advance();
  };

  const handleUndo = () => {
    if (!undo) return;
    const cur = undo;
    writes.current.push(
      cur.gone
        ? cur.gone.then(c => c && restoreCard(c).then(
            () => { refillClipsAfterRestore().catch(console.error).finally(c.release); },
            e => { c.release(); throw e; },
          )).catch(console.error)
        : setMastered(cur.id, false).catch(console.error),
    );
    if (cur.gone) {
      undone.current.add(cur.gone);
      removed.current.delete(cur.id);
    } else {
      mastered.current.delete(cur.id);
    }
    setRestored(n => n + 1);
    setUndo(null);
  };

  useEffect(() => {
    if (!undo) return;
    const timerId = window.setTimeout(() => setUndo(null), 6000);
    const gone = undo.gone;
    return () => {
      window.clearTimeout(timerId);
      if (gone && !undone.current.has(gone)) void gone.then(c => c?.release());
    };
  }, [undo]);

  const toggleListenOnly = (next: boolean) => {
    if (next === listenOnly) return;
    setListenOnly(next);
    if (next && src) playCard();
  };

  const canMaster = masteredBtn && !isWord;
  const title = card ? t(isWord ? 'm.reviewWords' : 'm.reviewLines') : t('m.reviewTitle');
  const completedIds = new Set([...graded.current, ...mastered.current]);
  const summary = roundSummaryCounts(list, completedIds, removed.current);

  return (
    <div className={onBack ? 'fixed inset-0 bg-paper flex flex-col pt-[env(safe-area-inset-top)]' : 'flex-1 min-h-0 flex flex-col bg-paper'}>
      {clip.node}
      {undo && (
        <UndoToast
          key={undo.n}
          message={t(undo.gone ? 'review.deletedToast' : 'review.masteredToast')}
          onUndo={handleUndo}
        />
      )}

      <div className="pt-2.5 pl-4 pr-2 pb-1.5 flex items-center gap-1.5">
        {onBack && (
          <button
            type="button"
            aria-label={t('m.back')}
            onClick={() => { deferNow(); onBack(); }}
            className="w-10 h-10 -ml-1.5 shrink-0 flex items-center justify-center text-2xl"
          >
            ‹
          </button>
        )}
        <h1 className="text-[16px] font-semibold truncate min-w-0">{title}</h1>
        <span className="shrink-0 px-2 py-0.5 rounded-full bg-shade text-[12px] font-medium text-ink tabular-nums">
          {card ? t('session.progress', { current: idx + 1, total: list.length }) : t('m.duePill', { n: totalDue })}
        </span>
        <div className="ml-auto flex items-center gap-0.5 shrink-0">
          {card && (
            <>
              <button
                type="button"
                onClick={skip}
                className="min-h-[40px] px-2 rounded-full text-xs text-mute active:bg-shade whitespace-nowrap"
              >
                {t('session.skip')}
              </button>
              <button
                type="button"
                onClick={removeCurrent}
                aria-label={t('review.delete')}
                title={t('review.delete')}
                className="w-10 h-10 rounded-full text-mute active:bg-shade flex items-center justify-center"
              >
                <Trash2 size={16} />
              </button>
            </>
          )}
          {onOpenLibrary && (
            <button
              type="button"
              onClick={() => { deferNow(); onOpenLibrary(); }}
              className="min-h-[40px] px-2 rounded-full text-[13px] font-medium text-ink active:bg-shade flex items-center gap-0.5 whitespace-nowrap"
            >
              <span>{t('m.cardLib')}</span>
              <span aria-hidden="true" className="text-mute text-base leading-none">›</span>
            </button>
          )}
        </div>
      </div>

      <LangChips
        pills={pills}
        value={activeLang}
        onChange={lang => switchLang(lang, resetRound)}
      />

      {card && (
        <div className="px-4 pb-1">
          <div className="h-1 rounded-full bg-line overflow-hidden">
            <div className="h-full rounded-full bg-ink transition-all" style={{ width: `${(idx / Math.max(1, list.length)) * 100}%` }} />
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-3 flex flex-col gap-3.5">
        {queue === 'error' && <p role="alert" className="text-sm text-accent">{t('m.reviewLoadFail')}</p>}
        {Array.isArray(queue) && !list.length && (
          <div className="pt-12 flex flex-col items-center gap-4 text-center">
            <p className="text-[15px] text-mute">{t('m.reviewNone')}</p>
            {onOpenLibrary && (
              <button type="button" onClick={onOpenLibrary} className={`${btnPlain} px-6`}>
                {t('m.cardLib')}
              </button>
            )}
          </div>
        )}
        {done && list.length > 0 && (
          <ReviewDone
            summary={summary}
            batchPref={batchPref}
            nextPlan={nextPlan}
            continueRec={continueRec}
            onStartNext={() => startAnotherRound(resetRound)}
            onOpenRecord={onOpenRecord}
            onOpenLibrary={onOpenLibrary}
          />
        )}
        {card && here && (
          <div className="bg-page rounded-2xl shadow-card px-4 py-[18px] flex flex-col gap-3.5">
            {!isWord && (
              <div className="flex items-center gap-2.5">
                <button type="button" aria-label={t('m.replayLine')} disabled={!src} onClick={playCard} className="w-12 h-12 shrink-0 rounded-full bg-ink text-inverse flex items-center justify-center disabled:opacity-30">▶</button>
                <span className="flex-1 min-w-0 text-[13px] text-mute truncate">{card.videoName}</span>
                {src && !grading && (
                  <LineModeToggle listenOnly={listenOnly} onChange={toggleListenOnly} />
                )}
              </div>
            )}
            {missing && isWord && !isPicCard && <p className="text-[13px] text-mute">{t('m.reviewNoAudio')}</p>}
            {isWord && isPicCard ? (
              <PictureFace
                card={card}
                front={front}
                turned={turned}
                onTurn={() => { setTurned(true); if (picVoiceAvail && card.word) void speakPictureText(barePictureWord(card.word, card.videoId, cardDictLang), cardDictLang); }}
                onReplay={null}
                onSpeakWord={canSpeakWord ? () => { void speakWord(); } : null}
                speaking={speaking}
              />
            ) : isWord ? (
              <WordFace
                card={card}
                front={front}
                turned={turned}
                onTurn={() => { setTurned(true); playCard(); }}
                onReplay={src ? playCard : null}
                onSpeakWord={canSpeakWord ? () => { void speakWord(); } : null}
                speaking={speaking}
              />
            ) : silentFace ? (
              <SilentLineFace card={card} trans={here.trans} turned={turned} onTurn={() => setTurned(true)} />
            ) : listenOnlyFace ? (
              <ListenOnlyFace
                card={card}
                trans={here.trans}
                turned={turned}
                onTurn={() => {
                  setTurned(true);
                  countLineOnce(card.id);
                }}
              />
            ) : (
              <Dictation
                key={`${round}-${idx}-${card.id}`}
                card={card}
                trans={here.trans}
                lang={cardDictLang ?? undefined}
                onChecked={c => { setWrong(c.wrong); setSuggest(gradeOf({ correct: c.correct, helped: false })); }}
              />
            )}
          </div>
        )}
        {grading && !isWord && !silentFace && !listenOnlyFace && (
          <p className="text-[13px] text-mute text-center">
            {suggest === Rating.Again ? t('m.wrongN', { n: wrong }) : t('m.allRight')}
          </p>
        )}
      </div>

      {((grading && at) || (onBack && (done || (Array.isArray(queue) && !list.length)))) && (
        <div className={onBack ? 'px-5 pt-2 pb-[max(20px,env(safe-area-inset-bottom))]' : 'px-5 pt-2 pb-3'}>
          {grading && at ? (
            <GradeBar
              due={due}
              now={at}
              suggest={isWord || silentFace || listenOnlyFace ? undefined : suggest}
              onGrade={grade}
              canMaster={canMaster}
              onMaster={master}
            />
          ) : (
            <button type="button" className={`${btnPrimary} w-full`} onClick={onBack}>{t('session.back')}</button>
          )}
        </div>
      )}
    </div>
  );
};
