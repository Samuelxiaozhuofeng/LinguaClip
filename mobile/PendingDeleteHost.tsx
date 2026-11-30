// Top-level host for pending Home record deletion undo bar and background/pagehide flush.
// Mounted alongside <App /> in mobile/main.tsx so it never unmounts across route transitions.
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { useT } from '../utils/i18n';
import {
  flushPendingDelete,
  getPendingDeleteSnapshot,
  onPendingDeleteFailed,
  subscribePendingDelete,
  undoPendingDelete,
} from './pendingDelete';
import { UndoToast } from './review/UndoToast';

export const PendingDeleteHost: React.FC = () => {
  const t = useT();
  const { pending } = useSyncExternalStore(subscribePendingDelete, getPendingDeleteSnapshot);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let h: ReturnType<typeof setTimeout> | undefined;
    const off = onPendingDeleteFailed(label => {
      setFailed(label);
      clearTimeout(h);
      h = setTimeout(() => setFailed(null), 4000);
    });
    return () => { off(); clearTimeout(h); };
  }, []);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden') void flushPendingDelete();
    };
    const onHide = () => {
      void flushPendingDelete();
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', onHide);
    };
  }, []);

  if (!pending) return failed ? <UndoToast message={t('m.deleteFailedNamed', { name: failed })} /> : null;
  return (
    <UndoToast
      key={pending.id}
      message={t('m.recordDeleted', { name: pending.label })}
      onUndo={() => { undoPendingDelete(); }}
    />
  );
};
