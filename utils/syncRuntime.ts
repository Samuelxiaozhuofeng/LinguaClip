// 双端同步运行态（syncing / phase / 退避 / 待确认熔断）与状态/应用订阅管理。
import { getSyncState } from './syncConfig';
import type { SafetyAlert } from './syncTypes';

export interface SyncRuntimeStatus {
  syncing: boolean;
  phase: 'idle' | 'pulling' | 'merging' | 'pushing' | 'clips';
  lastSyncAt: number;
  lastError: string | null;
  authFailed: boolean;
  newerFormat: boolean;
  dirty: boolean;
  backoffUntil: number;
  pendingAlert: SafetyAlert | null;
}

const statusListeners = new Set<() => void>();
const appliedListeners = new Set<() => void>();
let runtimeHydrated = false;
let runtime: SyncRuntimeStatus = {
  syncing: false,
  phase: 'idle',
  lastSyncAt: 0,
  lastError: null,
  authFailed: false,
  newerFormat: false,
  dirty: false,
  backoffUntil: 0,
  pendingAlert: null,
};

export function hydrateRuntime(): SyncRuntimeStatus {
  if (!runtimeHydrated) {
    runtimeHydrated = true;
    const st = getSyncState();
    runtime = {
      ...runtime,
      lastSyncAt: st.lastSyncAt,
      lastError: st.lastError,
      authFailed: st.authFailed,
      newerFormat: st.newerFormat,
      dirty: st.dirty,
      backoffUntil: st.backoffUntil,
    };
  }
  return runtime;
}

export function refreshRuntime(patch: Partial<SyncRuntimeStatus> = {}): void {
  const st = getSyncState();
  runtimeHydrated = true;
  runtime = {
    ...runtime,
    lastSyncAt: st.lastSyncAt,
    lastError: st.lastError,
    authFailed: st.authFailed,
    newerFormat: st.newerFormat,
    dirty: st.dirty,
    backoffUntil: st.backoffUntil,
    ...patch,
  };
  statusListeners.forEach(fn => { try { fn(); } catch { /* isolate */ } });
}

export function notifySyncApplied(): void {
  appliedListeners.forEach(fn => { try { fn(); } catch { /* isolate */ } });
}

export const getSyncRuntimeStatus = (): SyncRuntimeStatus => hydrateRuntime();

export const subscribeSyncStatus = (fn: () => void): (() => void) => {
  hydrateRuntime();
  statusListeners.add(fn);
  return () => { statusListeners.delete(fn); };
};

export const subscribeSyncApplied = (fn: () => void): (() => void) => {
  appliedListeners.add(fn);
  return () => { appliedListeners.delete(fn); };
};
