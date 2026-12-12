// 重新转录后把学习数据对到新字幕上（纯逻辑）：复习卡按时间挪到对应新句、练习进度按时间重算（docs/import.md「重新转录」）。
import type { Subtitle, VideoRecord } from '../types';
import type { RemapPair } from './reviewRemap';
import { buildSections } from './sections';

// No overlap at all: a new line starting this close still counts as the same sentence.
const NEAR_SEC = 1.5;

const overlap = (a: Subtitle, b: Subtitle) => Math.min(a.endTime, b.endTime) - Math.max(a.startTime, b.startTime);

/** For every old line, the new line its cards move to: the one sharing the most time with it,
 *  else the one starting within 1.5 s. Old lines with neither are left out (their cards stay put). */
export function retranscribePairs(oldLines: Subtitle[], newLines: Subtitle[]): RemapPair[] {
  const pairs: RemapPair[] = [];
  for (const old of oldLines) {
    let best: Subtitle | null = null;
    let bestOverlap = 0;
    for (const n of newLines) {
      const o = overlap(old, n);
      if (o > bestOverlap) { best = n; bestOverlap = o; }
    }
    if (!best) {
      let gap = NEAR_SEC;
      for (const n of newLines) {
        const d = Math.abs(n.startTime - old.startTime);
        if (d <= gap) { best = n; gap = d; }
      }
    }
    if (best) pairs.push({ fromStart: old.startTime, toStart: best.startTime, toEnd: best.endTime, toText: best.text });
  }
  return pairs;
}

export type PracticePosition = Pick<VideoRecord, 'currentSectionIndex' | 'currentSubtitleIndex' | 'completionRate'>;

/** Where the learner was (a second in the old subtitles), carried to the same second in the new
 *  ones: section + line within it, and the completion rate counted the way updateProgress does. */
export function remapPosition(rec: PracticePosition, oldLines: Subtitle[], newLines: Subtitle[], sectionLength: number): PracticePosition {
  const untouched = rec.currentSectionIndex <= 0 && rec.currentSubtitleIndex <= 0 && rec.completionRate <= 0;
  if (untouched || oldLines.length === 0 || newLines.length === 0) {
    return { currentSectionIndex: 0, currentSubtitleIndex: 0, completionRate: untouched || newLines.length === 0 ? 0 : rec.completionRate };
  }
  let at: number;
  if (rec.completionRate >= 100) {
    at = oldLines[oldLines.length - 1].endTime; // finished the old ones: up to where they ended
  } else {
    const oldSecs = buildSections(oldLines, sectionLength);
    const sec = oldSecs[Math.min(Math.max(0, rec.currentSectionIndex), oldSecs.length - 1)];
    const sub = sec?.subtitles[Math.min(Math.max(0, rec.currentSubtitleIndex), Math.max(0, sec.subtitles.length - 1))];
    at = sub?.startTime ?? 0;
  }
  // The first new line starting at (or a hair before) that second.
  let abs = newLines.findIndex(l => l.startTime >= at - 0.05);
  if (abs < 0) abs = newLines.length;
  const total = newLines.length;
  const completionRate = abs >= total ? 100 : Math.min(99, Math.round((abs / total) * 100));
  const target = newLines[Math.min(abs, total - 1)];
  const newSecs = buildSections(newLines, sectionLength);
  let secIdx = newSecs.findIndex(s => s.subtitles.includes(target));
  if (secIdx < 0) secIdx = 0;
  const subIdx = Math.max(0, newSecs[secIdx].subtitles.indexOf(target));
  return { currentSectionIndex: secIdx, currentSubtitleIndex: subIdx, completionRate };
}
