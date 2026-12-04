// 开口练「从一集里练」状态钩子：记住首屏切换页签、加载单集列表、单集话题分析与取消、自己说搜索与开练入口。
import { useCallback, useEffect, useRef, useState } from 'react';
import { speakDrill } from '../utils/speakDrill';
import { computeEpisodeTopicTargetCount } from '../utils/speakDrill/topics';
import type {
  DrillEpisodeSummary,
  DrillItem,
  DrillRoundPlan,
  EpisodePickInfo,
  EpisodeTopicsData,
} from '../utils/speakDrill/contract';

export type TopicPhase = 'idle' | 'loading' | 'done' | 'error';

export function useSpeakDrillPick(opts: {
  aiReady: boolean;
  onEnterEpisodeView: () => void;
  onLeaveEpisodeView: () => void;
  onLaunchItems: (items: DrillItem[]) => void;
  onNoItems: () => void;
}) {
  const [episodes, setEpisodes] = useState<DrillEpisodeSummary[]>([]);
  const [epSearch, setEpSearch] = useState('');

  const [pickEp, setPickEp] = useState<EpisodePickInfo | null>(null);
  const [pickLoading, setPickLoading] = useState(false);
  const [topicPhase, setTopicPhase] = useState<TopicPhase>('idle');
  const [topicsData, setTopicsData] = useState<EpisodeTopicsData | null>(null);
  const [selectedTopics, setSelectedTopics] = useState<Set<number>>(() => new Set());
  const [selectedSegments, setSelectedSegments] = useState<Set<0 | 1 | 2>>(() => new Set([0]));
  const [roundSize, setRoundSize] = useState<5 | 10 | 15>(10);

  const [customQuery, setCustomQueryState] = useState('');
  const [customSearchedQuery, setCustomSearchedQuery] = useState('');
  const [customLoading, setCustomLoading] = useState(false);
  const [customError, setCustomError] = useState(false);
  const [customItems, setCustomItems] = useState<DrillItem[] | null>(null);
  const [customSelected, setCustomSelected] = useState(false);

  const aliveRef = useRef(true);
  const openSeqRef = useRef(0);
  const listSeqRef = useRef(0);
  const launchSeqRef = useRef(0);
  const launchingRef = useRef(false);
  const topicAbortRef = useRef<AbortController | null>(null);
  const customAbortRef = useRef<AbortController | null>(null);
  const customInFlightQueryRef = useRef<string | null>(null);
  const topicsDataRef = useRef<EpisodeTopicsData | null>(null);
  topicsDataRef.current = topicsData;
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const invalidateLaunch = useCallback(() => {
    launchSeqRef.current++;
    launchingRef.current = false;
  }, []);

  const abortCustom = useCallback(() => {
    customAbortRef.current?.abort();
    customAbortRef.current = null;
    customInFlightQueryRef.current = null;
    if (aliveRef.current) setCustomLoading(false);
  }, []);

  const abortPick = useCallback(() => {
    topicAbortRef.current?.abort();
    topicAbortRef.current = null;
    abortCustom();
    if (aliveRef.current) {
      setTopicPhase(prev => (prev === 'loading' ? 'idle' : prev));
    }
  }, [abortCustom]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      invalidateLaunch();
      abortPick();
    };
  }, [abortPick, invalidateLaunch]);

  const loadEpisodes = useCallback(async (lang: string) => {
    const seq = ++listSeqRef.current;
    if (!lang) {
      setEpisodes([]);
      return;
    }
    try {
      const list = await speakDrill.listDrillEpisodes(lang);
      if (!aliveRef.current || seq !== listSeqRef.current) return;
      setEpisodes(list);
    } catch (err) {
      console.error(err);
      if (aliveRef.current && seq === listSeqRef.current) setEpisodes([]);
    }
  }, []);

  const openEpisode = useCallback((ep: DrillEpisodeSummary) => {
    invalidateLaunch();
    abortPick();
    const seq = ++openSeqRef.current;
    setPickEp(null);
    setPickLoading(true);
    setTopicsData(null);
    setTopicPhase('idle');
    setSelectedTopics(new Set());
    setSelectedSegments(new Set([0]));
    setRoundSize(10);
    setCustomQueryState('');
    setCustomSearchedQuery('');
    setCustomLoading(false);
    setCustomError(false);
    setCustomItems(null);
    setCustomSelected(false);
    optsRef.current.onEnterEpisodeView();

    speakDrill
      .getEpisodePickInfo(ep.id)
      .then(info => {
        if (!aliveRef.current || seq !== openSeqRef.current) return;
        setPickLoading(false);
        if (!info) {
          optsRef.current.onNoItems();
          optsRef.current.onLeaveEpisodeView();
          return;
        }
        setPickEp(info);
        const firstSeg = info.segments.find(s => s.eligibleCount > 0)?.index ?? 0;
        setSelectedSegments(new Set([firstSeg]));
        if (info.cachedTopics) {
          setTopicsData(info.cachedTopics);
          setTopicPhase('done');
        } else {
          setTopicsData(null);
          setTopicPhase('idle');
        }
      })
      .catch(err => {
        console.error(err);
        if (!aliveRef.current || seq !== openSeqRef.current) return;
        setPickLoading(false);
        optsRef.current.onNoItems();
        optsRef.current.onLeaveEpisodeView();
      });
  }, [abortPick, invalidateLaunch]);

  const leaveEpisode = useCallback(() => {
    invalidateLaunch();
    openSeqRef.current++;
    abortPick();
    optsRef.current.onLeaveEpisodeView();
  }, [abortPick, invalidateLaunch]);

  const analyzeTopics = useCallback(() => {
    if (!pickEp || !optsRef.current.aiReady) return;
    topicAbortRef.current?.abort();
    const ac = new AbortController();
    topicAbortRef.current = ac;
    setTopicPhase('loading');
    const videoId = pickEp.summary.id;
    const seq = openSeqRef.current;

    speakDrill
      .analyzeEpisodeTopics(videoId, ac.signal)
      .then(data => {
        if (!aliveRef.current || ac.signal.aborted || topicAbortRef.current !== ac || seq !== openSeqRef.current) return;
        topicAbortRef.current = null;
        setTopicsData(data);
        setTopicPhase('done');
        setPickEp(prev => (prev && prev.summary.id === videoId ? { ...prev, cachedTopics: data } : prev));
        // 分析写入的新等级可能让部分句变档外，刷新 EpisodePickInfo 同步顶部「直接练 N 句」与三段数据。
        speakDrill
          .getEpisodePickInfo(videoId)
          .then(fresh => {
            if (!aliveRef.current || seq !== openSeqRef.current || topicAbortRef.current !== null || !fresh || fresh.summary.id !== videoId) return;
            const resolvedTopics = fresh.cachedTopics ?? data;
            setPickEp({ ...fresh, cachedTopics: resolvedTopics });
            setTopicsData(resolvedTopics);
            setSelectedTopics(prev => {
              if (prev.size === 0) return prev;
              let changed = false;
              const next = new Set<number>();
              for (const idx of prev) {
                if ((resolvedTopics.topics[idx]?.lines.length ?? 0) > 0) next.add(idx);
                else changed = true;
              }
              return changed ? next : prev;
            });
          })
          .catch(console.error);
      })
      .catch(err => {
        if (!aliveRef.current || ac.signal.aborted || topicAbortRef.current !== ac || seq !== openSeqRef.current) return;
        topicAbortRef.current = null;
        console.error(err);
        setTopicPhase('error');
      });
  }, [pickEp]);

  const toggleTopic = useCallback((idx: number) => {
    const topic = topicsDataRef.current?.topics[idx];
    if (!topic || topic.lines.length === 0) return;
    setSelectedTopics(prev => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, []);

  const toggleSegment = useCallback((idx: 0 | 1 | 2) => {
    setSelectedSegments(prev => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, []);

  const setCustomQuery = useCallback((q: string) => {
    setCustomQueryState(q);
    abortCustom();
    setCustomSearchedQuery('');
    setCustomItems(null);
    setCustomSelected(false);
    setCustomError(false);
  }, [abortCustom]);

  const searchCustom = useCallback(() => {
    const q = customQuery.trim();
    if (!pickEp || !q) return;
    if (customAbortRef.current && customInFlightQueryRef.current === q) return;
    customAbortRef.current?.abort();
    const ac = new AbortController();
    customAbortRef.current = ac;
    customInFlightQueryRef.current = q;
    setCustomLoading(true);
    setCustomError(false);
    setCustomItems(null);
    setCustomSelected(false);

    speakDrill
      .searchEpisodeCustom(pickEp.summary.id, q, ac.signal)
      .then(items => {
        if (!aliveRef.current || ac.signal.aborted || customAbortRef.current !== ac) return;
        customAbortRef.current = null;
        customInFlightQueryRef.current = null;
        setCustomSearchedQuery(q);
        setCustomItems(items);
        setCustomSelected(items.length > 0);
        setCustomLoading(false);
      })
      .catch(err => {
        if (!aliveRef.current || ac.signal.aborted || customAbortRef.current !== ac) return;
        customAbortRef.current = null;
        customInFlightQueryRef.current = null;
        console.error(err);
        setCustomError(true);
        setCustomLoading(false);
      });
  }, [customQuery, pickEp]);

  const toggleCustomSelected = useCallback(() => {
    if (!customItems || customItems.length === 0) return;
    setCustomSelected(s => !s);
  }, [customItems]);

  const runLaunch = useCallback((build: () => Promise<DrillRoundPlan>) => {
    if (launchingRef.current) return;
    abortCustom();
    const seq = ++launchSeqRef.current;
    launchingRef.current = true;
    build()
      .then(plan => {
        if (!aliveRef.current || seq !== launchSeqRef.current) return;
        launchingRef.current = false;
        if (plan.items.length > 0) optsRef.current.onLaunchItems(plan.items);
        else optsRef.current.onNoItems();
      })
      .catch(err => {
        console.error(err);
        if (!aliveRef.current || seq !== launchSeqRef.current) return;
        launchingRef.current = false;
        optsRef.current.onNoItems();
      });
  }, [abortCustom]);

  const startDirect = useCallback(() => {
    if (!pickEp || pickEp.summary.eligibleLines === 0) return;
    const n = pickEp.isShort ? 5 : 10;
    const id = pickEp.summary.id;
    runLaunch(() => speakDrill.buildEpisodeRound(id, n));
  }, [pickEp, runLaunch]);

  const startSelectedTopics = useCallback(() => {
    if (!pickEp || !topicsData) return;
    const topics: { title: string; lineIndices: number[]; exemptLevel?: boolean }[] = [];
    for (const idx of [...selectedTopics].sort((a, b) => a - b)) {
      const t = topicsData.topics[idx];
      if (t && t.lines.length > 0) topics.push({ title: t.title, lineIndices: t.lines.map(l => l.line) });
    }
    if (customSelected && customItems && customItems.length > 0) {
      const lineIndices = customItems
        .map(it => it.lineIndex)
        .filter((n): n is number => typeof n === 'number');
      if (lineIndices.length > 0) {
        topics.push({ title: customSearchedQuery || customQuery.trim(), lineIndices, exemptLevel: true });
      }
    }
    if (topics.length === 0) return;
    const id = pickEp.summary.id;
    const size = roundSize;
    runLaunch(() => speakDrill.buildTopicRound(id, { topics, size }));
  }, [customItems, customQuery, customSearchedQuery, customSelected, pickEp, roundSize, runLaunch, selectedTopics, topicsData]);

  const startSelectedSegments = useCallback(() => {
    if (!pickEp || selectedSegments.size === 0) return;
    const id = pickEp.summary.id;
    const segs = [...selectedSegments].sort((a, b) => a - b);
    runLaunch(() => speakDrill.buildSegmentRound(id, segs, 10));
  }, [pickEp, runLaunch, selectedSegments]);

  const validSelectedTopics = topicsData
    ? [...selectedTopics].filter(idx => (topicsData.topics[idx]?.lines.length ?? 0) > 0).length
    : 0;
  const selectedTopicCount = validSelectedTopics + (customSelected && customItems && customItems.length > 0 ? 1 : 0);
  const targetTopicLines = pickEp
    ? computeEpisodeTopicTargetCount({
        eligibleLines: pickEp.summary.eligibleLines,
        pickableLines: pickEp.pickableLines,
        customSelected,
        customLineIndices: customItems?.map(it => it.lineIndex).filter((n): n is number => typeof n === 'number'),
        roundSize,
      })
    : 0;
  const segEligibleTotal = pickEp
    ? pickEp.segments.filter(s => selectedSegments.has(s.index)).reduce((acc, s) => acc + s.eligibleCount, 0)
    : 0;

  const triggerEnterStart = useCallback(() => {
    if (!pickEp || pickLoading) return false;
    if (launchingRef.current) return true;
    if (pickEp.isShort) {
      if (pickEp.summary.eligibleLines === 0) return false;
      startDirect();
      return true;
    }
    if (optsRef.current.aiReady) {
      if (topicPhase === 'done' && selectedTopicCount > 0 && targetTopicLines > 0) {
        startSelectedTopics();
        return true;
      }
      return false;
    }
    if (selectedSegments.size > 0 && segEligibleTotal > 0) {
      startSelectedSegments();
      return true;
    }
    return false;
  }, [
    pickEp,
    pickLoading,
    segEligibleTotal,
    selectedSegments.size,
    selectedTopicCount,
    targetTopicLines,
    startDirect,
    startSelectedSegments,
    startSelectedTopics,
    topicPhase,
  ]);

  return {
    episodes,
    loadEpisodes,
    epSearch,
    setEpSearch,
    pickEp,
    pickLoading,
    topicPhase,
    topicsData,
    selectedTopics,
    selectedSegments,
    roundSize,
    setRoundSize,
    customQuery,
    setCustomQuery,
    customSearchedQuery,
    customLoading,
    customError,
    customItems,
    customSelected,
    openEpisode,
    leaveEpisode,
    abortPick,
    analyzeTopics,
    toggleTopic,
    toggleSegment,
    searchCustom,
    toggleCustomSelected,
    startDirect,
    startSelectedTopics,
    startSelectedSegments,
    triggerEnterStart,
  };
}
