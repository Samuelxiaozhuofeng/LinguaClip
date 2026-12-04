// 开口练独立全屏浮层（docs/speak-drill.md）：协调首屏 → 准备补译 → 卡片轮次 → 小结、
// 场景找句、AI 编句、入门材料下载的状态机，与 D2 单张卡片（SpeakDrillCard）对接。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { VideoRecord } from '../types';
import { aiRouter } from '../utils/aiConfig';
import { getSpeakDrillTyping, setSpeakDrillTyping } from '../utils/storage';
import { speakDrill } from '../utils/speakDrill';
import type { DrillItem, DrillRoundPlan } from '../utils/speakDrill/contract';
import { useT } from '../utils/i18n';
import { useSpeakDrillPick } from '../hooks/useSpeakDrillPick';
import { useSpeakDrillScene } from '../hooks/useSpeakDrillScene';
import { useSpeakDrillWords } from '../hooks/useSpeakDrillWords';
import SpeakDrillCard from './SpeakDrillCard';
import { SpeakDrillEpisodePick } from './SpeakDrillEpisodePick';
import { SpeakDrillHome, SpeakDrillPrep, SpeakDrillStarter } from './SpeakDrillHome';
import { SpeakDrillAiGen, SpeakDrillSearch, SpeakDrillSummary } from './SpeakDrillScenes';
import { useSpeakDrillAsr, useSpeakDrillKeys, useSpeakDrillRound, type DrillLaunchFrom, type DrillView } from './SpeakDrillRound';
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
  const [prepFrom, setPrepFrom] = useState<DrillLaunchFrom>('home');
  const [prepMissing, setPrepMissing] = useState(0);
  const roundFromRef = useRef<DrillLaunchFrom>('home');

  const [homeLoading, setHomeLoading] = useState(!episode);
  const [langs, setLangs] = useState<{ lang: string; count: number }[]>([]);
  const [activeLang, setActiveLang] = useState<string>(initialLang ?? '');
  const [plan, setPlan] = useState<DrillRoundPlan | null>(episode?.plan ?? null);
  const [sceneQuery, setSceneQuery] = useState('');
  const sceneInputRef = useRef<HTMLInputElement | null>(null);

  const [typing, setTypingState] = useState<boolean>(getSpeakDrillTyping);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const homeSeqRef = useRef(0);
  const invalidateWordsLaunchRef = useRef<() => void>(() => {});
  const aliveRef = useRef(true);
  const cardExitTsRef = useRef(0);
  // 「入门素材开练」「再来一轮」要先等一次建轮请求：请求未回时再点不重复发；
  // 期间离开当前页（Esc、切页）就作废，回来的结果不再开练。
  const launchSeqRef = useRef(0);
  const launchPendingRef = useRef(false);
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

  // 离开入口时同步作废（Esc、返回、关闭、下载完回首页）；view 变化的 effect 兜底其余切页。
  const invalidateLaunch = useCallback(() => {
    launchSeqRef.current++;
    launchPendingRef.current = false;
  }, []);
  useEffect(invalidateLaunch, [invalidateLaunch, view]);

  const beginLaunch = useCallback(() => {
    if (launchPendingRef.current) return 0;
    launchPendingRef.current = true;
    return ++launchSeqRef.current;
  }, []);

  const finishLaunch = useCallback((seq: number) => {
    if (!aliveRef.current || seq !== launchSeqRef.current) return false;
    launchPendingRef.current = false;
    return true;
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
    (items: DrillItem[], from: DrillLaunchFrom) => {
      cancelPending();
      if (from !== 'words') invalidateWordsLaunchRef.current();
      roundFromRef.current = from;
      const returnView: DrillView = from === 'words' ? 'home' : from;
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
          else setView(returnView);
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
            else setView(returnView);
          }
        })
        .catch(err => {
          if (!aliveRef.current || ac.signal.aborted) return;
          console.error(err);
          toast.say(t('speakDrill.prepFailed'));
          if (episode) onCloseRef.current();
          else setView(returnView);
        });
    },
    [aiReady, cancelPending, enterCardRound, episode, t, toast],
  );

  const pick = useSpeakDrillPick({
    aiReady,
    onEnterEpisodeView: () => {
      invalidateWordsLaunchRef.current();
      setView('episode');
    },
    onLeaveEpisodeView: () => setView('home'),
    onLaunchItems: items => launchRound(items, 'episode'),
    onNoItems: () => toast.say(t('speakDrill.noMoreLines')),
  });
  const loadEpisodesRef = useRef(pick.loadEpisodes);
  loadEpisodesRef.current = pick.loadEpisodes;

  const words = useSpeakDrillWords({
    onLaunchItems: items => launchRound(items, 'words'),
    onNoItems: () => toast.say(t('speakDrill.noMoreLines')),
    onNoZh: () => toast.say(t('speakDrill.wordsNoZhNoAi')),
  });
  const loadWordsRef = useRef(words.loadWords);
  loadWordsRef.current = words.loadWords;
  invalidateWordsLaunchRef.current = words.invalidateLaunch;

  const loadHome = useCallback(async (preferredLang?: string) => {
    const seq = ++homeSeqRef.current;
    setHomeLoading(true);
    try {
      const [langList, roundPlan] = await Promise.all([
        speakDrill.listDrillLangs().catch(() => [] as { lang: string; count: number }[]),
        speakDrill.buildAutoRound({ lang: preferredLang || undefined }),
      ]);
      if (!aliveRef.current || seq !== homeSeqRef.current) return;
      const resolvedLang = roundPlan.lang || preferredLang || langList[0]?.lang || 'en';
      setLangs(langList);
      setPlan(roundPlan);
      setActiveLang(resolvedLang);
      void loadEpisodesRef.current(resolvedLang);
      void loadWordsRef.current(resolvedLang);
    } catch (err) {
      console.error(err);
      if (!aliveRef.current || seq !== homeSeqRef.current) return;
      setPlan({ lang: preferredLang || 'en', items: [], breakdown: {}, missingZh: 0, skippedNoZh: 0, emptyLibrary: false });
    } finally {
      if (aliveRef.current && seq === homeSeqRef.current) setHomeLoading(false);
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
      pick.setEpSearch('');
      words.resetForLang();
      void loadHome(lang);
    },
    [loadHome, pick.setEpSearch, words.resetForLang],
  );

  const handleOpenStarter = useCallback(() => {
    invalidateWordsLaunchRef.current();
    setView('starter');
  }, []);

  const handleStarterDownloaded = useCallback(
    (fresh: VideoRecord) => {
      invalidateLaunch();
      setView('home');
      toast.say(t('speakDrill.starterReadyToast'));
      void loadHome(fresh.lang || undefined);
    },
    [invalidateLaunch, loadHome, t, toast],
  );

  const handleStarterOpenRecord = useCallback(
    (r: VideoRecord) => {
      const seq = beginLaunch();
      if (!seq) return;
      speakDrill
        .buildEpisodeRound(r.id, 10)
        .then(epPlan => {
          if (!finishLaunch(seq)) return;
          if (epPlan.items.length > 0) launchRound(epPlan.items, 'home');
          else { setView('home'); void loadHome(r.lang || undefined); }
        })
        .catch(() => {
          if (!finishLaunch(seq)) return;
          setView('home');
          void loadHome(r.lang || undefined);
        });
    },
    [beginLaunch, finishLaunch, launchRound, loadHome],
  );

  const handleGoConfigAi = useCallback(() => {
    if (onOpenSettings) {
      onCloseRef.current();
      onOpenSettings();
    } else {
      toast.say(t('speakDrill.goConfigAiHint'));
    }
  }, [onOpenSettings, t, toast]);

  const scene = useSpeakDrillScene({
    aiReady,
    activeLang,
    planLang: plan?.lang,
    sceneInputRef,
    aliveRef,
    abortRef,
    cancelPending,
    setView,
    setSceneQuery,
    loadHome,
    sayToast: toast.say,
    t,
  });

  const handleCardExit = useCallback(() => {
    cardExitTsRef.current = performance.now();
    if (episode) onCloseRef.current();
    else if (roundFromRef.current === 'episode' && pick.pickEp) setView('episode');
    else { setView('home'); void loadHome(activeLang || undefined); }
  }, [activeLang, episode, loadHome, pick.pickEp]);

  const handleSummaryAgain = useCallback(() => {
    if (!episode && roundFromRef.current === 'episode' && pick.pickEp) {
      setView('episode');
      return;
    }
    if (!episode && roundFromRef.current === 'words') {
      setView('home');
      void loadHome(activeLang || undefined);
      return;
    }
    const seq = beginLaunch();
    if (!seq) return;
    const req = episode
      ? speakDrill.buildEpisodeRound(episode.videoId, 5)
      : speakDrill.buildAutoRound({ lang: activeLang || undefined });
    req
      .then(nextPlan => {
        if (!finishLaunch(seq)) return;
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
        if (finishLaunch(seq)) setView(episode ? 'summary' : 'home');
      });
  }, [activeLang, beginLaunch, episode, finishLaunch, launchRound, pick.pickEp, t, toast]);

  const handleEscapeView = useCallback(() => {
    invalidateLaunch();
    if (view === 'home' || view === 'summary') onCloseRef.current();
    else if (view === 'episode') pick.leaveEpisode();
    else if (view === 'starter') setView('home');
    else if (view === 'prep') {
      cancelPending();
      if (episode) onCloseRef.current();
      else setView(prepFrom === 'words' ? 'home' : prepFrom);
    } else if (view === 'search') scene.backToHome();
    else if (view === 'aiGen') {
      cancelPending();
      setView(scene.searchResult ? 'search' : 'home');
    }
  }, [cancelPending, episode, invalidateLaunch, pick.leaveEpisode, prepFrom, scene.backToHome, scene.searchResult, view]);

  useSpeakDrillKeys({
    rootRef,
    view,
    homeLoading,
    plan,
    searchLoading: scene.searchLoading,
    searchResult: scene.searchResult,
    aiGenLoading: scene.aiGenLoading,
    aiGenItems: scene.aiGenItems,
    cardExitTsRef,
    onEscapeView: handleEscapeView,
    onCardExit: handleCardExit,
    onOpenStarter: handleOpenStarter,
    onLaunch: launchRound,
    onHomeWordsEnter: words.triggerEnterStart,
    onEpisodeEnter: pick.triggerEnterStart,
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
          pickTab={words.pickTab}
          onPickTabChange={words.setPickTab}
          episodes={pick.episodes}
          epSearch={pick.epSearch}
          onEpSearchChange={pick.setEpSearch}
          onOpenEpisode={pick.openEpisode}
          wordsCtrl={words}
          sceneQuery={sceneQuery}
          onSceneQueryChange={setSceneQuery}
          sceneInputRef={sceneInputRef}
          onStartAuto={() => { if (plan && plan.items.length > 0) launchRound(plan.items, 'home'); }}
          onSearchScene={q => { invalidateWordsLaunchRef.current(); scene.handleSearchScene(q); }}
          onOpenStarter={handleOpenStarter}
          onGoConfigAi={handleGoConfigAi}
          onClose={onClose}
        />
      )}
      {view === 'episode' && <SpeakDrillEpisodePick pick={pick} aiReady={aiReady} onOpenSettings={handleGoConfigAi} />}
      {view === 'starter' && (
        <SpeakDrillStarter
          onOpenRecord={handleStarterOpenRecord}
          onDownloaded={handleStarterDownloaded}
          onBack={() => { invalidateLaunch(); setView('home'); }}
        />
      )}
      {view === 'prep' && <SpeakDrillPrep missingCount={prepMissing} onCancel={handleEscapeView} />}
      {view === 'search' && (
        <SpeakDrillSearch
          query={scene.searchQuery}
          loading={scene.searchLoading}
          error={scene.searchError}
          aiReady={aiReady}
          result={scene.searchResult}
          onBackHome={scene.backToHome}
          onStartItems={items => launchRound(items, 'search')}
          onGenerateAi={scene.handleGenerateAi}
        />
      )}
      {view === 'aiGen' && (
        <SpeakDrillAiGen
          query={scene.searchQuery}
          loading={scene.aiGenLoading}
          error={scene.aiGenError}
          items={scene.aiGenItems}
          onRetry={scene.handleGenerateAi}
          onStartItems={items => launchRound(items, 'aiGen')}
          onClearGroup={scene.handleClearAiGroup}
          onBack={() => { cancelPending(); setView(scene.searchResult ? 'search' : 'home'); }}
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
          onClose={() => { invalidateLaunch(); onClose(); }}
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
