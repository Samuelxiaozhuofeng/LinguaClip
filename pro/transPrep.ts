import { aiRouter } from '../utils/aiConfig';
import { withAiSlot } from '../utils/aiLimit';
import { batchLinesByWords } from '../utils/aiDrills';
import { readCacheText, writeCacheText } from '../utils/desktop';
import { getVideoRecord } from '../utils/videoStorage';
import type { TranslateSelectedLines } from '../utils/speakDrill/contract';
import {
  buildEditedTransFile,
  lineHashesOf,
  mergeTransCacheRaw,
  mergeTransLineArrays,
  nullEditedTrans,
  parseTransCache,
  parseTransCacheObject,
  reconcileTransCache,
  registerTransSyncMerger,
  sortedSubtitleTexts,
  sortedSubtitleTextsFromLines,
  srtOf,
  type TransCacheFile,
  type TransRawMergeResult,
  type TransTo,
} from '../utils/transCache';
import {
  askBatchTrans,
  askSelectedTrans,
  defaultTransTo,
  parseTransResponse,
  selectedTransPrompt,
  skipOuterRetry,
  transPrompt,
} from './transPrompts';

// Per-episode folded translations (`<id>.trans.json`): full-episode background job (`prepareTrans`),
// selected-line fast-tier fill (`translateSelectedLines`), and serialized monotonic per-line merge
// (`mergeTransLines`) so existing translations never shrink under concurrency or partial writes.

export {
  mergeTransLineArrays,
  nullEditedTrans,
  parseTransCache,
  parseTransResponse,
  reconcileTransCache,
  selectedTransPrompt,
  sortedSubtitleTexts,
  sortedSubtitleTextsFromLines,
  transPrompt,
  type TransCacheFile,
  type TransTo,
};

export type TransPatch = Record<number, string | null | undefined> | readonly (string | null)[];

export interface TranslateSelectedOpts {
  signal?: AbortSignal;
  /** Default true = respects dailyTokenCap; speak-drill passes false (the user opened the drill, a user-triggered call). */
  background?: boolean;
  to?: TransTo;
  /** Optional raw SRT override (for tests or callers that already loaded it). */
  subtitleText?: string;
}

// `lines` fills in as batches arrive; `failed` = some batch gave up this run.
export type TransJob = {
  srt: string;
  to: TransTo;
  lines: (string | null)[];
  done: number;
  total: number;
  failed: boolean;
  cancelled?: boolean;
  saving: Promise<void>;
  promise: Promise<(string | null)[]>;
};

const jobs = new Map<string, TransJob>();
const pendingPatches = new Map<string, Promise<unknown>>();
const diskLocks = new Map<string, Promise<unknown>>();
const transVersions = new Map<string, number>();
const listeners = new Set<() => void>();
// 目标语言与磁盘缓存冲突时（切过界面语言）现译的句子不写盘，只在本次运行内记住，免得每轮重复调 AI。
const memoOnly = new Map<string, (string | null)[]>();
const memoKey = (recordId: string, srt: string, to: TransTo) => `${recordId}|${srt}|${to}`;
const notify = () => listeners.forEach(fn => fn());
const bumpVersion = (recordId: string) => {
  transVersions.set(recordId, (transVersions.get(recordId) ?? 0) + 1);
};

/** True only when an in-flight translation job matches the current subtitle hash, target language, and line count. */
export const isMatchingTransJob = (
  job: TransJob | undefined,
  srt: string,
  to: TransTo,
  lineCount: number,
): job is TransJob =>
  !!job && !job.cancelled && job.srt === srt && job.to === to && job.lines.length === lineCount;

export const getTransJob = (recordId: string): TransJob | undefined => jobs.get(recordId);
export const getTransVersion = (recordId: string): number => transVersions.get(recordId) ?? 0;

export function subscribeTrans(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export const waitPendingTransPatch = (recordId: string): Promise<void> =>
  (pendingPatches.get(recordId) ?? Promise.resolve()).then(() => {}, () => {});

// Low-level per-record disk serialization shared by `prepareTrans`, `mergeTransLines`,
// `patchTransCacheOnTextEdit`, and WebDAV sync merges — never deadlocks with `pendingPatches`.
function withTransDiskLock<T>(recordId: string, fn: () => Promise<T>): Promise<T> {
  const prev = diskLocks.get(recordId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tracked = next.finally(() => {
    if (diskLocks.get(recordId) === tracked) diskLocks.delete(recordId);
  });
  diskLocks.set(recordId, tracked);
  return next;
}

function enqueueTransPatch<T>(recordId: string, fn: () => Promise<T>): Promise<T> {
  const prev = pendingPatches.get(recordId) ?? Promise.resolve();
  const task = prev.catch(() => {}).then(fn);
  const tracked = task.finally(() => {
    if (pendingPatches.get(recordId) === tracked) pendingPatches.delete(recordId);
  });
  pendingPatches.set(recordId, tracked);
  return task;
}

function normalizePatchArray(patch: TransPatch, len: number): (string | null)[] {
  const arr: (string | null)[] = new Array(len).fill(null);
  if (Array.isArray(patch)) {
    for (let i = 0; i < Math.min(len, patch.length); i++) {
      const v = patch[i];
      if (typeof v === 'string' && v) arr[i] = v;
    }
    return arr;
  }
  for (const [k, v] of Object.entries(patch)) {
    const idx = Number(k);
    if (Number.isInteger(idx) && idx >= 0 && idx < len && typeof v === 'string' && v) arr[idx] = v;
  }
  return arr;
}

/**
 * Serialized, monotonic per-line merge write into `<id>.trans.json`:
 * queues on `pendingPatches` + disk lock, reconciles existing disk cache, merges with any
 * active matching `TransJob` (updating `job.lines` in place), never replaces non-null lines
 * with null, and calls `notify()` after writing.
 */
export function mergeTransLines(
  recordId: string,
  texts: string[],
  to: TransTo,
  patch: TransPatch,
  opts?: { preferIncoming?: boolean },
): Promise<(string | null)[]> {
  if (!recordId || texts.length === 0) return Promise.resolve([]);
  const srt = srtOf(texts);
  const lineHashes = lineHashesOf(texts);
  const incoming = normalizePatchArray(patch, texts.length);

  return enqueueTransPatch(recordId, () => withTransDiskLock(recordId, async () => {
    const raw = await readCacheText(recordId, 'trans').catch(() => null);
    const existingDisk = raw ? parseTransCacheObject(raw) : null;
    if (existingDisk && existingDisk.to !== to && existingDisk.lines.some(Boolean)) {
      const running = jobs.get(recordId);
      if (isMatchingTransJob(running, srt, to, texts.length)) {
        const nextJob = mergeTransLineArrays(running.lines, incoming, opts?.preferIncoming ?? false);
        if (nextJob.changed) {
          running.lines = nextJob.lines;
          notify();
        }
        return nextJob.lines;
      }
      const key = memoKey(recordId, srt, to);
      const prevMemo = memoOnly.get(key);
      const memo = prevMemo && prevMemo.length === texts.length
        ? mergeTransLineArrays(prevMemo, incoming, opts?.preferIncoming ?? false).lines
        : incoming;
      memoOnly.set(key, memo);
      return memo;
    }

    const reconciled = raw ? reconcileTransCache(raw, texts, to) : null;
    let base: (string | null)[] = reconciled ? reconciled.lines.slice() : texts.map(() => null);

    const running = jobs.get(recordId);
    const matchesJob = isMatchingTransJob(running, srt, to, texts.length);
    if (matchesJob) base = mergeTransLineArrays(base, running.lines, false).lines;

    const merged = mergeTransLineArrays(base, incoming, opts?.preferIncoming ?? false).lines;
    const sameAsDisk = !!reconciled && !reconciled.changed && merged.every((l, i) => l === reconciled.lines[i]);
    if (merged.some(Boolean) && !sameAsDisk) {
      await writeCacheText(
        recordId,
        'trans',
        JSON.stringify({ v: 1, srt, to, lines: merged, lineHashes } satisfies TransCacheFile),
      );
      bumpVersion(recordId);
    }

    if (matchesJob) {
      const nextJob = mergeTransLineArrays(running.lines, merged, false);
      if (nextJob.changed) running.lines = nextJob.lines;
    }

    notify();
    return merged;
  }));
}

// Ready-made starter translations or legacy cache upgrades: routed through `mergeTransLines`
// so no caller can overwrite partial or in-flight translations with fewer lines.
export const writeTransCache = (
  recordId: string,
  texts: string[],
  to: TransTo,
  lines: (string | null)[],
): Promise<void> => mergeTransLines(recordId, texts, to, lines).then(() => {});

// Registered into `utils/transCache.ts` so WebDAV sync downloads merge through the same serialized queue.
function mergeRemoteTransCache(recordId: string, remoteRaw: string): Promise<TransRawMergeResult> {
  return enqueueTransPatch(recordId, () => withTransDiskLock(recordId, async () => {
    const localRaw = await readCacheText(recordId, 'trans').catch(() => null);
    let res = mergeTransCacheRaw(localRaw, remoteRaw);
    const running = jobs.get(recordId);
    if (
      res.mergedData &&
      isMatchingTransJob(running, res.mergedData.srt, res.mergedData.to, res.mergedData.lines.length)
    ) {
      const fromJob = mergeTransLineArrays(res.mergedData.lines, running.lines, false);
      if (fromJob.changed) {
        const nextData: TransCacheFile = { ...res.mergedData, lines: fromJob.lines };
        const remoteObj = parseTransCacheObject(remoteRaw);
        const remoteMissing =
          res.remoteMissingLines ||
          (!!remoteObj &&
            remoteObj.to === nextData.to &&
            remoteObj.srt === nextData.srt &&
            remoteObj.lines.length === nextData.lines.length &&
            nextData.lines.some((l, i) => l !== null && remoteObj.lines[i] === null));
        res = {
          ...res,
          mergedData: nextData,
          mergedRaw: JSON.stringify(nextData),
          localChanged: true,
          remoteMissingLines: remoteMissing,
        };
      }
      const toJob = mergeTransLineArrays(running.lines, res.mergedData.lines, false);
      if (toJob.changed) running.lines = toJob.lines;
    }
    if (res.localChanged) {
      await writeCacheText(recordId, 'trans', res.mergedRaw);
      bumpVersion(recordId);
      notify();
    }
    return res;
  }));
}
registerTransSyncMerger(mergeRemoteTransCache);

/**
 * Translate only the selected subtitle indices (each with 1–2 preceding lines as read-only context)
 * via fast-tier AI (`feature: 'speak'`), merge results monotonically back into `<id>.trans.json`,
 * leaving untouched lines as `null`, and return `{ [lineIndex]: translation }`.
 */
export const translateSelectedLines = (async (
  recordId: string,
  indices: number[],
  opts?: TranslateSelectedOpts,
): Promise<Record<number, string>> => {
  if (!recordId || opts?.signal?.aborted) return {};
  const want = [...new Set(indices.filter(i => Number.isInteger(i) && i >= 0))].sort((a, b) => a - b);
  if (want.length === 0) return {};

  const subtitleText = opts?.subtitleText ?? (await getVideoRecord(recordId))?.subtitleText;
  if (!subtitleText || opts?.signal?.aborted) return {};
  const texts = sortedSubtitleTexts(subtitleText);
  const validIdx = want.filter(i => i < texts.length);
  if (validIdx.length === 0) return {};

  const to: TransTo = opts?.to ?? defaultTransTo();
  const srt = srtOf(texts);
  await waitPendingTransPatch(recordId);
  if (opts?.signal?.aborted) return {};

  const existing: (string | null)[] = texts.map(() => null);
  const raw = await readCacheText(recordId, 'trans').catch(() => null);
  const reconciled = raw ? reconcileTransCache(raw, texts, to) : null;
  if (reconciled) {
    for (let i = 0; i < texts.length; i++) existing[i] = reconciled.lines[i];
  }
  const running = jobs.get(recordId);
  if (isMatchingTransJob(running, srt, to, texts.length)) {
    for (let i = 0; i < texts.length; i++) {
      if (existing[i] === null && running.lines[i] !== null) existing[i] = running.lines[i];
    }
  }
  const memo = memoOnly.get(memoKey(recordId, srt, to));
  if (memo && memo.length === texts.length) {
    for (let i = 0; i < texts.length; i++) if (!existing[i] && memo[i]) existing[i] = memo[i];
  }

  const result: Record<number, string> = {};
  const missing: number[] = [];
  for (const i of validIdx) {
    const hit = existing[i];
    if (hit) result[i] = hit;
    else missing.push(i);
  }
  if (missing.length === 0 || !aiRouter('speak')) return result;

  const background = opts?.background ?? true;
  const groups = batchLinesByWords(missing.map(i => texts[i]));
  const patch: Record<number, string> = {};

  for (const { start, end } of groups) {
    if (opts?.signal?.aborted) break;
    const batchIdx = missing.slice(start, end);
    try {
      const out = await askSelectedTrans(texts, batchIdx, to, { signal: opts?.signal, background }).catch(err =>
        skipOuterRetry(err)
          ? Promise.reject(err)
          : askSelectedTrans(texts, batchIdx, to, { signal: opts?.signal, background }),
      );
      if (opts?.signal?.aborted) break;
      batchIdx.forEach((li, k) => {
        const val = out[k];
        if (val) {
          patch[li] = val;
          result[li] = val;
        }
      });
    } catch {
      // Failed batch leaves those lines untranslated; speak-drill skips them without blocking practice.
    }
  }

  if (Object.keys(patch).length > 0 && !opts?.signal?.aborted) {
    // 补译途中字幕被改 / 同步换了版本：旧 texts 对不上新缓存，只返回本轮结果不写盘。
    const nowText = opts?.subtitleText ?? (await getVideoRecord(recordId).catch(() => null))?.subtitleText;
    if (nowText && srtOf(sortedSubtitleTexts(nowText)) === srt) {
      await mergeTransLines(recordId, texts, to, patch).catch(() => {});
    }
  }
  return result;
}) satisfies TranslateSelectedLines;

/**
 * When subtitle text is edited without changing line count, migrate `<id>.trans.json` in place:
 * cancel any stale in-flight translation job, update `srt` + `lineHashes`, and null only edited lines
 * so the rest of the episode's cached translations stay valid and future runs only re-translate edited lines.
 */
export function patchTransCacheOnTextEdit(
  recordId: string,
  prevTexts: string[],
  nextTexts: string[],
): Promise<boolean> {
  if (!recordId || prevTexts.length === 0 || prevTexts.length !== nextTexts.length) return Promise.resolve(false);
  const oldSrt = srtOf(prevTexts);
  const newSrt = srtOf(nextTexts);
  if (oldSrt === newSrt) return Promise.resolve(false);
  const changed: number[] = [];
  for (let i = 0; i < prevTexts.length; i++) {
    if (prevTexts[i] !== nextTexts[i]) changed.push(i);
  }
  if (changed.length === 0) return Promise.resolve(false);

  return enqueueTransPatch(recordId, async () => {
    const running = jobs.get(recordId);
    let runningTo: TransTo | null = null;
    let runningLines: (string | null)[] | null = null;
    if (running && running.srt !== newSrt) {
      if (!running.cancelled && running.srt === oldSrt && running.lines.length === nextTexts.length) {
        runningTo = running.to;
        runningLines = running.lines.slice();
      }
      running.cancelled = true;
      await running.saving.catch(() => {});
      if (runningTo && running.srt === oldSrt && running.lines.length === nextTexts.length) {
        runningLines = running.lines.slice();
      }
    }
    return withTransDiskLock(recordId, async () => {
      const raw = await readCacheText(recordId, 'trans').catch(() => null);
      const nextFile = buildEditedTransFile({
        raw, prevTexts, nextTexts, changedIndices: changed, runningTo, runningLines,
      });
      if (!nextFile) return false;
      await writeCacheText(recordId, 'trans', JSON.stringify(nextFile)).catch(() => {});
      bumpVersion(recordId);
      notify();
      return true;
    });
  });
}

// Before a record's files go to the Trash: a finishing job or patch must not write the cache back.
export async function cancelTrans(recordId: string): Promise<void> {
  const job = jobs.get(recordId);
  if (job) {
    job.cancelled = true;
    await job.saving;
  }
  await waitPendingTransPatch(recordId);
}

// Translations from the cache, plus the AI for lines still missing.
export function prepareTrans(recordId: string, texts: string[], to: TransTo): Promise<(string | null)[]> {
  const srt = srtOf(texts);
  const running = jobs.get(recordId);
  if (running && !running.cancelled && running.srt === srt && running.to === to) return running.promise;
  if (running) running.cancelled = true;
  const job: TransJob = {
    srt, to, lines: texts.map(() => null), done: 0, total: 0, failed: false,
    saving: Promise.resolve(), promise: Promise.resolve([]),
  };
  job.promise = (async () => {
    await waitPendingTransPatch(recordId);
    if (job.cancelled) return job.lines;
    const lineHashes = lineHashesOf(texts);
    const save = () => {
      if (job.cancelled) return;
      job.saving = job.saving
        .then(() => withTransDiskLock(recordId, async () => {
          if (job.cancelled) return;
          const diskRaw = await readCacheText(recordId, 'trans').catch(() => null);
          if (job.cancelled) return;
          const diskRec = diskRaw ? reconcileTransCache(diskRaw, texts, to) : null;
          const merged = diskRec ? mergeTransLineArrays(diskRec.lines, job.lines, false) : null;
          const linesToWrite = merged ? merged.lines : job.lines;
          if (!linesToWrite.some(Boolean)) return;
          const jobPulled = mergeTransLineArrays(job.lines, linesToWrite, false);
          if (jobPulled.changed) job.lines = jobPulled.lines;
          await writeCacheText(
            recordId,
            'trans',
            JSON.stringify({ v: 1, srt, to, lines: linesToWrite, lineHashes } satisfies TransCacheFile),
          );
          bumpVersion(recordId);
          if (jobPulled.changed) notify();
        }))
        .catch(() => {});
    };
    const raw = await readCacheText(recordId, 'trans').catch(() => null);
    const reconciled = raw ? reconcileTransCache(raw, texts, to) : null;
    if (reconciled) {
      job.lines = mergeTransLineArrays(job.lines, reconciled.lines, false).lines;
      if (reconciled.changed && job.lines.some(Boolean)) save();
      notify();
    }
    const missing = job.lines.flatMap((l, i) => (l === null ? [i] : []));
    if (missing.length === 0 || !aiRouter('translate')) {
      await job.saving;
      return job.lines;
    }
    const groups = batchLinesByWords(missing.map(i => texts[i]));
    job.total = groups.length;
    notify();
    // Saves serialize through diskLocks and merge with disk, so concurrent partial writes are never lost.
    await Promise.all(groups.map(({ start, end }) => withAiSlot('cloze', async () => {
      if (job.cancelled) return;
      const idx = missing.slice(start, end);
      const batch = idx.map(i => texts[i]);
      try {
        const out = await askBatchTrans(batch, to).catch(err => (skipOuterRetry(err) ? Promise.reject(err) : askBatchTrans(batch, to)));
        if (job.cancelled) return;
        const next = job.lines.slice();
        let anyNew = false;
        idx.forEach((li, k) => {
          if (out[k] !== null && next[li] === null) {
            next[li] = out[k];
            anyNew = true;
          }
        });
        job.lines = next;
        if (anyNew) save();
      } catch {
        if (!job.cancelled) job.failed = true; // those lines stay null
      }
      job.done++;
      notify();
    }, () => true)));
    await job.saving;
    return job.lines;
  })().finally(() => {
    if (jobs.get(recordId) === job) jobs.delete(recordId);
    notify();
  });
  jobs.set(recordId, job);
  notify();
  return job.promise;
}
