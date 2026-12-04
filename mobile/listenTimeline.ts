// Pure timeline & section-picker helpers for mobile intensive listening
// (docs/android.md「碎片复习与长音频定位」): sentence-start snapping, section tick
// positions, section completion state, first-line preview, and time formatting.
import type { Subtitle, VideoSection } from '../types';
import { sectionStart } from '../utils/sections';
import { lineAt } from '../utils/srtParser';

export type SectionTick = {
  index: number;
  startSec: number;
  ratio: number;
};

export type SnapResult = {
  index: number;
  time: number;
};

export type SectionHeardInput = {
  doneSections?: ReadonlySet<number>;
  episodeDone?: boolean;
};

/** Effective episode duration in seconds, falling back to the last subtitle end before metadata loads. */
export function episodeDuration(duration: number, lines: Subtitle[]): number {
  const safeDur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  let lastEnd = 0;
  for (const l of lines) {
    if (Number.isFinite(l.endTime) && l.endTime > lastEnd) lastEnd = l.endTime;
  }
  return Math.max(safeDur, lastEnd);
}

/**
 * Snap an arbitrary timeline position (seconds) to the nearest sentence's `startTime`.
 * Assumes `lines` is sorted by `startTime` ascending. Ties prefer the earlier line.
 */
export function snapTimeToLineStart(lines: Subtitle[], targetSec: number): SnapResult {
  const t = Number.isFinite(targetSec) ? Math.max(0, targetSec) : 0;
  if (lines.length === 0) return { index: -1, time: t };

  const i = lineAt(lines, t);
  if (i < 0) return { index: 0, time: lines[0].startTime };
  if (i >= lines.length - 1) {
    const last = lines.length - 1;
    return { index: last, time: lines[last].startTime };
  }

  const dPrev = Math.abs(t - lines[i].startTime);
  const dNext = Math.abs(lines[i + 1].startTime - t);
  if (dNext < dPrev) return { index: i + 1, time: lines[i + 1].startTime };
  return { index: i, time: lines[i].startTime };
}

/** Internal section divider tick positions along `[0, totalSec]` for sections 1..N-1. */
export function sectionTicks(sections: VideoSection[], totalSec: number): SectionTick[] {
  if (sections.length <= 1 || !Number.isFinite(totalSec) || totalSec <= 0) return [];
  const ticks: SectionTick[] = [];
  for (let i = 1; i < sections.length; i++) {
    const startSec = sectionStart(sections[i]);
    if (!Number.isFinite(startSec) || startSec <= 0 || startSec >= totalSec) continue;
    const ratio = startSec / totalSec;
    if (ratio > 0 && ratio < 1) {
      ticks.push({ index: i, startSec, ratio });
    }
  }
  return ticks;
}

/** Whether section `index` has been listened through. */
export function isSectionHeard(
  sections: VideoSection[],
  index: number,
  state: SectionHeardInput,
): boolean {
  if (index < 0 || index >= sections.length) return false;
  if (state.episodeDone) return true;
  if (state.doneSections?.has(index)) return true;
  // Only a natural play-through (doneSections) or the whole episode counts; how far the playhead has
  // been is no proof, since a jump to section 3 then playing would tick 1 and 2 unheard.
  return false;
}

/** Short preview of a section's opening sentence (handles both spaced languages and CJK). */
export function sectionPreview(section: VideoSection, maxWords = 8, maxChars = 42): string {
  const first = section.subtitles.find(l => l.text.trim().length > 0);
  if (!first) return '';
  const clean = first.text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';

  if (/\s/.test(clean)) {
    const words = clean.split(' ');
    let out = words.slice(0, maxWords).join(' ');
    let clipped = words.length > maxWords;
    if (out.length > maxChars) {
      out = out.slice(0, maxChars).replace(/\s+\S*$/, '').trim() || out.slice(0, maxChars).trim();
      clipped = true;
    }
    return clipped ? `${out}…` : out;
  }

  const chars = Array.from(clean);
  const cjkMax = Math.min(maxChars, 22);
  if (chars.length <= cjkMax) return clean;
  return `${chars.slice(0, cjkMax).join('')}…`;
}

/** Format seconds for the whole-episode timeline (`MM:SS` under 1 hour, `H:MM:SS` at/above 1 hour). */
export function formatTimelineTime(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
