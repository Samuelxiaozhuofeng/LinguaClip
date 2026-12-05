// 看图学词 AI 生图任务调度与防重复计费状态机：建卡写 gen、异步先落盘再轮询、重启续查、删卡丢弃、落盘后自动接识图。
import type { VideoRecord } from '../../types';
import { pictureImportBytes } from '../desktop';
import type { DictLang } from '../dictionary';
import { getLang, type Lang } from '../i18n';
import { deleteVideoRecord } from '../videoStorage';
import { isVisionReady, resolveGenConfig, resolveGenPollConfig } from './config';
import {
  buildGenPrompt,
  GenError,
  isSyncDashScopeModel,
  pollPictureGen,
  submitPictureGen,
  type FetchLike,
  type GenConfig,
  type GenLevel,
  type GenTaskRef,
} from './gen';
import { DEFAULT_GEN_TIMEOUT_MS } from './gen/http';
import { encodePicErr, encodePictureError } from './errors';
import { notifyPictureJobs, runDetectJob, type DetectJobResult } from './jobs';
import { createPictureRecord, getPictureRecord, listPictureRecords, updatePictureData } from './store';

export type GenJobProgress =
  | { stage: 'generating'; record: VideoRecord }
  | { stage: 'detecting'; record: VideoRecord };

export type GenJobResult =
  | { status: 'done'; record: VideoRecord; detect: DetectJobResult | null }
  | { status: 'rejected'; error: string }
  | { status: 'unknown'; record: VideoRecord; error: string }
  | { status: 'failed'; record: VideoRecord; error: string }
  | { status: 'missing' };

export interface GenJobDeps {
  uiLang?: Lang;
  genConfig?: GenConfig;
  pollConfig?: Pick<GenConfig, 'protocol' | 'baseUrl' | 'apiKey'>;
  fetch?: FetchLike;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxPolls?: number;
  importBytes?: (b64: string) => Promise<{ name: string; w: number; h: number }>;
  runDetect?: (id: string) => Promise<DetectJobResult>;
  onProgress?: (p: GenJobProgress) => void;
  /** Internal / test flag to force recovery scan even if already run once in this session. */
  force?: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_MAX_POLLS = 90;

const activeGen = new Map<string, Promise<GenJobResult>>();
const cancelledIds = new Set<string>();
let recoveredOnce = false;

export function isGeneratingPicture(id: string): boolean {
  return activeGen.has(id);
}

/** Stop polling a picture record ONLY when the user deletes it (never called on page/modal close). */
export function cancelGenPolling(id: string): void {
  cancelledIds.add(id);
  notifyPictureJobs();
}

/** Test-only helper to simulate a fresh app restart while keeping IndexedDB state intact. */
export function resetGenJobsForTest(): void {
  activeGen.clear();
  cancelledIds.clear();
  recoveredOnce = false;
}

function bytesToBase64(bytes: Uint8Array): string {
  const btoaFn = (globalThis as { btoa?: (s: string) => string }).btoa;
  if (typeof btoaFn === 'function') {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoaFn(bin);
  }
  const Buf = (globalThis as { Buffer?: { from(v: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (Buf) return Buf.from(bytes).toString('base64');
  throw new Error('no base64 encoder available');
}

function isAsyncSubmit(cfg: GenConfig): boolean {
  if (cfg.protocol === 'flux') return true;
  if (cfg.protocol === 'dashscope') return !isSyncDashScopeModel(cfg.model, cfg.dashscopeAsync);
  return false;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function markGenState(
  id: string,
  state: 'unknown' | 'failed',
  error: string,
): Promise<VideoRecord | null> {
  const updated = await updatePictureData(id, cur => {
    if (cur.image || !cur.gen) return null;
    return { ...cur, gen: { ...cur.gen, state, error } };
  });
  notifyPictureJobs();
  return updated;
}

async function finalizeGeneratedImage(
  id: string,
  bytes: Uint8Array,
  deps: GenJobDeps,
): Promise<GenJobResult> {
  if (cancelledIds.has(id)) return { status: 'missing' };
  const before = await getPictureRecord(id);
  if (!before?.picture) return { status: 'missing' };

  let imported: { name: string; w: number; h: number };
  try {
    const importer = deps.importBytes ?? pictureImportBytes;
    imported = await importer(bytesToBase64(bytes));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const errCode = encodePicErr('gen_save_failed', msg);
    const updated = await markGenState(id, 'failed', errCode);
    return updated ? { status: 'failed', record: updated, error: errCode } : { status: 'missing' };
  }

  if (cancelledIds.has(id)) return { status: 'missing' };

  const saved = await updatePictureData(id, cur => {
    if (cur.image) return null;
    const { gen: _clearGen, ...rest } = cur;
    return { ...rest, image: imported.name };
  });
  if (!saved || cancelledIds.has(id)) {
    notifyPictureJobs();
    return { status: 'missing' };
  }

  notifyPictureJobs();
  deps.onProgress?.({ stage: 'detecting', record: saved });

  let detect: DetectJobResult | null = null;
  if (deps.runDetect) {
    detect = await deps.runDetect(id);
  } else if (isVisionReady()) {
    detect = await runDetectJob(id, { uiLang: deps.uiLang ?? getLang(), background: true });
  }

  if (cancelledIds.has(id)) return { status: 'missing' };
  const fresh = await getPictureRecord(id);
  if (!fresh) return { status: 'missing' };
  notifyPictureJobs();
  return { status: 'done', record: fresh, detect };
}

async function pollExistingTask(
  id: string,
  pollCfg: Pick<GenConfig, 'protocol' | 'baseUrl' | 'apiKey'>,
  ref: GenTaskRef,
  deps: GenJobDeps,
): Promise<GenJobResult> {
  const intervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPolls = deps.maxPolls ?? DEFAULT_MAX_POLLS;

  for (let i = 0; i < maxPolls; i++) {
    if (i > 0) await sleep(intervalMs);
    if (cancelledIds.has(id)) return { status: 'missing' };

    const rec = await getPictureRecord(id);
    if (!rec?.picture) return { status: 'missing' };
    if (rec.picture.image) return { status: 'done', record: rec, detect: null };

    try {
      const polled = await pollPictureGen(pollCfg, ref, {
        fetch: deps.fetch,
        timeoutMs: deps.timeoutMs,
      });
      if (cancelledIds.has(id)) return { status: 'missing' };
      if (polled.done === true && 'bytes' in polled) {
        return await finalizeGeneratedImage(id, polled.bytes, deps);
      }
    } catch (err) {
      if (cancelledIds.has(id)) return { status: 'missing' };
      const msg = encodePictureError(err);
      const updated = await markGenState(id, 'failed', msg);
      return updated ? { status: 'failed', record: updated, error: msg } : { status: 'missing' };
    }
  }

  const errCode = encodePicErr('gen_poll_timeout');
  const updated = await markGenState(id, 'failed', errCode);
  return updated ? { status: 'failed', record: updated, error: errCode } : { status: 'missing' };
}

async function runSubmitAndPoll(
  id: string,
  cfg: GenConfig,
  prompt: string,
  deleteOnReject: boolean,
  deps: GenJobDeps,
): Promise<GenJobResult> {
  try {
    const submitted = await submitPictureGen(cfg, prompt, {
      fetch: deps.fetch,
      timeoutMs: deps.timeoutMs ?? DEFAULT_GEN_TIMEOUT_MS,
    });
    if (cancelledIds.has(id)) return { status: 'missing' };

    if (submitted.done === true && 'bytes' in submitted) {
      return await finalizeGeneratedImage(id, submitted.bytes, deps);
    }

    const taskId = 'taskId' in submitted ? submitted.taskId : undefined;
    const pollUrl = 'pollUrl' in submitted ? submitted.pollUrl : undefined;

    // Red line (§2.3): persist taskId / pollUrl immediately BEFORE starting to poll.
    const persisted = await updatePictureData(id, cur => {
      if (cur.image) return null;
      const prev = cur.gen;
      return {
        ...cur,
        gen: {
          proto: prev?.proto ?? cfg.protocol,
          prompt: prev?.prompt ?? prompt,
          at: prev?.at ?? Date.now(),
          state: 'polling',
          ...(taskId ? { taskId } : {}),
          ...(pollUrl ? { pollUrl } : {}),
        },
      };
    });
    if (!persisted || cancelledIds.has(id)) return { status: 'missing' };
    notifyPictureJobs();

    return await pollExistingTask(
      id,
      { protocol: cfg.protocol, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey },
      { taskId, pollUrl },
      deps,
    );
  } catch (err) {
    if (cancelledIds.has(id)) return { status: 'missing' };
    const exists = await getPictureRecord(id);
    if (!exists?.picture) return { status: 'missing' };

    const msg = encodePictureError(err);
    if (err instanceof GenError && err.kind === 'rejected') {
      if (deleteOnReject) {
        await deleteVideoRecord(id).catch(() => {});
        notifyPictureJobs();
        return { status: 'rejected', error: msg };
      }
      const updated = await markGenState(id, 'failed', msg);
      return updated ? { status: 'failed', record: updated, error: msg } : { status: 'missing' };
    }

    const nextState: 'unknown' | 'failed' = isAsyncSubmit(cfg) ? 'unknown' : 'failed';
    const updated = await markGenState(id, nextState, msg);
    if (!updated) return { status: 'missing' };
    return nextState === 'unknown'
      ? { status: 'unknown', record: updated, error: msg }
      : { status: 'failed', record: updated, error: msg };
  }
}

function trackGenJob(id: string, work: () => Promise<GenJobResult>): Promise<GenJobResult> {
  const existing = activeGen.get(id);
  if (existing) return existing;
  cancelledIds.delete(id);
  const promise = (async () => {
    try {
      return await work();
    } finally {
      if (activeGen.get(id) === promise) activeGen.delete(id);
      notifyPictureJobs();
    }
  })();
  activeGen.set(id, promise);
  notifyPictureJobs();
  return promise;
}

/**
 * Start a brand-new AI image generation job (docs/picture.md §2.3):
 * - Immediately creates the shelf record with `picture.gen.state = 'submitting'`.
 * - Persists async `taskId` / `pollUrl` before polling; never cancels on modal/page close.
 * - On `rejected`, deletes the newly created record and returns `{ status: 'rejected', error }`.
 * - On `unknown` / timeout, marks record without auto-retrying so user is never double-billed.
 * - On image saved, clears `gen` and automatically chains `runDetectJob`.
 */
export async function startGenJob(
  input: { topic: string; lang: DictLang; level: GenLevel; uiLang?: Lang },
  deps: GenJobDeps = {},
): Promise<GenJobResult> {
  const cfg = deps.genConfig ?? resolveGenConfig();
  if (!cfg) {
    return { status: 'rejected', error: encodePicErr('gen_need_config') };
  }
  const topic = input.topic.trim();
  if (!topic) {
    return { status: 'rejected', error: encodePicErr('gen_need_topic') };
  }

  const prompt = buildGenPrompt(topic, input.level);
  const created = await createPictureRecord({
    lang: input.lang,
    displayName: topic,
    topic,
    level: input.level,
    gen: {
      proto: cfg.protocol,
      prompt,
      at: Date.now(),
      state: 'submitting',
    },
  });
  notifyPictureJobs();
  deps.onProgress?.({ stage: 'generating', record: created });

  return trackGenJob(created.id, () =>
    runSubmitAndPoll(created.id, cfg, prompt, true, { ...deps, uiLang: input.uiLang ?? deps.uiLang }),
  );
}

/**
 * Resume polling an existing async generation task ("重试" = check original task first, NEVER re-submit).
 */
export async function resumeGenJob(id: string, deps: GenJobDeps = {}): Promise<GenJobResult> {
  const existing = activeGen.get(id);
  if (existing) return existing;

  const rec = await getPictureRecord(id);
  if (!rec?.picture) return { status: 'missing' };
  if (rec.picture.image) return { status: 'done', record: rec, detect: null };

  const gen = rec.picture.gen;
  if (!gen || (!gen.taskId && !gen.pollUrl)) {
    return { status: 'unknown', record: rec, error: gen?.error || encodePicErr('gen_unknown') };
  }

  const pollCfg = deps.pollConfig ?? resolveGenPollConfig(gen.proto);
  if (!pollCfg) {
    const errCode = encodePicErr('gen_poll_need_config');
    const updated = await markGenState(id, 'failed', errCode);
    return updated ? { status: 'failed', record: updated, error: errCode } : { status: 'missing' };
  }

  const switched = await updatePictureData(id, cur => {
    if (cur.image || !cur.gen) return null;
    const { error: _dropErr, ...restGen } = cur.gen;
    return { ...cur, gen: { ...restGen, state: 'polling' } };
  });
  if (!switched) return { status: 'missing' };

  return trackGenJob(id, () =>
    pollExistingTask(id, pollCfg, { taskId: gen.taskId, pollUrl: gen.pollUrl }, deps),
  );
}

/**
 * Explicitly start a new billable generation request for an existing failed/unknown scene ("重新生成").
 */
export async function regeneratePicture(id: string, deps: GenJobDeps = {}): Promise<GenJobResult> {
  const existing = activeGen.get(id);
  if (existing) return existing;

  const cfg = deps.genConfig ?? resolveGenConfig();
  if (!cfg) {
    return { status: 'rejected', error: encodePicErr('gen_need_config') };
  }

  const rec = await getPictureRecord(id);
  if (!rec?.picture) return { status: 'missing' };
  if (rec.picture.image) return { status: 'done', record: rec, detect: null };

  const prompt = rec.picture.gen?.prompt || buildGenPrompt(rec.picture.topic || rec.displayName, rec.picture.level);
  const reset = await updatePictureData(id, cur => {
    if (cur.image) return null;
    return {
      ...cur,
      gen: {
        proto: cfg.protocol,
        prompt,
        at: Date.now(),
        state: 'submitting',
      },
    };
  });
  if (!reset) return { status: 'missing' };

  return trackGenJob(id, () => runSubmitAndPoll(id, cfg, prompt, false, deps));
}

/**
 * Called once at App startup (hooks/usePictureJobs.ts):
 * - Records still in `polling` with `taskId`/`pollUrl` resume polling the original task.
 * - Records stuck in `submitting` (window closed / network lost before taskId saved) are marked
 *   `state: 'unknown'` ("受理情况未知（可能已计费）") and NEVER auto-resubmitted.
 */
export async function recoverPictureGenJobs(deps: GenJobDeps = {}): Promise<void> {
  if (recoveredOnce && !deps.force) return;
  recoveredOnce = true;

  const pics = await listPictureRecords().catch(() => []);
  const resumed: Promise<unknown>[] = [];

  for (const rec of pics) {
    if (!rec.picture || rec.picture.image) continue;
    const gen = rec.picture.gen;
    if (!gen || activeGen.has(rec.id)) continue;

    if (gen.state === 'submitting') {
      await updatePictureData(rec.id, cur => {
        if (cur.image || cur.gen?.state !== 'submitting') return null;
        return {
          ...cur,
          gen: { ...cur.gen, state: 'unknown', error: encodePicErr('gen_unknown') },
        };
      }).catch(() => {});
      notifyPictureJobs();
    } else if (gen.state === 'polling') {
      if (gen.taskId || gen.pollUrl) {
        resumed.push(resumeGenJob(rec.id, deps));
      } else {
        await updatePictureData(rec.id, cur => {
          if (cur.image || cur.gen?.state !== 'polling') return null;
          return {
            ...cur,
            gen: { ...cur.gen, state: 'unknown', error: encodePicErr('gen_unknown') },
          };
        }).catch(() => {});
        notifyPictureJobs();
      }
    }
  }

  if (resumed.length) {
    await Promise.allSettled(resumed);
  }
}
