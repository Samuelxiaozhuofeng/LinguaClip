// 手机端看图学词练习页（只读：探索 / 听音点图 / 看图打词；加复习卡用 addPictureCard，练对错不计复习分）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PictureItem } from '../../types';
import { getLang, useT } from '../../utils/i18n';
import { getAllCards, subscribeCards, type ReviewCard } from '../../utils/review';
import { getPictureAutoZoom } from '../../utils/storage';
import { addPictureCard, cardForSlot } from '../../utils/picture/cards';
import { formatPictureWord } from '../../utils/picture/article';
import { langFromPictureId } from '../../utils/picture/ids';
import { hitItem, hitTarget, judgePictureAnswer, type PictureJudgeResult } from '../../utils/picture/judge';
import {
  findVisiblePictureScene,
  subscribePictureCopies,
  type LocalPictureScene,
} from '../../utils/picture/localCopies';
import { phoneLangName } from '../homeHelpers';
import { usePracticeClock } from '../../utils/today';
import { btnPlain } from '../ui';
import { ExplorePanel, RoundSummaryPanel, TapQuizPanel, TypeQuizPanel } from './PicturePanels';
import { usePictureImageUrl } from './PictureShelf';
import { PictureStage, type BoxHighlight } from './PictureStage';
import { speakPictureText, stopPictureVoice, usePictureVoiceAvailable } from './voice';

type Mode = 'explore' | 'tap' | 'type';

const PictureClock: React.FC<{ lang: string | null }> = ({ lang }) => {
  usePracticeClock('review', lang);
  return null;
};

function shuffleItems(items: readonly PictureItem[]): PictureItem[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export const PicturePractice: React.FC<{
  sceneId: string;
  onBack: () => void;
}> = ({ sceneId, onBack }) => {
  const t = useT();
  const ui = getLang();

  const [scene, setScene] = useState<LocalPictureScene | null | 'loading'>('loading');
  const [cards, setCards] = useState<ReviewCard[]>([]);
  const [mode, setMode] = useState<Mode>('explore');
  const [selectedSlot, setSelectedSlot] = useState<number | null>(null);
  const [addingSlot, setAddingSlot] = useState<number | null>(null);

  const [queue, setQueue] = useState<PictureItem[]>([]);
  const [qIdx, setQIdx] = useState(0);
  const [phase, setPhase] = useState<'ask' | 'right' | 'revealed'>('ask');
  const [hadWrong, setHadWrong] = useState(false);
  const [firstTryCount, setFirstTryCount] = useState(0);
  const [missedSlots, setMissedSlots] = useState<number[]>([]);
  const [roundDone, setRoundDone] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [flash, setFlash] = useState<BoxHighlight | null>(null);
  const [typed, setTyped] = useState('');
  const [shake, setShake] = useState(false);
  const [nearResult, setNearResult] = useState<PictureJudgeResult | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const autoTimer = useRef(0);
  const flashTimer = useRef(0);

  const loadScene = useCallback(() => {
    findVisiblePictureScene(sceneId)
      .then(found => setScene(found))
      .catch(() => setScene(null));
  }, [sceneId]);

  useEffect(() => {
    loadScene();
    return subscribePictureCopies(loadScene);
  }, [loadScene]);

  useEffect(() => {
    let alive = true;
    const loadCards = () => {
      getAllCards().then(all => { if (alive) setCards(all); }).catch(() => {});
    };
    loadCards();
    const unsub = subscribeCards(loadCards);
    return () => { alive = false; unsub(); };
  }, []);

  const clearTimers = useCallback(() => {
    window.clearTimeout(autoTimer.current);
    window.clearTimeout(flashTimer.current);
  }, []);

  useEffect(() => () => {
    clearTimers();
    stopPictureVoice();
  }, [clearTimers]);

  const activeScene = scene && scene !== 'loading' ? scene : null;
  const imgUrl = usePictureImageUrl(activeScene?.image);
  const voiceAvail = usePictureVoiceAvailable(activeScene?.lang ?? null);
  const activeItems = useMemo(
    () => (activeScene ? activeScene.items.filter(it => !it.gone) : []),
    [activeScene],
  );
  const inReviewCount = useMemo(
    () => (activeScene ? activeItems.filter(it => !!cardForSlot(cards, activeScene.id, it.slot)).length : 0),
    [activeScene, activeItems, cards],
  );
  const selectedItem = useMemo(
    () => activeItems.find(it => it.slot === selectedSlot) ?? null,
    [activeItems, selectedSlot],
  );
  const currentTarget = queue[qIdx] ?? null;

  const isInReview = useCallback(
    (slot: number) => (activeScene ? !!cardForSlot(cards, activeScene.id, slot) : false),
    [activeScene, cards],
  );

  const handleAddCard = useCallback(async (item: PictureItem) => {
    if (!activeScene || isInReview(item.slot)) return;
    setAddingSlot(item.slot);
    try {
      await addPictureCard({ id: activeScene.id, name: activeScene.name, lang: activeScene.lang }, item);
      setCards(await getAllCards());
    } finally {
      setAddingSlot(cur => (cur === item.slot ? null : cur));
    }
  }, [activeScene, isInReview]);

  const startRound = useCallback((nextMode: Mode, items: readonly PictureItem[], lang = activeScene?.lang ?? null) => {
    clearTimers();
    stopPictureVoice();
    setMode(nextMode);
    setFlash(null);
    setFeedback('');
    setTyped('');
    setShake(false);
    setNearResult(null);
    setHadWrong(false);
    setFirstTryCount(0);
    setMissedSlots([]);
    setRoundDone(false);
    setPhase('ask');
    setQIdx(0);
    if (nextMode === 'explore') {
      setQueue([]);
      return;
    }
    const ordered = shuffleItems(items);
    setQueue(ordered);
    if (nextMode === 'tap' && ordered[0] && lang && voiceAvail) {
      void speakPictureText(ordered[0].word, lang);
    }
  }, [activeScene?.lang, clearTimers, voiceAvail]);

  const advanceQuestion = useCallback(() => {
    clearTimers();
    stopPictureVoice();
    setFlash(null);
    setFeedback('');
    setTyped('');
    setShake(false);
    setNearResult(null);
    setHadWrong(false);
    setPhase('ask');
    const next = qIdx + 1;
    if (next >= queue.length) {
      setRoundDone(true);
      return;
    }
    setQIdx(next);
    if (mode === 'tap' && queue[next] && activeScene && voiceAvail) {
      void speakPictureText(queue[next].word, activeScene.lang);
    }
  }, [activeScene, clearTimers, mode, qIdx, queue, voiceAvail]);

  useEffect(() => {
    if (mode === 'type' && !roundDone && phase === 'ask') {
      window.setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [mode, roundDone, phase, qIdx]);

  const recordMissed = (slot: number) => {
    setMissedSlots(prev => (prev.includes(slot) ? prev : [...prev, slot]));
  };

  const handleTapCoords = (x1000: number, y1000: number) => {
    if (!activeScene) return;
    if (mode === 'explore') {
      const hit = hitItem(activeItems, x1000, y1000);
      if (!hit) return;
      setSelectedSlot(hit.slot);
      if (voiceAvail) void speakPictureText(hit.word, activeScene.lang);
      return;
    }
    if (mode !== 'tap' || roundDone || phase !== 'ask' || !currentTarget || !voiceAvail) return;

    if (hitTarget(currentTarget, x1000, y1000)) {
      const label = formatPictureWord(currentTarget, activeScene.lang);
      window.clearTimeout(flashTimer.current);
      setFlash({ box: currentTarget.box, tone: 'accent', label });
      setFeedback('');
      setPhase('right');
      void speakPictureText(currentTarget.word, activeScene.lang);
      if (!hadWrong) {
        setFirstTryCount(c => c + 1);
        autoTimer.current = window.setTimeout(() => advanceQuestion(), 1300);
      }
      return;
    }

    setHadWrong(true);
    recordMissed(currentTarget.slot);
    const other = hitItem(activeItems, x1000, y1000);
    if (other) {
      const otherLabel = formatPictureWord(other, activeScene.lang);
      setFlash({ box: other.box, tone: 'wrong', label: t('pictureSync.thatIs', { word: otherLabel }) });
      setFeedback(t('pictureSync.thatIs', { word: otherLabel }));
    } else {
      setFlash(null);
      setFeedback(t('pictureSync.tryAgain'));
    }
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), 1200);
    void speakPictureText(currentTarget.word, activeScene.lang);
  };

  const handleReveal = () => {
    if (!activeScene || !currentTarget || phase !== 'ask') return;
    clearTimers();
    setNearResult(null);
    setHadWrong(true);
    recordMissed(currentTarget.slot);
    setPhase('revealed');
    setFeedback('');
    if (mode === 'tap') {
      setFlash({ box: currentTarget.box, tone: 'accent', label: formatPictureWord(currentTarget, activeScene.lang) });
    }
    if (voiceAvail) void speakPictureText(currentTarget.word, activeScene.lang);
  };

  const handleTypeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeScene || !currentTarget || phase !== 'ask' || composingRef.current || !typed.trim()) return;
    const res = judgePictureAnswer(typed, currentTarget, activeScene.lang);
    if (res.verdict === 'right') {
      setNearResult(null);
      setPhase('right');
      setFeedback('');
      if (voiceAvail) void speakPictureText(currentTarget.word, activeScene.lang);
      if (!hadWrong) {
        setFirstTryCount(c => c + 1);
        autoTimer.current = window.setTimeout(() => advanceQuestion(), 1300);
      }
      return;
    }
    if (res.verdict === 'near') {
      setNearResult(res);
      setHadWrong(true);
      recordMissed(currentTarget.slot);
      setPhase('right');
      setFeedback('');
      if (voiceAvail) void speakPictureText(res.isAlt ? res.targetWord : currentTarget.word, activeScene.lang);
      return;
    }
    setNearResult(null);
    setHadWrong(true);
    recordMissed(currentTarget.slot);
    setFeedback(t('pictureSync.tryAgain'));
    setShake(true);
    window.setTimeout(() => setShake(false), 320);
    inputRef.current?.select();
  };

  const missedItems = useMemo(
    () => missedSlots.map(s => activeItems.find(it => it.slot === s)).filter((it): it is PictureItem => !!it),
    [missedSlots, activeItems],
  );
  const unaddedMissed = useMemo(
    () => missedItems.filter(it => !isInReview(it.slot)),
    [missedItems, isInReview],
  );

  const handleAddAllMissed = async () => {
    if (!activeScene || unaddedMissed.length === 0) return;
    for (const item of unaddedMissed) {
      await addPictureCard({ id: activeScene.id, name: activeScene.name, lang: activeScene.lang }, item);
    }
    setCards(await getAllCards());
  };

  if (scene === 'loading') return <div className="fixed inset-0 bg-paper" />;
  if (!activeScene) {
    return (
      <div className="fixed inset-0 bg-paper flex flex-col items-center justify-center gap-4 px-6 text-center pt-[env(safe-area-inset-top)]">
        <p className="text-[15px] text-mute">{t('pictureSync.sceneGone')}</p>
        <button type="button" onClick={onBack} className={`${btnPlain} px-6`}>{t('session.back')}</button>
      </div>
    );
  }

  return (
    <div
      data-testid="picture-practice"
      className="fixed inset-0 bg-paper flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
    >
      <PictureClock lang={activeScene.lang || langFromPictureId(sceneId) || null} />
      <header className="pt-2.5 pl-3 pr-4 pb-2 flex items-center gap-2 shrink-0">
        <button
          type="button"
          aria-label={t('m.back')}
          onClick={() => { stopPictureVoice(); onBack(); }}
          className="w-10 h-10 shrink-0 flex items-center justify-center text-2xl text-ink rounded-full active:bg-shade"
        >
          ‹
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="text-[16px] font-semibold text-ink truncate">{activeScene.name}</h1>
          <p className="text-[12px] text-mute truncate tabular-nums">
            {phoneLangName(activeScene.lang, ui)} · {t('pictureSync.itemsCount', { n: activeItems.length })}
            {inReviewCount > 0 ? ` · ${t('pictureSync.inReviewCount', { m: inReviewCount })}` : ''}
          </p>
        </div>
      </header>

      <div className="px-4 pb-2.5 shrink-0">
        <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-shade" role="tablist">
          {(['explore', 'tap', 'type'] as const).map(m => {
            const disabled = m === 'tap' && !voiceAvail;
            const active = mode === m;
            return (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={disabled}
                data-testid={`picture-mode-${m}`}
                onClick={() => startRound(m, activeItems)}
                className={`min-h-[38px] rounded-[9px] text-[13px] font-medium ${
                  active
                    ? 'bg-page text-ink shadow-card'
                    : disabled
                      ? 'text-mute/50 cursor-not-allowed'
                      : 'text-mute active:text-ink'
                }`}
              >
                {t(m === 'explore' ? 'pictureSync.modeExplore' : m === 'tap' ? 'pictureSync.modeTap' : 'pictureSync.modeType')}
              </button>
            );
          })}
        </div>
        {!voiceAvail && (
          <p data-testid="picture-no-voice-note" className="mt-1.5 text-[12px] text-mute px-1">
            {t('pictureSync.noBrowserVoice')}
          </p>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-6 flex flex-col gap-3.5">
        <PictureStage
          imgUrl={imgUrl}
          alt={activeScene.name}
          items={activeItems}
          activeSlot={mode === 'explore' ? selectedSlot : null}
          showAllOutlines={mode === 'explore'}
          spotlightBox={mode === 'type' && !roundDone && currentTarget ? currentTarget.box : null}
          autoCloseup={mode === 'type' && !roundDone && getPictureAutoZoom()}
          freeZoom={mode === 'explore'}
          flash={mode === 'tap' ? flash : null}
          onTapCoords={mode === 'explore' || mode === 'tap' ? handleTapCoords : undefined}
        />

        {mode === 'explore' && (
          <ExplorePanel
            item={selectedItem}
            lang={activeScene.lang}
            voiceAvail={voiceAvail}
            added={selectedItem ? isInReview(selectedItem.slot) : false}
            adding={selectedItem ? addingSlot === selectedItem.slot : false}
            onSpeakWord={() => { if (selectedItem) void speakPictureText(selectedItem.word, activeScene.lang); }}
            onSpeakSentence={() => { if (selectedItem?.sentence) void speakPictureText(selectedItem.sentence, activeScene.lang); }}
            onAdd={() => { if (selectedItem) void handleAddCard(selectedItem); }}
          />
        )}

        {mode !== 'explore' && roundDone && (
          <RoundSummaryPanel
            lang={activeScene.lang}
            firstTryCount={firstTryCount}
            totalCount={queue.length}
            missedItems={missedItems}
            unaddedCount={unaddedMissed.length}
            isAdded={isInReview}
            addingSlot={addingSlot}
            onAddOne={it => { void handleAddCard(it); }}
            onAddAll={() => { void handleAddAllMissed(); }}
            onAgain={() => startRound(mode, activeItems)}
            onSwitch={() => startRound(mode === 'tap' ? 'type' : (voiceAvail ? 'tap' : 'explore'), activeItems)}
          />
        )}

        {mode === 'tap' && !roundDone && currentTarget && (
          <TapQuizPanel
            index={qIdx}
            total={queue.length}
            target={currentTarget}
            lang={activeScene.lang}
            phase={phase}
            hadWrong={hadWrong}
            feedback={feedback}
            added={isInReview(currentTarget.slot)}
            adding={addingSlot === currentTarget.slot}
            onListen={() => { void speakPictureText(currentTarget.word, activeScene.lang); }}
            onReveal={handleReveal}
            onAdd={() => { void handleAddCard(currentTarget); }}
            onNext={advanceQuestion}
          />
        )}

        {mode === 'type' && !roundDone && currentTarget && (
          <TypeQuizPanel
            index={qIdx}
            total={queue.length}
            target={currentTarget}
            lang={activeScene.lang}
            phase={phase}
            hadWrong={hadWrong}
            nearResult={nearResult}
            typed={typed}
            feedback={feedback}
            shake={shake}
            added={isInReview(currentTarget.slot)}
            adding={addingSlot === currentTarget.slot}
            inputRef={inputRef}
            composingRef={composingRef}
            onTypedChange={v => { setTyped(v); setFeedback(''); }}
            onSubmit={handleTypeSubmit}
            onReveal={handleReveal}
            onAdd={() => { void handleAddCard(currentTarget); }}
            onNext={advanceQuestion}
          />
        )}
      </div>
    </div>
  );
};
