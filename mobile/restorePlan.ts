// Pure staging and reversible-undo state machine for mobile/restore.ts:
// guarantees an existing `pre` snapshot is never overwritten if taking a new snapshot,
// committing copies (e.g. QuotaExceededError on `staged`), or setting the pending marker fails;
// and snapshots current state into `pre` before undoing so an undo itself can be undone.
import { BackupProblem, checkMobile, readPending, type MobileBackup, type Pending } from './backup';

export type RestoreIntent = 'restore' | 'undo';
export interface PendingWithIntent extends Pending {
  intent?: RestoreIntent;
  /** Records/cards are already back to `pre` after a failed swap; only moving `staged` into `pre` is left. */
  promote?: true;
}

/** Reads `PENDING_KEY` while preserving optional persisted `intent` (compatible with legacy markers). */
export function readPendingWithIntent(raw: string | null): PendingWithIntent | null | 'unreadable' {
  const base = readPending(raw);
  if (base === null || base === 'unreadable') return base;
  try {
    const parsed = JSON.parse(raw!) as { intent?: unknown; promote?: unknown };
    const out: PendingWithIntent = { ...base };
    if (parsed?.intent === 'restore' || parsed?.intent === 'undo') out.intent = parsed.intent;
    if (parsed?.promote === true) out.promote = true;
    return out;
  } catch { /* base already validated JSON */ }
  return base;
}

export interface StageRestoreDeps {
  hasPending: () => boolean;
  prepare: () => Promise<void>;
  snapshot: (opts?: { skipPictures?: boolean }) => Promise<MobileBackup>;
  /** Atomically writes both `staged` and `pre`, returning the previous `pre` value (or null). */
  commitCopies: (staged: MobileBackup, newPre: MobileBackup) => Promise<unknown>;
  /** Restores previous `pre` (or deletes `pre` if null) and deletes `staged` when setPending fails. */
  rollbackCopies: (prevPre: unknown) => Promise<void>;
  setPending: (pending: PendingWithIntent) => void;
  setIntent?: (intent: RestoreIntent) => void;
  clearIntent?: () => void;
}

export interface UndoRestoreDeps extends StageRestoreDeps {
  getPre: () => Promise<unknown>;
}

const asPreProblem = (e: unknown): BackupProblem =>
  e instanceof BackupProblem ? e : new BackupProblem('pre', e instanceof Error ? e.message : String(e));

/**
 * Prepares a backup restore without clobbering an existing `pre` snapshot on any failure.
 * Returns `'already-pending'` when another restore marker is already active, else `'ready'`.
 */
export async function stageRestorePlan(
  target: MobileBackup,
  opts: { zip?: string; cross?: boolean; kept?: Pending['kept'] } | undefined,
  deps: StageRestoreDeps,
): Promise<'already-pending' | 'ready'> {
  if (deps.hasPending()) return 'already-pending';
  await deps.prepare().catch(console.error);
  const skipPictures = opts?.cross === true && target.pictures === undefined;
  const now = await deps.snapshot(skipPictures ? { skipPictures: true } : undefined).catch(e => { throw asPreProblem(e); });
  const prevPre = await deps.commitCopies(target, now).catch(e => { throw asPreProblem(e); });
  const pending: PendingWithIntent = { use: 'staged', tries: 0, intent: 'restore' };
  if (opts?.zip) pending.zip = opts.zip;
  if (opts?.cross) pending.cross = true;
  if (opts?.zip && opts.kept) pending.kept = opts.kept;
  try {
    deps.setIntent?.('restore');
    deps.setPending(pending);
  } catch (e) {
    deps.clearIntent?.();
    await deps.rollbackCopies(prevPre).catch(console.error);
    throw asPreProblem(e);
  }
  return 'ready';
}

/**
 * Prepares a reversible undo: validates the existing `pre` copy, snapshots current state as the
 * next `pre`, stages the old `pre` as `staged`, and marks PENDING_KEY with `{ use: 'staged' }`.
 * Because `run()` keeps `pre` on staged restores, the user can undo the undo to get back.
 */
export async function prepareUndoPlan(deps: UndoRestoreDeps): Promise<'already-pending' | 'ready'> {
  if (deps.hasPending()) return 'already-pending';
  const raw = await deps.getPre();
  if (raw === null) throw new BackupProblem('gone', 'pre');
  const problem = checkMobile(raw);
  if (problem) throw new BackupProblem(problem.code, problem.why);
  const oldPre = raw as MobileBackup;
  await deps.prepare().catch(console.error);
  const skipPictures = oldPre.keepLocalPictures === true;
  const now = await deps.snapshot(skipPictures ? { skipPictures: true } : undefined).catch(e => { throw asPreProblem(e); });
  const prevPre = await deps.commitCopies(oldPre, now).catch(e => { throw asPreProblem(e); });
  const pending: PendingWithIntent = { use: 'staged', tries: 0, intent: 'undo' };
  try {
    deps.setIntent?.('undo');
    deps.setPending(pending);
  } catch (e) {
    deps.clearIntent?.();
    await deps.rollbackCopies(prevPre).catch(console.error);
    throw asPreProblem(e);
  }
  return 'ready';
}
