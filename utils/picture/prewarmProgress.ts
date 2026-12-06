// 看图学词「提前准备发音」按图片的进度（只在内存）：按物品计数，一个物品的词和例句都取完才算 1 个；失败数留到下次识图 / 删图（docs/picture.md 同名一节）。

export interface PrewarmProgress {
  /** Items with something to fetch (word and/or example sentence). */
  total: number;
  /** Items whose every request has settled (success or failure). */
  done: number;
  /** Items with at least one request that still failed after its retries. */
  failed: number;
  finished: boolean;
}

type Entry = { gen: number; left: Map<number, number>; bad: Set<number>; p: PrewarmProgress };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;

const emit = () => { version++; listeners.forEach(fn => fn()); };

export function subscribePrewarmProgress(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export const getPrewarmProgressVersion = (): number => version;

/** Current progress of a picture; null = nothing running and nothing to report. */
export function getPrewarmProgress(id: string): PrewarmProgress | null {
  return entries.get(id)?.p ?? null;
}

/** Start counting a new generation: `perItem` = number of requests each item waits for. */
export function startPrewarmProgress(id: string, gen: number, perItem: ReadonlyMap<number, number>): void {
  const left = new Map([...perItem].filter(([, n]) => n > 0));
  if (left.size === 0) { clearPrewarmProgress(id); return; }
  entries.set(id, { gen, left, bad: new Set(), p: { total: left.size, done: 0, failed: 0, finished: false } });
  emit();
}

/** One request settled; it counted toward each of `owners` (an identical word / sentence is shared). */
export function settlePrewarmTask(id: string, gen: number, owners: readonly number[], ok: boolean): void {
  const e = entries.get(id);
  if (!e || e.gen !== gen) return;
  for (const o of owners) {
    const n = e.left.get(o);
    if (n === undefined) continue;
    if (!ok) e.bad.add(o);
    if (n > 1) { e.left.set(o, n - 1); continue; }
    e.left.delete(o);
    e.p = { ...e.p, done: e.p.done + 1, failed: e.p.failed + (e.bad.has(o) ? 1 : 0) };
  }
  if (e.left.size === 0) {
    if (e.p.failed === 0) entries.delete(id);
    else e.p = { ...e.p, finished: true };
  }
  emit();
}

/** Drop every picture's progress (the switch was turned off). */
export function clearAllPrewarmProgress(): void {
  if (entries.size === 0) return;
  entries.clear();
  emit();
}

/** Drop a picture's progress (deleted, superseded, or the switch was turned off). */
export function clearPrewarmProgress(id: string): void {
  if (entries.delete(id)) emit();
}
