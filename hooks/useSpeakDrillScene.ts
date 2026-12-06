// 开口练「按场景找句」与「AI 按场景编句」状态钩子：管理检索、AI 编句、清除分组与返回首屏聚焦。
import { useCallback, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { speakDrill } from '../utils/speakDrill';
import { SCENE_CHIPS, type DrillItem, type SceneSearchResult } from '../utils/speakDrill/contract';
import type { useT } from '../utils/i18n';
import { formatChipLabel } from '../components/SpeakDrillHome';
import type { DrillView } from '../components/SpeakDrillRound';

export function useSpeakDrillScene(opts: {
  aiReady: boolean;
  activeLang: string;
  planLang?: string;
  sceneInputRef: RefObject<HTMLInputElement | null>;
  aliveRef: RefObject<boolean>;
  abortRef: { current: AbortController | null };
  cancelPending: () => void;
  setView: Dispatch<SetStateAction<DrillView>>;
  setSceneQuery: (q: string) => void;
  loadHome: (preferredLang?: string) => Promise<void>;
  sayToast: (text: string) => void;
  t: ReturnType<typeof useT>;
}) {
  const {
    aiReady,
    activeLang,
    planLang,
    sceneInputRef,
    aliveRef,
    abortRef,
    cancelPending,
    setView,
    setSceneQuery,
    loadHome,
    sayToast,
    t,
  } = opts;

  const [searchQuery, setSearchQuery] = useState('');
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchResult, setSearchResult] = useState<SceneSearchResult | null>(null);
  const [aiGenLoading, setAiGenLoading] = useState(false);
  const [aiGenError, setAiGenError] = useState(false);
  const [aiGenItems, setAiGenItems] = useState<DrillItem[]>([]);
  const clearingRef = useRef(false);
  // Bumped whenever the page moves on (new search / AI batch / back home): a slow clear then leaves the screen alone.
  const pageSeqRef = useRef(0);

  const handleSearchScene = useCallback(
    (raw: string) => {
      const q = raw.trim();
      if (!q) return;
      pageSeqRef.current++;
      cancelPending();
      setSearchQuery(q);
      setSearchResult(null);
      setSearchError(false);
      setSearchLoading(true);
      setView('search');
      const ac = new AbortController();
      abortRef.current = ac;
      const lang = activeLang || planLang || 'en';
      speakDrill
        .searchScene(q, lang, ac.signal)
        .then(res => {
          if (!aliveRef.current || ac.signal.aborted) return;
          setSearchResult(res);
          setSearchLoading(false);
        })
        .catch(err => {
          if (!aliveRef.current || ac.signal.aborted) return;
          console.error(err);
          setSearchError(true);
          setSearchLoading(false);
        });
    },
    [abortRef, activeLang, aliveRef, cancelPending, planLang, setView],
  );

  const handleGenerateAi = useCallback(() => {
    if (!aiReady || !searchQuery.trim()) return;
    pageSeqRef.current++;
    cancelPending();
    setAiGenItems([]);
    setAiGenError(false);
    setAiGenLoading(true);
    setView('aiGen');
    const ac = new AbortController();
    abortRef.current = ac;
    const lang = activeLang || planLang || 'en';
    speakDrill
      .generateScene(searchQuery, lang, ac.signal)
      .then(items => {
        if (!aliveRef.current || ac.signal.aborted) return;
        setAiGenItems(items);
        setAiGenLoading(false);
      })
      .catch(err => {
        if (!aliveRef.current || ac.signal.aborted) return;
        console.error(err);
        setAiGenError(true);
        setAiGenLoading(false);
      });
  }, [abortRef, activeLang, aiReady, aliveRef, cancelPending, planLang, searchQuery, setView]);

  const handleClearAiGroup = useCallback(async () => {
    if (clearingRef.current) return;
    const group = aiGenItems[0]?.aiGroup ?? searchQuery;
    const queryLabel = formatChipLabel(searchQuery, t);
    clearingRef.current = true;
    const seq = pageSeqRef.current;
    try {
      await speakDrill.clearSceneGroup(group);
    } catch (err) {
      console.error(err);
      if (aliveRef.current) sayToast(t('speakDrill.clearAiFail'));
      return;
    } finally {
      clearingRef.current = false;
    }
    if (!aliveRef.current) return;
    if (seq === pageSeqRef.current) {
      setAiGenItems([]);
      // Only leave the AI page if the user is still on it (e.g. not already in the round from 「练这组」).
      setView(v => (v === 'aiGen' ? 'home' : v));
      sayToast(t('speakDrill.clearedAiToast', { q: queryLabel }));
    }
    await loadHome(activeLang || undefined);
  }, [activeLang, aiGenItems, aliveRef, loadHome, sayToast, searchQuery, setView, t]);

  const backToHome = useCallback(
    (focusQuery?: string) => {
      pageSeqRef.current++;
      cancelPending();
      setView('home');
      if (focusQuery !== undefined) {
        setSceneQuery(SCENE_CHIPS.includes(focusQuery as (typeof SCENE_CHIPS)[number]) ? '' : focusQuery);
        window.setTimeout(() => { sceneInputRef.current?.focus(); }, 0);
      }
    },
    [cancelPending, sceneInputRef, setSceneQuery, setView],
  );

  return {
    searchQuery,
    searchLoading,
    searchError,
    searchResult,
    aiGenLoading,
    aiGenError,
    aiGenItems,
    handleSearchScene,
    handleGenerateAi,
    handleClearAiGroup,
    backToHome,
  };
}
