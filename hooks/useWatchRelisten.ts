// 看剧页「整集间隔重听」的一遍记录（docs/relisten.md「看完小结」、utils/relisten.ts）：每次进入或从头再看算一遍，
// 看完时按本遍新标记数 + 新查词数记一次难点并比较上一遍；同一遍只记一次。
import { useCallback, useEffect, useRef } from 'react';
import { computeWatchRelistenMissed, persistEpisodeListenDone } from '../utils/relisten';

export function useWatchRelisten(videoId: string, say: (msg: string) => void, compareMsg: (prev: number, now: number) => string) {
  const recorded = useRef(false);
  const base = useRef({ mine: 0, looked: 0 });
  useEffect(() => { recorded.current = false; base.current = { mine: 0, looked: 0 }; }, [videoId]);
  // The episode ran to its end (or was marked watched): this pass counts once.
  const done = useCallback((mine: number, looked: number) => {
    if (recorded.current) return;
    recorded.current = true;
    void persistEpisodeListenDone(videoId, computeWatchRelistenMissed(mine, looked, base.current)).then(res => {
      if (res?.comparison) say(compareMsg(res.comparison.prevMissed, res.comparison.lastMissed));
    }).catch(() => {});
  }, [videoId, say, compareMsg]);
  // 「从头再看」: a new pass, counted from what this visit already has.
  const restart = useCallback((mine: number, looked: number) => { recorded.current = false; base.current = { mine, looked }; }, []);
  return { done, restart };
}
