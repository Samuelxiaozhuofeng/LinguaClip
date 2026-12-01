// 开口练独立全屏浮层（docs/speak-drill.md）：协调首屏 → 准备补译 → 卡片轮次 → 小结、
// 场景找句、AI 编句、入门材料下载的状态机，与 D2 单张卡片（SpeakDrillCard）对接。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { VideoRecord } from '../types';
import { aiRouter } from '../utils/aiConfig';
import { getSpeakDrillTyping, setSpeakDrillTyping } from '../utils/storage';
import { speakDrill } from '../utils/speakDrill';
import {
  SCENE_CHIPS,
  type DrillItem,
  type DrillRoundPlan,
  type SceneSearchResult,
} from '../utils/speakDrill/contract';
import { useT } from '../utils/i18n';
import SpeakDrillCard from './SpeakDrillCard';
import { SpeakDrillHome, SpeakDrillPrep, SpeakDrillStarter, formatChipLabel } from './SpeakDrillHome';
import { SpeakDrillAiGen, SpeakDrillSearch, SpeakDrillSummary } from './SpeakDrillScenes';
import { useSpeakDrillAsr, useSpeakDrillKeys, useSpeakDrillRound, type DrillView } from './SpeakDrillRound';
import UndoToast from './UndoToast';
import { useToast } from './ui';

export interface SpeakDrillProps {
  initialLang?: string;
  episode?: { videoId: string; title: string; plan?: DrillRoundPlan };
  onOpenSettings?: () => void;
  onClose: () => void;
}

const SpeakDrill: React.FC<SpeakDrillProps> = ({ initialLang, episode, onOpenSettings, onClose }) => {
  const t = useT();
  const toast = useToast();
  const aiReady = Boolean(aiRouter('speak') || aiRouter('translate'));

  const [view, setView] = useState<DrillView>(episode ? 'prep' : 'home');
  const [prepFrom, setPrepFrom] = useState<'home' | 'search' | 'aiGen'>('home');
  const [prepMissing, setPrepMissing] = useState(0);

  const [homeLoading, setHomeLoading] = useState(!episode);
  const [langs, setLangs] = useState<{ lang: string; count: number }[]>([]);
  const [activeLang, setActiveLang] = useState<string>(initialLang ?? '');
  const [plan, setPlan] = useState<DrillRoundPlan | null>(episode?.plan ?? null);
  const [sceneQuery, setSceneQuery] = useState('');
  const sceneInputRef = useRef<HTMLInputElement | null>(null);

  const [typing, setTypingState] = useState<boolean>(getSpeakDrillTyping);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchResult, setSearchResult] = useState<SceneSearchResult | null>(null);
  const [aiGenLoading, setAiGenLoading] = useState(false);
  const [aiGenError, setAiGenError] = useState(false);
  const [aiGenItems, setAiGenItems] = useState<DrillItem[]>([]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const aliveRef = useRef(true);
  const cardExitTsRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const round = useSpeakDrillRound(() => setView('summary'));
  const { asr, refreshAsr } = useSpeakDrillAsr(() => toast.say(t('speakDrillCard.asrInstalledToast')));

  useEffect(() => {
    aliveRef.current = true;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !rootRef.current?.contains(active)) active.blur();
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const handleTypingChange = useCallback((v: boolean) => {
    setTypingState(v);
    setSpeakDrillTyping(v);
  }, []);

  const cancelPending = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const enterCardRound = useCallback(
    (items: DrillItem[]) => {
      round.startRound(items);
      setView('card');
    },
    [round],
  );

  const launchRound = useCallback(
    (items: DrillItem[], from: 'home' | 'search' | 'aiGen') => {
      cancelPending();
      const missing = items.filter(it => it.zh === null);
      if (missing.length === 0) {
        if (items.length > 0) enterCardRound(items);
        else toast.say(t('speakDrill.noMoreLines'));
        return;
      }
      if (!aiReady) {
        const ready = items.filter(it => it.zh !== null && it.zh.trim() !== '');
        if (ready.length > 0) enterCardRound(ready);
        else {
          toast.say(t('speakDrill.prepFailed'));
          if (episode) onCloseRef.current();
          else setView(from);
        }
        return;
      }
      setPrepFrom(from);
      setPrepMissing(missing.length);
      setView('prep');
      const ac = new AbortController();
      abortRef.current = ac;
      speakDrill
        .fillMissingZh(items, ac.signal)
        .then(filled => {
          if (!aliveRef.current || ac.signal.aborted) return;
          const ready = filled.filter(it => it.zh !== null && it.zh.trim() !== '');
          if (ready.length > 0) enterCardRound(ready);
          else {
            toast.say(t('speakDrill.prepFailed'));
            if (episode) onCloseRef.current();
            else setView(from);
          }
        })
        .catch(err => {
          if (!aliveRef.current || ac.signal.aborted) return;
          console.error(err);
          toast.say(t('speakDrill.prepFailed'));
          if (episode) onCloseRef.current();
          else setView(from);
        });
    },
    [aiReady, cancelPending, enterCardRound, episode, t, toast],
  );

  const loadHome = useCallback(async (preferredLang?: string) => {
    setHomeLoading(true);
    try {
      const [langList, roundPlan] = await Promise.all([
        speakDrill.listDrillLangs().catch(() => [] as { lang: string; count: number }[]),
        speakDrill.buildAutoRound({ lang: preferredLang || undefined }),
      ]);
      if (!aliveRef.current) return;
      setLangs(langList);
      setPlan(roundPlan);
      setActiveLang(roundPlan.lang || preferredLang || langList[0]?.lang || 'en');
    } catch (err) {
      console.error(err);
      if (!aliveRef.current) return;
      setPlan({ lang: preferredLang || 'en', items: [], breakdown: {}, missingZh: 0, skippedNoZh: 0, emptyLibrary: false });
    } finally {
      if (aliveRef.current) setHomeLoading(false);
    }
  }, []);

  const initEpisodeRef = useRef(false);
  useEffect(() => {
    if (episode) {
      if (initEpisodeRef.current) return;
      initEpisodeRef.current = true;
      (async () => {
        try {
          const epPlan = episode.plan ?? (await speakDrill.buildEpisodeRound(episode.videoId, 5));
          if (!aliveRef.current) return;
          setPlan(epPlan);
          setActiveLang(epPlan.lang);
          if (epPlan.items.length === 0) {
            toast.say(t('speakDrill.noMoreLines'));
            onCloseRef.current();
            return;
          }
          launchRound(epPlan.items, 'home');
        } catch (err) {
          console.error(err);
          if (aliveRef.current) onCloseRef.current();
        }
      })();
      return;
    }
    void loadHome(initialLang);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSelectLang = useCallback(
    (lang: string) => {
      setActiveLang(lang);
      void loadHome(lang);
    },
    [loadHome],
  );

  const handleOpenStarter = useCallback(() => setView('starter'), []);

  const handleStarterDownloaded = useCallback(
    (fresh: VideoRecord) => {
      setView('home');
      toast.say(t('speakDrill.starterReadyToast'));
      void loadHome(fresh.lang || undefined);
    },
    [loadHome, t, toast],
  );

  const handleStarterOpenRecord = useCallback(
    (r: VideoRecord) => {
      speakDrill
        .buildEpisodeRound(r.id, 10)
        .then(epPlan => {
          if (!aliveRef.current) return;
          if (epPlan.items.length > 0) launchRound(epPlan.items, 'home');
          else { setView('home'); void loadHome(r.lang || undefined); }
        })
        .catch(() => {
          if (!aliveRef.current) return;
          setView('home');
          void loadHome(r.lang || undefined);
        });
    },
    [launchRound, loadHome],
  );

  const handleGoConfigAi = useCallback(() => {
    if (onOpenSettings) {
      onCloseRef.current();
      onOpenSettings();
    } else {
      toast.say(t('speakDrill.goConfigAiHint'));
    }
  }, [onOpenSettings, t, toast]);

  const handleSearchScene = useCallback(
    (raw: string) => {
      const q = raw.trim();
      if (!q) return;
      cancelPending();
      setSearchQuery(q);
      setSearchResult(null);
      setSearchError(false);
      setSearchLoading(true);
      setView('search');
      const ac = new AbortController();
      abortRef.current = ac;
      const lang = activeLang || plan?.lang || 'en';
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
    [activeLang, cancelPending, plan?.lang],
  );

  const handleGenerateAi = useCallback(() => {
    if (!aiReady || !searchQuery.trim()) return;
    cancelPending();
    setAiGenItems([]);
    setAiGenError(false);
    setAiGenLoading(true);
    setView('aiGen');
    const ac = new AbortController();
    abortRef.current = ac;
    const lang = activeLang || plan?.lang || 'en';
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
  }, [activeLang, aiReady, cancelPending, plan?.lang, searchQuery]);

  const handleClearAiGroup = useCallback(() => {
    const group = aiGenItems[0]?.aiGroup ?? searchQuery;
    void speakDrill.clearSceneGroup(group).catch(console.error);
    setAiGenItems([]);
    setView('home');
    toast.say(t('speakDrill.clearedAiToast', { q: formatChipLabel(searchQuery, t) }));
    void loadHome(activeLang || undefined);
  }, [activeLang, aiGenItems, loadHome, searchQuery, t, toast]);

  const backToHome = useCallback(
    (focusQuery?: string) => {
      cancelPending();
      setView('home');
      if (focusQuery !== undefined) {
        setSceneQuery(SCENE_CHIPS.includes(focusQuery as (typeof SCENE_CHIPS)[number]) ? '' : focusQuery);
        window.setTimeout(() => { sceneInputRef.current?.focus(); }, 0);
      }
    },
    [cancelPending],
  );

  const handleCardExit = useCallback(() => {
    cardExitTsRef.current = performance.now();
    if (episode) onCloseRef.current();
    else { setView('home'); void loadHome(activeLang || undefined); }
  }, [activeLang, episode, loadHome]);

  const handleSummaryAgain = useCallback(() => {
    const req = episode
      ? speakDrill.buildEpisodeRound(episode.videoId, 5)
      : speakDrill.buildAutoRound({ lang: activeLang || undefined });
    req
      .then(nextPlan => {
        if (!aliveRef.current) return;
        setPlan(nextPlan);
        if (nextPlan.items.length === 0) {
          toast.say(t('speakDrill.noMoreLines'));
          if (episode) onCloseRef.current();
          else setView('home');
          return;
        }
        launchRound(nextPlan.items, 'home');
      })
      .catch(err => {
        console.error(err);
        if (aliveRef.current) setView(episode ? 'summary' : 'home');
      });
  }, [activeLang, episode, launchRound, t, toast]);

  const handleEscapeView = useCallback(() => {
    if (view === 'home' || view === 'summary') onCloseRef.current();
    else if (view === 'starter') setView('home');
    else if (view === 'prep') {
      cancelPending();
      if (episode) onCloseRef.current();
      else setView(prepFrom);
    } else if (view === 'search') backToHome();
    else if (view === 'aiGen') {
      cancelPending();
      setView(searchResult ? 'search' : 'home');
    }
  }, [backToHome, cancelPending, episode, prepFrom, searchResult, view]);

  useSpeakDrillKeys({
    rootRef,
    view,
    homeLoading,
    plan,
    searchLoading,
    searchResult,
    aiGenLoading,
    aiGenItems,
    cardExitTsRef,
    onEscapeView: handleEscapeView,
    onCardExit: handleCardExit,
    onOpenStarter: handleOpenStarter,
    onLaunch: launchRound,
    onSummaryAgain: handleSummaryAgain,
  });

  const currentEntry = view === 'card' ? round.queue[round.cardIndex] : undefined;

  const content = (
    <div
      ref={rootRef}
      className="fixed inset-0 z-[70] bg-paper text-ink flex flex-col fade-in"
      role="dialog"
      aria-modal="true"
      aria-label={t('speakDrill.title')}
      onClick={e => e.stopPropagation()}
      onKeyDown={e => e.stopPropagation()}
    >
      {view === 'home' && (
        <SpeakDrillHome
          loading={homeLoading}
          plan={plan}
          langs={langs}
          activeLang={activeLang}
          onSelectLang={handleSelectLang}
          aiReady={aiReady}
          asr={asr}
          sceneQuery={sceneQuery}
          onSceneQueryChange={setSceneQuery}
          sceneInputRef={sceneInputRef}
          onStartAuto={() => { if (plan && plan.items.length > 0) launchRound(plan.items, 'home'); }}
          onSearchScene={handleSearchScene}
          onOpenStarter={handleOpenStarter}
          onGoConfigAi={handleGoConfigAi}
          onClose={onClose}
        />
      )}
      {view === 'starter' && (
        <SpeakDrillStarter
          onOpenRecord={handleStarterOpenRecord}
          onDownloaded={handleStarterDownloaded}
          onBack={() => setView('home')}
        />
      )}
      {view === 'prep' && <SpeakDrillPrep missingCount={prepMissing} onCancel={handleEscapeView} />}
      {view === 'search' && (
        <SpeakDrillSearch
          query={searchQuery}
          loading={searchLoading}
          error={searchError}
          aiReady={aiReady}
          result={searchResult}
          onBackHome={backToHome}
          onStartItems={items => launchRound(items, 'search')}
          onGenerateAi={handleGenerateAi}
        />
      )}
      {view === 'aiGen' && (
        <SpeakDrillAiGen
          query={searchQuery}
          loading={aiGenLoading}
          error={aiGenError}
          items={aiGenItems}
          onRetry={handleGenerateAi}
          onStartItems={items => launchRound(items, 'aiGen')}
          onClearGroup={handleClearAiGroup}
          onBack={() => { cancelPending(); setView(searchResult ? 'search' : 'home'); }}
        />
      )}
      {view === 'card' && currentEntry && (
        <SpeakDrillCard
          key={currentEntry.uid}
          item={currentEntry.item}
          index={round.cardIndex}
          total={round.queue.length}
          retry={currentEntry.retry}
          typing={typing}
          onTypingChange={handleTypingChange}
          asr={asr}
          onAsrChange={refreshAsr}
          onRate={round.rate}
          onExclude={round.exclude}
          onExit={handleCardExit}
        />
      )}
      {view === 'summary' && (
        <SpeakDrillSummary
          outcomes={round.outcomes}
          isEpisode={!!episode}
          onAgain={handleSummaryAgain}
          onClose={onClose}
        />
      )}
      {toast.view}
      {round.excludeUndo && (
        <UndoToast
          nonce={round.excludeUndo.nonce}
          message={t('speakDrill.excludedToast')}
          undoLabel={t('speakDrill.undo')}
          onUndo={round.undoExclude}
          onDismiss={round.dismissExclude}
        />
      )}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
};

export default SpeakDrill;
