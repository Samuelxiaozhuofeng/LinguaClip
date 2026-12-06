// Cross-tab restore/capture Web Locks (with in-process exclusive/shared FIFO fallback when
// navigator.locks is unavailable) & in-window pinned image refs for linguaclip_pictures.
// Lock order: RESTORE_LOCK outer -> PICTURE_WRITE_LOCK inner -> IDB tx (never nested reversed).
import { PENDING_KEY } from '../backup';

export const PICTURE_RESTORE_LOCK = 'linguaclip-restore';
export const PICTURE_WRITE_LOCK = 'linguaclip-pictures';

type LockMode = 'exclusive' | 'shared';
interface LockWaiter {
  mode: LockMode;
  run: () => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

let restoreEx = false;
let restoreSh = 0;
const restoreQueue: LockWaiter[] = [];
let writeQueue: Promise<void> = Promise.resolve();
const pinnedImages = new Map<string, number>();

function pumpRestoreQueue(): void {
  while (restoreQueue.length > 0) {
    const head = restoreQueue[0];
    const busy = head.mode === 'exclusive' ? (restoreEx || restoreSh > 0) : restoreEx;
    if (busy) break;
    restoreQueue.shift();
    if (head.mode === 'exclusive') restoreEx = true;
    else restoreSh++;
    Promise.resolve()
      .then(() => head.run())
      .then(head.resolve, head.reject)
      .finally(() => {
        if (head.mode === 'exclusive') restoreEx = false;
        else restoreSh--;
        pumpRestoreQueue();
      });
  }
}

function enqueueRestoreLock<T>(mode: LockMode, run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    restoreQueue.push({
      mode,
      run: run as () => Promise<unknown>,
      resolve: resolve as (v: unknown) => void,
      reject,
    });
    pumpRestoreQueue();
  });
}

export function isRestorePending(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PENDING_KEY) !== null;
  } catch {
    return false;
  }
}

export function withExclusiveRestoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks?.request ? locks.request(PICTURE_RESTORE_LOCK, fn) : enqueueRestoreLock('exclusive', fn);
}

export function withSharedRestoreLock<T>(
  fn: () => Promise<T>,
  onPending: () => T | Promise<T>,
): Promise<T> {
  const go = () => (isRestorePending() ? Promise.resolve(onPending()) : fn());
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks?.request
    ? locks.request(PICTURE_RESTORE_LOCK, { mode: 'shared' }, go)
    : enqueueRestoreLock('shared', go);
}

export function withPictureWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks?.request) return locks.request(PICTURE_WRITE_LOCK, fn);
  const prev = writeQueue;
  let release!: () => void;
  writeQueue = new Promise<void>(resolve => { release = resolve; });
  return prev.then(fn).finally(() => release());
}

/** Pin image filenames in memory while async offline/sync writes are in flight before scene commit. */
export function retainPictureImages(names: Iterable<string>): () => void {
  const unique = [...new Set(names)].filter(Boolean);
  for (const name of unique) {
    pinnedImages.set(name, (pinnedImages.get(name) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const name of unique) {
      const next = (pinnedImages.get(name) ?? 0) - 1;
      if (next <= 0) pinnedImages.delete(name);
      else pinnedImages.set(name, next);
    }
  };
}

export const isPictureImagePinned = (name: string): boolean => (pinnedImages.get(name) ?? 0) > 0;
