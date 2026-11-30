import { aiRouter } from '../utils/aiConfig';
import { AiError, chat } from '../utils/aiClient';
import { withAiSlot } from '../utils/aiLimit';
import { batchLinesByWords, extractLines, hashSrt } from '../utils/aiDrills';
import { readCacheText, writeCacheText } from '../utils/desktop';

// The reader's folded translation: one line of the user's UI language per subtitle
// line, asked once per video and kept in ~/Movies/LinguaClip/<id>.trans.json. A
// background job per video like levelPrep.ts; lines whose batch failed stay null
// (asked again next time). Saved after every batch, so leaving early keeps what came.

const REQUEST_TIMEOUT_MS = 90_000;

export type TransTo = 'zh' | 'en';
export type TransCacheFile = { v: 1; srt: string; to: TransTo; lines: (string | null)[]; lineHashes?: string[] };

const srtOf = (texts: string[]) => hashSrt(texts.join('\n'));
const lineHashesOf = (texts: string[]) => texts.map(t => hashSrt(t));

// Translations that came ready-made (a starter episode, docs/starter.md), saved as if asked for.
export const writeTransCache = (recordId: string, texts: string[], to: TransTo, lines: (string | null)[]): Promise<void> =>
  writeCacheText(
    recordId,
    'trans',
    JSON.stringify({ v: 1, srt: srtOf(texts), to, lines, lineHashes: lineHashesOf(texts) } satisfies TransCacheFile),
  );

// Throws when the payload is not a lines array of the right length (batch retry).
export function parseTransResponse(content: string, n: number): (string | null)[] {
  const lines = extractLines(content);
  if (lines.length !== n) throw new Error('lines length mismatch');
  return lines.map(l => (typeof l === 'string' && l.trim() ? l.trim() : null));
}

export function parseTransCache(raw: string, srt: string, to: TransTo, n: number): (string | null)[] | null {
  try {
    const data = JSON.parse(raw) as TransCacheFile;
    if (data?.v !== 1 || data.srt !== srt || data.to !== to || !Array.isArray(data.lines) || data.lines.length !== n) return null;
    return data.lines.map(l => (typeof l === 'string' && l ? l : null));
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
  texts: string[],
  to: TransTo,
): { lines: (string | null)[]; changed: boolean } | null {
  const srt = srtOf(texts);
  try {
    const data = JSON.parse(raw) as TransCacheFile;
    if (data?.v !== 1 || data.to !== to || !Array.isArray(data.lines) || data.lines.length !== texts.length) {
      return null;
    }
    const cleanLines = data.lines.map(l => (typeof l === 'string' && l ? l : null));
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

/** True only when an in-flight translation job matches the current subtitle hash, target language, and line count. */
export const isMatchingTransJob = (
  job: TransJob | undefined,
  srt: string,
  to: TransTo,
  lineCount: number,
): job is TransJob =>
  !!job && !job.cancelled && job.srt === srt && job.to === to && job.lines.length === lineCount;

/** Immediately nulls displayed translations for edited lines while preserving untouched lines. */
export function nullEditedTrans(
  cur: (string | null)[] | null,
  prevTexts: string[],
  nextTexts: string[],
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

export function transPrompt(texts: string[], to: TransTo): string {
  const lang = to === 'zh' ? '简体中文' : 'English';
  return `下面是一段视频的连续字幕，共 ${texts.length} 句，每行是「序号<TAB>原文」。请把每句翻译成${lang}，给语言学习者对照理解用：意思准确、口语自然，结合上下文，不加解释。

只输出 JSON：{"lines":["…","…",...]}
- lines 的长度必须等于 ${texts.length}，第 n 项是第 n 句的译文。
- JSON 以外不要输出任何文字。

${texts.map((t, i) => `${i}\t${t.replace(/\s+/g, ' ')}`).join('\n')}`;
}

const skipOuterRetry = (err: unknown): boolean =>
  err instanceof AiError && (err.code === 'no_config' || err.code === 'daily_cap' || err.code === 'aborted' || err.code === 'http');

async function askOnce(texts: string[], to: TransTo): Promise<(string | null)[]> {
  const { content } = await chat({
    feature: 'translate',
    messages: [{ role: 'user', content: transPrompt(texts, to) }],
    timeoutMs: REQUEST_TIMEOUT_MS,
    retries: 1,
  });
  return parseTransResponse(content, texts.length);
}

// `lines` fills in as batches arrive; `failed` = some batch gave up this run.
export type TransJob = { srt: string; to: TransTo; lines: (string | null)[]; done: number; total: number; failed: boolean; cancelled?: boolean; saving: Promise<void>; promise: Promise<(string | null)[]> };
const jobs = new Map<string, TransJob>();
const pendingPatches = new Map<string, Promise<unknown>>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());

export const getTransJob = (recordId: string): TransJob | undefined => jobs.get(recordId);

export function subscribeTrans(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export const waitPendingTransPatch = (recordId: string): Promise<void> =>
  (pendingPatches.get(recordId) ?? Promise.resolve()).then(() => {}, () => {});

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

  const prevTask = pendingPatches.get(recordId) ?? Promise.resolve();
  const task: Promise<boolean> = prevTask.catch(() => {}).then(async () => {
    const running = jobs.get(recordId);
    const oldHashes = lineHashesOf(prevTexts);
    const nextHashes = lineHashesOf(nextTexts);
    let runningTo: TransTo | null = null;
    let runningLines: (string | null)[] | null = null;
    if (running && running.srt !== newSrt) {
      if (!running.cancelled && running.srt === oldSrt && running.lines.length === nextTexts.length) {
        runningTo = running.to;
        runningLines = running.lines.slice();
      }
      running.cancelled = true;
      await running.saving.catch(() => {});
      // Re-snapshot in case a batch landed right before cancellation (running.lines is never cleared).
      if (runningTo && running.srt === oldSrt && running.lines.length === nextTexts.length) {
        runningLines = running.lines.slice();
      }
    }
    const raw = await readCacheText(recordId, 'trans').catch(() => null);
    let data: TransCacheFile | null = null;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as TransCacheFile;
        if (
          parsed?.v === 1 &&
          (parsed.to === 'zh' || parsed.to === 'en') &&
          Array.isArray(parsed.lines) &&
          parsed.lines.length === nextTexts.length
        ) {
          data = parsed;
        }
      } catch { /* ignore unreadable cache */ }
    }
    const hasRunningContent = !!runningLines && runningLines.some((l, i) => typeof l === 'string' && !!l && prevTexts[i] === nextTexts[i]);
    const targetTo: TransTo | null = hasRunningContent ? runningTo : (data?.to ?? runningTo);
    if (!targetTo) return false;

    let patchedLines: (string | null)[] | null = null;
    if (data && data.to === targetTo) {
      if (data.srt === oldSrt) {
        patchedLines = data.lines.map(l => (typeof l === 'string' && l ? l : null));
        for (const i of changed) patchedLines[i] = null;
      } else if (Array.isArray(data.lineHashes) && data.lineHashes.length === nextTexts.length) {
        patchedLines = data.lines.map((l, i) => (data.lineHashes![i] === nextHashes[i] && typeof l === 'string' && l ? l : null));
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
    if (!patchedLines) return false;
    const nextFile: TransCacheFile = { v: 1, srt: newSrt, to: targetTo, lines: patchedLines, lineHashes: nextHashes };
    await writeCacheText(recordId, 'trans', JSON.stringify(nextFile)).catch(() => {});
    notify();
    return true;
  });
  const tracked = task.finally(() => {
    if (pendingPatches.get(recordId) === tracked) pendingPatches.delete(recordId);
  });
  pendingPatches.set(recordId, tracked);
  return task;
}

// Before a record's files go to the Trash: a finishing job must not write the cache back.
export async function cancelTrans(recordId: string): Promise<void> {
  const job = jobs.get(recordId);
  if (!job) return;
  job.cancelled = true;
  await job.saving;
}

// Translations from the cache, plus the AI for lines still missing.
export function prepareTrans(recordId: string, texts: string[], to: TransTo): Promise<(string | null)[]> {
  const srt = srtOf(texts);
  const running = jobs.get(recordId);
  if (running && !running.cancelled && running.srt === srt && running.to === to) return running.promise;
  if (running) running.cancelled = true;
  const job: TransJob = { srt, to, lines: texts.map(() => null), done: 0, total: 0, failed: false, saving: Promise.resolve(), promise: Promise.resolve([]) };
  job.promise = (async () => {
    await waitPendingTransPatch(recordId);
    if (job.cancelled) return job.lines;
    const lineHashes = lineHashesOf(texts);
    const save = () => {
      if (job.cancelled) return;
      const text = JSON.stringify({ v: 1, srt, to, lines: job.lines, lineHashes } satisfies TransCacheFile);
      job.saving = job.saving.then(() => (job.cancelled ? undefined : writeCacheText(recordId, 'trans', text))).catch(() => {});
    };
    const raw = await readCacheText(recordId, 'trans').catch(() => null);
    const reconciled = raw ? reconcileTransCache(raw, texts, to) : null;
    if (reconciled) {
      job.lines = reconciled.lines;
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
    // Saves run one after another, each writing the whole file as it stands.
    await Promise.all(groups.map(({ start, end }) => withAiSlot('cloze', async () => {
      if (job.cancelled) return;
      const idx = missing.slice(start, end);
      const batch = idx.map(i => texts[i]);
      try {
        const out = await askOnce(batch, to).catch(err => (skipOuterRetry(err) ? Promise.reject(err) : askOnce(batch, to)));
        if (job.cancelled) return;
        job.lines = job.lines.slice();
        idx.forEach((li, k) => { job.lines[li] = out[k]; });
        if (out.some(Boolean)) save();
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
