// 看图学词「找出物品后提前准备发音」：识图写入物品后，后台限流预取所有词与例句的发音进缓存，并按物品报进度（docs/picture.md 同名一节）。
import type { PictureItem, VideoRecord } from '../../types';
import { getPicturePrewarmVoice, getPictureWords } from '../storage';
import { isTextWithinLimit } from '../tts/common';
import { clearAllPrewarmProgress, clearPrewarmProgress, settlePrewarmTask, startPrewarmProgress } from './prewarmProgress';

export const PREWARM_CONCURRENCY = 3;

export type PrewarmTask = { kind: 'word' | 'sentence'; text: string };
/** A task plus the item slots waiting for it (an identical word / sentence is fetched once for all of them). */
type PlannedTask = PrewarmTask & { owners: number[] };

function planPrewarm(items: readonly PictureItem[]): PlannedTask[] {
  const words: PlannedTask[] = [];
  const sentences: PlannedTask[] = [];
  const seen = new Map<string, PlannedTask>();
  const push = (list: PlannedTask[], kind: PrewarmTask['kind'], raw: string | undefined, slot: number) => {
    const text = raw?.trim() ?? '';
    if (!text || !isTextWithinLimit(text)) return;
    const key = `${kind}|${text.normalize('NFC')}`;
    const had = seen.get(key);
    if (had) { if (!had.owners.includes(slot)) had.owners.push(slot); return; }
    const task: PlannedTask = { kind, text, owners: [slot] };
    seen.set(key, task);
    list.push(task);
  };
  for (const it of items) {
    if (it.gone) continue;
    push(words, 'word', it.word, it.slot);
    push(sentences, 'sentence', it.sentence, it.slot);
  }
  return [...words, ...sentences];
}

/** Unique words and example sentences of active items, words first; empty / over-limit text skipped. */
export function collectPrewarmTasks(items: readonly PictureItem[]): PrewarmTask[] {
  return planPrewarm(items).map(({ kind, text }) => ({ kind, text }));
}

// A dep resolving to `false` (or throwing) = that sound was not fetched; anything else counts as done.
export interface PrewarmDeps {
  word: (word: string, recordId: string) => Promise<unknown>;
  sentence: (sentence: string, lang: string) => Promise<unknown>;
}

// Registered once at the app root (hooks/usePictureJobs.ts) so jobs.ts never pulls the dictionary / TTS
// module graph into its own imports; unregistered (null) = prewarm is a no-op.
let registered: PrewarmDeps | null = null;
export function setPrewarmDeps(deps: PrewarmDeps | null): void { registered = deps; }

// Checked before every task is started, so turning the switch off stops the queue (in-flight ones just finish).
let enabledFn: () => boolean = () => getPictureWords() && getPicturePrewarmVoice();
export function setPrewarmEnabledForTest(fn: (() => boolean) | null): void {
  enabledFn = fn ?? (() => getPictureWords() && getPicturePrewarmVoice());
}

// One app-wide queue: at most PREWARM_CONCURRENCY requests in flight across every picture.
type Job = { id: string; gen: number; lang: string; task: PlannedTask; deps: PrewarmDeps };
const queue: Job[] = [];
// Per picture: generation of the latest detect result. Re-detect does not bump `picture.rev`, so count calls here.
const latestGen = new Map<string, number>();
let genSeq = 0;
let active = 0;
let idleWaiters: (() => void)[] = [];

function pump(): void {
  while (active < PREWARM_CONCURRENCY && queue.length) {
    const job = queue.shift()!;
    if (latestGen.get(job.id) !== job.gen) continue;
    if (!enabledFn()) { clearPrewarmProgress(job.id); continue; }
    active++;
    const { task, deps } = job;
    const p = task.kind === 'word' ? deps.word(task.text, job.id) : deps.sentence(task.text, job.lang);
    void Promise.resolve(p).then(v => v !== false, () => false)
      .then(ok => settlePrewarmTask(job.id, job.gen, task.owners, ok))
      .finally(() => { active--; pump(); });
  }
  if (active === 0 && !queue.length) {
    const w = idleWaiters; idleWaiters = [];
    w.forEach(fn => fn());
  }
}

/** Resolves when the shared queue has nothing queued or in flight. */
export function prewarmIdle(): Promise<void> {
  if (active === 0 && !queue.length) return Promise.resolve();
  return new Promise(res => { idleWaiters.push(res); });
}

/** Drop a picture's queued (not yet started) prewarm tasks — on delete or when a newer result supersedes. */
export function cancelPrewarm(id: string): void {
  latestGen.delete(id);
  clearPrewarmProgress(id);
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].id === id) queue.splice(i, 1);
  pump();
}

/** Switch turned off: drop every queued task and all progress; requests still in flight finish but count for nothing. */
export function stopAllPrewarm(): void {
  latestGen.clear();
  queue.length = 0;
  clearAllPrewarmProgress();
  pump();
}

/**
 * Queue one picture's voices; each call supersedes that picture's earlier queued tasks.
 * Returns once queued; use prewarmIdle() to wait for completion.
 */
export function prewarmPictureVoices(rec: VideoRecord, deps?: PrewarmDeps): void {
  const items = rec.picture?.items;
  const lang = rec.lang;
  const d = deps ?? registered;
  // New generation first, dropping the older result's queued tasks — even when the new result has nothing to fetch.
  // Repeated texts are cheap: they hit the dictionary / TTS caches.
  const gen = ++genSeq;
  cancelPrewarm(rec.id);
  latestGen.set(rec.id, gen);
  if (!d || !items?.length || !lang || !enabledFn()) { pump(); return; }
  const plan = planPrewarm(items);
  const perItem = new Map<number, number>();
  for (const task of plan) for (const o of task.owners) perItem.set(o, (perItem.get(o) ?? 0) + 1);
  startPrewarmProgress(rec.id, gen, perItem);
  for (const task of plan) queue.push({ id: rec.id, gen, lang, task, deps: d });
  pump();
}
