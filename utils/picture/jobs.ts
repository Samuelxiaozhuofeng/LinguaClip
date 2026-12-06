// 看图学词后台任务调度（识图单活、按 rev 合并防覆盖、单框/补释义按图+slot+词核对；生图调度在 genJobs.ts 共用同一订阅总线）。
import type { PictureBox, PictureItem, VideoRecord } from '../../types';
import type { VisionEndpoint } from '../aiClient';
import { pictureB64 } from '../desktop';
import { getLang, t, type Lang } from '../i18n';
import { getAllCards } from '../review';
import type { BoxFormat } from './boxes';
import { defaultDetectQueue, type DetectQueueItemInput, type DetectQueueOptions, type DetectQueueSnapshot } from './detectQueue';
import { encodePictureError } from './errors';
import { applyDetectedPicture, getPictureRecord, getPictureRecordStrict, updatePictureData } from './store';
import { cancelPrewarm, prewarmPictureVoices } from './prewarmVoice';
import { detectPictureImage, detectSingleBox, fillItemMeanings } from './vision';
import { filterIgnoredItems, ignoredWordsForPrompt } from './ignore';

const normWord = (w: string) => w.normalize('NFC').trim().toLowerCase();
const sameBox = (a: PictureBox, b: PictureBox) =>
  a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

interface ActiveDetect {
  controller: AbortController;
  promise: Promise<DetectJobResult>;
}

export type DetectJobResult =
  | { status: 'applied'; record: VideoRecord; ignored?: number }
  | { status: 'stale' }
  | { status: 'missing' }
  | { status: 'error'; error: string }
  | { status: 'aborted' };

const runningDetect = new Map<string, ActiveDetect>();
const runningFill = new Set<string>();
const notices = new Map<string, string>();
const listeners = new Set<() => void>();
let jobsVersion = 0;

// Cross-entrypoint serial slot (FIFO concurrency=1 across batch queue, manual redetect, and frameSnap).
let slotBusy = false;
const slotWaitingIds = new Set<string>();
const slotWaiters: Array<{ resolved: boolean; grant: () => void }> = [];

function acquireDetectSlot(id: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (!slotBusy) {
    slotBusy = true;
    return Promise.resolve(true);
  }
  slotWaitingIds.add(id);
  return new Promise<boolean>(resolve => {
    const waiter = {
      resolved: false,
      grant: () => {
        if (waiter.resolved) return;
        waiter.resolved = true;
        slotWaitingIds.delete(id);
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      },
    };
    const onAbort = () => {
      if (waiter.resolved) return;
      waiter.resolved = true;
      slotWaitingIds.delete(id);
      const idx = slotWaiters.indexOf(waiter);
      if (idx >= 0) slotWaiters.splice(idx, 1);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    slotWaiters.push(waiter);
  });
}

function cancelWaitingDetectSlot(id: string): boolean {
  if (!slotWaitingIds.has(id)) return false;
  const active = runningDetect.get(id);
  if (!active) return false;
  runningDetect.delete(id);
  active.controller.abort();
  emitJobs();
  return true;
}

function releaseDetectSlot(): void {
  const next = slotWaiters.shift();
  if (next) {
    next.grant();
    return;
  }
  slotBusy = false;
}

function emitJobs(): void {
  jobsVersion++;
  for (const fn of listeners) {
    try { fn(); } catch { /* isolate UI subscribers */ }
  }
}

export function subscribePictureJobs(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function notifyPictureJobs(): void {
  emitJobs();
}

export function getPictureJobsVersion(): number {
  return jobsVersion;
}

export function isDetectingPicture(id: string): boolean {
  return runningDetect.has(id);
}

export function isFillingSlot(id: string, slot: number): boolean {
  return runningFill.has(`${id}:${slot}`);
}

export function getDetectNotice(id: string): string | null {
  return notices.get(id) ?? null;
}

export function clearDetectNotice(id: string): void {
  if (notices.delete(id)) emitJobs();
}

export function cancelDetectJob(id: string): void {
  const removed = defaultDetectQueue.remove(id);
  const active = runningDetect.get(id);
  if (active) {
    runningDetect.delete(id);
    active.controller.abort();
    emitJobs();
  }
  if (notices.delete(id) && !removed && !active) emitJobs();
}

// Queued = not yet talking to the AI: still in the batch queue, or started but waiting for the single vision slot.
export function isQueuedDetect(id: string): boolean {
  return defaultDetectQueue.isQueued(id) || slotWaitingIds.has(id);
}

export function getDetectQueueSnapshot(): DetectQueueSnapshot {
  return defaultDetectQueue.getSnapshot();
}

export function enqueueDetectJobs(
  items: readonly (string | DetectQueueItemInput)[],
  opts?: DetectQueueOptions,
): Promise<DetectJobResult[]> {
  return defaultDetectQueue.enqueue(items, opts);
}

export function cancelPendingDetectQueue(): number {
  return defaultDetectQueue.cancelPending();
}

export function dismissDetectQueue(): void {
  defaultDetectQueue.dismiss();
}

export function resetDetectQueueForTest(): void {
  defaultDetectQueue.reset();
}

/**
 * Run AI object detection for a picture record.
 * - Single-flight per picture id (in-memory only; never stored in IDB).
 * - If already waiting in the sequential detect queue, reuses that queued promise without double-charging.
 * - Captures `rev` and `image` before request; if `rev` changed while in-flight,
 *   discards result and records a non-blocking stale notice.
 * - If record was deleted or image replaced, silently discards.
 * - On failure, writes `picture.detect.error` without clearing existing items.
 */
export function runDetectJob(
  id: string,
  opts?: {
    uiLang?: Lang;
    endpoint?: VisionEndpoint;
    boxFormat?: BoxFormat;
    readImageB64?: (imageName: string, maxSide: number) => Promise<string>;
    background?: boolean;
  },
): Promise<DetectJobResult> {
  const existing = runningDetect.get(id);
  if (existing) return existing.promise;
  const queued = defaultDetectQueue.getPromise(id);
  if (queued) return queued;
  return runDetectJobDirect(id, opts);
}

function runDetectJobDirect(
  id: string,
  opts?: {
    uiLang?: Lang;
    endpoint?: VisionEndpoint;
    boxFormat?: BoxFormat;
    readImageB64?: (imageName: string, maxSide: number) => Promise<string>;
    background?: boolean;
  },
): Promise<DetectJobResult> {
  const existing = runningDetect.get(id);
  if (existing) return existing.promise;

  const controller = new AbortController();
  const promise = (async (): Promise<DetectJobResult> => {
    let acquired = false;
    let expectedImage: string | null = null;
    try {
      acquired = await acquireDetectSlot(id, controller.signal);
      if (!acquired || controller.signal.aborted) return { status: 'aborted' };

      const startRec = await getPictureRecordStrict(id);
      if (controller.signal.aborted) return { status: 'aborted' };
      if (!startRec?.picture?.image || !startRec.lang) {
        return { status: 'missing' };
      }
      expectedImage = startRec.picture.image;
      const startRev = startRec.picture.rev;
      const lang = startRec.lang;
      const level = startRec.picture.level;
      const sourceLine = startRec.picture.source?.line;

      notices.delete(id);
      // A new detection starts: the old items' voice queue, progress and "N not fetched" note go now.
      cancelPrewarm(id);
      // Clear previous detect error without bumping rev.
      if (startRec.picture.detect?.error) {
        await updatePictureData(id, cur => {
          if (cur.image !== expectedImage) return null;
          const { detect: _drop, ...rest } = cur;
          return rest;
        }).catch(() => {});
      }
      emitJobs();

      const readB64 = opts?.readImageB64 ?? pictureB64;
      const b64 = await readB64(expectedImage, 1024);
      if (controller.signal.aborted) return { status: 'aborted' };

      const detected = await detectPictureImage(b64, {
        lang,
        uiLang: opts?.uiLang ?? getLang(),
        level,
        endpoint: opts?.endpoint,
        boxFormat: opts?.boxFormat,
        signal: controller.signal,
        background: opts?.background,
        avoidWords: ignoredWordsForPrompt(lang),
        sourceLine,
      });
      if (controller.signal.aborted) return { status: 'aborted' };

      const cards = await getAllCards().catch(() => []);
      const cardSlots = new Set<number>();
      for (const c of cards) {
        if (c.deck === 'word' && c.videoId === id && c.start >= 0) cardSlots.add(c.start);
      }

      // docs/picture.md「不要的词」: the local ignore list (read now, after the request) is the guarantee,
      // except words this picture already has a review card for (mergeDetected would otherwise mark them gone).
      const cardWords = new Set(startRec.picture.items.filter(it => cardSlots.has(it.slot)).map(it => normWord(it.word)));
      const filtered = filterIgnoredItems(detected.items.filter(it => !cardWords.has(normWord(it.word))), lang);
      const dropped = filtered.dropped;
      const kept = detected.items.filter(it => cardWords.has(normWord(it.word)) || filtered.kept.includes(it));

      if (kept.length === 0 && dropped.length > 0) {
        // Everything found is on the ignore list: keep the picture exactly as it is (an empty merge would
        // wipe uncarded items and mark carded ones gone on 重新识别).
        const cur = await getPictureRecord(id);
        if (!cur?.picture || cur.picture.image !== expectedImage) return { status: 'missing' };
        notices.set(id, t('picture.allIgnored', { n: dropped.length }));
        return { status: 'applied', record: cur, ignored: dropped.length };
      }

      const applied = await applyDetectedPicture(id, kept, startRev, cardSlots, expectedImage);
      if (applied.status === 'applied') {
        notices.delete(id);
        // Opt-in (docs/picture.md「找出物品后提前准备发音」): fire-and-forget, never blocks the result.
        prewarmPictureVoices(applied.record);
        return { status: 'applied', record: applied.record, ignored: dropped.length };
      }
      if (applied.status === 'stale') {
        // Only show stale notice if the record still exists with the same image (user edited boxes).
        const cur = await getPictureRecord(id);
        if (cur?.picture?.image === expectedImage) {
          notices.set(id, t('picture.detectStale'));
        }
        return { status: 'stale' };
      }
      return { status: 'missing' };
    } catch (err) {
      if (controller.signal.aborted) return { status: 'aborted' };
      const message = encodePictureError(err);
      // Persist error code only if record still exists and still points to the same image; never clear existing items.
      if (expectedImage) {
        await updatePictureData(id, cur => {
          if (cur.image !== expectedImage) return null;
          return { ...cur, detect: { error: message } };
        }).catch(() => {});
      }
      return { status: 'error', error: message };
    } finally {
      if (acquired) releaseDetectSlot();
      if (runningDetect.get(id)?.controller === controller) {
        runningDetect.delete(id);
      }
      emitJobs();
    }
  })();

  runningDetect.set(id, { controller, promise });
  emitJobs();
  return promise;
}

defaultDetectQueue.configure({
  run: runDetectJobDirect,
  isRunning: isDetectingPicture,
  getRunningPromise: id => runningDetect.get(id)?.promise ?? null,
  getRecordName: async id => (await getPictureRecord(id))?.displayName ?? null,
  cancelIfWaiting: cancelWaitingDetectSlot,
  notify: emitJobs,
});

/**
 * Background-fill blank meanings / sentenceMeanings (e.g. built-in packs under English UI).
 * Verifies same image + same slot + same word before writing, and only fills still-blank fields.
 */
export async function runFillBlankMeaningsJob(
  id: string,
  opts?: { uiLang?: Lang; endpoint?: VisionEndpoint; signal?: AbortSignal; background?: boolean },
): Promise<boolean> {
  const key = `${id}:blank`;
  if (runningFill.has(key)) return false;
  const startRec = await getPictureRecord(id);
  if (!startRec?.picture?.image || !startRec.lang) return false;

  const expectedImage = startRec.picture.image;
  const targets = startRec.picture.items
    .filter(it => !it.gone && it.word.trim() && (!it.meaning.trim() || (!!it.sentence?.trim() && !it.sentenceMeaning?.trim())))
    .map(it => ({ slot: it.slot, word: it.word.trim(), sentence: it.sentence?.trim() }));
  if (!targets.length) return false;

  runningFill.add(key);
  emitJobs();
  try {
    const filled = await fillItemMeanings(targets, {
      lang: startRec.lang,
      uiLang: opts?.uiLang ?? getLang(),
      endpoint: opts?.endpoint,
      signal: opts?.signal,
      background: opts?.background ?? true,
    });
    if (!filled.size) return false;

    const snapshotBySlot = new Map(targets.map(x => [x.slot, normWord(x.word)]));
    let wrote = false;
    await updatePictureData(id, cur => {
      if (cur.image !== expectedImage) return null;
      let changed = false;
      const items: PictureItem[] = cur.items.map(it => {
        const res = filled.get(it.slot);
        const snapWord = snapshotBySlot.get(it.slot);
        if (!res || !snapWord || normWord(it.word) !== snapWord) return it;
        const nextMeaning = !it.meaning.trim() && res.meaning ? res.meaning : it.meaning;
        const nextSentMeaning = !it.sentenceMeaning?.trim() && res.sentenceMeaning ? res.sentenceMeaning : it.sentenceMeaning;
        if (nextMeaning === it.meaning && nextSentMeaning === it.sentenceMeaning) return it;
        changed = true;
        return {
          ...it,
          meaning: nextMeaning,
          ...(nextSentMeaning ? { sentenceMeaning: nextSentMeaning } : {}),
        };
      });
      if (!changed) return null;
      wrote = true;
      return { ...cur, items };
    });
    return wrote;
  } catch {
    return false;
  } finally {
    runningFill.delete(key);
    emitJobs();
  }
}

/**
 * Ask AI to fill blank fields for one box (e.g. after user draws a new box in Edit mode).
 * Verifies same image + same slot + same word before writing, and only fills still-blank fields.
 */
export async function runFillSingleBoxJob(
  id: string,
  slot: number,
  opts?: {
    uiLang?: Lang;
    endpoint?: VisionEndpoint;
    readImageB64?: (imageName: string, maxSide: number) => Promise<string>;
    signal?: AbortSignal;
  },
): Promise<{ ok: boolean; error?: string }> {
  const key = `${id}:${slot}`;
  if (runningFill.has(key)) return { ok: false };
  const startRec = await getPictureRecord(id);
  if (!startRec?.picture?.image || !startRec.lang) return { ok: false };
  const target = startRec.picture.items.find(it => it.slot === slot);
  if (!target) return { ok: false };

  const expectedImage = startRec.picture.image;
  const snapshotWord = normWord(target.word);
  const snapshotBox: PictureBox = [...target.box];

  runningFill.add(key);
  emitJobs();
  try {
    const readB64 = opts?.readImageB64 ?? pictureB64;
    const b64 = await readB64(expectedImage, 1024);
    const filled = await detectSingleBox(b64, snapshotBox, {
      lang: startRec.lang,
      uiLang: opts?.uiLang ?? getLang(),
      existingWord: target.word.trim() || undefined,
      endpoint: opts?.endpoint,
      signal: opts?.signal,
    });

    let applied = false;
    await updatePictureData(id, cur => {
      if (cur.image !== expectedImage) return null;
      let changed = false;
      const items = cur.items.map(it => {
        if (it.slot !== slot) return it;
        if (normWord(it.word) !== snapshotWord || !sameBox(it.box, snapshotBox)) return it;
        const word = !it.word.trim() && filled.word ? filled.word : it.word;
        // '' = the user cleared the article in 改框; only a never-set article is filled.
        const article = it.article === undefined && filled.article ? filled.article : it.article;
        const meaning = !it.meaning.trim() && filled.meaning ? filled.meaning : it.meaning;
        const phonetic = !it.phonetic?.trim() && filled.phonetic ? filled.phonetic : it.phonetic;
        const pos = !it.pos?.trim() && filled.pos ? filled.pos : it.pos;
        const alts = (!it.alts || it.alts.length === 0) && filled.alts?.length ? filled.alts : it.alts;
        const sentence = !it.sentence?.trim() && filled.sentence ? filled.sentence : it.sentence;
        const sentenceMeaning = !it.sentenceMeaning?.trim() && filled.sentenceMeaning ? filled.sentenceMeaning : it.sentenceMeaning;
        if (
          word === it.word
          && article === it.article
          && meaning === it.meaning
          && phonetic === it.phonetic
          && pos === it.pos
          && alts === it.alts
          && sentence === it.sentence
          && sentenceMeaning === it.sentenceMeaning
        ) return it;
        changed = true;
        return {
          ...it,
          word,
          ...(article ? { article } : {}),
          meaning,
          ...(phonetic ? { phonetic } : {}),
          ...(pos ? { pos } : {}),
          ...(alts ? { alts } : {}),
          ...(sentence ? { sentence } : {}),
          ...(sentenceMeaning ? { sentenceMeaning } : {}),
        };
      });
      if (!changed) return null;
      applied = true;
      return { ...cur, items };
    });
    return { ok: applied };
  } catch (err) {
    return { ok: false, error: encodePictureError(err) };
  } finally {
    runningFill.delete(key);
    emitJobs();
  }
}

// Image generation jobs live in ./genJobs.ts and share notifyPictureJobs / runDetectJob.
