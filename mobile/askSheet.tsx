// Promise-based in-app bottom confirmation/choice sheet host for mobile (replaces native confirm dialog).
// Mounted alongside <App /> in mobile/main.tsx so any module (opml.ts, deleteAndroid.ts, HomeRecordRow)
// can ask a real choice without coupling to App.tsx or triggering browser dialogs.
import React, { useEffect, useState } from 'react';
import { useT } from '../utils/i18n';
import { useBackClose } from './backClose';
import { btnPrimary, sheet } from './ui';

export type AskChoiceResult = 'primary' | 'secondary' | 'dismiss';

export interface AskChoiceOptions {
  title: string;
  body?: string;
  primaryLabel: string;
  secondaryLabel: string;
  /** Used when no AskSheetHost is mounted (e.g. non-UI tests). */
  fallback?: AskChoiceResult;
}

export interface AskConfirmOptions {
  title: string;
  body?: string;
  confirmLabel: string;
  cancelLabel: string;
  /** Result returned when dismissed via backdrop tap, close button, or system back key. */
  dismissAs?: boolean;
  /** Used when no AskSheetHost is mounted. */
  fallback?: boolean;
}

type AskHandler = (opts: AskChoiceOptions) => AskChoiceResult | Promise<AskChoiceResult>;

interface QueuedAsk {
  id: number;
  opts: AskChoiceOptions;
  resolve: (result: AskChoiceResult) => void;
}

let testHandler: AskHandler | null = null;
let hostMounted = false;
const queue: QueuedAsk[] = [];
let nextId = 0;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach(fn => fn());
}

/** Override handler for unit tests (pass null to restore default host queue). */
export function setAskSheetHandler(fn: AskHandler | null): void {
  testHandler = fn;
}

/** Open an in-app bottom choice sheet and resolve with 'primary' | 'secondary' | 'dismiss'. */
export function askChoice(opts: AskChoiceOptions): Promise<AskChoiceResult> {
  if (testHandler) {
    return Promise.resolve(testHandler(opts));
  }
  if (!hostMounted) {
    return Promise.resolve(opts.fallback ?? 'dismiss');
  }
  return new Promise<AskChoiceResult>(resolve => {
    queue.push({ id: ++nextId, opts, resolve });
    if (queue.length === 1) notify();
  });
}

/** Open an in-app bottom confirm sheet and resolve with boolean. */
export async function askConfirm(opts: AskConfirmOptions): Promise<boolean> {
  const dismissAs = opts.dismissAs ?? false;
  const fallbackChoice: AskChoiceResult = opts.fallback === undefined
    ? (dismissAs ? 'primary' : 'secondary')
    : (opts.fallback ? 'primary' : 'secondary');
  const res = await askChoice({
    title: opts.title,
    body: opts.body,
    primaryLabel: opts.confirmLabel,
    secondaryLabel: opts.cancelLabel,
    fallback: fallbackChoice,
  });
  if (res === 'primary') return true;
  if (res === 'secondary') return false;
  return dismissAs;
}

function settleHead(result: AskChoiceResult): void {
  const head = queue.shift();
  if (!head) return;
  notify();
  head.resolve(result);
}

// One back-key registration per queued question: keyed by its id so a second queued sheet gets its own.
const BackCloser: React.FC = () => {
  useBackClose(true, () => settleHead('dismiss'));
  return null;
};

export const AskSheetHost: React.FC = () => {
  const t = useT();
  const [head, setHead] = useState<QueuedAsk | null>(() => queue[0] ?? null);
  const current = head?.opts ?? null;

  useEffect(() => {
    hostMounted = true;
    const sync = () => setHead(queue[0] ?? null);
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
      hostMounted = false;
      while (queue.length > 0) {
        const item = queue.shift()!;
        item.resolve(item.opts.fallback ?? 'dismiss');
      }
    };
  }, []);

  if (!current || !head) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={current.title}
      data-testid="ask-sheet"
      className="fixed inset-0 z-[80] bg-black/40 flex items-end justify-center p-3 pb-[max(16px,env(safe-area-inset-bottom))]"
      onClick={() => settleHead('dismiss')}
    >
      <BackCloser key={head.id} />
      <div
        className={`${sheet} w-full max-w-lg p-5 shadow-xl flex flex-col gap-4`}
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-[17px] font-semibold text-ink">{current.title}</h2>
            {current.body && (
              <p className="text-[14px] text-mute leading-relaxed mt-1.5">{current.body}</p>
            )}
          </div>
          <button
            type="button"
            aria-label={t('m.close')}
            onClick={() => settleHead('dismiss')}
            className="w-10 h-10 shrink-0 flex items-center justify-center rounded-full text-xl text-mute"
          >
            ×
          </button>
        </div>
        <div className="grid grid-cols-2 gap-2.5 pt-1">
          <button
            type="button"
            data-testid="ask-sheet-secondary"
            className="h-[52px] rounded-[14px] bg-shade text-ink text-[15px] font-semibold"
            onClick={() => settleHead('secondary')}
          >
            {current.secondaryLabel}
          </button>
          <button
            type="button"
            data-testid="ask-sheet-primary"
            className={btnPrimary}
            onClick={() => settleHead('primary')}
          >
            {current.primaryLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
