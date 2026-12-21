// 分段看（docs/segment-watch.md）的存储与纯逻辑：独立键 linguaclip_segment_watch、规整切段、当前段推进、段末判定与入口判定。
import type { Subtitle } from '../types';
import { buildSections } from './sections';
import { lineAt, passed } from './srtParser';
import { getLastWay, getWatchPrefs, saveLocalWatchChosen } from './storage';

// 仅存电脑端本机（备份里列在 DEVICE_ONLY，不进同步载荷 SAFE_SYNC_SETTING_KEYS）：
// { len: number /* 每段分钟数 */, last: boolean /* 全局上次选的看剧类是不是分段看 */,
//   v: { [videoId]: { on: boolean /* 这部片上次用的是分段看 */, pos: number /* 断点秒 */, far: number /* 最远看完秒，只增不减 */ } } }
export const STORAGE_KEY_SEGMENT_WATCH = 'linguaclip_segment_watch';
export const SEGMENT_LEN_CHOICES = [3, 5, 8, 10, 15] as const;
export const DEFAULT_SEGMENT_LEN = 5;

const EPS = 0.001;

export interface SegmentVideoState {
  on: boolean;
  pos: number;
  far: number;
}

export interface SegmentWatchStore {
  len: number;
  last: boolean;
  v: Record<string, SegmentVideoState>;
}

export interface WatchSegment {
  index: number;     // 规整后的 0-based 段序号
  start: number;     // 本段第一句 startTime
  end: number;       // 本段所有句 endTime 的最大值
  firstLine: number; // 在有序 lines 中的起始下标
  lastLine: number;  // 在有序 lines 中的结束下标（含）
  lineCount: number;
}

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

const isValidLen = (n: unknown): n is number =>
  typeof n === 'number' && (SEGMENT_LEN_CHOICES as readonly number[]).includes(n);

const cleanSec = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;

const emptyStore = (): SegmentWatchStore => ({ len: DEFAULT_SEGMENT_LEN, last: false, v: {} });

let version = 0;
const listeners = new Set<() => void>();
const notify = () => {
  version += 1;
  listeners.forEach(fn => { try { fn(); } catch { /* isolate */ } });
};

export const segmentWatchVersion = (): number => version;

export const subscribeSegmentWatch = (fn: () => void): (() => void) => {
  listeners.add(fn);
  const canListen = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key === STORAGE_KEY_SEGMENT_WATCH) {
      version += 1;
      fn();
    }
  };
  if (canListen) window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(fn);
    if (canListen) window.removeEventListener('storage', onStorage);
  };
};

// 读坏 / 值不认识一律当空（段长 5、无记录），不报错、不回写。
export function readSegmentWatch(): SegmentWatchStore {
  try {
    if (typeof localStorage === 'undefined') return emptyStore();
    const raw = localStorage.getItem(STORAGE_KEY_SEGMENT_WATCH);
    if (!raw) return emptyStore();
    const parsed = JSON.parse(raw);
    if (!isObj(parsed)) return emptyStore();
    const v: Record<string, SegmentVideoState> = {};
    if (isObj(parsed.v)) {
      for (const [id, entry] of Object.entries(parsed.v)) {
        if (!id || !isObj(entry)) continue;
        v[id] = {
          on: entry.on === true,
          pos: cleanSec(entry.pos),
          far: cleanSec(entry.far),
        };
      }
    }
    return {
      len: isValidLen(parsed.len) ? parsed.len : DEFAULT_SEGMENT_LEN,
      last: parsed.last === true,
      v,
    };
  } catch {
    return emptyStore();
  }
}

function writeSegmentWatch(edit: (s: SegmentWatchStore) => boolean | void): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const store = readSegmentWatch();
    if (edit(store) === false) return;
    localStorage.setItem(STORAGE_KEY_SEGMENT_WATCH, JSON.stringify(store));
    notify();
  } catch { /* stays unavailable for this session */ }
}

export const getSegmentWatchLen = (): number => readSegmentWatch().len;
export const getSegmentWatchLast = (): boolean => readSegmentWatch().last;

export function saveSegmentWatchLen(len: number): void {
  if (!isValidLen(len)) return;
  writeSegmentWatch(s => { s.len = len; });
}

export function getSegmentVideo(videoId: string): SegmentVideoState | null {
  if (!videoId) return null;
  const entry = readSegmentWatch().v[videoId];
  return entry ? { ...entry } : null;
}

export const getSegmentPos = (videoId: string): number => getSegmentVideo(videoId)?.pos ?? 0;
export const getSegmentFar = (videoId: string): number => getSegmentVideo(videoId)?.far ?? 0;

export function setSegmentPos(videoId: string, sec: number): void {
  if (!videoId) return;
  const safe = cleanSec(sec);
  writeSegmentWatch(s => {
    const cur = s.v[videoId];
    s.v[videoId] = { on: cur?.on ?? false, pos: safe, far: cur?.far ?? 0 };
  });
}

// 最远看完到哪秒：只增不减。
export function advanceSegmentFar(videoId: string, sec: number): number {
  if (!videoId) return 0;
  const safe = cleanSec(sec);
  let nextFar = safe;
  writeSegmentWatch(s => {
    const cur = s.v[videoId];
    nextFar = Math.max(cur?.far ?? 0, safe);
    if (cur && nextFar === cur.far) return false;
    s.v[videoId] = { on: cur?.on ?? false, pos: cur?.pos ?? 0, far: nextFar };
    return true;
  });
  return nextFar;
}

export function forgetSegmentWatch(videoId: string): void {
  if (!videoId) return;
  writeSegmentWatch(s => {
    if (!(videoId in s.v)) return false;
    delete s.v[videoId];
    return true;
  });
}

// 首页卡片名 / 续看判定：「上次用的是不是分段看」（须 getLastWay === 'watch' 且 v[id].on 为真）。
export function isVideoSegmentWatch(videoId: string): boolean {
  if (!videoId) return false;
  return getLastWay(videoId) === 'watch' && getSegmentVideo(videoId)?.on === true;
}

// 「看剧类开成哪种」判定：有记录只看这部片的 v[id].on（与 lastWay 无关）；没有记录时，以前用普通看剧
// 看过的老片（lastWay === 'watch'）仍是普通看剧（与首页点卡片一致），其余才用全局默认 chosen && last。
export function watchKindIsSegment(videoId: string): boolean {
  const entry = videoId ? getSegmentVideo(videoId) : null;
  if (entry) return entry.on;
  if (videoId && getLastWay(videoId) === 'watch') return false;
  return isDefaultSegmentWatch();
}

// 非显式进入看剧类：已有记录不改 on；没有记录的片第一次进看剧类按实际打开的那种补一条。
export function ensureSegmentVideo(videoId: string, on: boolean): void {
  if (!videoId) return;
  writeSegmentWatch(s => {
    if (videoId in s.v) return false;
    s.v[videoId] = { on, pos: 0, far: 0 };
    return true;
  });
}

// 新视频默认是不是分段看：全局 chosen && last。
export function isDefaultSegmentWatch(): boolean {
  return getWatchPrefs().chosen && getSegmentWatchLast();
}

// 显式选择看剧 / 分段看 / 听写或模糊时的写入规则（docs/segment-watch.md「入口」）：
// - 看剧：chosen=true, last=false（若传 videoId 则 v[id].on=false）
// - 分段看：chosen=true, last=true（若传 videoId 则 v[id].on=true）
// - 听写 / 模糊：只写 chosen=false（last 和 v[id].on 留着）
export function recordWayChoice(kind: 'watch' | 'segment' | 'practice', videoId?: string): void {
  if (kind === 'practice') {
    saveLocalWatchChosen(false);
    return;
  }
  const seg = kind === 'segment';
  saveLocalWatchChosen(true);
  writeSegmentWatch(s => {
    s.last = seg;
    if (videoId) {
      const cur = s.v[videoId];
      s.v[videoId] = { on: seg, pos: cur?.pos ?? 0, far: cur?.far ?? 0 };
    }
  });
}

// 规整切段：对 buildSections(lines, len) 去空段；每段起点 = 第一句开始，终点 = 本段所有句 endTime 最大值。
export function buildWatchSegments(lines: readonly Subtitle[], lenMinutes: number): WatchSegment[] {
  if (lines.length === 0) return [];
  const sorted = lines.every((l, i) => i === 0 || l.startTime >= lines[i - 1].startTime)
    ? lines
    : [...lines].sort((a, b) => a.startTime - b.startTime);
  const safeLen = isValidLen(lenMinutes) ? lenMinutes : DEFAULT_SEGMENT_LEN;
  const raw = buildSections(sorted as Subtitle[], safeLen);
  const idxMap = new Map<Subtitle, number>();
  sorted.forEach((l, i) => idxMap.set(l, i));
  const out: WatchSegment[] = [];
  for (const sec of raw) {
    if (sec.subtitles.length === 0) continue;
    const firstLine = idxMap.get(sec.subtitles[0]) ?? 0;
    const lastLine = idxMap.get(sec.subtitles[sec.subtitles.length - 1]) ?? (firstLine + sec.subtitles.length - 1);
    const start = sec.subtitles[0].startTime;
    let end = sec.subtitles[0].endTime;
    for (let i = 1; i < sec.subtitles.length; i++) {
      if (sec.subtitles[i].endTime > end) end = sec.subtitles[i].endTime;
    }
    out.push({
      index: out.length,
      start,
      end,
      firstLine,
      lastLine,
      lineCount: sec.subtitles.length,
    });
  }
  return out;
}

export function segmentForLine(segments: readonly WatchSegment[], lineIdx: number): number {
  if (segments.length === 0) return -1;
  if (lineIdx <= 0) return 0;
  for (const seg of segments) {
    if (lineIdx >= seg.firstLine && lineIdx <= seg.lastLine) return seg.index;
  }
  return segments.length - 1;
}

export function segmentForTime(segments: readonly WatchSegment[], lines: readonly Subtitle[], sec: number): number {
  if (segments.length === 0) return -1;
  const idx = lineAt(lines as Subtitle[], sec);
  return segmentForLine(segments, idx);
}

// 自然播放时只在越过本段终点后才前进，避免重叠字幕提前换段而漏停。
export function advanceSegmentOnPlay(
  segments: readonly WatchSegment[],
  curSegIdx: number,
  before: number,
  now: number,
): number {
  if (segments.length === 0) return -1;
  let idx = Math.max(0, Math.min(curSegIdx, segments.length - 1));
  if (idx + 1 < segments.length && passed(segments[idx].end, before, now)) {
    idx++;
    while (idx + 1 < segments.length && now >= segments[idx].end - EPS) idx++;
  }
  return idx;
}

// 本段剩余秒数：终点 - 当前秒，不按倍速换算，段间空档钳到 0。
export const segmentRemaining = (seg: WatchSegment | null, nowSec: number): number =>
  seg ? Math.max(0, seg.end - (Number.isFinite(nowSec) ? nowSec : 0)) : 0;

export const formatSegRemaining = (sec: number): string => {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// 段完成 = 终点 <= far。
export const isSegmentDone = (seg: WatchSegment, far: number): boolean => seg.end <= far + EPS;

// 再次进入分段看：断点 <= 0 或 >= 最后一句结束 -> 从头。
export function normalizeSegmentResume(pos: number, lines: readonly Subtitle[]): number {
  if (!Number.isFinite(pos) || pos <= 0 || lines.length === 0) return 0;
  let lastEnd = 0;
  for (const l of lines) if (l.endTime > lastEnd) lastEnd = l.endTime;
  return pos >= lastEnd ? 0 : pos;
}

// 句子开始时间落在本段里的标记（跨段重叠字幕按 startTime 归属，与 buildSections 一致）。
export function segmentMarks<T extends { start: number }>(
  marks: readonly T[],
  segments: readonly WatchSegment[],
  segIndex: number,
): T[] {
  const seg = segments[segIndex];
  if (!seg) return [];
  const next = segments[segIndex + 1];
  const lo = seg.start - EPS;
  const hi = next ? next.start - EPS : Infinity;
  return marks.filter(m => m.start >= lo && m.start < hi);
}

export interface SegmentEndInput {
  enabled: boolean;
  seg: WatchSegment | null;
  isLast: boolean;
  heldSeg: number;
  before: number;
  now: number;
  playbackRate: number;
  paused: boolean;
  loopWillContinue: boolean;
  blocked: boolean;
}

// 段末自动停纯判定：与句尾暂停同用 passed() 和 0.5 * max(1, playbackRate) 容差；
// 最后一段、单句循环未完、heldSeg 已放行或页面被占用时都不拦截。
export function shouldHoldSegmentEnd(p: SegmentEndInput): boolean {
  if (!p.enabled || !p.seg || p.isLast) return false;
  if (p.paused || p.blocked || p.loopWillContinue) return false;
  if (p.seg.index === p.heldSeg) return false;
  const rate = Number.isFinite(p.playbackRate) && p.playbackRate > 0 ? p.playbackRate : 1;
  if (p.now - p.before >= 0.5 * Math.max(1, rate)) return false;
  return passed(p.seg.end, p.before, p.now);
}
