// 本次会话里「真看过 / 听过哪几段」（docs/sentence-mining.md「曝光」）：防剧透只认这里记下的区间。
// 纯函数（区间合并、覆盖判断、采样一步）+ 会话内存表（关 App 即无，不落盘、不进备份）。
// 主播放器的程序性跳转在写 currentTime 之前调 exposureBreak(媒体元素)，把跳之前那段先记上再断开。

export type Span = [number, number];
export type ExposureKind = 'av' | 'text'; // av: the main player played it; text: read / clicked in the reader

const TOUCH = 0.001; // spans this close count as touching (merged); a real hole stays a hole
export const COVER_SLACK = 0.15; // sampling granularity at each end of a line
export const MAX_GAP_SEC = 2.5; // samples further apart (wall clock) than this: sampling was interrupted
const RATE_SLACK = 1.25; // media time may run this much faster than wall clock × rate
const JITTER = 0.3; // plus this much (timeupdate jitter)

// Overlapping or touching spans merged, sorted; never fills a gap between them.
export function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = spans.filter(s => Number.isFinite(s[0]) && Number.isFinite(s[1]) && s[1] > s[0]).map(s => [s[0], s[1]] as Span)
    .sort((a, b) => a[0] - b[0]);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1] + TOUCH) last[1] = Math.max(last[1], s[1]);
    else out.push(s);
  }
  return out;
}

// The whole of [start, end] lies inside one exposed span. The slack only absorbs sampling jitter at
// each end: never more than a quarter of the line (a short line can't be swallowed whole), and the
// span always really overlaps the line (a stretch that stops right before a short line doesn't count).
export function covers(spans: readonly Span[], start: number, end: number, slack = COVER_SLACK): boolean {
  if (!(end >= start)) return false;
  const e = Math.min(slack, (end - start) / 4);
  return spans.some(s => s[0] <= start + e && s[1] >= end - e);
}

export type Sample = { t: number; wall: number; rate: number; paused: boolean; seeking: boolean };
export type Anchor = { t: number; wall: number; rate: number } | null;

// One sample of the main player: the stretch since the anchor counts only when time moved forward
// about as fast as the wall clock × the rate (a jump, a stall in sampling or a rate change does not).
// The new anchor is this sample while it plays; none while paused / seeking.
export function stepExposure(anchor: Anchor, s: Sample): { anchor: Anchor; span: Span | null } {
  if (s.seeking) return { anchor: null, span: null };
  let span: Span | null = null;
  if (anchor && anchor.rate === s.rate) {
    const dt = s.t - anchor.t;
    const wallSec = (s.wall - anchor.wall) / 1000;
    const dw = wallSec * s.rate;
    if (dt > 0 && wallSec > 0 && wallSec <= MAX_GAP_SEC && dt <= dw * RATE_SLACK + JITTER) span = [anchor.t, s.t];
  }
  return { anchor: s.paused ? null : { t: s.t, wall: s.wall, rate: s.rate }, span };
}

// --- Session store: material id + subtitle signature → spans (both kinds kept apart) ---

const store = new Map<string, { av: Span[]; text: Span[] }>();
// Bumped by clearing everything (the switch turned off): a tracker born before it may no longer write,
// not even the last stretch its cleanup settles a moment later (hooks/useExposure.ts).
let epoch = 0;
export const exposureEpoch = () => epoch;

const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
};

// Key = material id + every line's start, end and text: new subtitles (or re-timed) start over.
export function exposureKey(id: string, lines: readonly { startTime: number; endTime: number; text: string }[]): string {
  const sig = lines.map(l => `${l.startTime.toFixed(2)}|${l.endTime.toFixed(2)}|${l.text}`).join('\n');
  return `${id}#${fnv(sig)}-${sig.length.toString(36)}`;
}

// 「我的表达」开着时的长期记录（utils/speakDrill/exprSeenRec.ts）在这里旁听：会话记下的每一段同时交给它。
let tap: ((key: string, span: Span, kind: ExposureKind) => void) | null = null;
export const setExposureTap = (fn: typeof tap) => { tap = fn; };

export function recordExposure(key: string, span: Span, kind: ExposureKind = 'av'): void {
  if (!(span[1] > span[0])) return;
  const cur = store.get(key) ?? { av: [], text: [] };
  cur[kind] = mergeSpans([...cur[kind], span]);
  store.set(key, cur);
  tap?.(key, span, kind);
}

// av only (what was played), or av + text (the reader: read lines count too, as text only).
export function exposedSpans(key: string, withText = false): Span[] {
  const cur = store.get(key);
  if (!cur) return [];
  return withText ? mergeSpans([...cur.av, ...cur.text]) : cur.av.slice();
}

export function clearExposure(key?: string): void {
  if (key === undefined) { store.clear(); epoch++; } else store.delete(key);
}

// --- Programmatic jumps: the tracker attached to a media element (hooks/useExposure.ts) ---

const breakers = new WeakMap<object, () => void>();
export function registerExposureBreak(media: object, fn: () => void): () => void {
  breakers.set(media, fn);
  return () => { if (breakers.get(media) === fn) breakers.delete(media); };
}
// Call right BEFORE writing currentTime on a tracked player: what played up to here is kept,
// and the jump itself is never counted.
export function exposureBreak(media: object | null | undefined): void {
  if (media) breakers.get(media)?.();
}
