// WebDAV 静默后台同步调度器（启动延迟、前后台切换、30 秒防抖与 5 分钟上限）。
import { registerAudioSyncHooks } from './syncAudio';
import { getSyncState } from './syncConfig';
import type { SyncRunOptions, SyncRunResult } from './syncEngine';
import { subscribeSyncDirty } from './syncMeta';

const STARTUP_DELAY_MS = 3_000;
const MIN_FOREGROUND_GAP_MS = 60_000;
const DIRTY_DEBOUNCE_MS = 30_000;
const DIRTY_MAX_WAIT_MS = 300_000;

export interface SyncSchedulerHandle {
  stop: () => void;
  triggerNow: () => Promise<SyncRunResult>;
  onLeavePractice: () => Promise<SyncRunResult>;
  confirmPending: () => Promise<SyncRunResult>;
  dismissPending: () => void;
}

export interface SyncSchedulerDeps {
  runSync: (opts: SyncRunOptions) => Promise<SyncRunResult>;
  onDirty: () => void;
  onDismissAlert: () => void;
}

/** Start the silent background sync scheduler (startup +3s, visibility, 30s dirty debounce / 5m cap). */
export function createSyncScheduler(
  opts: Omit<SyncRunOptions, 'manual' | 'confirmSafety'>,
  deps: SyncSchedulerDeps,
): SyncSchedulerHandle {
  const nowFn = opts.now ?? (() => Date.now());
  let stopped = false, dirtyTimer: ReturnType<typeof setTimeout> | null = null, firstDirtyAt = 0;
  const clearDirty = () => { if (dirtyTimer !== null) { clearTimeout(dirtyTimer); dirtyTimer = null; } firstDirtyAt = 0; };
  const scheduleDirty = () => {
    if (stopped) return;
    const now = nowFn();
    if (!firstDirtyAt) firstDirtyAt = now;
    if (dirtyTimer !== null) clearTimeout(dirtyTimer);
    dirtyTimer = setTimeout(
      () => { clearDirty(); void runBg(); },
      Math.min(DIRTY_DEBOUNCE_MS, Math.max(0, DIRTY_MAX_WAIT_MS - (now - firstDirtyAt))),
    );
  };
  const runBg = async (): Promise<SyncRunResult> => {
    if (stopped) return { status: 'skipped', reason: 'disabled' };
    const res = await deps.runSync({ ...opts, manual: false });
    if (!stopped && res.status === 'ok' && getSyncState().dirty) scheduleDirty();
    return res;
  };
  const bootTimer = setTimeout(() => { void runBg(); }, STARTUP_DELAY_MS);
  const unsubDirty = subscribeSyncDirty(() => { if (!stopped) { deps.onDirty(); scheduleDirty(); } });
  const onVisibility = () => {
    if (stopped || typeof document === 'undefined') return;
    const st = getSyncState();
    if (document.visibilityState === 'hidden') { if (st.dirty) { clearDirty(); void runBg(); } }
    else if (document.visibilityState === 'visible' && nowFn() - st.lastSyncAt >= MIN_FOREGROUND_GAP_MS) void runBg();
  };
  registerAudioSyncHooks({ triggerSync: () => { if (!stopped) { clearDirty(); void runBg(); } } });
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  return {
    stop() {
      stopped = true;
      registerAudioSyncHooks({ triggerSync: null });
      clearTimeout(bootTimer);
      clearDirty();
      unsubDirty();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    },
    triggerNow() { clearDirty(); return deps.runSync({ ...opts, manual: true }); },
    onLeavePractice() {
      const st = getSyncState();
      return st.dirty || nowFn() - st.lastSyncAt >= MIN_FOREGROUND_GAP_MS
        ? (clearDirty(), runBg())
        : Promise.resolve({ status: 'skipped', reason: 'busy' });
    },
    confirmPending() { clearDirty(); return deps.runSync({ ...opts, manual: true, confirmSafety: true }); },
    dismissPending() { deps.onDismissAlert(); },
  };
}
