// 复习卡片片段余量、文件名生成与时间覆盖范围判定（纯逻辑，零 Tauri 依赖，供 clips.ts 与 reviewRemap.ts 共用）。
import type { Clip, ReviewCard } from './reviewSchedule';

// Room around the line, so the lead-in / tail padding (up to 1s) still fits.
export const CLIP_MARGIN = 1.5;

export const clipKey = (c: Pick<ReviewCard, 'videoId' | 'start'>) => `${c.videoId}_${c.start.toFixed(2)}`;
export const clipSpan = (c: Pick<ReviewCard, 'start' | 'end'>): [number, number] => [
  Math.max(0, c.start - CLIP_MARGIN),
  c.end + CLIP_MARGIN,
];

// Include [from, to] in the cut filename so re-cutting after an end-only edit (same videoId + start)
// never collides with an old clip file still waiting in clips/ for the 1-hour sweep window.
export const clipCutName = (key: string, from: number, to: number) =>
  `${key}_${from.toFixed(2)}-${to.toFixed(2)}`;

const SPAN_RE = /_(\d+\.\d{2})-(\d+\.\d{2})\.[^.]+$/;

export const parseClipSpanFromFile = (file: string): { from: number; to: number } | null => {
  const m = SPAN_RE.exec(file);
  if (!m) return null;
  const from = Number(m[1]);
  const to = Number(m[2]);
  return Number.isFinite(from) && Number.isFinite(to) && to > from ? { from, to } : null;
};

/**
 * Whether an existing clip still covers the card's remapped [toStart, toEnd] interval.
 * Old clip files (name without the span) only tell where they start (`clip.from`): their end is
 * unknown once an earlier edit kept the clip and moved the card, so the card's end may only shrink
 * (and, with no `from`, its start may only move later); anything else is re-cut.
 */
export function clipCoversSpan(
  clip: Clip | unknown,
  oldSpan: { start: number; end: number },
  toStart: number,
  toEnd: number,
): boolean {
  const EPS = 1e-6;
  if (Math.abs(toStart - oldSpan.start) < EPS && Math.abs(toEnd - oldSpan.end) < EPS) return true;
  const c = typeof clip === 'object' && clip !== null ? (clip as Partial<Clip>) : null;
  const knownFrom = typeof c?.from === 'number' && Number.isFinite(c.from) ? c.from : null;
  const parsed = typeof c?.file === 'string' ? parseClipSpanFromFile(c.file) : null;
  if (parsed && knownFrom !== null && Math.abs(parsed.from - knownFrom) < 0.02) {
    return toStart >= knownFrom - EPS && toEnd <= parsed.to + EPS;
  }
  return toStart >= (knownFrom ?? oldSpan.start) - EPS && toEnd <= oldSpan.end + EPS;
}
