// 看图学词后台顺序识图队列（并发=1、单批/全局去重、同步交接防重扣费、单张失败不挡后续、支持删卡移出与停止后续）。
import type { VisionEndpoint } from '../aiClient';
import type { Lang } from '../i18n';
import type { BoxFormat } from './boxes';
import type { DetectJobResult } from './jobs';

export interface DetectQueueItemInput {
  id: string;
  name?: string;
}

export interface DetectQueueOptions {
  uiLang?: Lang;
  endpoint?: VisionEndpoint;
  boxFormat?: BoxFormat;
  readImageB64?: (imageName: string, maxSide: number) => Promise<string>;
  background?: boolean;
}

export interface DetectQueueSnapshot {
  active: boolean;
  total: number;
  done: number;
  failed: number;
  stale: number;
  currentId: string | null;
  currentName: string | null;
  pendingIds: readonly string[];
  finished: boolean;
}

interface QueueEntry {
  id: string;
  name: string | null;
  opts?: DetectQueueOptions;
  promise: Promise<DetectJobResult>;
  resolve: (res: DetectJobResult) => void;
}

export interface DetectQueueDeps {
  run: (id: string, opts?: DetectQueueOptions) => Promise<DetectJobResult>;
  isRunning: (id: string) => boolean;
  getRunningPromise?: (id: string) => Promise<DetectJobResult> | null;
  getRecordName?: (id: string) => Promise<string | null>;
  cancelIfWaiting?: (id: string) => boolean;
  notify: () => void;
}

const EMPTY_SNAPSHOT: DetectQueueSnapshot = {
  active: false,
  total: 0,
  done: 0,
  failed: 0,
  stale: 0,
  currentId: null,
  currentName: null,
  pendingIds: [],
  finished: false,
};

export function createDetectQueue(initialDeps: DetectQueueDeps) {
  let deps = initialDeps;
  const pending: QueueEntry[] = [];
  let pumping = false;
  let currentEntry: QueueEntry | null = null;
  let total = 0;
  let done = 0;
  let failed = 0;
  let stale = 0;
  let finished = false;
  let snapshot: DetectQueueSnapshot = EMPTY_SNAPSHOT;

  function refreshSnapshot(): void {
    const active = pumping || !!currentEntry || pending.length > 0;
    if (!active && !finished && total === 0 && done === 0 && failed === 0 && stale === 0) {
      snapshot = EMPTY_SNAPSHOT;
      return;
    }
    snapshot = {
      active,
      total,
      done,
      failed,
      stale,
      currentId: currentEntry?.id ?? null,
      currentName: currentEntry?.name ?? null,
      pendingIds: pending.map(e => e.id),
      finished: active ? false : finished,
    };
  }

  function finishEntry(entry: QueueEntry, res: DetectJobResult): void {
    entry.resolve(res);
    if (res.status === 'applied') {
      done++;
    } else if (res.status === 'error') {
      failed++;
    } else if (res.status === 'stale') {
      stale++;
      total = Math.max(done + failed, total - 1);
    } else {
      total = Math.max(done + failed, total - 1);
    }
    pumping = false;
    currentEntry = null;
    startNext();
  }

  function startNext(): void {
    if (pumping) return;
    const next = pending.shift();
    if (!next) {
      currentEntry = null;
      finished = total > 0;
      refreshSnapshot();
      deps.notify();
      return;
    }
    pumping = true;
    currentEntry = next;
    finished = false;
    if (!next.name && deps.getRecordName) {
      void deps.getRecordName(next.id).then(resolved => {
        if (resolved && currentEntry === next && !next.name) {
          next.name = resolved;
          refreshSnapshot();
          deps.notify();
        }
      }).catch(() => {});
    }
    refreshSnapshot();
    deps.notify();

    // Synchronous handoff to deps.run guarantees `runningDetect` claims `next.id` before any await.
    let runPromise: Promise<DetectJobResult>;
    try {
      runPromise = deps.run(next.id, next.opts);
    } catch (err) {
      runPromise = Promise.resolve({ status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
    void runPromise.then(
      res => finishEntry(next, res),
      err => finishEntry(next, { status: 'error', error: err instanceof Error ? err.message : String(err) }),
    );
  }

  function enqueue(items: readonly (string | DetectQueueItemInput)[], opts?: DetectQueueOptions): Promise<DetectJobResult[]> {
    const normalized = items
      .map(it => (typeof it === 'string' ? { id: it.trim(), name: undefined } : { id: it.id.trim(), name: it.name?.trim() }))
      .filter(it => it.id.length > 0);
    if (normalized.length === 0) return Promise.resolve([]);

    if (!pumping && !currentEntry && pending.length === 0) {
      total = 0;
      done = 0;
      failed = 0;
      stale = 0;
      finished = false;
    }

    const promises: Promise<DetectJobResult>[] = [];
    let added = false;

    for (const item of normalized) {
      if (currentEntry?.id === item.id) {
        promises.push(currentEntry.promise);
        continue;
      }
      const existingPending = pending.find(e => e.id === item.id);
      if (existingPending) {
        if (!existingPending.name && item.name) existingPending.name = item.name;
        promises.push(existingPending.promise);
        continue;
      }
      if (deps.isRunning(item.id)) {
        const running = deps.getRunningPromise?.(item.id);
        promises.push(running ?? deps.run(item.id, opts));
        continue;
      }

      let resolve!: (res: DetectJobResult) => void;
      const promise = new Promise<DetectJobResult>(r => { resolve = r; });
      pending.push({
        id: item.id,
        name: item.name || null,
        opts,
        promise,
        resolve,
      });
      total++;
      added = true;
      promises.push(promise);
    }

    if (added) {
      refreshSnapshot();
      deps.notify();
      if (!pumping) startNext();
    }
    return Promise.all(promises);
  }

  function getPromise(id: string): Promise<DetectJobResult> | null {
    if (currentEntry?.id === id) return currentEntry.promise;
    return pending.find(e => e.id === id)?.promise ?? null;
  }

  function isQueued(id: string): boolean {
    return pending.some(e => e.id === id);
  }

  function remove(id: string): boolean {
    const idx = pending.findIndex(e => e.id === id);
    if (idx < 0) return false;
    const [removed] = pending.splice(idx, 1);
    total = Math.max(done + failed + (currentEntry ? 1 : 0), total - 1);
    removed.resolve({ status: 'aborted' });
    refreshSnapshot();
    deps.notify();
    return true;
  }

  function cancelPending(): number {
    const dropped = pending.splice(0, pending.length);
    const waitingCancelled = currentEntry && deps.cancelIfWaiting?.(currentEntry.id) ? 1 : 0;
    const count = dropped.length + waitingCancelled;
    if (count === 0) return 0;
    total = Math.max(done + failed + (currentEntry ? 1 : 0), total - dropped.length);
    for (const e of dropped) e.resolve({ status: 'aborted' });
    refreshSnapshot();
    deps.notify();
    return count;
  }

  function dismiss(): void {
    if (pumping || currentEntry || pending.length > 0) return;
    total = 0;
    done = 0;
    failed = 0;
    stale = 0;
    finished = false;
    refreshSnapshot();
    deps.notify();
  }

  function reset(): void {
    const dropped = pending.splice(0, pending.length);
    for (const e of dropped) e.resolve({ status: 'aborted' });
    pumping = false;
    currentEntry = null;
    total = 0;
    done = 0;
    failed = 0;
    stale = 0;
    finished = false;
    snapshot = EMPTY_SNAPSHOT;
  }

  return {
    configure(nextDeps: DetectQueueDeps) { deps = nextDeps; },
    enqueue,
    getPromise,
    isQueued,
    remove,
    cancelPending,
    dismiss,
    reset,
    getSnapshot: (): DetectQueueSnapshot => snapshot,
  };
}

export const defaultDetectQueue = createDetectQueue({
  run: async () => ({ status: 'missing' }),
  isRunning: () => false,
  notify: () => {},
});
