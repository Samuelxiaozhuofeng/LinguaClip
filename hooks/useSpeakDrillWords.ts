// 开口练「我的生词」状态钩子：管理首屏三项页签持久化、单词卡加载、搜索过滤、多选、句数与防重入开练。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { speakDrill } from '../utils/speakDrill';
import type { DrillItem, DrillWordEntry, SpeakPickTab } from '../utils/speakDrill/contract';
import { countUniqueWordSentences, filterDrillWords } from '../utils/speakDrill/wordsPick';

const PICK_TAB_KEY = 'linguaclip_speak_pick_tab';
const isPlayableEntry = (w: DrillWordEntry) => !w.videoMissing && !w.lineMissing && !w.pictureNoSentence;

export function readSpeakPickTab(): SpeakPickTab {
  try {
    const raw = localStorage.getItem(PICK_TAB_KEY);
    if (raw === 'scene' || raw === 'words' || raw === 'episode') return raw;
    return 'episode';
  } catch {
    return 'episode';
  }
}

export function saveSpeakPickTab(tab: SpeakPickTab): void {
  try {
    localStorage.setItem(PICK_TAB_KEY, tab);
  } catch {
    // 隐私模式或存储满时静默退回内存态
  }
}

export function useSpeakDrillWords(opts: {
  onLaunchItems: (items: DrillItem[]) => void;
  onNoItems: () => void;
  onNoZh?: () => void;
}) {
  const [pickTab, setPickTabState] = useState<SpeakPickTab>(readSpeakPickTab);
  const [words, setWords] = useState<DrillWordEntry[]>([]);
  const [wordsLoading, setWordsLoading] = useState(false);
  const [wordSearch, setWordSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [showMastered, setShowMastered] = useState(false);
  const [roundSize, setRoundSize] = useState<5 | 10 | 15>(10);

  const aliveRef = useRef(true);
  const langRef = useRef('');
  const listSeqRef = useRef(0);
  const launchSeqRef = useRef(0);
  const launchingRef = useRef(false);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const invalidateLaunch = useCallback(() => {
    launchSeqRef.current++;
    launchingRef.current = false;
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      invalidateLaunch();
    };
  }, [invalidateLaunch]);

  const setPickTab = useCallback((tab: SpeakPickTab) => {
    if (tab !== 'words') invalidateLaunch();
    setPickTabState(tab);
    saveSpeakPickTab(tab);
  }, [invalidateLaunch]);

  const loadWords = useCallback(async (lang: string) => {
    const seq = ++listSeqRef.current;
    langRef.current = lang;
    if (!lang) {
      setWords([]);
      setWordsLoading(false);
      setSelectedIds(new Set());
      return;
    }
    setWordsLoading(true);
    try {
      const list = await speakDrill.listDrillWords(lang);
      if (!aliveRef.current || seq !== listSeqRef.current) return;
      setWords(list);
      const validIds = new Set(list.filter(isPlayableEntry).map(w => w.id));
      setSelectedIds(prev => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Set<string>();
        for (const id of prev) {
          if (validIds.has(id)) next.add(id);
          else changed = true;
        }
        return changed ? next : prev;
      });
    } catch (err) {
      console.error(err);
      if (aliveRef.current && seq === listSeqRef.current) setWords([]);
    } finally {
      if (aliveRef.current && seq === listSeqRef.current) setWordsLoading(false);
    }
  }, []);

  const resetForLang = useCallback(() => {
    invalidateLaunch();
    setWordSearch('');
    setSelectedIds(new Set());
    setShowMastered(false);
  }, [invalidateLaunch]);

  const toggleWord = useCallback((id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const toggleMastered = useCallback(() => {
    setShowMastered(v => !v);
  }, []);

  const filteredWords = useMemo(() => filterDrillWords(words, wordSearch), [words, wordSearch]);
  const unmasteredWords = useMemo(() => filteredWords.filter(w => !w.mastered), [filteredWords]);
  const masteredWords = useMemo(() => filteredWords.filter(w => w.mastered), [filteredWords]);

  const selectedEntries = useMemo(
    () => words.filter(w => selectedIds.has(w.id) && isPlayableEntry(w)),
    [words, selectedIds],
  );
  const selectedSentenceCount = useMemo(
    () => countUniqueWordSentences(selectedEntries),
    [selectedEntries],
  );

  // 未勾选时的默认池：优先当前列表顶部未掌握可练词，若未掌握为空则退回已掌握可练词。
  const defaultPool = useMemo(() => {
    const uPlayable = unmasteredWords.filter(isPlayableEntry);
    if (uPlayable.length > 0) return uPlayable;
    return masteredWords.filter(isPlayableEntry);
  }, [unmasteredWords, masteredWords]);

  const defaultSentenceCount = useMemo(
    () => countUniqueWordSentences(defaultPool),
    [defaultPool],
  );

  const hasSelection = selectedEntries.length > 0;
  const targetCount = hasSelection
    ? Math.min(roundSize, selectedSentenceCount)
    : Math.min(roundSize, defaultSentenceCount);
  const canStart = !wordsLoading && targetCount > 0;

  const startWordsDrill = useCallback(() => {
    if (launchingRef.current || !canStart) return;
    const lang = langRef.current;
    if (!lang) return;
    const seq = ++launchSeqRef.current;
    launchingRef.current = true;

    const cardIds = hasSelection
      ? selectedEntries.map(w => w.id)
      : wordSearch.trim()
        ? defaultPool.map(w => w.id)
        : undefined;

    speakDrill
      .buildWordsRound(lang, { cardIds, size: roundSize })
      .then(plan => {
        if (!aliveRef.current || seq !== launchSeqRef.current) return;
        launchingRef.current = false;
        if (plan.items.length > 0) optsRef.current.onLaunchItems(plan.items);
        else if (plan.skippedNoZh > 0 && optsRef.current.onNoZh) optsRef.current.onNoZh();
        else optsRef.current.onNoItems();
      })
      .catch(err => {
        console.error(err);
        if (!aliveRef.current || seq !== launchSeqRef.current) return;
        launchingRef.current = false;
        optsRef.current.onNoItems();
      });
  }, [canStart, defaultPool, hasSelection, roundSize, selectedEntries, wordSearch]);

  const triggerEnterStart = useCallback((panelMounted = false) => {
    if (!panelMounted && pickTab !== 'words') return false;
    if (launchingRef.current) return true;
    if (!canStart) return false;
    startWordsDrill();
    return true;
  }, [canStart, pickTab, startWordsDrill]);

  return {
    pickTab,
    setPickTab,
    words,
    wordsLoading,
    wordSearch,
    setWordSearch,
    selectedIds,
    selectedCount: selectedEntries.length,
    selectedSentenceCount,
    showMastered,
    toggleMastered,
    roundSize,
    setRoundSize,
    unmasteredWords,
    masteredWords,
    hasSelection,
    targetCount,
    canStart,
    loadWords,
    resetForLang,
    toggleWord,
    clearSelection,
    invalidateLaunch,
    startWordsDrill,
    triggerEnterStart,
  };
}
