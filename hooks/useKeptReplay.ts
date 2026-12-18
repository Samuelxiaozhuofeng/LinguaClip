// 看剧页在「只留原声」模式下的回听收口（docs/keep-audio.md §5「回听」）：只放覆盖行上的标记，前后句只在邻句也覆盖时可点，
// 查词卡听辨条走片段文件。原片在时（kept 为空）一律原样返回，不改原有行为。
import { useEffect, useMemo, useState } from 'react';
import type { Subtitle } from '../types';
import type { Source } from '../utils/clips';
import { keptAudioPath } from '../utils/desktop';
import { coveredLine, keptSpan, markCovered } from '../utils/keepAudioCapsPure';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import { findNeighborSubtitleIndex } from '../utils/markReplayPure';
import type { WatchMark } from '../utils/watchMarksPure';
import type { useMarkReplay } from './useMarkReplay';

type Replay = ReturnType<typeof useMarkReplay>;

/** 回听能放的标记：只留原声时只有覆盖行上的。 */
export function useKeptMarks(kept: KeepAudioRow | undefined, marks: WatchMark[]): WatchMark[] {
  return useMemo(() => (kept ? marks.filter(m => markCovered(kept, m)) : marks), [kept, marks]);
}

/** 只留原声：换队列也只收覆盖行；前后句要邻句本身是覆盖行才可听（片段余量不算）。 */
export function useKeptReplay(kept: KeepAudioRow | undefined, lines: Subtitle[], mr: Replay): Replay {
  const item = mr.currentItem;
  const ok = (dir: -1 | 1) => {
    if (!item) return false;
    const i = findNeighborSubtitleIndex(lines, item, dir);
    return i >= 0 && !!coveredLine(kept ?? null, lines[i].startTime, lines[i].endTime, lines[i].text);
  };
  const prevOk = !!kept && ok(-1);
  const nextOk = !!kept && ok(1);
  if (!kept) return mr;
  return {
    ...mr,
    hasPrevNeighbor: prevOk,
    hasNextNeighbor: nextOk,
    playNeighbor: (dir: -1 | 1) => { if (dir === -1 ? prevOk : nextOk) mr.playNeighbor(dir); },
    start: (q, fromId, opts) => mr.start(q.filter(m => markCovered(kept, m)), fromId, opts),
  };
}

/** 片段文件的绝对路径（一次解析好，听辨条要同步拿）。 */
export function useKeptPaths(kept: KeepAudioRow | undefined): Map<string, string> | null {
  const [paths, setPaths] = useState<Map<string, string> | null>(null);
  useEffect(() => {
    if (!kept) { setPaths(null); return; }
    let live = true;
    Promise.all(kept.segs.map(async s => [s.file, await keptAudioPath(s.file)] as const))
      .then(list => { if (live) setPaths(new Map(list)); }, e => console.error('[keepAudio] paths:', e));
    return () => { live = false; };
  }, [kept]);
  return paths;
}

/** 查词卡听辨条 / 听辨选区的播放源：原片在 = 原片；只留原声 = 这句所在片段（不覆盖 = 没有）。 */
export function lineSourceOf(videoPath: string | undefined, kept: KeepAudioRow | undefined, paths: Map<string, string> | null) {
  return (start: number, end: number, text?: string): Source | null => {
    if (!kept) return videoPath ? { path: videoPath, offset: 0 } : null;
    const span = keptSpan(kept, start, end, text);
    const path = span && paths?.get(span.file);
    return span && path ? { path, offset: span.offset, span: span.span } : null;
  };
}
