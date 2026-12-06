import { Subtitle } from '../types';

// "00:01:02,500", "00:01:02.5" or "01:02,500" to seconds; NaN when it is none of these.
const timeToSeconds = (timeString: string): number => {
  const m = timeString.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?/);
  if (!m) return NaN;
  const [, h = '0', min, sec, ms = '0'] = m;
  return Number(h) * 3600 + Number(min) * 60 + Number(sec) + Number(ms.padEnd(3, '0')) / 1000;
};

// Known SRT / WebVTT inline formatting tags and VTT cue timestamps (`<00:00:01.000>`).
// Preserves non-tag angle brackets in plain text (math inequalities like `x < 10 and y > 20`,
// generics like `List<String>`, etc.).
const KNOWN_INLINE_TAG = '(?:i|b|u|s|em|strong|sub|sup|small|big|font|span|ruby|rt|rp|c)';
const HTML_ATTR = '\\s+[a-zA-Z_:][-a-zA-Z0-9_:.]*\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'=<>`]+)';
const SUBTITLE_TAG_RE = new RegExp(
  [
    `</(?:${KNOWN_INLINE_TAG}|v|lang)\\s*>`,
    `<br\\s*/?>`,
    `<${KNOWN_INLINE_TAG}(?:\\.[a-zA-Z0-9_-]+)*(?:${HTML_ATTR})*\\s*/?>`,
    `<(?:v|lang)(?:\\.[a-zA-Z0-9_-]+)*(?:\\s+[^<>]+|\\s*)>`,
    `<(?:\\d+:)?\\d{1,2}:\\d{2}(?:[.,]\\d{1,3})?>`,
  ].join('|'),
  'gi',
);

// An opening tag that could also be code (`List<S>`, `x<v && y>z`) only counts as markup when a
// closing tag of the same name actually pairs with it (`A<B>bold</B>`; not `Box<B> … <b>x</b>`,
// where `</b>` closes the later `<b>`). A closing tag can't be code, so it always goes.
const isAmbiguousOpen = (tag: string, prev: string): boolean => {
  const afterIdent = prev !== '' && /[a-zA-Z0-9_]/.test(prev);
  if (afterIdent && /^<[IBUSCV]>$/.test(tag)) return true;
  return /^<v(?=[\s.>])/i.test(tag) && (afterIdent || /&&|\|\||==|!=/.test(tag));
};

const stripSubtitleTags = (raw: string): string => {
  const tags = [...raw.matchAll(SUBTITLE_TAG_RE)];
  const paired = new Set<number>();
  const open = new Map<string, number[]>();
  tags.forEach((m, i) => {
    const name = /^<(\/?)([a-z]+)/i.exec(m[0]);
    if (!name) return; // timestamps, <br>
    const key = name[2].toLowerCase();
    if (!name[1]) {
      if (!open.has(key)) open.set(key, []);
      open.get(key)!.push(i);
    } else {
      const j = open.get(key)?.pop();
      if (j !== undefined) paired.add(j);
    }
  });
  let out = '';
  let cursor = 0;
  tags.forEach((m, i) => {
    const at = m.index ?? 0;
    out += raw.slice(cursor, at);
    cursor = at + m[0].length;
    if (!paired.has(i) && isAmbiguousOpen(m[0], at > 0 ? raw[at - 1] : '')) out += m[0];
  });
  return out + raw.slice(cursor);
};

export const parseSRT = (data: string): Subtitle[] => {
  // Normalize line endings; a "blank" line holding spaces still ends a block
  const normalizedData = data.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalizedData.split(/\n[ \t\u00a0]*\n/);

  const subtitles: Subtitle[] = [];

  blocks.forEach((block) => {
    const lines = block.trim().split('\n');
    if (lines.length >= 2) {
      // Handle index (sometimes missing or weirdly formatted, so we rely on regex finding the timestamp)
      const timeLineIndex = lines.findIndex(line => line.includes('-->'));

      if (timeLineIndex >= 0) {
        const [startStr, endStr] = lines[timeLineIndex].split('-->');
        const startTime = timeToSeconds(startStr);
        const endTime = timeToSeconds(endStr);

        // Join the rest of the lines as text
        const textLines = lines.slice(timeLineIndex + 1);
        const text = stripSubtitleTags(textLines.join(' ')).trim();

        // A line that ends before it starts is broken: nothing to play.
        if (text && !isNaN(startTime) && !isNaN(endTime) && endTime >= startTime) {
          subtitles.push({ id: 0, startTime, endTime, text });
        }
      }
    }
  });

  // Everything downstream (lineAt, sections, practice order) assumes start order.
  subtitles.sort((a, b) => a.startTime - b.startTime);
  subtitles.forEach((s, i) => { s.id = i + 1; });
  return subtitles;
};

// A seek to a line's start can land a hair before it: still that line.
const EPS = 0.001;

// The last line that has started by `t` (-1 before the first). Lines are sorted by start.
export const lineAt = (lines: Subtitle[], t: number): number => {
  let lo = 0, hi = lines.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].startTime <= t + EPS) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at;
};

// Did playback from `before` to `now` run past `end`? Same slack as lineAt: with the next line
// starting right at a line's end, lineAt already moves on EPS early, and a frame landing in that
// sliver would otherwise skip the stop (the line loop / pause at line end "not braking"). Every
// stop on one page uses this, so none of them is beaten to it by another one EPS earlier.
export const passed = (end: number, before: number, now: number) => before < end - EPS && now >= end - EPS;
export const lineEnded = (line: Subtitle, before: number, now: number) => passed(line.endTime, before, now);

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export const formatSrtTime = (seconds: number): string => {
  const totalMs = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
};

export const serializeSRT = (lines: Subtitle[]): string =>
  lines
    .map((l, i) => {
      const clean = l.text.replace(/\r?\n/g, ' ').trim();
      return `${i + 1}\n${formatSrtTime(l.startTime)} --> ${formatSrtTime(l.endTime)}\n${clean}`;
    })
    .join('\n\n');

export type LineEditError =
  | 'outOfRange'
  | 'emptyText'
  | 'invalidTime'
  | 'endBeforeStart'
  | 'overlapPrev'
  | 'overlapNext';

export type LineEditCheck =
  | { ok: true; text: string; startTime: number; endTime: number }
  | { ok: false; error: LineEditError };

const roundMs = (sec: number): number => Math.round(sec * 1000) / 1000;

/**
 * Validates editing a single subtitle line's text and timestamps.
 * Enforces non-empty text, `nextStart < nextEnd`, and non-overlapping boundaries
 * (`prev.endTime <= nextStart < nextEnd <= next.startTime`) whenever timestamps are modified.
 * Text-only edits (unchanged timestamps) remain allowed even on pre-existing overlapping SRTs.
 */
export function validateLineEdit(
  lines: Subtitle[],
  idx: number,
  nextText: string,
  nextStart: number,
  nextEnd: number,
): LineEditCheck {
  if (!Number.isInteger(idx) || idx < 0 || idx >= lines.length) return { ok: false, error: 'outOfRange' };
  const text = nextText.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, error: 'emptyText' };
  if (!Number.isFinite(nextStart) || !Number.isFinite(nextEnd) || nextStart < 0 || nextEnd < 0) {
    return { ok: false, error: 'invalidTime' };
  }
  const startTime = roundMs(nextStart);
  const endTime = roundMs(nextEnd);
  if (!(startTime < endTime)) return { ok: false, error: 'endBeforeStart' };

  const cur = lines[idx];
  const timeChanged =
    Math.abs(startTime - roundMs(cur.startTime)) >= 0.0005 ||
    Math.abs(endTime - roundMs(cur.endTime)) >= 0.0005;
  if (timeChanged) {
    const prev = idx > 0 ? lines[idx - 1] : null;
    const next = idx + 1 < lines.length ? lines[idx + 1] : null;
    if (prev && startTime < roundMs(prev.endTime)) return { ok: false, error: 'overlapPrev' };
    if (next && endTime > roundMs(next.startTime)) return { ok: false, error: 'overlapNext' };
  }
  return { ok: true, text, startTime, endTime };
}
