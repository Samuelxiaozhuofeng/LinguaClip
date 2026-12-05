import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PracticeMode, type VideoRecord } from '../types';
import { clipOf, useClip } from '../hooks/useClip';
import { Rating, type Grade } from 'ts-fsrs';
import { Deck, ReviewCard, recordOutcome, repointVideo, getAllCards, dueQueue, gradeOf, previewDue, schedule, setMastered, removeCard, restoreCard, keepOrphans, wordCardId, type Removed } from '../utils/review';
import { saveWordGuarded } from '../utils/storyStudio';
import { cardHasAudio } from '../utils/mediaKind';
import { patchVideoRecord } from '../utils/videoStorage';
import { deferCard } from '../utils/reviewDefer';
import { getWordFront, getMasteredBtn, getWordVoice } from '../utils/storage';
import { wordVoiceUrl } from '../utils/wordVoice';
import { videoSrcFromPath, pickVideoPath } from '../utils/desktop';
import { findSource, holdClips, fillClips, type Source } from '../utils/clips';
import DictationLine from './DictationLine';
import DefinitionPanel from './DefinitionPanel';
import { WordFace } from './WordReview';
import { useLoop, getLoop, setLoopOn, loopMore, holdPageLoop, LOOP_GAP_MS } from '../utils/loop';
import { useLookup, aroundOf } from '../hooks/useLookup';
import { getVideoFromDB } from '../utils/fileSystemAccess';
import { parseSRT } from '../utils/srtParser';
import { detectLang } from '../utils/dictionary';
import type { DeckLang } from '../utils/deckLang';
import { useT } from '../utils/i18n';
import { countLine, usePracticeClock } from '../utils/today';
import { hasKana, jaReady, useJaVersion } from '../utils/japanese';
import { settleSplits } from '../utils/jaSegments';
import { loadWords, playSpan, useTimedWords } from '../utils/wordTimes';
import { locateWord, type WordSpot } from '../utils/wordAudio';
import SubtitleMask from './SubtitleMask';
import { setPeek } from '../utils/subtitleMask';
import { registerSyncBusyScope } from './SyncHost';
import { useReviewKeys } from '../hooks/useReviewKeys';
import { ReviewDone, ReviewFooter, ReviewHeader, ReviewMissing, ReviewProgress, ReviewUndoToast, SilentLineFace } from './ReviewStates';
import { ReviewPictureFront, ReviewPictureStage, useReviewPicture } from './ReviewPicture';
import { isSameLookupWord, keepPictureLookupWord } from '../hooks/useWordMarks';
import { PICTURE_EXAMPLE_SLOT } from '../utils/picture/cards';
import { isPictureId } from '../utils/picture/ids';

type Held = Removed & { release: () => void };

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
  const [found, setFound] = useState<{ id: string; source: Source | null } | null>(null);
  const [more, setMore] = useState<ReviewCard[] | null>(null);
  const [turned, setTurned] = useState(false); // word card: answer showing
  const [suggest, setSuggest] = useState<Grade | undefined>(); // sentence card: what the dictation says
  const [at, setAt] = useState(0); // when the buttons came up: shown days and kept days share it
  const front = useMemo(getWordFront, []);
  const masteredBtn = useMemo(getMasteredBtn, []);
  // The note under the card, with its undo: "got it", or a delete (`gone` = the card as it was).
  const [undo, setUndo] = useState<{ id: string; n: number; gone?: Promise<Held | null> } | null>(null);
  const repeats = useRef(new Set<string>()); // cards already graded "Again" this round
  const removed = useRef(new Set<string>()); // deleted this round: not counted as done
  const undone = useRef(new Set<Promise<Held | null>>()); // deletes taken back: their own chain lets the files go
  const [restored, setRestored] = useState(0); // an undone delete: work out "one more round" again
  const relinked = useRef(new Map<string, string>());
  const writes = useRef<Promise<unknown>[]>([]);
  const clip = useClip();
  const rootRef = useRef<HTMLDivElement>(null);
  const shotRef = useRef<HTMLImageElement>(null);
  const blankEmptyRef = useRef(true);

  useEffect(() => registerSyncBusyScope(), []);
  const card = queue[idx] as ReviewCard | undefined;
  const done = idx >= queue.length;
  const source = card && found?.id === card.id ? found.source : undefined; // undefined = still looking
  const path = source && source.path;
  const isWord = card?.deck === 'word';
  const isPic = !!card && isPictureId(card.videoId);
  // Japanese cards split as on the practice page: the dictionary plus each video's AI check.
  // A card keeps the split it opened with. A Japanese queue shows no boxes until
  // the dictionary and every video's saved splits are read, all at once, so no
  // split lands under the user's fingers; a dictionary downloaded meanwhile
  // (from the practice page underneath) re-reads them.
  const jaVersion = useJaVersion();
  const jaOn = jaReady();
  const hasJa = useMemo(() => queue.some(c => hasKana(c.text)), [queue]);
  const [settled, setSettled] = useState<{ queue: ReviewCard[]; n: number } | null>(null);
  useEffect(() => {
    if (!hasJa) return;
    let live = true;
    const byVideo = new Map<string, string[]>();
    for (const c of queue) if (hasKana(c.text)) byVideo.set(c.videoId, [...byVideo.get(c.videoId) ?? [], c.text]);
    Promise.all([...byVideo].map(([id, texts]) => settleSplits(id, texts).catch(() => {})))
      .then(() => { if (live) setSettled(s => ({ queue, n: (s?.n ?? 0) + 1 })); });
    return () => { live = false; };
  }, [queue, hasJa, jaOn]);
  const splitsReady = !hasJa || settled?.queue === queue;
  const splitVersion = useMemo(() => jaVersion, [card?.id, settled]); // eslint-disable-line react-hooks/exhaustive-deps

  // Words in the answer can be looked up, and kept, as on the practice page (no Anki: that records off the practice video).
  const dictLang = useMemo(() => {
    const l = card && langOf ? langOf(card) : undefined;
    return l ? (l === 'other' ? null : l) : detectLang(queue.map(c => c.text));
  }, [queue, card, langOf]);
  usePracticeClock('review', dictLang);
  // The source record (for cardHasAudio silent recall detection) and surrounding lines for AI context.
  const [around, setAround] = useState('');
  const [cardRec, setCardRec] = useState<{ id: string; rec: VideoRecord | null } | null>(null);
  useEffect(() => {
    let live = true;
    setAround('');
    if (!card) return;
    if (!card.videoId) {
      setCardRec({ id: card.id, rec: null });
      return;
    }
    getVideoFromDB(card.videoId).then(r => {
      if (!live) return;
      const rec = (r as VideoRecord | null) ?? null;
      setCardRec({ id: card.id, rec });
      const lines = rec && !isPictureId(card.videoId) ? [...parseSRT(rec.subtitleText)].sort((a, b) => a.startTime - b.startTime) : [];
      setAround(lines.length ? aroundOf(lines, lines.findIndex(l => Math.abs(l.startTime - card.start) < 0.01)) : '');
    }).catch(() => { if (live) setCardRec({ id: card.id, rec: null }); });
    return () => { live = false; };
  }, [card?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const recReady = !!card && cardRec?.id === card.id;
  const expectAudio = recReady ? cardHasAudio(card!, cardRec.rec) : undefined;
  const silent = expectAudio === false;
  const reviewPic = useReviewPicture(card, cardRec?.id === card?.id ? cardRec.rec : null);
  const { def, lookup, explain, closeDef } = useLookup(dictLang, card?.text ?? '', around);
  useEffect(closeDef, [card]); // eslint-disable-line react-hooks/exhaustive-deps
  const keepWord = (word: string, definition: string, example: string, ai: string) => {
    if (!card) return;
    if (isPictureId(card.videoId) && card.start >= 0 && (!card.word || isSameLookupWord(word, card.word))) {
      return keepPictureLookupWord({
        videoId: card.videoId, videoName: card.videoName, slot: card.start,
        slotWord: card.word,
        word, definition, example, ai, sentence: card.text, lang: dictLang,
      }).catch(e => { console.error(e); return 'saved' as const; });
    }
    const videoPath = relinked.current.get(card.videoId) ?? card.videoPath;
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

  // Line loop (docs/loop.md): a sentence card being typed replays after each play, until
  // it has played enough times; a one-word play resumes the loop without counting.
  const loop = useLoop();
  const plays = useRef(0);
  const loopTimer = useRef(0);
  const loopable = useRef(false);
  loopable.current = !!card && !isWord && !silent && mode === PracticeMode.INPUT;
  const clearLoop = () => { window.clearTimeout(loopTimer.current); loopTimer.current = 0; };
  useEffect(() => { plays.current = 0; clearLoop(); }, [card, mode]);
  useEffect(() => { const release = holdPageLoop(); return () => { release(); clearLoop(); }; }, []);
  const ended = (counted: boolean) => () => {
    if (counted) plays.current++;
    clearLoop();
    const ok = () => loopable.current && loopMore(plays.current);
    if (ok()) loopTimer.current = window.setTimeout(() => { if (ok() && clip.ref.current?.paused) playRef.current(); }, LOOP_GAP_MS);
  };

  const playCard = (then?: () => void, fromRatio?: number, toRatio?: number) => {
    if (!card || !source || isPic) return;
    clearLoop();
    if (!then && !isWord) {
      if (fromRatio === undefined) plays.current = 0; // a manual replay counts afresh
      then = ended(fromRatio === undefined || toRatio === undefined);
    }
    const [from, to] = clipOf(card);
    if (fromRatio === undefined) return clip.play(source, from, to, then);
    const [a, b] = playSpan(card.start, card.end, fromRatio, toRatio);
    clip.play(source, a, toRatio === undefined ? to : b, then);
  };

  const playRef = useRef(() => {});
  playRef.current = () => { const [from, to] = clipOf(card!); if (source) clip.play(source, from, to, ended(true)); };
  const toggleLoop = () => {
    const on = !getLoop().on;
    setLoopOn(on);
    if (on && loopable.current && clip.ref.current?.paused) playCard();
  };

  const timedWords = useTimedWords(card && !isPic ? card.videoId : undefined, card?.start ?? 0, card?.end ?? 0);
  // A word card's word alone (docs/word-audio.md): where it is, worked out per card.
  const [spot, setSpot] = useState<{ id: string; at: WordSpot | null } | null>(null);
  useEffect(() => {
    if (!card?.word || !isWord || isPic) return;
    let live = true;
    loadWords(card.videoId).then(w => { if (live) setSpot({ id: card.id, at: locateWord({ text: card.text, startTime: card.start, endTime: card.end }, card.word!, w) }); });
    return () => { live = false; };
  }, [card, isWord, isPic]);
  const wordAt = spot && card && spot.id === card.id ? spot.at : null;
  const now = useRef({ id: '', source, wordAt }); // the fallback plays where the word is by then, not at the click
  now.current = { id: card?.id ?? '', source, wordAt };
  const playWord = () => {
    if (!card?.word) return;
    const tts = isPic || getWordVoice() === 'tts';
    if (!tts && !(source && wordAt)) return;
    clearLoop();
    const id = card.id;
    clip.playVoice(tts ? wordVoiceUrl(card.word, card.videoId) : Promise.resolve(null), () => {
      const n = now.current;
      if (n.id === id && n.source && n.wordAt) clip.play(n.source, n.wordAt.from, n.wordAt.to);
      else if (tts && n.id === id) clip.speakText(card.word!, dictLang);
    });
  };

  // 没打分就离开（跳过 / 退出时正显示的那张）：下次排到后面；本轮重来过的不算。
  const deferNow = () => { if (card && !done && !repeats.current.has(card.id)) deferCard(card.id); };
  const skip = () => { deferNow(); next(); };
  const quit = () => { deferNow(); onClose(); };
  // 别的路径卸载（如键盘切到底层导航）也算退出；延到下一拍，StrictMode 的假卸载随即重挂会取消它。
  const leaving = useRef(deferNow);
  leaving.current = deferNow;
  const unmountTimer = useRef(0);
  useEffect(() => { window.clearTimeout(unmountTimer.current); return () => { unmountTimer.current = window.setTimeout(() => leaving.current()); }; }, []);
  const next = () => { clip.stop(); blankEmptyRef.current = true; setMode(PracticeMode.INPUT); setTurned(false); setSuggest(undefined); setAt(0); setIdx(i => i + 1); };

  // Find this card's file when it expects audio; silent cards skip file lookup completely.
  useEffect(() => {
    if (!card || expectAudio === undefined) return;
    if (!expectAudio) {
      setFound({ id: card.id, source: null });
      return;
    }
    let cancelled = false;
    const override = relinked.current.get(card.videoId);
    findSource(card, override).then(src => { if (!cancelled) setFound({ id: card.id, source: src }); }, () => { if (!cancelled) setFound({ id: card.id, source: null }); });
    return () => { cancelled = true; };
  }, [card, expectAudio]);
  // A word card stays silent until it is turned: the sound would give the answer away.
  useEffect(() => { if (path && !isWord && !silent) playCard(); }, [found]); // eslint-disable-line react-hooks/exhaustive-deps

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

  const turn = () => { setTurned(true); if (source) playCard(); };
  const complete = () => { if (mode === PracticeMode.INPUT) setMode(PracticeMode.FEEDBACK); };
  const replay = (_auto?: boolean, fromRatio?: number, toRatio?: number) => playCard(undefined, fromRatio, toRatio);

  // Recorded with the moment the buttons came up, so the days kept are the days shown.
  const grade = (g: Grade) => {
    if (!card || !at) return;
    const videoPath = relinked.current.get(card.videoId) ?? card.videoPath;
    writes.current.push(recordOutcome({ ...card, videoPath }, g, at).catch(console.error));
    if (!isWord && !repeats.current.has(card.id)) countLine();
    if (g === Rating.Again) {
      repeats.current.add(card.id);
      try {
        const again = { ...card, videoPath, fsrs: schedule(card, g, at).fsrs };
        setQueue(q => [...q, again]);
      } catch (e) { console.error(e); } // unreadable schedule: no second pass, but the round goes on
    }
    next();
  };

  // "Got it" (docs/review.md): out of review from now on; counts like a grade. Undo = the same switch off.
  const master = () => {
    if (!card) return;
    writes.current.push(setMastered(card.id, true).catch(console.error));
    if (!repeats.current.has(card.id)) countLine();
    setUndo(u => ({ id: card.id, n: (u?.n ?? 0) + 1 }));
    next();
  };
  // Delete (docs/review.md「复习里删卡」): gone at once, with this round's repeats; undo puts it back whole.
  const remove = () => {
    if (!card) return;
    // Its clip files are held from the moment it is gone, so no sweep slips in between.
    const gone = removeCard(card.id).then(c => c && { ...c, release: holdClips(c.card) }).catch(e => { console.error(e); return null; });
    writes.current.push(gone);
    setQueue(q => q.filter((c, i) => i <= idx || c.id !== card.id));
    removed.current.add(card.id);
    setUndo(u => ({ id: card.id, n: (u?.n ?? 0) + 1, gone }));
    next();
  };
  const unmaster = () => {
    if (!undo) return;
    writes.current.push(undo.gone
      // Files held until the card is back and a whole sweep has seen it (one may have read the cards
      // before); "one more round" waits only for the card.
      ? undo.gone.then(c => c && restoreCard(c).then(() => { fillClips().catch(console.error).finally(c.release); }, e => { c.release(); throw e; })).catch(console.error)
      : setMastered(undo.id, false).catch(console.error));
    setRestored(n => n + 1); // drops a "one more round" worked out before, and waits for this write
    if (undo.gone) { undone.current.add(undo.gone); removed.current.delete(undo.id); }
    setUndo(null);
  };
  useEffect(() => {
    if (!undo) return;
    const id = window.setTimeout(() => setUndo(null), 6000);
    // Offer over without undo (timed out, pushed aside, round closed): the deleted card's files may go.
    const gone = undo.gone;
    return () => { window.clearTimeout(id); if (gone && !undone.current.has(gone)) gone.then(c => c?.release()); };
  }, [undo]);
  const canMaster = masteredBtn && !isWord;
  const fastPass = () => {
    if (!card || silent || !path || !splitsReady || isWord || grading || !canMaster) return;
    clearLoop(); setMode(PracticeMode.FEEDBACK); setAt(Date.now()); setSuggest(Rating.Good);
  };

  const relink = async () => {
    if (!card) return;
    const p = await pickVideoPath();
    if (!p) return;
    relinked.current.set(card.videoId, p);
    await patchVideoRecord(card.videoId, { videoPath: p }).catch(console.error); // the record may be gone; the cards still move
    await repointVideo(card.videoId, p).catch(console.error);
    setFound({ id: card.id, source: { path: p, offset: 0 } });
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
  });

  const hidden = done || silent || missing || front0;

  return (
    <div ref={rootRef} onKeyDown={e => e.stopPropagation()} className={`fixed inset-0 z-50 ${silent ? 'bg-page' : 'bg-black'} flex flex-col fade-in`}>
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
        <div className="relative min-h-0 flex items-center justify-center" style={{ flex: isWord && turned ? '45 1 0' : '60 1 0' }}>
          {clip.video(`block w-full h-full object-contain ${hidden ? 'invisible' : ''}`)}
          {/* A sound-only clip: its still stands in for the picture. */}
          {!hidden && source?.image && <img ref={shotRef} src={videoSrcFromPath(source.image)} alt="" className="absolute inset-0 w-full h-full object-contain" />}
          {!hidden && card && <SubtitleMask videoId={card.videoId} media={source?.image ? shotRef : clip.ref} edit={false} />}
          {front0 && <p className="absolute text-[13px] text-mute">{t('review.hidden')}</p>}
          <ReviewHeader done={done} canRemove={canRemove} current={idx + 1} total={queue.length} onQuit={quit} onRemove={remove} />
        </div>
      )}

      <section className={`relative ${silent && !(!done && reviewPic) ? 'flex-1' : '-mt-6 min-h-[340px] rounded-t-3xl'} bg-page flex flex-col`} style={silent && !(!done && reviewPic) ? undefined : { flex: isWord && turned ? '55 1 0' : '40 1 0' }}>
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
                    onPlayWord={(source && wordAt) || isPic || getWordVoice() === 'tts' ? playWord : undefined}
                  />
                )
              ) : silent ? (
                <SilentLineFace key={`${round}-${idx}`} card={card} turned={turned} onLookup={lookup} />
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
                      AI：{card.ai}
                    </p>
                  )}
                </>
              )
            ) : null}
          </div>
        </div>

        <ReviewFooter
          front0={front0} grading={grading} at={at} hidden={hidden} hasPath={!!path}
          isWord={isWord} due={due} suggest={suggest} canMaster={canMaster} loop={loop}
          onTurn={turn} onSkip={skip} onPlay={() => playCard()} onToggleLoop={toggleLoop} onGrade={grade} onMaster={master}
        />
      </section>
      {undo && <ReviewUndoToast key={undo.n} deleted={!!undo.gone} onUndo={unmaster} />}
      {defOpen && <DefinitionPanel key={def.word} def={def} onClose={closeDef} onExplain={explain} onKeepWord={keepWord}
        at={card ? { videoId: card.videoId, start: card.start, ...(isPic && card.word ? { slotWord: card.word } : {}) } : null}
        say={card && source ? { videoId: card.videoId, text: card.text, start: card.start, end: card.end, source } : null} />}
    </div>
  );
};

export default ReviewSession;
