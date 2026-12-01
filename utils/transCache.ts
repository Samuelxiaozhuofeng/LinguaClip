// 译文缓存 `<id>.trans.json` 的纯逻辑收口：字幕按 startTime 排序哈希、单调按行合并（绝不让已有译文变少）、
// 同步指纹与双端按行合并、看剧双语覆盖率提示、无 AI 单行「中」按钮显隐判定。
import type { Subtitle } from '../types';
import { parseSRT } from './srtParser';

export type TransTo = 'zh' | 'en';
export type TransCacheFile = {
  v: 1;
  srt: string;
  to: TransTo;
  lines: (string | null)[];
  lineHashes?: string[];
};

export const PARTIAL_TRANS_THRESHOLD = 0.8;

/** Same djb2 unsigned hex hash as `utils/aiDrills.ts:hashSrt` (kept local so sync stays @tauri-apps-free). */
export function hashTransSrt(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) {
    h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16);
}

/** Sort raw SRT blocks by `startTime` before hashing so out-of-order SRTs produce a stable cache hash. */
export function sortedSubtitleTexts(subtitleText: string): string[] {
  return [...parseSRT(subtitleText)].sort((a, b) => a.startTime - b.startTime).map(l => l.text);
}

/** Sort parsed subtitle lines by `startTime` before hashing. */
export function sortedSubtitleTextsFromLines(lines: readonly Subtitle[]): string[] {
  return [...lines].sort((a, b) => a.startTime - b.startTime).map(l => l.text);
}

export const srtOf = (texts: readonly string[]): string => hashTransSrt(texts.join('\n'));
export const lineHashesOf = (texts: readonly string[]): string[] => texts.map(t => hashTransSrt(t));

const cleanCachedLine = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

export function parseTransCache(raw: string, srt: string, to: TransTo, n: number): (string | null)[] | null {
  try {
    const data = JSON.parse(raw) as TransCacheFile;
    if (data?.v !== 1 || data.srt !== srt || data.to !== to || !Array.isArray(data.lines) || data.lines.length !== n) return null;
    return data.lines.map(cleanCachedLine);
  } catch {
    return null;
  }
}

/**
 * Reconcile a cached translation file against current subtitle lines.
 * Exact `srt` match returns `{ lines, changed: false }` when `lineHashes` are present,
 * or `{ lines, changed: true }` when a legacy v:1 cache lacks `lineHashes` so callers can upgrade it once.
 * When `srt` differs only because some lines were text-edited and `lineHashes` are present,
 * keeps translations of unchanged lines and nulls only edited lines (`changed: true`).
 */
export function reconcileTransCache(
  raw: string,
  texts: readonly string[],
  to: TransTo,
): { lines: (string | null)[]; changed: boolean } | null {
  const srt = srtOf(texts);
  try {
    const data = JSON.parse(raw) as TransCacheFile;
    if (data?.v !== 1 || data.to !== to || !Array.isArray(data.lines) || data.lines.length !== texts.length) {
      return null;
    }
    const cleanLines = data.lines.map(cleanCachedLine);
    const hasValidHashes =
      Array.isArray(data.lineHashes) &&
      data.lineHashes.length === texts.length &&
      data.lineHashes.every(h => typeof h === 'string' && h.length > 0);
    if (data.srt === srt) {
      return { lines: cleanLines, changed: !hasValidHashes };
    }
    if (!hasValidHashes) return null;
    const nextHashes = lineHashesOf(texts);
    let kept = 0;
    const merged = cleanLines.map((l, i) => {
      if (data.lineHashes![i] === nextHashes[i]) {
        kept++;
        return l;
      }
      return null;
    });
    return kept > 0 ? { lines: merged, changed: true } : null;
  } catch {
    return null;
  }
}

/** Immediately nulls displayed translations for edited lines while preserving untouched lines. */
export function nullEditedTrans(
  cur: (string | null)[] | null,
  prevTexts: readonly string[],
  nextTexts: readonly string[],
): (string | null)[] | null {
  if (!cur || cur.length !== nextTexts.length || prevTexts.length !== nextTexts.length) return null;
  let changed = false;
  const next = cur.map((val, i) => {
    if (prevTexts[i] !== nextTexts[i]) {
      if (val !== null) changed = true;
      return null;
    }
    return val;
  });
  return changed ? next : cur;
}

/**
 * Monotonically merge `incoming` into `base`: never replaces a non-null line with null.
 * When `preferIncoming` is false (default), existing non-null lines are preserved on conflict.
 */
export function mergeTransLineArrays(
  base: readonly (string | null)[],
  incoming: readonly (string | null)[],
  preferIncoming = false,
): { lines: (string | null)[]; changed: boolean } {
  const len = base.length;
  const lines: (string | null)[] = new Array(len);
  let changed = false;
  for (let i = 0; i < len; i++) {
    const b = cleanCachedLine(base[i]);
    const inc = i < incoming.length ? cleanCachedLine(incoming[i]) : null;
    if (b === null && inc !== null) {
      lines[i] = inc;
      changed = true;
    } else if (b !== null && inc !== null && preferIncoming && inc !== b) {
      lines[i] = inc;
      changed = true;
    } else {
      lines[i] = b;
    }
  }
  return { lines, changed };
}

export interface TransCacheInspection {
  valid: boolean;
  data: TransCacheFile | null;
  filled: number;
  total: number;
  complete: boolean;
  /** Content fingerprint combining filled count, line count, and canonical hash. */
  fp: string;
}

export function parseTransCacheObject(raw: string): TransCacheFile | null {
  try {
    const data = JSON.parse(raw) as TransCacheFile;
    if (
      data?.v !== 1 ||
      typeof data.srt !== 'string' ||
      (data.to !== 'zh' && data.to !== 'en') ||
      !Array.isArray(data.lines)
    ) {
      return null;
    }
    const lines = data.lines.map(cleanCachedLine);
    const hasHashes =
      Array.isArray(data.lineHashes) &&
      data.lineHashes.length === lines.length &&
      data.lineHashes.every(h => typeof h === 'string' && h.length > 0);
    return {
      v: 1,
      srt: data.srt,
      to: data.to,
      lines,
      ...(hasHashes ? { lineHashes: data.lineHashes } : {}),
    };
  } catch {
    return null;
  }
}

export function inspectTransCache(raw: string): TransCacheInspection {
  const data = parseTransCacheObject(raw);
  if (!data) {
    return { valid: false, data: null, filled: 0, total: 0, complete: false, fp: `raw:${hashTransSrt(raw)}` };
  }
  let filled = 0;
  for (const l of data.lines) if (l !== null) filled++;
  const total = data.lines.length;
  const canonical = `${data.to}\0${data.srt}\0${data.lines.map(l => l ?? '').join('\0')}`;
  return {
    valid: true,
    data,
    filled,
    total,
    complete: total > 0 && filled === total,
    fp: `${filled}/${total}:${hashTransSrt(canonical)}`,
  };
}

export interface TransRawMergeResult {
  mergedRaw: string;
  mergedData: TransCacheFile | null;
  /** True if local content gained translations (or upgraded hashes) and should be written to disk. */
  localChanged: boolean;
  /** True if merged local has translations that remote is missing, so local should be uploaded. */
  remoteMissingLines: boolean;
}

/**
 * Line-level sync merge between local `<id>.trans.json` and remote `caches/<id>.trans.json.gz`.
 * Only fills lines that are `null` locally; preserves local text when both sides differ.
 * Never lets a partial version overwrite a more complete version.
 */
export function mergeTransCacheRaw(localRaw: string | null, remoteRaw: string): TransRawMergeResult {
  if (!localRaw) {
    const r = inspectTransCache(remoteRaw);
    return { mergedRaw: remoteRaw, mergedData: r.data, localChanged: true, remoteMissingLines: false };
  }
  const local = inspectTransCache(localRaw);
  const remote = inspectTransCache(remoteRaw);
  if (!local.valid || !remote.valid || !local.data || !remote.data) {
    return { mergedRaw: localRaw, mergedData: local.data, localChanged: false, remoteMissingLines: false };
  }
  const ld = local.data;
  const rd = remote.data;

  // Same subtitle hash & target language & line count: full per-line monotonic merge.
  if (ld.to === rd.to && ld.srt === rd.srt && ld.lines.length === rd.lines.length) {
    const { lines, changed } = mergeTransLineArrays(ld.lines, rd.lines, false);
    const lineHashes = ld.lineHashes ?? rd.lineHashes;
    const upgradedHashes = !ld.lineHashes && !!rd.lineHashes;
    const localChanged = changed || upgradedHashes;
    const mergedData: TransCacheFile = {
      v: 1,
      srt: ld.srt,
      to: ld.to,
      lines,
      ...(lineHashes ? { lineHashes } : {}),
    };
    let remoteMissingLines = false;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] !== null && rd.lines[i] === null) {
        remoteMissingLines = true;
        break;
      }
    }
    return {
      mergedRaw: localChanged ? JSON.stringify(mergedData) : localRaw,
      mergedData,
      localChanged,
      remoteMissingLines,
    };
  }

  // Same target language & line count with differing srt: merge only lines whose lineHash matches.
  if (ld.to === rd.to && ld.lines.length === rd.lines.length && ld.lineHashes && rd.lineHashes) {
    const lines = ld.lines.slice();
    let localChanged = false;
    let mergedFilled = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === null && rd.lines[i] !== null && ld.lineHashes[i] === rd.lineHashes[i]) {
        lines[i] = rd.lines[i];
        localChanged = true;
      }
      if (lines[i] !== null) mergedFilled++;
    }
    const mergedData: TransCacheFile = { v: 1, srt: ld.srt, to: ld.to, lines, lineHashes: ld.lineHashes };
    return {
      mergedRaw: localChanged ? JSON.stringify(mergedData) : localRaw,
      mergedData,
      localChanged,
      remoteMissingLines: remote.filled === 0 && mergedFilled > 0,
    };
  }

  // Incompatible cache (different language or line count): never lose local; only upload if remote is empty.
  return {
    mergedRaw: localRaw,
    mergedData: ld,
    localChanged: false,
    remoteMissingLines: remote.filled === 0 && local.filled > 0,
  };
}

/**
 * WatchPage bilingual coverage hint:
 * - `'watch.bilingualNoCache'` when no line has a translation (0%)
 * - `'watch.bilingualPartial'` when >0% and <80% of lines have translations
 * - `null` when >=80% or no subtitle lines
 */
export function watchTransHint(
  cachedTrans: readonly (string | null)[] | null,
  totalLines: number,
): 'watch.bilingualNoCache' | 'watch.bilingualPartial' | null {
  if (totalLines <= 0) return null;
  if (!cachedTrans) return 'watch.bilingualNoCache';
  let filled = 0;
  for (let i = 0; i < totalLines; i++) {
    const v = cachedTrans[i];
    if (typeof v === 'string' && v.trim()) filled++;
  }
  if (filled === 0) return 'watch.bilingualNoCache';
  if (filled / totalLines < PARTIAL_TRANS_THRESHOLD) return 'watch.bilingualPartial';
  return null;
}

/**
 * Whether a ReaderLine should show its translation button ("中").
 * Without AI configured, only lines that actually have a translation (or are loading) show the button,
 * preventing `null` lines in a partial cache from showing "翻译失败".
 */
export function shouldShowLineTrans(opts: {
  hasTrans: boolean;
  transText: string | null;
  transPending: boolean;
  hasAi: boolean;
}): boolean {
  if (!opts.hasTrans) return false;
  if (opts.hasAi) return true;
  return Boolean(opts.transText) || opts.transPending;
}

export interface EditedTransBuildArgs {
  raw: string | null;
  prevTexts: readonly string[];
  nextTexts: readonly string[];
  changedIndices: readonly number[];
  runningTo: TransTo | null;
  runningLines: readonly (string | null)[] | null;
}

/**
 * Pure calculation for `patchTransCacheOnTextEdit`: migrates disk + in-flight lines to the edited
 * subtitles, preserving untouched translations and nulling only edited lines.
 */
export function buildEditedTransFile(args: EditedTransBuildArgs): TransCacheFile | null {
  const { raw, prevTexts, nextTexts, changedIndices, runningTo, runningLines } = args;
  const oldSrt = srtOf(prevTexts);
  const newSrt = srtOf(nextTexts);
  const oldHashes = lineHashesOf(prevTexts);
  const nextHashes = lineHashesOf(nextTexts);
  const parsed = raw ? parseTransCacheObject(raw) : null;
  const data = parsed && parsed.lines.length === nextTexts.length ? parsed : null;

  const hasRunningContent =
    !!runningLines &&
    runningLines.some((l, i) => typeof l === 'string' && !!l && prevTexts[i] === nextTexts[i]);
  const targetTo: TransTo | null = hasRunningContent ? runningTo : (data?.to ?? runningTo);
  if (!targetTo) return null;

  let patchedLines: (string | null)[] | null = null;
  if (data && data.to === targetTo) {
    if (data.srt === oldSrt) {
      patchedLines = data.lines.slice();
      for (const i of changedIndices) patchedLines[i] = null;
    } else if (data.lineHashes && data.lineHashes.length === nextTexts.length) {
      patchedLines = data.lines.map((l, i) => (data.lineHashes![i] === nextHashes[i] ? l : null));
    }
  }
  if (runningLines && runningTo === targetTo) {
    const base = patchedLines ?? nextTexts.map(() => null);
    let anyMerged = false;
    for (let i = 0; i < nextTexts.length; i++) {
      if (oldHashes[i] === nextHashes[i] && prevTexts[i] === nextTexts[i]) {
        const val = runningLines[i];
        if (typeof val === 'string' && val) {
          base[i] = val;
          anyMerged = true;
        }
      } else {
        base[i] = null;
      }
    }
    if (patchedLines || anyMerged) patchedLines = base;
  }
  if (!patchedLines) return null;
  return { v: 1, srt: newSrt, to: targetTo, lines: patchedLines, lineHashes: nextHashes };
}

// Optional live-app hook registered by `pro/transPrep.ts` so WebDAV sync merges through the
// serialized `pendingPatches` + disk lock queue and updates any active `TransJob` + UI subscribers.
export type SyncTransMerger = (recordId: string, remoteRaw: string) => Promise<TransRawMergeResult>;
let syncTransMerger: SyncTransMerger | null = null;
export const registerTransSyncMerger = (fn: SyncTransMerger): void => { syncTransMerger = fn; };
export const getTransSyncMerger = (): SyncTransMerger | null => syncTransMerger;
