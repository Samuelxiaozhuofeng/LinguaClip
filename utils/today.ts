import { useEffect, useRef } from 'react';
import { DAYS_DEV_KEY, getSyncDeviceId } from './syncConfig';
import { notifySyncDirty } from './syncMeta';
import { DAYS_DEV_KEEP, type DayBucket, type DaysDev } from './syncTypes';
import {
  normalizeLedgerLang, recordLedgerMetric, recordLedgerTick, type LedgerMetricKind, type SkillKey,
} from './growthLedger';

export { recordLedgerMetric, type LedgerMetricKind, type SkillKey };

// Practice time and lines per day, for the home screen's week (docs/stats.md, docs/sync.md).
// Per-device G-Counter buckets live in `linguaclip_days_dev` (35 days); their per-day sums
// are projected back into `linguaclip_days` (30 days) and `linguaclip_today` (legacy shape).

const KEY = 'linguaclip_today';
const DAYS = 'linguaclip_days';
const KEEP = 30;
const TICK = 5;         // seconds per clock tick
const IDLE = 60_000;    // no key / click for this long = not practising
const PLAY_IDLE = 15 * 60_000; // media playing still counts, but only this long after the last key / click

export interface Today { date: string; sec: number; lines: number }
type Days = Record<string, DayBucket>;

const dayOf = (now: number) => new Date(now).toLocaleDateString('sv'); // local YYYY-MM-DD

const readDays = (): Days => {
  try {
    const d = JSON.parse(localStorage.getItem(DAYS) || '{}');
    if (d && typeof d === 'object' && !Array.isArray(d)) return d;
  } catch { /* unreadable → start the history fresh */ }
  return {};
};

const normalizeBucket = (v: unknown): DayBucket | null => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return { sec: Math.max(0, +Number(o.sec) || 0), lines: Math.max(0, +Number(o.lines) || 0) };
};

const sumBuckets = (devMap: Record<string, DayBucket> | undefined): DayBucket => {
  let sec = 0, lines = 0;
  if (!devMap) return { sec, lines };
  for (const b of Object.values(devMap)) {
    sec += Math.max(0, +b.sec || 0);
    lines += Math.max(0, +b.lines || 0);
  }
  return { sec, lines };
};

/** Read per-device practice buckets, migrating legacy `linguaclip_days` / `linguaclip_today` once if absent. */
export const readDaysDev = (now = Date.now()): DaysDev => {
  try {
    const raw = localStorage.getItem(DAYS_DEV_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: DaysDev = {};
        for (const [date, devMap] of Object.entries(parsed as Record<string, unknown>)) {
          if (!devMap || typeof devMap !== 'object' || Array.isArray(devMap)) continue;
          const clean: Record<string, DayBucket> = {};
          for (const [devId, b] of Object.entries(devMap as Record<string, unknown>)) {
            const nb = normalizeBucket(b);
            if (nb) clean[devId] = nb;
          }
          if (Object.keys(clean).length > 0) out[date] = clean;
        }
        return out;
      }
    }
  } catch { /* unreadable → fall back to migrating linguaclip_days */ }

  const devId = getSyncDeviceId();
  const legacy = readDays();
  const migrated: DaysDev = {};
  for (const [date, val] of Object.entries(legacy)) {
    const nb = normalizeBucket(val);
    if (nb) migrated[date] = { [devId]: nb };
  }
  try {
    const today = dayOf(now);
    if (!migrated[today]) {
      const t = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (t?.date === today) {
        migrated[today] = { [devId]: { sec: Math.max(0, +t.sec || 0), lines: Math.max(0, +t.lines || 0) } };
      }
    }
  } catch { /* ignore unreadable legacy today */ }

  const kept = Object.keys(migrated).sort().slice(-DAYS_DEV_KEEP);
  return Object.fromEntries(kept.map(k => [k, migrated[k]]));
};

/** Persist merged `daysDev` (G-Counter max against live local, latest 35 days) and refresh `linguaclip_days` + `linguaclip_today`. */
export const applyDaysDev = (daysDev: DaysDev, now = Date.now()): void => {
  try {
    const clean: DaysDev = {};
    const mergeInto = (src: DaysDev) => {
      for (const [date, devMap] of Object.entries(src)) {
        if (!devMap || typeof devMap !== 'object' || Array.isArray(devMap)) continue;
        const buckets = clean[date] ?? (clean[date] = {});
        for (const [devId, b] of Object.entries(devMap)) {
          const nb = normalizeBucket(b);
          if (!nb) continue;
          const prev = buckets[devId];
          buckets[devId] = prev
            ? { sec: Math.max(prev.sec, nb.sec), lines: Math.max(prev.lines, nb.lines) }
            : nb;
        }
        if (Object.keys(buckets).length === 0) delete clean[date];
      }
    };
    mergeInto(readDaysDev(now));
    mergeInto(daysDev);
    const keptDevDates = Object.keys(clean).sort().slice(-DAYS_DEV_KEEP);
    const trimmedDev: DaysDev = Object.fromEntries(keptDevDates.map(k => [k, clean[k]]));
    localStorage.setItem(DAYS_DEV_KEY, JSON.stringify(trimmedDev));

    // Keep the latest 30 by date, not "30 days before today": a clock set back won't wipe the history.
    const keptDayDates = keptDevDates.slice(-KEEP);
    const projected: Days = Object.fromEntries(keptDayDates.map(k => [k, sumBuckets(trimmedDev[k])]));
    localStorage.setItem(DAYS, JSON.stringify(projected));

    const today = dayOf(now);
    const todaySum = clean[today] ? sumBuckets(clean[today]) : null;
    if (todaySum) {
      localStorage.setItem(KEY, JSON.stringify({ date: today, sec: todaySum.sec, lines: todaySum.lines }));
    }
  } catch { /* storage off: the stat just doesn't count */ }
};

export const getToday = (now = Date.now()): Today => {
  const date = dayOf(now);
  const d = readDays()[date];
  if (d) return { date, sec: +d.sec || 0, lines: +d.lines || 0 };
  try {
    // Upgrade day: today so far is only in the old key.
    const t = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (t?.date === date) return { date, sec: +t.sec || 0, lines: +t.lines || 0 };
  } catch { /* unreadable → start the day fresh */ }
  return { date, sec: 0, lines: 0 };
};

// The last n days, oldest first, today last; days with nothing are zeros.
export const getDays = (n = 7, now = Date.now()): Today[] => {
  const days = readDays();
  const out: Today[] = [];
  for (let i = n - 1; i > 0; i--) {
    const at = new Date(now);
    at.setDate(at.getDate() - i);
    const date = dayOf(at.getTime());
    out.push({ date, sec: +days[date]?.sec || 0, lines: +days[date]?.lines || 0 });
  }
  out.push(getToday(now));
  return out;
};

const bump = (sec: number, lines: number, now = Date.now()) => {
  try {
    const today = dayOf(now);
    const devId = getSyncDeviceId();
    const devMap = readDaysDev(now);
    const buckets = { ...(devMap[today] ?? {}) };
    const cur = buckets[devId] ?? { sec: 0, lines: 0 };
    buckets[devId] = { sec: cur.sec + sec, lines: cur.lines + lines };
    devMap[today] = buckets;
    applyDaysDev(devMap, now);
    notifySyncDirty();
  } catch { /* storage off: the stat just doesn't count */ }
};

// One clock for the whole app: stacked holders ensure an overlay (e.g. ReviewSession over Studio)
// attributes ticks to the topmost active (skill, lang) without double-counting time.
export interface PauseRange { start: number; end: number }

/** Total milliseconds overlapped between `[winStart, winEnd]` and a set of pause spans (handles multi/overlapping/cross-window). */
export function pausedOverlapMs(winStart: number, winEnd: number, spans: readonly PauseRange[]): number {
  if (!(winEnd > winStart) || spans.length === 0) return 0;
  const clipped: PauseRange[] = [];
  for (const s of spans) {
    const a = Math.max(winStart, s.start);
    const b = Math.min(winEnd, s.end);
    if (b > a) clipped.push({ start: a, end: b });
  }
  if (clipped.length === 0) return 0;
  clipped.sort((x, y) => x.start - y.start);
  let total = 0;
  let curStart = clipped[0].start;
  let curEnd = clipped[0].end;
  for (let i = 1; i < clipped.length; i++) {
    if (clipped[i].start <= curEnd) {
      if (clipped[i].end > curEnd) curEnd = clipped[i].end;
    } else {
      total += curEnd - curStart;
      curStart = clipped[i].start;
      curEnd = clipped[i].end;
    }
  }
  return total + (curEnd - curStart);
}

/** Billable integer seconds for a `[winStart, winEnd]` clock window after deducting paused overlap. */
export function effectiveTickSec(winStart: number, winEnd: number, spans: readonly PauseRange[]): number {
  const winMs = Math.max(0, winEnd - winStart);
  const activeMs = Math.max(0, winMs - pausedOverlapMs(winStart, winEnd, spans));
  return Math.round(activeMs / 1000);
}

interface ClockHolder {
  id: number;
  skill: SkillKey;
  lang: string;
  paused: boolean;
  pauseStart: number | null;
  pauseRanges: PauseRange[];
}
const holderStack: ClockHolder[] = [];
let skillClockPauseCount = 0;
let skillPauseStart: number | null = null;
let skillPauseRanges: PauseRange[] = [];
let nextHolderId = 1;
let timer: number | undefined;
let lastInput = 0;

/** Ref-counted pause for page skill ledger ticks (e.g. while shadowing records exact `speak` seconds). */
export const holdSkillClockPause = (now = Date.now()): ((releaseAt?: number) => void) => {
  if (skillClockPauseCount === 0) skillPauseStart = now;
  skillClockPauseCount += 1;
  let released = false;
  return (releaseAt = Date.now()) => {
    if (released) return;
    released = true;
    skillClockPauseCount = Math.max(0, skillClockPauseCount - 1);
    if (skillClockPauseCount === 0 && skillPauseStart !== null) {
      if (releaseAt > skillPauseStart) {
        skillPauseRanges.push({ start: skillPauseStart, end: releaseAt });
        if (skillPauseRanges.length > 64) skillPauseRanges = skillPauseRanges.slice(-64);
      }
      skillPauseStart = null;
    }
  };
};

export const countLine = (lang?: string | null) => {
  const now = Date.now();
  bump(0, 1, now);
  const resolvedLang = lang ?? holderStack[holderStack.length - 1]?.lang;
  void recordLedgerMetric('linesDone', 1, resolvedLang, now).catch(() => {});
};

// Optional external playback probe (e.g. Android native Media3 player outside DOM <audio>).
let playingProbe: (() => boolean) | null = null;
export const setPlayingProbe = (fn: (() => boolean) | null) => { playingProbe = fn; };
/** Drop the probe only if it is still this one (the next page may have set its own). */
export const clearPlayingProbe = (fn: () => boolean) => { if (playingProbe === fn) playingProbe = null; };
const isProbePlaying = () => {
  if (!playingProbe) return false;
  try { return !!playingProbe(); } catch { return false; }
};
const onInput = () => { lastInput = Date.now(); };

const recordActiveTick = (now = Date.now()): Promise<void> => {
  bump(TICK, 0, now);
  const top = holderStack[holderStack.length - 1];
  if (!top) return Promise.resolve();
  // Active pause started after `now` (clock skew or synthetic past `now` in tests): skip tick safely.
  if (
    (skillClockPauseCount > 0 && skillPauseStart !== null && skillPauseStart > now) ||
    (top.paused && top.pauseStart !== null && top.pauseStart > now)
  ) {
    return Promise.resolve();
  }
  const winStart = now - TICK * 1000;
  const spans: PauseRange[] = [...skillPauseRanges, ...top.pauseRanges];
  if (skillClockPauseCount > 0 && skillPauseStart !== null) spans.push({ start: skillPauseStart, end: now });
  if (top.paused && top.pauseStart !== null) spans.push({ start: top.pauseStart, end: now });
  skillPauseRanges = skillPauseRanges.filter(r => r.end > now);
  top.pauseRanges = top.pauseRanges.filter(r => r.end > now);
  const sec = effectiveTickSec(winStart, now, spans);
  if (sec <= 0) return Promise.resolve();
  return recordLedgerTick(top.skill, sec, top.lang, now).catch(() => {});
};

const tick = () => {
  const now = Date.now();
  const since = now - lastInput;
  const playing = Array.from(document.querySelectorAll<HTMLMediaElement>('video, audio')).some(v => !v.paused) || isProbePlaying();
  if (document.hasFocus() && (since < IDLE || (playing && since < PLAY_IDLE))) void recordActiveTick(now);
};

export const getActiveClockHolder = (): { skill: SkillKey; lang: string } | null => {
  const top = holderStack[holderStack.length - 1];
  return top ? { skill: top.skill, lang: top.lang } : null;
};

export function pushPracticeHolder(skill: SkillKey = 'dictation', lang?: string | null, paused = false, now = Date.now()) {
  const entry: ClockHolder = {
    id: nextHolderId++,
    skill,
    lang: normalizeLedgerLang(lang),
    paused,
    pauseStart: paused ? now : null,
    pauseRanges: [],
  };
  holderStack.push(entry);
  if (holderStack.length === 1 && typeof window !== 'undefined') {
    lastInput = Date.now();
    window.addEventListener('keydown', onInput, true);
    window.addEventListener('pointerdown', onInput, true);
    timer = window.setInterval(tick, TICK * 1000);
  }
  let released = false;
  return {
    update(nextSkill: SkillKey, nextLang?: string | null, nextPaused?: boolean, at = Date.now()) {
      if (released) return;
      entry.skill = nextSkill;
      entry.lang = normalizeLedgerLang(nextLang);
      if (nextPaused !== undefined && nextPaused !== entry.paused) {
        if (nextPaused) {
          entry.pauseStart = at;
        } else if (entry.pauseStart !== null) {
          if (at > entry.pauseStart) {
            entry.pauseRanges.push({ start: entry.pauseStart, end: at });
            if (entry.pauseRanges.length > 64) entry.pauseRanges = entry.pauseRanges.slice(-64);
          }
          entry.pauseStart = null;
        }
        entry.paused = nextPaused;
      }
    },
    release() {
      if (released) return;
      released = true;
      const idx = holderStack.indexOf(entry);
      if (idx >= 0) holderStack.splice(idx, 1);
      if (holderStack.length === 0 && typeof window !== 'undefined') {
        window.removeEventListener('keydown', onInput, true);
        window.removeEventListener('pointerdown', onInput, true);
        window.clearInterval(timer);
        timer = undefined;
      }
    },
  };
}

export const triggerPracticeTickForTest = (now = Date.now()): Promise<void> => recordActiveTick(now);

export const usePracticeClock = (skill: SkillKey = 'dictation', lang?: string | null, paused = false) => {
  const holderRef = useRef<ReturnType<typeof pushPracticeHolder> | null>(null);
  useEffect(() => {
    const h = pushPracticeHolder(skill, lang, paused);
    holderRef.current = h;
    return () => { h.release(); holderRef.current = null; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    holderRef.current?.update(skill, lang, paused);
  }, [skill, lang, paused]);
};
