import { LearningMode, VideoRecord } from '../types';
import { isAudioRecord } from './desktop';
import type { DictKey } from './i18n';
import { isImage, isTextOnly } from './mediaKind';
import { getReadPos } from './readLooked';
import { buildSections, sectionAt, sectionLengthOf } from './sections';
import { buildWatchSegments, getSegmentVideo, getSegmentWatchLast, getSegmentWatchLen, isVideoSegmentWatch, normalizeSegmentResume, segmentForTime } from './segmentWatch';
import { lineAt, parseSRT } from './srtParser';
import { formatTimeCode, getCustomPos, getLastWay, getWatchPos, getWatchPrefs, LastWay } from './storage';
import { defaultChoiceForNew } from './studyWays';

// What a home card says about the way a click goes on (docs/watch.md, 点视频直接开播):
// where that way stopped and its name. Both follow getLastWay, like the click itself.

// Seconds where the custom sets / watching / reading got to; undefined = by sections.
export const lastWaySec = (videoId: string, way: LastWay | null): number | undefined =>
  way === 'custom' ? getCustomPos(videoId) : way === 'watch' ? getWatchPos(videoId) : way === 'read' ? getReadPos(videoId) : undefined;

// The i18n key naming what a click starts; matches defaultChoiceForNew when `way` is null.
export const lastWayName = (v: VideoRecord, way: LastWay | null, hasListen = true): DictKey => {
  if (isImage(v)) return 'picture.cardMode';
  if (isTextOnly(v)) return 'home.readMode';
  const audio = isAudioRecord(v);
  const eff = way ?? (audio || getWatchPrefs().chosen ? 'watch' : 'all');
  if (eff === 'watch') {
    if (audio) return hasListen ? 'custom.listen' : 'custom.watch';
    if (way === 'watch' ? isVideoSegmentWatch(v.id) : getSegmentWatchLast()) return 'custom.segmentWatch';
    return 'custom.watch';
  }
  return eff === 'read' ? 'home.readMode' : v.learningMode === LearningMode.BLUR ? 'home.blur' : 'home.dictate';
};

// Mode key used on Home cards / ReviewPage resume: picture records always resolve to picture mode.
export const cardModeKey = (v: VideoRecord, way: LastWay | null, hasListen = true): DictKey =>
  isImage(v) ? 'picture.cardMode' : v.podcast && hasListen ? 'custom.listen' : lastWayName(v, way, hasListen);

// Action label for continuing a record ("继续看图学词" / "Continue · Picture words" for picture records).
export const continueModeLabel = (
  v: VideoRecord,
  modeLabel: string,
  t: (key: DictKey, vars?: Record<string, string | number>) => string,
): string => (isImage(v) ? t('picture.continueMode') : t('home.continueMode', { mode: modeLabel }));

// Where a record sits, worked out on Home and ReviewPage from its subtitles and getLastWay.
export type ShelfPos = {
  part: number; parts: number; line: number; lines: number;
  customSec?: number; customPct?: number;
  listen?: boolean; watch?: boolean; segment?: boolean; segStarted?: boolean; read?: boolean; readLine?: number;
};

// Shared position calculation for both Home shelf cards and ReviewPage's "continue..." button.
export function computeShelfPos(v: VideoRecord, hasListen: boolean): ShelfPos | null {
  if (v.importJob || !v.subtitleText) return null;
  try {
    const subs = parseSRT(v.subtitleText);
    const way = getLastWay(v.id);
    const textOnly = isTextOnly(v);
    const audio = isAudioRecord(v);
    const defChoice = way === null && !textOnly ? defaultChoiceForNew(v, getWatchPrefs().chosen, hasListen, getSegmentWatchLast()) : null;
    if ((v.podcast && hasListen) || defChoice?.kind === 'listen') {
      const sections = buildSections(subs, sectionLengthOf(v));
      if (sections.length === 0) return null;
      return { part: sectionAt(sections, getWatchPos(v.id)), parts: sections.length, line: 0, lines: 0, listen: true };
    }
    const isSeg = !textOnly && !audio && (way === 'watch' ? isVideoSegmentWatch(v.id) : !!(defChoice?.kind === 'watch' && defChoice.segment));
    if (isSeg) {
      const segs = buildWatchSegments(subs, getSegmentWatchLen());
      if (segs.length === 0) return null;
      const entry = way === 'watch' ? getSegmentVideo(v.id) : null;
      const segStarted = !!entry;
      const pos = segStarted ? normalizeSegmentResume(entry.pos, subs) : 0;
      const part = segStarted ? Math.max(0, segmentForTime(segs, subs, pos)) : 0;
      return { part, parts: segs.length, line: 0, lines: 0, watch: true, segment: true, segStarted };
    }
    const customSec = textOnly ? getReadPos(v.id) : lastWaySec(v.id, way);
    const end = subs[subs.length - 1]?.endTime ?? 0;
    const sections = buildSections(subs, sectionLengthOf(v));
    if (sections.length === 0) return null;
    const part = Math.min(Math.max(v.currentSectionIndex, 0), sections.length - 1);
    const lines = sections[part].subtitles.length;
    const isRead = textOnly || way === 'read';
    const isWatch = way === 'watch' || defChoice?.kind === 'watch';
    const readLine = isRead && customSec && customSec > 0 ? Math.max(1, lineAt(subs, customSec) + 1) : 0;
    const customPct = textOnly
      ? (subs.length && readLine ? Math.min(100, (readLine / subs.length) * 100) : 0)
      : (end && customSec !== undefined ? Math.min(100, (customSec / end) * 100) : 0);
    return {
      part,
      parts: sections.length,
      line: Math.min(Math.max(v.currentSubtitleIndex, 0), lines),
      lines,
      ...(isWatch ? { watch: true } : {}),
      ...(customSec !== undefined ? { customSec, customPct, watch: way === 'watch', read: isRead, ...(readLine ? { readLine } : {}) } : {}),
    };
  } catch {
    return null;
  }
}

// "Part 2 of 5" and how far into that part, or lines when there is only one part. The cards'
// text and bar and the "Today" bar's continue cell (docs/stats.md) all come from here.
export const cardWhere = (v: VideoRecord, pos: ShelfPos | undefined, t: (key: DictKey, vars?: Record<string, string | number>) => string) => {
  if (isTextOnly(v)) {
    if (!pos?.readLine) return { text: '', pct: 0 };
    return { text: t('home.readLineAt', { n: pos.readLine }), pct: pos.customPct ?? 0 };
  }
  if (!pos) return { text: `${v.completionRate}%`, pct: v.completionRate };
  if (pos.listen) return { text: t('home.listenAt', { current: pos.part + 1, total: pos.parts }), pct: (pos.part / pos.parts) * 100 };
  if (pos.segment) return pos.segStarted ? { text: t('watch.segHomeAt', { current: pos.part + 1, total: pos.parts }), pct: (pos.part / pos.parts) * 100 } : { text: '', pct: 0 };
  if (pos.read && !pos.customSec) return { text: '', pct: 0 }; // nothing read yet: the card just says "continue reading"
  if (pos.watch && pos.customSec === undefined) return { text: '', pct: 0 }; // new watch-default video: never show "1 / N 段"
  if (pos.customSec !== undefined) return { text: t(pos.read ? 'home.readAt' : pos.watch ? 'home.watchAt' : 'home.customAt', { time: formatTimeCode(pos.customSec ?? 0) }), pct: pos.customPct ?? 0 };
  const pct = pos.lines ? (pos.line / pos.lines) * 100 : 0;
  if (pos.parts > 1) return { text: t('home.partOf', { current: pos.part + 1, total: pos.parts }), pct };
  return { text: t('home.linesCount', { current: pos.line, total: pos.lines }), pct };
};

// The big card says "finished" instead of "continue": its bar is full, at the last part (or by seconds).
export const cardFinished = (pct: number, pos: ShelfPos | undefined) => pct >= 100 && (!!pos?.customSec || (pos?.part ?? 0) + 1 >= (pos?.parts ?? 1));
