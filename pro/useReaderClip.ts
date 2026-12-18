// 阅读器视频小窗控制：单句/续播/整段播放、自动播词与跟随滚动协调。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Subtitle, VideoSection } from '../types';
import { useClip } from '../hooks/useClip';
import type { Source } from '../utils/clips';
import { lineAt } from '../utils/srtParser';
import { setReadPos } from '../utils/readLooked';
import { formatTimeCode, getAudioPaddingConfig, getWatchPrefs, saveWatchPrefs } from '../utils/storage';
import { useT } from '../utils/i18n';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import { lineSourceOf, useKeptPaths } from '../hooks/useKeptReplay';

// What the small player is doing: one line (heard, or seen), on from a line, or a section.
export type ReaderClip = {
  kind: 'line' | 'from' | 'section';
  view: boolean;
  from: number;
  to: number;
  line?: Subtitle;
  section?: number;
  done?: boolean;
};

export interface UseReaderClipOptions {
  recordId: string;
  videoPath?: string;
  kept?: KeepAudioRow; // original gone: single lines it covers play from the kept sound (docs/keep-audio.md §5); nothing else plays
  lines: Subtitle[];
  sections: VideoSection[];
  resumeAt: Subtitle | null;
  startSec?: number;
  jaVersion: number;
  kana: boolean;
}

export function useReaderClip({
  recordId,
  videoPath,
  kept,
  lines,
  sections,
  resumeAt,
  startSec,
  jaVersion,
  kana,
}: UseReaderClipOptions) {
  const t = useT();
  const [autoClip, setAutoClip] = useState(() => getWatchPrefs().autoClip);
  const scroller = useRef<HTMLDivElement>(null);
  const noteRef = useRef<HTMLDivElement>(null);

  // --- The small player ---
  const { play, stop, hold, video, ref: vref } = useClip();
  const restart = useRef(false); // held before it ever started: the next play starts the clip over
  const [clip, setClip] = useState<ReaderClip | null>(null);
  const [paused, setPaused] = useState(false);
  const [now, setNow] = useState(0);
  const playRef = useRef(play);
  playRef.current = play;
  const keptPaths = useKeptPaths(kept);
  const sourceRef = useRef((_c: ReaderClip): Source | null => null);
  sourceRef.current = (c: ReaderClip) => (videoPath ? { path: videoPath, offset: 0 }
    : kept && c.kind === 'line' && c.line ? lineSourceOf(undefined, kept, keptPaths)(c.line.startTime, c.line.endTime, c.line.text) : null);

  const run = useCallback((c: ReaderClip) => {
    const src = sourceRef.current(c);
    if (!src) return;
    setClip(c);
    setPaused(false);
    restart.current = false;
    playRef.current(src, c.from, c.to, () => setClip(k => (k === c ? { ...c, done: true } : k)));
  }, []);
  const lineClip = useCallback((line: Subtitle, view: boolean) => {
    const { startPadding, endPadding } = getAudioPaddingConfig();
    run({ kind: 'line', view, line, from: Math.max(0, line.startTime - startPadding / 1000), to: line.endTime + endPadding / 1000 });
  }, [run]);
  const onListen = useCallback((line: Subtitle) => lineClip(line, false), [lineClip]);
  const onView = useCallback((line: Subtitle) => lineClip(line, true), [lineClip]);
  const playOn = useCallback((line: Subtitle) => run({ kind: 'from', view: true, line, from: line.startTime, to: Number.MAX_VALUE }), [run]);
  const playSection = (i: number) => {
    const subs = sections[i]?.subtitles;
    if (subs?.length) run({ kind: 'section', view: true, section: i, from: subs[0].startTime, to: subs[subs.length - 1].endTime + 0.5 });
  };
  const closePlayer = () => { stop(); setClip(null); };
  const togglePause = () => {
    const v = vref.current;
    if (!clip) return;
    if (!v || clip.done || restart.current) { run({ ...clip, done: false }); return; }
    if (v.paused) { v.play().catch(() => {}); setPaused(false); } else { v.pause(); setPaused(true); }
  };

  // 「轮到你说」takes over: paused (and shown paused), a start still waiting for the load dropped; the
  // reading place is left exactly as it is.
  const holdForTurn = () => {
    if (hold()) restart.current = true;
    setPaused(true);
  };

  // Which line the player is on, for the highlight (and to keep it in view while playing on).
  useEffect(() => {
    if (!clip) return;
    let raf = 0;
    const tick = () => {
      const v = vref.current;
      if (v) setNow(n => (Math.abs(n - v.currentTime) > 0.05 ? v.currentTime : n));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [clip, vref]);

  const done = !!clip?.done;
  const playingId = !clip || done ? null : clip.kind === 'line' ? clip.line!.id : lines[lineAt(lines, now)]?.id ?? null;

  // --- Where reading stopped & follow-scroll coordination ---
  // The top line on screen is kept when scrolling settles and on leaving. Scrolling back to it
  // on entry is ours, not the reader's: nothing is kept until the reader touches the page
  // (wheel, click, key); until then it stays anchored, also when furigana arriving late makes
  // the lines above it taller.
  const ours = useRef(0); // when the page last scrolled itself: that is not where the reader is
  const settle = useRef(0); // a scroll of the reader's waiting to be kept
  const moved = useRef(false); // reader scrolled, jumped, or followed playback past the line the page opened on (the anchor)
  const restored = useRef(!resumeAt); // nothing to go back to: every scroll counts from the start
  const savedPlace = useRef(startSec === undefined); // when entered via way switch, ensure entry place persists if leaving without scrolling

  useEffect(() => {
    if (!clip || clip.kind === 'line' || playingId === null) return;
    ours.current = Date.now();
    moved.current = true;
    window.clearTimeout(settle.current); // a scroll of the reader's just before this one: the page is not there any more
    settle.current = 0;
    scroller.current?.querySelector(`[data-line="${playingId}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [playingId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (restored.current) return;
    const el = resumeAt && scroller.current?.querySelector(`[data-line="${resumeAt.id}"]`);
    if (el && scroller.current) {
      el.scrollIntoView({ block: 'start' });
      scroller.current.scrollTop -= noteRef.current?.offsetHeight ?? 0; // clear of the note pinned on top
    }
  }, [jaVersion, kana]); // eslint-disable-line react-hooks/exhaustive-deps

  const touched = () => { restored.current = true; };
  const topLine = (): Subtitle | null => {
    const box = scroller.current;
    if (!box) return null;
    const top = box.getBoundingClientRect().top + (noteRef.current?.offsetHeight ?? 0) + 8;
    const els = [...box.querySelectorAll<HTMLElement>('[data-line]')];
    const i = els.findIndex(e => e.getBoundingClientRect().bottom > top);
    if (i < 0) return null;
    // Lines run on in paragraphs: one that started above and only shows its tail on the top row, where the
    // next one starts, is read — the next one is the place (and what scrolling back to it puts on top).
    let el = els[i];
    const rows = el.getClientRects(), next = els[i + 1]?.getClientRects()[0];
    if (rows.length && next && rows[0].top < top - 8 && Math.abs(next.top - rows[rows.length - 1].top) < 4) el = els[i + 1];
    return lines.find(l => String(l.id) === el.dataset.line) ?? null;
  };
  // The first line is the top: kept as 0, so no "picking up" note for it next time.
  const keepPlace = () => {
    if (!restored.current) return;
    const l = topLine();
    if (l) { moved.current = true; savedPlace.current = true; setReadPos(recordId, l === lines[0] ? 0 : l.startTime); }
  };
  // Only the reader's own scrolling counts; the player following its line does not. A long
  // smooth scroll of ours can outlast any fixed window, so ours lasts while the page keeps moving.
  const onScroll = () => {
    if (Date.now() - ours.current < 300) { ours.current = Date.now(); return; }
    if (!restored.current) return;
    moved.current = true; // the reader's own scroll: the page is no longer on the line it opened on
    window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => { settle.current = 0; keepPlace(); }, 500);
  };
  useEffect(() => () => window.clearTimeout(settle.current), []);

  // Moves the page itself and keeps the new place at once: a jump to the top may not scroll
  // at all (already there), so it can't wait for a scroll to be noticed.
  const jumpTo = (place: number) => {
    window.clearTimeout(settle.current);
    settle.current = 0;
    ours.current = Date.now();
    moved.current = true;
    savedPlace.current = true;
    setReadPos(recordId, place);
    scroller.current?.scrollTo({ top: 0 });
  };
  const scrollToLine = (lineId: number) => {
    ours.current = Date.now();
    moved.current = true;
    // Two frames: a section just turned to is on the page by then.
    requestAnimationFrame(() => requestAnimationFrame(() => scroller.current?.querySelector(`[data-line="${lineId}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })));
  };
  const scrollToSection = (i: number) => {
    moved.current = true;
    scroller.current?.querySelector(`[data-section="${i}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  const flushPlace = () => {
    if (settle.current) { window.clearTimeout(settle.current); settle.current = 0; keepPlace(); }
    else if (startSec !== undefined && (!restored.current || !savedPlace.current)) {
      savedPlace.current = true;
      setReadPos(recordId, resumeAt && resumeAt !== lines[0] ? resumeAt.startTime : 0);
    }
  };
  // Until the reader moves the page, the place is the line it opened on (resumed or switched to): several
  // short lines can share its row, so the top line on screen may be an earlier one. A press is not a move.
  const leaveForWay = () => {
    const anchored = (startSec !== undefined || !!resumeAt) && !moved.current && !settle.current;
    flushPlace();
    closePlayer();
    return clip && !clip.done ? (clip.kind === 'line' ? clip.line!.startTime : now)
      : anchored ? (resumeAt?.startTime ?? startSec) : (topLine()?.startTime ?? resumeAt?.startTime ?? 0);
  };

  const setAutoClipPref = (on: boolean) => { setAutoClip(on); saveWatchPrefs({ autoClip: on }); };
  const status = !clip ? '' : done ? t('reader.clipDone')
    : clip.kind === 'line' ? t('reader.clipLine', { time: formatTimeCode(clip.line!.startTime) })
    : clip.kind === 'from' ? t('reader.clipFrom', { time: formatTimeCode(now) })
    : t('reader.clipSection', { n: clip.section! + 1, time: formatTimeCode(now), end: formatTimeCode(clip.to) });

  return {
    scroller, noteRef, video, clip, paused, done, playingId, status,
    autoClip, setAutoClipPref,
    lineClip, onListen, onView, playOn, playSection, closePlayer, togglePause, holdForTurn,
    touched, onScroll, jumpTo, scrollToLine, scrollToSection, flushPlace, leaveForWay,
    vref, // the small player (「轮到你说」counts what it actually played as seen)
  };
}
