// 开口练轮次队列控制器与全局 Esc / 回车导航钩子：
// 持有队列、1 分隔 2–3 句再出一次、屏蔽与撤销、逐级 Esc 退回。
import { useCallback, useEffect, useRef, useState } from 'react';
import { speakDrill } from '../utils/speakDrill';
import { speakAsr } from '../utils/speakAsr';
import { speakAsrInstall } from '../utils/speakAsrInstall';
import type { DrillAsrState, DrillItem, DrillRating, DrillRoundPlan, SceneSearchResult } from '../utils/speakDrill/contract';
import { HomeStarterComp } from './SpeakDrillHome';
import type { DrillOutcome } from './SpeakDrillScenes';

const DEFAULT_ASR: DrillAsrState = {
  engine: 'none',
  mode: 'local',
  canInstallBase: false,
  cloudConfigured: false,
};

// 开口练浮层级识别状态：初始化拉取状态，并订阅后台小模型安装单例，装完后自动刷新并提示。
export function useSpeakDrillAsr(onInstalled: () => void) {
  const [asr, setAsr] = useState<DrillAsrState>(DEFAULT_ASR);
  const aliveRef = useRef(true);
  const onInstalledRef = useRef(onInstalled);
  onInstalledRef.current = onInstalled;

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const refreshAsr = useCallback(() => {
    speakAsr
      .getDrillAsrState()
      .then(s => { if (aliveRef.current) setAsr(s); })
      .catch(console.error);
  }, []);

  useEffect(() => { refreshAsr(); }, [refreshAsr]);

  const lastSeqRef = useRef(speakAsrInstall.getState().completedSeq);
  useEffect(() => speakAsrInstall.subscribe(s => {
    if (s.completedSeq > lastSeqRef.current) {
      lastSeqRef.current = s.completedSeq;
      onInstalledRef.current();
      refreshAsr();
    }
  }), [refreshAsr]);

  return { asr, refreshAsr };
}

export type DrillView = 'home' | 'episode' | 'starter' | 'prep' | 'card' | 'summary' | 'search' | 'aiGen';
export type DrillLaunchFrom = 'home' | 'episode' | 'words' | 'search' | 'aiGen';

export interface QueueEntry {
  item: DrillItem;
  retry: boolean;
  uid: number;
}

const isEditable = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
};

export function useSpeakDrillRound(onFinish: () => void) {
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const [cardIndex, setCardIndex] = useState(0);
  const [outcomes, setOutcomes] = useState<DrillOutcome[]>([]);
  const [excludeUndo, setExcludeUndo] = useState<{ item: DrillItem; nonce: number } | null>(null);

  const queueRef = useRef<QueueEntry[]>([]);
  queueRef.current = queue;
  const cardIndexRef = useRef(0);
  cardIndexRef.current = cardIndex;
  const uidRef = useRef(1);
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  const startRound = useCallback((items: DrillItem[]) => {
    const entries: QueueEntry[] = items.map(item => ({ item, retry: false, uid: uidRef.current++ }));
    queueRef.current = entries;
    cardIndexRef.current = 0;
    setQueue(entries);
    setCardIndex(0);
    setOutcomes([]);
    setExcludeUndo(null);
  }, []);

  const rate = useCallback((rating: DrillRating) => {
    const prev = queueRef.current;
    const idx = cardIndexRef.current;
    const cur = prev[idx];
    if (!cur) return;
    void speakDrill.rateItem(cur.item, rating).catch(console.error);
    setOutcomes(o => [...o, { item: cur.item, rating, retry: cur.retry }]);
    let nextQueue = prev;
    if (rating === 1 && !cur.retry) {
      const insertAt = Math.min(idx + 3, prev.length);
      nextQueue = [
        ...prev.slice(0, insertAt),
        { item: cur.item, retry: true, uid: uidRef.current++ },
        ...prev.slice(insertAt),
      ];
      queueRef.current = nextQueue;
      setQueue(nextQueue);
    }
    const nextIdx = idx + 1;
    if (nextIdx >= nextQueue.length) {
      onFinishRef.current();
    } else {
      cardIndexRef.current = nextIdx;
      setCardIndex(nextIdx);
    }
  }, []);

  const exclude = useCallback(() => {
    const prev = queueRef.current;
    const idx = cardIndexRef.current;
    const cur = prev[idx];
    if (!cur) return;
    void speakDrill.excludeItem(cur.item).catch(console.error);
    const filtered = prev.filter((entry, i) => i <= idx || entry.item.key !== cur.item.key);
    queueRef.current = filtered;
    setQueue(filtered);
    setExcludeUndo(u => ({ item: cur.item, nonce: (u?.nonce ?? 0) + 1 }));
    const nextIdx = idx + 1;
    if (nextIdx >= filtered.length) {
      onFinishRef.current();
    } else {
      cardIndexRef.current = nextIdx;
      setCardIndex(nextIdx);
    }
  }, []);

  const undoExclude = useCallback(() => {
    setExcludeUndo(prev => {
      if (prev) void speakDrill.unexcludeItem(prev.item).catch(console.error);
      return null;
    });
  }, []);

  const dismissExclude = useCallback(() => setExcludeUndo(null), []);

  return { queue, cardIndex, outcomes, excludeUndo, startRound, rate, exclude, undoExclude, dismissExclude };
}

export function useSpeakDrillKeys(opts: {
  rootRef: React.RefObject<HTMLDivElement | null>;
  view: DrillView;
  homeLoading: boolean;
  plan: DrillRoundPlan | null;
  searchLoading: boolean;
  searchResult: SceneSearchResult | null;
  aiGenLoading: boolean;
  aiGenItems: DrillItem[];
  cardExitTsRef: React.RefObject<number>;
  onEscapeView: () => void;
  onCardExit: () => void;
  onOpenStarter: () => void;
  onLaunch: (items: DrillItem[], from: DrillLaunchFrom) => void;
  onHomeWordsEnter?: (panelMounted?: boolean) => boolean;
  onEpisodeEnter?: () => boolean;
  onSummaryAgain: () => void;
}) {
  const ref = useRef(opts);
  ref.current = opts;

  // 浮层打开期间，在 document 冒泡层截断所有按键，确保内部输入框/按钮走完后绝不穿透到底层页面的 window 监听。
  useEffect(() => {
    const onDocBubble = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const cur = ref.current;
      if (cur.view === 'card' && !e.defaultPrevented && e.key === 'Escape') {
        if (performance.now() - cur.cardExitTsRef.current >= 50) {
          e.preventDefault();
          cur.onCardExit();
        }
      }
      e.stopPropagation();
    };
    document.addEventListener('keydown', onDocBubble);
    return () => document.removeEventListener('keydown', onDocBubble);
  }, []);

  useEffect(() => {
    if (opts.view === 'card') return;

    const consume = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (document.querySelector('[data-turn-drill]')) return; // 「我的表达」的接话浮层开着：按键全归它（Esc 不退出首页）
      const cur = ref.current;
      const inside = cur.rootRef.current?.contains(e.target as Node) ?? false;

      if (e.key === 'Escape') {
        consume(e);
        cur.onEscapeView();
        return;
      }
      if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        const wordsEnterStart =
          cur.view === 'home'
          && inside
          && e.target instanceof HTMLElement
          && Boolean(e.target.closest('[data-speak-words-panel] [data-speak-enter-start]'));
        const epEnterStart =
          cur.view === 'episode'
          && inside
          && e.target instanceof HTMLElement
          && Boolean(e.target.closest('[data-speak-enter-start]'));
        const enterStartBtn = wordsEnterStart || epEnterStart;
        if (inside && (isEditable(e.target) || (e.target instanceof HTMLButtonElement && !enterStartBtn))) return;
        if (cur.view === 'home' && !cur.homeLoading && cur.plan) {
          if (wordsEnterStart) {
            cur.onHomeWordsEnter?.(true);
            consume(e);
            return;
          }
          if (cur.plan.emptyLibrary && HomeStarterComp) {
            consume(e);
            cur.onOpenStarter();
            return;
          }
          if (cur.plan.items.length > 0) {
            consume(e);
            cur.onLaunch(cur.plan.items, 'home');
            return;
          }
        } else if (cur.view === 'episode') {
          if (cur.onEpisodeEnter?.() || epEnterStart) {
            consume(e);
            return;
          }
        } else if (cur.view === 'search' && !cur.searchLoading && cur.searchResult && cur.searchResult.items.length >= 3) {
          consume(e);
          cur.onLaunch(cur.searchResult.items, 'search');
          return;
        } else if (cur.view === 'aiGen' && !cur.aiGenLoading && cur.aiGenItems.length > 0) {
          consume(e);
          cur.onLaunch(cur.aiGenItems, 'aiGen');
          return;
        } else if (cur.view === 'summary') {
          consume(e);
          cur.onSummaryAgain();
          return;
        }
      }
      if (!inside) {
        if (e.target instanceof HTMLButtonElement && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
        }
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [opts.view]);
}
