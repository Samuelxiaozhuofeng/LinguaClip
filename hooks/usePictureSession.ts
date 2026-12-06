// 看图学词练习会话状态机（朗读、听音点图 / 看图打词题序、判对与 1.3s 自动下一题、快捷键）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PictureItem } from '../types';
import type { DictLang } from '../utils/dictionary';
import { hitItem, hitTarget, judgePictureAnswer, type PictureJudgeResult } from '../utils/picture/judge';
import { confirmTapSlot, stepPictureNavSlot, stepPictureNavSlotTab } from '../utils/picture/nav';
import { buildQuizOrder, createDelayedTask, speakPictureWordOnce, type DelayedTask } from '../utils/picture/sessionHelpers';
import { loadClip, playClip, releaseClip, stopClip, type Clip } from '../utils/speech';
import { isCustomTtsActive } from '../utils/tts/route';
import { wordVoiceUrl } from '../utils/wordVoice';
import type { PicturePracticeMode } from '../components/PictureStage';

export interface UsePictureSessionParams {
  recordId: string;
  lang: DictLang;
  activeItems: readonly PictureItem[];
  editing: boolean;
  drawing: boolean;
  defOpen: boolean;
  selectedSlot: number | null;
  setSelectedSlot: React.Dispatch<React.SetStateAction<number | null>>;
  setEditing: React.Dispatch<React.SetStateAction<boolean>>;
  setDrawing: React.Dispatch<React.SetStateAction<boolean>>;
  closeDef: () => void;
  onExit?: () => void;
  onAddReview: (item: PictureItem) => void;
  onDismiss?: (item: PictureItem) => void;
  onCorrect?: (slot: number) => void;
  onEditDelete?: (slot: number) => void;
  onEditUndo?: () => boolean;
  onQuizEmpty?: () => void;
}

/** Step through explore-mode items in list order; with no selection, → picks first and ← picks last. */
export function stepExploreItem(
  activeItems: readonly PictureItem[],
  selectedSlot: number | null,
  dir: 1 | -1,
): PictureItem | null {
  if (activeItems.length === 0) return null;
  const curIdx = selectedSlot !== null ? activeItems.findIndex(it => it.slot === selectedSlot) : -1;
  if (curIdx < 0) return dir === 1 ? activeItems[0] : activeItems[activeItems.length - 1];
  return activeItems[(curIdx + dir + activeItems.length) % activeItems.length];
}

export function usePictureSession(params: UsePictureSessionParams) {
  const {
    recordId, lang, activeItems, editing, drawing, defOpen,
    selectedSlot, setSelectedSlot, setEditing, setDrawing, closeDef,
    onExit, onAddReview, onDismiss, onCorrect, onEditDelete, onEditUndo, onQuizEmpty,
  } = params;

  const [mode, setMode] = useState<PicturePracticeMode>('explore');
  const [order, setOrder] = useState<number[]>([]);
  const [qi, setQi] = useState(0);
  const [firstTry, setFirstTry] = useState(true);
  const [answered, setAnswered] = useState(false);
  const [wrongSlot, setWrongSlot] = useState<number | null>(null);
  const [tapFocusSlot, setTapFocusSlot] = useState<number | null>(null);
  const [missSlots, setMissSlots] = useState<number[]>([]);
  const [roundRight, setRoundRight] = useState(0);
  const [roundDone, setRoundDone] = useState(false);
  const [inputVal, setInputVal] = useState('');
  const [inputWrongTick, setInputWrongTick] = useState(0);
  const [nearResult, setNearResult] = useState<PictureJudgeResult | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const clipRef = useRef<Clip | null>(null);
  const speakSeq = useRef(0);
  const advanceTaskRef = useRef<DelayedTask | null>(null);
  const speakTaskRef = useRef<DelayedTask | null>(null);
  if (!advanceTaskRef.current) advanceTaskRef.current = createDelayedTask();
  if (!speakTaskRef.current) speakTaskRef.current = createDelayedTask();

  const clearSpeakTimer = useCallback(() => {
    speakTaskRef.current?.cancel();
  }, []);

  const clearAdvance = useCallback(() => {
    advanceTaskRef.current?.cancel();
    speakTaskRef.current?.cancel();
  }, []);

  const stopAudio = useCallback(() => {
    speakTaskRef.current?.cancel();
    speakSeq.current++;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    stopClip();
    if (clipRef.current) {
      releaseClip(clipRef.current);
      clipRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearAdvance();
    stopAudio();
  }, [clearAdvance, stopAudio]);

  // Pronunciation: wordVoiceUrl (free: dictionary -> Edge; paid: chosen service only); on empty/failure free mode
  // falls back to system speech, paid mode stays silent — never re-entering loadClip / synthesizeTts.
  const sayWord = useCallback((word: string) => {
    const clean = word.trim();
    if (!clean) return;
    stopAudio();
    const seq = ++speakSeq.current;
    void speakPictureWordOnce(clean, recordId, lang, {
      fetchWordUrl: wordVoiceUrl,
      playAudioUrl: (url) => {
        const el = new Audio(url);
        audioRef.current = el;
        return el.play().then(() => true, () => false);
      },
      speakSystem: (text, l) => {
        const clip: Clip = { text, lang: l, url: null };
        clipRef.current = clip;
        playClip(clip);
      },
      isCurrent: () => seq === speakSeq.current,
      noSystemFallback: () => isCustomTtsActive(),
    });
  }, [recordId, lang, stopAudio]);

  const saySentence = useCallback((sentence: string) => {
    const clean = sentence.trim();
    if (!clean) return;
    stopAudio();
    const seq = ++speakSeq.current;
    loadClip(clean, lang).then(clip => {
      if (seq !== speakSeq.current) { releaseClip(clip); return; }
      clipRef.current = clip;
      playClip(clip);
    }).catch(() => {});
  }, [lang, stopAudio]);

  const selectedItem = useMemo(
    () => (selectedSlot !== null ? activeItems.find(it => it.slot === selectedSlot) ?? null : null),
    [activeItems, selectedSlot],
  );
  const targetSlot = !editing && !roundDone && (mode === 'tap' || mode === 'type') ? (order[qi] ?? null) : null;
  const targetItem = useMemo(
    () => (targetSlot !== null ? activeItems.find(it => it.slot === targetSlot) ?? null : null),
    [activeItems, targetSlot],
  );
  const missedItems = useMemo(
    () => missSlots.map(s => activeItems.find(it => it.slot === s)).filter((x): x is PictureItem => !!x),
    [missSlots, activeItems],
  );

  const startQuiz = useCallback((nextMode: 'tap' | 'type') => {
    clearAdvance();
    stopAudio();
    const nextOrder = buildQuizOrder(activeItems);
    setEditing(false);
    setDrawing(false);
    setMode(nextMode);
    setSelectedSlot(null);
    setOrder(nextOrder);
    setQi(0);
    setFirstTry(true);
    setAnswered(false);
    setWrongSlot(null);
    setTapFocusSlot(null);
    setMissSlots([]);
    setRoundRight(0);
    setRoundDone(false);
    setInputVal('');
    setInputWrongTick(0);
    setNearResult(null);
    if (nextOrder.length === 0) {
      onQuizEmpty?.();
      return;
    }
    if (nextMode === 'tap') {
      const firstItem = activeItems.find(it => it.slot === nextOrder[0]);
      if (firstItem) speakTaskRef.current?.schedule(() => sayWord(firstItem.word), 200);
    }
  }, [activeItems, clearAdvance, stopAudio, setEditing, setDrawing, setSelectedSlot, sayWord, onQuizEmpty]);

  const switchMode = useCallback((nextMode: PicturePracticeMode) => {
    clearAdvance();
    stopAudio();
    if (nextMode === 'explore') {
      setMode('explore');
      setRoundDone(false);
      setAnswered(false);
      setWrongSlot(null);
      setTapFocusSlot(null);
      setNearResult(null);
      return;
    }
    startQuiz(nextMode);
  }, [clearAdvance, stopAudio, startQuiz]);

  const advanceQuestion = useCallback(() => {
    clearAdvance();
    clearSpeakTimer();
    const nextQi = qi + 1;
    if (nextQi >= order.length) {
      setRoundDone(true);
      setAnswered(false);
      setWrongSlot(null);
      setTapFocusSlot(null);
      setNearResult(null);
      return;
    }
    setQi(nextQi);
    setFirstTry(true);
    setAnswered(false);
    setWrongSlot(null);
    setTapFocusSlot(null);
    setInputVal('');
    setInputWrongTick(0);
    setNearResult(null);
    if (mode === 'tap') {
      const nextItem = activeItems.find(it => it.slot === order[nextQi]);
      if (nextItem) speakTaskRef.current?.schedule(() => sayWord(nextItem.word), 200);
    }
  }, [clearAdvance, clearSpeakTimer, qi, order, mode, activeItems, sayWord]);

  const finishQuestion = useCallback((wasFirstTry: boolean, wasCorrect = true, spokenWord?: string) => {
    if (!targetItem) return;
    setAnswered(true);
    setWrongSlot(null);
    setTapFocusSlot(null);
    sayWord(spokenWord ?? targetItem.word);
    if (wasCorrect) onCorrect?.(targetItem.slot);
    if (wasFirstTry) {
      setRoundRight(r => r + 1);
      clearAdvance();
      advanceTaskRef.current?.schedule(() => advanceQuestion(), 1300);
    } else {
      setMissSlots(prev => (prev.includes(targetItem.slot) ? prev : [...prev, targetItem.slot]));
    }
  }, [targetItem, sayWord, onCorrect, clearAdvance, advanceQuestion]);

  const handleStageClick = useCallback((x1000: number, y1000: number) => {
    if (editing || roundDone) return;
    if (mode === 'explore') {
      const hit = hitItem(activeItems, x1000, y1000);
      if (!hit) return;
      setSelectedSlot(hit.slot);
      sayWord(hit.word);
      return;
    }
    if (mode === 'tap' && targetItem && !answered) {
      setTapFocusSlot(null);
      if (hitTarget(targetItem, x1000, y1000)) {
        finishQuestion(firstTry, true);
      } else {
        setFirstTry(false);
        const wrong = hitItem(activeItems, x1000, y1000);
        setWrongSlot(wrong ? wrong.slot : null);
        sayWord(targetItem.word);
      }
    }
  }, [editing, roundDone, mode, activeItems, targetItem, answered, firstTry, setSelectedSlot, sayWord, finishQuestion]);

  const handleSubmitType = useCallback(() => {
    if (editing || roundDone || mode !== 'type' || !targetItem || answered) return;
    const res = judgePictureAnswer(inputVal, targetItem, lang);
    if (res.verdict === 'right') {
      setNearResult(null);
      finishQuestion(firstTry, true);
    } else if (res.verdict === 'near') {
      setNearResult(res);
      setFirstTry(false);
      finishQuestion(false, false, res.isAlt ? res.targetWord : targetItem.word);
    } else {
      setNearResult(null);
      setFirstTry(false);
      setInputWrongTick(n => n + 1);
    }
  }, [editing, roundDone, mode, targetItem, answered, inputVal, lang, firstTry, finishQuestion]);

  const handleReveal = useCallback(() => {
    if (!targetItem || answered) return;
    setNearResult(null);
    setFirstTry(false);
    finishQuestion(false, false);
  }, [targetItem, answered, finishQuestion]);

  useEffect(() => {
    if (editing || mode !== 'tap') setTapFocusSlot(null);
  }, [editing, mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.repeat) return;
        e.preventDefault();
        e.stopPropagation();
        if (defOpen) { closeDef(); return; }
        if (drawing) { setDrawing(false); return; }
        if (editing) { setEditing(false); return; }
        onExit?.();
        return;
      }
      if (defOpen) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;

      if (editing) {
        if (drawing) return;
        if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !e.metaKey && !e.ctrlKey && !e.altKey && activeItems.length > 0) {
          e.preventDefault();
          const next = stepPictureNavSlot(activeItems, selectedSlot, e.key === 'ArrowRight' ? 1 : -1);
          if (next !== null) setSelectedSlot(next);
        } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedSlot !== null && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          onEditDelete?.(selectedSlot);
        } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && !e.repeat) {
          if (onEditUndo?.()) e.preventDefault();
        }
        return;
      }

      if (mode === 'explore' && activeItems.length > 0) {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const next = stepExploreItem(activeItems, selectedSlot, e.key === 'ArrowRight' ? 1 : -1);
          if (next) {
            setSelectedSlot(next.slot);
            sayWord(next.word);
          }
        } else if (e.key === ' ' && selectedItem) {
          e.preventDefault();
          sayWord(selectedItem.word);
        } else if (e.key === 'Enter' && selectedItem) {
          e.preventDefault();
          onAddReview(selectedItem);
        } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedItem && onDismiss
          && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          onDismiss(selectedItem);
        }
      } else if (mode === 'tap' && targetItem && !answered && !roundDone && activeItems.length > 0) {
        if ((e.key === 'ArrowRight' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          if (el instanceof HTMLButtonElement) el.blur();
          setWrongSlot(null);
          setTapFocusSlot(prev => stepPictureNavSlot(activeItems, prev, 1));
        } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowUp') && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          if (el instanceof HTMLButtonElement) el.blur();
          setWrongSlot(null);
          setTapFocusSlot(prev => stepPictureNavSlot(activeItems, prev, -1));
        } else if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
          const onControl = !!(el && el.closest('button, a, [tabindex]:not([tabindex="-1"])'));
          if (tapFocusSlot === null && onControl) return;
          const next = stepPictureNavSlotTab(activeItems, tapFocusSlot, e.shiftKey ? -1 : 1);
          if (next !== null) {
            e.preventDefault();
            if (el instanceof HTMLElement) el.blur();
            setWrongSlot(null);
            setTapFocusSlot(next);
          } else {
            setTapFocusSlot(null);
          }
        } else if (e.key === 'Enter' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey
          && tapFocusSlot !== null && activeItems.some(it => it.slot === tapFocusSlot)) {
          e.preventDefault();
          const verdict = confirmTapSlot(targetItem.slot, tapFocusSlot, activeItems);
          if (verdict === 'correct') {
            finishQuestion(firstTry, true);
          } else if (verdict === 'wrong') {
            setFirstTry(false);
            setWrongSlot(tapFocusSlot);
            sayWord(targetItem.word);
          }
        } else if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          sayWord(targetItem.word);
        }
      } else if ((mode === 'tap' || mode === 'type') && answered && !firstTry && !roundDone && e.key === 'Enter') {
        e.preventDefault();
        advanceQuestion();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    defOpen, closeDef, drawing, editing, setDrawing, setEditing, onExit, mode, activeItems,
    selectedSlot, selectedItem, tapFocusSlot, targetItem, answered, firstTry, roundDone,
    setSelectedSlot, sayWord, onAddReview, onDismiss, onEditDelete, onEditUndo, finishQuestion, advanceQuestion,
  ]);

  const progressLabel = editing || roundDone
    ? ''
    : mode === 'explore'
      ? (selectedItem ? `${activeItems.findIndex(it => it.slot === selectedItem.slot) + 1} / ${activeItems.length}` : '')
      : order.length > 0 ? `${qi + 1} / ${order.length}` : '';

  return {
    mode,
    setMode,
    order,
    firstTry,
    answered,
    wrongSlot,
    tapFocusSlot,
    roundRight,
    roundDone,
    setRoundDone,
    setAnswered,
    inputVal,
    setInputVal,
    inputWrongTick,
    nearResult,
    selectedItem,
    targetSlot,
    targetItem,
    missedItems,
    progressLabel,
    clearAdvance,
    sayWord,
    saySentence,
    startQuiz,
    switchMode,
    advanceQuestion,
    handleStageClick,
    handleSubmitType,
    handleReveal,
  };
}
