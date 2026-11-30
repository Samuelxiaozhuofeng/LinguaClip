// Delayed-delete queue with 6s undo window for phone Home records (docs/设计哲学.md #3).
// Holds pending state at module scope so Home unmount or backgrounding can flush reliably
// without dropping the delete, and carries Android's pre-selected keep-clips choice into deleteRecord.
import { deleteRecord } from './importAudio';

export const PENDING_DELETE_MS = 6_000;
const COMMITTED_HOLD_MS = 400;

export interface PendingDeleteItem {
  id: string;
  label: string;
  keepCards?: boolean;
}

export interface PendingDeleteSnapshot {
  pending: PendingDeleteItem | null;
  hiddenIds: ReadonlySet<string>;
}

export interface PendingDeleteControllerOptions {
  commit: (item: PendingDeleteItem) => Promise<void> | void;
  delayMs?: number;
  committedHoldMs?: number;
  onUndo?: (item: PendingDeleteItem) => void;
  onError?: (err: unknown, item: PendingDeleteItem) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export interface PendingDeleteController {
  schedule: (item: PendingDeleteItem) => void;
  undo: () => boolean;
  flush: () => Promise<void>;
  reconcile: (presentIds: Iterable<string>) => void;
  isHidden: (id: string) => boolean;
  getSnapshot: () => PendingDeleteSnapshot;
  subscribe: (fn: () => void) => () => void;
}

// One-shot pre-selected keepCards flag per record id, consumed by mobile/platform/importAudio.android.ts.
// Avoids changing mobile/importAudio.ts's deleteRecord(id) signature across PWA & Android builds.
const preselectedKeep = new Map<string, boolean>();

export function setDeleteKeepClips(id: string, keep: boolean): void {
  preselectedKeep.set(id, keep);
}

export function takeDeleteKeepClips(id: string): boolean | undefined {
  if (!preselectedKeep.has(id)) return undefined;
  const v = preselectedKeep.get(id)!;
  preselectedKeep.delete(id);
  return v;
}

export function clearDeleteKeepClips(id: string): void {
  preselectedKeep.delete(id);
}

export function createPendingDeleteController(opts: PendingDeleteControllerOptions): PendingDeleteController {
  const delayMs = opts.delayMs ?? PENDING_DELETE_MS;
  const committedHoldMs = opts.committedHoldMs ?? COMMITTED_HOLD_MS;
  const setTimer = opts.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = opts.clearTimeoutFn ?? (h => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>));

  let pending: PendingDeleteItem | null = null;
  let timer: unknown = null;
  const committing = new Set<string>();
  const committed = new Set<string>();
  const committedTimers = new Map<string, unknown>();
  const inFlight = new Set<Promise<void>>();
  const listeners = new Set<() => void>();

  const buildSnapshot = (): PendingDeleteSnapshot => {
    const hidden = new Set<string>();
    if (pending) hidden.add(pending.id);
    committing.forEach(id => hidden.add(id));
    committed.forEach(id => hidden.add(id));
    return { pending, hiddenIds: hidden };
  };

  let snapshot: PendingDeleteSnapshot = buildSnapshot();

  const emit = () => {
    snapshot = buildSnapshot();
    listeners.forEach(fn => fn());
  };

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const dropCommitted = (id: string): boolean => {
    const h = committedTimers.get(id);
    if (h !== undefined) {
      clearTimer(h);
      committedTimers.delete(id);
    }
    return committed.delete(id);
  };

  const startCommit = (item: PendingDeleteItem): Promise<void> => {
    committing.add(item.id);
    emit();
    const invokeCommit = (): Promise<void> => {
      try {
        return Promise.resolve(opts.commit(item));
      } catch (err) {
        return Promise.reject(err);
      }
    };
    let task: Promise<void>;
    task = invokeCommit()
      .then(
        () => {
          committing.delete(item.id);
          if (committedHoldMs > 0) {
            committed.add(item.id);
            const h = setTimer(() => {
              committedTimers.delete(item.id);
              if (committed.delete(item.id)) emit();
            }, committedHoldMs);
            committedTimers.set(item.id, h);
          }
        },
        err => {
          committing.delete(item.id);
          opts.onError?.(err, item);
        },
      )
      .finally(() => {
        inFlight.delete(task);
        emit();
      });
    inFlight.add(task);
    return task;
  };

  const flush = (): Promise<void> => {
    if (pending) {
      const item = pending;
      clearPendingTimer();
      pending = null;
      startCommit(item);
    }
    if (inFlight.size === 0) return Promise.resolve();
    return Promise.all([...inFlight]).then(() => {});
  };

  const schedule = (item: PendingDeleteItem): void => {
    if (pending) {
      const prev = pending;
      clearPendingTimer();
      pending = null;
      startCommit(prev);
    }
    dropCommitted(item.id);
    pending = item;
    timer = setTimer(() => {
      timer = null;
      if (pending?.id === item.id) {
        const cur = pending;
        pending = null;
        startCommit(cur);
      }
    }, delayMs);
    emit();
  };

  const undo = (): boolean => {
    if (!pending) return false;
    const item = pending;
    clearPendingTimer();
    pending = null;
    opts.onUndo?.(item);
    emit();
    return true;
  };

  const reconcile = (presentIds: Iterable<string>): void => {
    if (committed.size === 0) return;
    const present = new Set(presentIds);
    let changed = false;
    for (const id of [...committed]) {
      if (!present.has(id) && dropCommitted(id)) changed = true;
    }
    if (changed) emit();
  };

  const isHidden = (id: string): boolean => snapshot.hiddenIds.has(id);
  const getSnapshot = (): PendingDeleteSnapshot => snapshot;
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  };

  return { schedule, undo, flush, reconcile, isHidden, getSnapshot, subscribe };
}

// The row comes back by itself when a real delete fails; these tell the user why.
const failListeners = new Set<(label: string) => void>();
export const onPendingDeleteFailed = (fn: (label: string) => void) => {
  failListeners.add(fn);
  return () => { failListeners.delete(fn); };
};

const singleton = createPendingDeleteController({
  commit: async item => {
    if (item.keepCards !== undefined) setDeleteKeepClips(item.id, item.keepCards);
    else clearDeleteKeepClips(item.id);
    try {
      await deleteRecord(item.id, item.keepCards);
    } finally {
      clearDeleteKeepClips(item.id);
    }
  },
  onUndo: item => {
    clearDeleteKeepClips(item.id);
  },
  onError: (err, item) => {
    console.error('[delete] failed to delete record', err);
    failListeners.forEach(fn => fn(item.label));
  },
});

export const schedulePendingDelete = singleton.schedule;
export const undoPendingDelete = singleton.undo;
export const flushPendingDelete = singleton.flush;
export const reconcilePendingDelete = singleton.reconcile;
export const getPendingDeleteSnapshot = singleton.getSnapshot;
export const subscribePendingDelete = singleton.subscribe;
