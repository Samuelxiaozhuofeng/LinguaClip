// 看图学词「找出物品后提前准备发音」：识图写入物品后，后台限流预取所有词与例句的发音进缓存（docs/picture.md 同名一节）。
import type { PictureItem, VideoRecord } from '../../types';
import { getPicturePrewarmVoice, getPictureWords } from '../storage';
import { isTextWithinLimit } from '../tts/common';

export const PREWARM_CONCURRENCY = 3;

export type PrewarmTask = { kind: 'word' | 'sentence'; text: string };

/** Unique words and example sentences of active items, words first; empty / over-limit text skipped. */
export function collectPrewarmTasks(items: readonly PictureItem[]): PrewarmTask[] {
  const words: PrewarmTask[] = [];
  const sentences: PrewarmTask[] = [];
  const seen = new Set<string>();
  const push = (list: PrewarmTask[], kind: PrewarmTask['kind'], raw: string | undefined) => {
    const text = raw?.trim() ?? '';
    if (!text || !isTextWithinLimit(text)) return;
    const key = `${kind}|${text.normalize('NFC')}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ kind, text });
  };
  for (const it of items) {
    if (it.gone) continue;
    push(words, 'word', it.word);
    push(sentences, 'sentence', it.sentence);
  }
  return [...words, ...sentences];
}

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
type Job = { id: string; gen: number; lang: string; task: PrewarmTask; deps: PrewarmDeps };
const queue: Job[] = [];
// Per picture: generation of the latest detect result. Re-detect does not bump `picture.rev`, so count calls here.
const latestGen = new Map<string, number>();
let genSeq = 0;
let active = 0;
let idleWaiters: (() => void)[] = [];

function pump(): void {
  while (active < PREWARM_CONCURRENCY && queue.length) {
    const job = queue.shift()!;
    if (latestGen.get(job.id) !== job.gen || !enabledFn()) continue;
    active++;
    const { task, deps } = job;
    const p = task.kind === 'word' ? deps.word(task.text, job.id) : deps.sentence(task.text, job.lang);
    void Promise.resolve(p).catch(() => {}).finally(() => { active--; pump(); });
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
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].id === id) queue.splice(i, 1);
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
  for (const task of collectPrewarmTasks(items)) queue.push({ id: rec.id, gen, lang, task, deps: d });
  pump();
}
