// Phone backup and restore, the reading / writing part (docs/mobile-web.md「备份」「恢复」),
// closed the way the desktop's utils/restore.ts is. Settings only exports or gets a restore
// ready (current state → copy `pre`, the backup → copy `staged`, marker, reload); the
// replacing happens in main.tsx before the app is mounted (bootRestore). While the marker
// is there the app is not mounted: it finishes, goes back to `pre`, or the user gives up.
// Every step that writes the copies, the marker or the data holds the Web Lock
// 'linguaclip-restore', so one window restores at a time; main.tsx reloads the other windows
// when the marker comes or goes. A browser without navigator.locks just runs the step.
import { getAllVideosFromDB, replaceAllVideos } from '../utils/fileSystemAccess';
import { readAll, replaceAll } from '../utils/review';
import { PENDING_KEY } from '../utils/backup';
import { isMobilePictureId, isPictureId } from '../utils/picture/ids';
import { listAllLocalPictureSceneRows, replaceLocalPictureScenes } from '../utils/picture/localCopies';
import { withExclusiveRestoreLock } from '../utils/picture/localLocks';
import { decodeMobilePictureBackup, exportMobilePictureBackup } from '../utils/picture/mobileBackup';
import { markSyncDirty } from '../utils/syncConfig';
import { t } from '../utils/i18n';
import { BackupProblem, checkMobile, fromDesktopBackup, keepsLocalPictures, makeBackup, parseBackup, planLocal, type KeptPending, type MobileBackup } from './backup';
import { isAndroidNative } from './platform/androidBridge';
import { cleanupAndroidStagedZip, exportAndroidBackupZip, pickAndroidBackup, prepareAndroidRestore, unpackAndroidZip } from './platform/desktop';
import { RESTORE_LOCK, deleteCopy, getCopy, readAllCache, replaceAllCache } from './store';
import { prepareUndoPlan, readPendingWithIntent, stageRestorePlan, type PendingWithIntent, type RestoreIntent, type StageRestoreDeps } from './restorePlan';
import { exprCount } from '../utils/speakDrill/exprModel';
import { keptRestoreFiles } from '../utils/keepAudioBackup';
import { checkPickedKept, unpackZipWithKept, type PickedKept } from './keptRestore';

const LOCK = RESTORE_LOCK;
const RESULT_KEY = 'linguaclip_phone_restore_result';
const INTENT_KEY = 'linguaclip_phone_restore_intent';
const AUDIO_DB = 'linguaclip_audio';
const AUDIO_STORES = ['audio', 'cache', 'pre'] as const;
// Desktop-only AI picture & TTS provider keys must never land on mobile via backup restore (docs/picture.md red line 10).
const MOBILE_SKIP_KEYS = new Set(['linguaclip_picture_ai', 'linguaclip_tts_config']);
const isPictureVideo = (v: Record<string, unknown>): boolean =>
  v.mediaKind === 'image' || (typeof v.id === 'string' && isPictureId(v.id));
export const filterMobileVideos = (videos: Record<string, unknown>[]): Record<string, unknown>[] =>
  videos.filter(v => !isPictureVideo(v));
export const filterMobileLocalPlan = (plan: { set: [string, string][]; remove: string[] }) => ({
  set: plan.set.filter(([k]) => !MOBILE_SKIP_KEYS.has(k)),
  remove: plan.remove.filter(k => !MOBILE_SKIP_KEYS.has(k)),
});
const locked = withExclusiveRestoreLock;
const never = () => new Promise<never>(() => {});
const reloading = () => { location.reload(); return never(); };

let audioDbOpening: Promise<IDBDatabase> | null = null;
const openAudioDb = () => (audioDbOpening ??= new Promise<IDBDatabase>((resolve, reject) => {
  const req = indexedDB.open(AUDIO_DB, 1);
  req.onupgradeneeded = () => {
    for (const s of AUDIO_STORES) {
      if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    }
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => { audioDbOpening = null; reject(req.error ?? new Error('cannot open linguaclip_audio')); };
}));

const settleTx = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error ?? new Error('pre transaction failed'));
  tx.onabort = () => reject(tx.error ?? new Error('pre transaction aborted'));
});

// Writes `staged` and `pre` in one atomic IDB transaction so any quota/write failure
// leaves the previous `pre` snapshot untouched and commits neither copy.
async function commitCopiesAtomically(staged: MobileBackup, newPre: MobileBackup): Promise<unknown> {
  const tx = (await openAudioDb()).transaction('pre', 'readwrite');
  const s = tx.objectStore('pre');
  let prevPre: unknown = null;
  const getReq = s.get('pre');
  getReq.onsuccess = () => { prevPre = getReq.result ?? null; };
  s.put(staged, 'staged');
  s.put(newPre, 'pre');
  await settleTx(tx);
  return prevPre;
}

async function rollbackCopiesAtomically(prevPre: unknown): Promise<void> {
  const tx = (await openAudioDb()).transaction('pre', 'readwrite');
  const s = tx.objectStore('pre');
  s.delete('staged');
  if (prevPre !== null && prevPre !== undefined) s.put(prevPre, 'pre');
  else s.delete('pre');
  await settleTx(tx);
}

// A failed swap went back to `pre`: moves the older copy in `staged` into `pre` in one transaction,
// so a failed write keeps `staged` (and the marker) for a retry. No `staged` = already moved.
async function promoteStagedToPre(): Promise<void> {
  const tx = (await openAudioDb()).transaction('pre', 'readwrite');
  const s = tx.objectStore('pre');
  const req = s.get('staged');
  req.onsuccess = () => {
    if (req.result === undefined || req.result === null) return;
    s.put(req.result, 'pre');
    s.delete('staged');
  };
  await settleTx(tx);
}

// Last step of going back after a failed swap; safe to run again after a kill at any point.
async function finishPromote(p: PendingWithIntent): Promise<void> {
  localStorage.setItem(PENDING_KEY, JSON.stringify({ ...p, promote: true }));
  await promoteStagedToPre();
  localStorage.removeItem(PENDING_KEY);
  if (p.zip) await cleanupAndroidStagedZip().catch(console.error);
  location.reload();
}

const clearSessionIntent = () => {
  try { sessionStorage.removeItem(INTENT_KEY); } catch { /* sessionStorage unavailable */ }
};
const readSessionIntent = (): RestoreIntent | null => {
  try {
    const v = sessionStorage.getItem(INTENT_KEY);
    return v === 'undo' || v === 'restore' ? v : null;
  } catch {
    return null;
  }
};

export interface PreSnapshotInfo {
  at: number;
  videos: number;
  cards: number;
}

export interface RestoreResult {
  kind: 'restore' | 'undo';
  videos: number;
  cards: number;
}

/** Reads current record and card counts; throws if either database is unreadable. `photos` is null when the photo library can't be read; `expr` = 「我的表达」count (null: unreadable). */
export async function currentCounts(): Promise<{ videos: number; cards: number; photos: number | null; expr: number | null }> {
  const [videos, review, scenes] = await Promise.all([
    getAllVideosFromDB(), readAll(), listAllLocalPictureSceneRows().catch(() => null),
  ]);
  return { videos: videos.length, cards: review.cards.length, photos: scenes ? scenes.filter(s => isMobilePictureId(s.id)).length : null, expr: exprCount(review.meta) };
}

/** Summary of the pre-restore snapshot saved in IndexedDB, or null when none exists or unreadable. */
export async function getPreSnapshotInfo(): Promise<PreSnapshotInfo | null> {
  try {
    const raw = await getCopy('pre');
    if (raw === null || checkMobile(raw) !== null) return null;
    const b = raw as MobileBackup;
    return { at: b.at, videos: b.videos.length, cards: b.review.cards.length };
  } catch {
    return null;
  }
}

/** Reads and clears the one-shot post-reload restore/undo summary from sessionStorage. */
export function consumeRestoreResult(): RestoreResult | null {
  try {
    const raw = sessionStorage.getItem(RESULT_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(RESULT_KEY);
    const parsed = JSON.parse(raw) as Partial<RestoreResult>;
    if ((parsed.kind !== 'restore' && parsed.kind !== 'undo')
      || typeof parsed.videos !== 'number'
      || typeof parsed.cards !== 'number') {
      return null;
    }
    return { kind: parsed.kind, videos: parsed.videos, cards: parsed.cards };
  } catch {
    return null;
  }
}

const allLocal = () => {
  const o: Record<string, string> = {};
  for (const k of Object.keys(localStorage)) o[k] = localStorage.getItem(k) ?? '';
  return o;
};

// Everything as it is now, checked. Any read failing throws: never half a backup.
async function buildSnapshotWithInfo(): Promise<{ backup: MobileBackup; omittedPictures: number; changedDuringRead?: boolean }> {
  const [videos, review, cache, pic] = await Promise.all([
    getAllVideosFromDB(),
    readAll(),
    readAllCache(),
    exportMobilePictureBackup(),
  ]);
  const b = makeBackup({
    videos,
    cards: review.cards,
    meta: review.meta,
    local: allLocal(),
    cache,
    ...(pic.backup.scenes.length > 0 ? { pictures: pic.backup } : {}),
  }, Date.now());
  const p = checkMobile(b);
  if (p) throw new BackupProblem('bad', p.why);
  return {
    backup: b,
    omittedPictures: pic.omittedScenes,
    ...(pic.changedDuringRead ? { changedDuringRead: true } : {}),
  };
}

export async function snapshot(opts?: { skipPictures?: boolean }): Promise<MobileBackup> {
  if (opts?.skipPictures) {
    const [videos, review, cache] = await Promise.all([
      getAllVideosFromDB(),
      readAll(),
      readAllCache(),
    ]);
    const b: MobileBackup = {
      ...makeBackup({ videos, cards: review.cards, meta: review.meta, local: allLocal(), cache }, Date.now()),
      keepLocalPictures: true,
    };
    const p = checkMobile(b);
    if (p) throw new BackupProblem('bad', p.why);
    return b;
  }
  const { backup, omittedPictures, changedDuringRead } = await buildSnapshotWithInfo();
  if (changedDuringRead) {
    throw new BackupProblem('pre', t('pictureMobile.preChanged'));
  }
  if (omittedPictures > 0) {
    throw new BackupProblem('pre', t('pictureMobile.preTooBig', { n: omittedPictures }));
  }
  return backup;
}

// Share sheet (iPhone: "Save to Files") when it takes files, else a download.
// On Android native, writes a desktop-compatible .zip (with optional API keys + clips) and opens system share.
export async function exportBackup(opts?: { includeKeys?: boolean }): Promise<{ videos: number; cards: number; omittedPictures?: number; keptMissing?: number } | null> {
  if (isAndroidNative()) {
    const res = await exportAndroidBackupZip(opts?.includeKeys ?? true);
    return res ? {
      videos: res.videos, cards: res.cards,
      ...(res.omittedPictures ? { omittedPictures: res.omittedPictures } : {}), ...(res.keptMissing ? { keptMissing: res.keptMissing } : {}),
    } : null;
  }
  const { backup: b, omittedPictures } = await buildSnapshotWithInfo();
  const date = new Date(b.at).toLocaleDateString('sv-SE'); // this phone's date, YYYY-MM-DD
  const file = new File([JSON.stringify(b)], t('m.bkFileName', { date }), { type: 'application/json' });
  const summary = {
    videos: b.videos.length,
    cards: b.review.cards.length,
    ...(omittedPictures > 0 ? { omittedPictures } : {}),
  };
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return summary;
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return null; // the user closed the sheet
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return summary;
}

// A picked file → a checked backup (BackupProblem when not one). Touches no data.
export const readBackupFile = async (f: File) => parseBackup(await f.text());

export interface PickedBackup {
  backup: MobileBackup;
  zip?: string;
  cross?: boolean;
  kept?: PickedKept; // the zip's kept original sound, checked (mobile/keptRestore.ts)
}

// Android native picker accepting desktop/Android `.zip` and PWA `.json` backups.
export async function pickAndReadAndroidBackup(): Promise<PickedBackup | null> {
  const picked = await pickAndroidBackup();
  if (!picked) return null;
  if (picked.kind === 'json') {
    return { backup: parseBackup(picked.text) };
  }
  const cross = (picked.manifest as { platform?: string } | null)?.platform !== 'android';
  try {
    const rawBackup = fromDesktopBackup(picked.manifest, picked.data, picked.appVersion, { crossPlatform: cross });
    const backup: MobileBackup = { ...rawBackup, videos: filterMobileVideos(rawBackup.videos) };
    const kept = await checkPickedKept(picked.stagedZip, picked.manifest, { videos: rawBackup.videos, reviewMeta: rawBackup.review.meta });
    return { backup, zip: picked.stagedZip, cross, kept };
  } catch (e) {
    await cleanupAndroidStagedZip().catch(console.error);
    throw e;
  }
}

export const discardAndroidStagedZip = (): Promise<void> => cleanupAndroidStagedZip();

const stageDeps = (): StageRestoreDeps => ({
  hasPending: () => localStorage.getItem(PENDING_KEY) !== null,
  prepare: () => prepareAndroidRestore(),
  snapshot,
  commitCopies: commitCopiesAtomically,
  rollbackCopies: rollbackCopiesAtomically,
  setPending: p => { localStorage.setItem(PENDING_KEY, JSON.stringify(p)); },
  clearIntent: clearSessionIntent,
});

// The user said yes: keep the current state, stage the backup atomically, then reload into the restore.
// Any failure leaves any existing `pre` untouched. Another window already restoring (its marker is
// there) = its copies are left alone, this one just reloads.
export const startRestore = (b: MobileBackup, opts?: { zip?: string; cross?: boolean; kept?: KeptPending }): Promise<void> => locked(async () => {
  await stageRestorePlan(b, opts, stageDeps());
  return reloading(); // the lock goes with the page
});

// Replaces records, cards, settings and caches with the copy `use` points at. Throws on any
// failure; the marker stays.
async function run(p: PendingWithIntent): Promise<void> {
  if (p.promote) return finishPromote(p);
  localStorage.setItem(PENDING_KEY, JSON.stringify({ ...p, tries: p.tries + 1 }));
  const raw = await getCopy(p.use);
  if (raw === null) throw new BackupProblem('gone', p.use);
  const problem = checkMobile(raw);
  if (problem) throw new BackupProblem(problem.code, problem.why);
  const b = raw as MobileBackup;
  const preserveLocalPictures = keepsLocalPictures(b, p.cross);
  const decodedPictures = preserveLocalPictures
    ? null
    : (b.pictures ? decodeMobilePictureBackup(b.pictures) : { scenes: [], images: new Map<string, Blob>() });
  if (p.use === 'staged' && p.zip) {
    // kept original sound first (staged, decoded, published), then the rest — never unpacked straight over kept-audio/
    await unpackZipWithKept(p.zip, p.kept, b.review.meta, { restoreFiles: keptRestoreFiles, unpack: unpackAndroidZip });
  }
  const videos = filterMobileVideos(b.videos);
  await replaceAllVideos(videos);
  await replaceAll(b.review.cards.map(c => (Array.isArray(c.reasons) ? c : { ...c, reasons: [] })), b.review.meta);
  const plan = filterMobileLocalPlan(planLocal(
    allLocal(),
    b.local,
    p.cross ? { crossPlatform: true, target: 'android' } : p.zip ? { includeKeys: true } : undefined,
  ));
  for (const [k, v] of plan.set) localStorage.setItem(k, v);
  for (const k of plan.remove) localStorage.removeItem(k);
  await replaceAllCache(b.cache);
  if (decodedPictures) {
    await replaceLocalPictureScenes(decodedPictures.scenes, decodedPictures.images);
  }
  markSyncDirty();
  const intent = p.intent ?? readSessionIntent();
  const kind: RestoreResult['kind'] = p.use === 'pre' || intent === 'undo' ? 'undo' : 'restore';
  clearSessionIntent();
  try {
    sessionStorage.setItem(RESULT_KEY, JSON.stringify({
      kind,
      videos: videos.length,
      cards: b.review.cards.length,
    } satisfies RestoreResult));
  } catch { /* sessionStorage unavailable */ }
  if (p.use === 'pre' && intent === 'undo') {
    // A failed swap ("换回上一份") went back to the state before it: `staged` still holds the
    // older copy the swap was bringing back, so it becomes the new `pre` and can still be swapped in.
    return finishPromote({ ...p, tries: p.tries + 1, intent: 'undo' });
  }
  localStorage.removeItem(PENDING_KEY);
  await deleteCopy('staged').catch(console.error);
  if (p.use === 'pre') await deleteCopy('pre').catch(console.error);
  if (p.zip) await cleanupAndroidStagedZip().catch(console.error);
  location.reload();
}

export const describe = (e: unknown) => {
  if (!(e instanceof BackupProblem)) return e instanceof Error ? e.message : String(e);
  if (e.code === 'desktop') return t('m.bkDesktop');
  if (e.code === 'newer') return t('backup.newer');
  if (e.code === 'pre') return t('restore.preFailed', { why: e.message });
  if (e.code === 'gone') return t('m.bkGone');
  return t('backup.bad', { why: e.message });
};

export type Boot = { ok: boolean; pending: PendingWithIntent | null; error: string | null; waiting?: boolean };

// Before render: no marker → start the app. Another window holding the lock = it is
// restoring: "wait" until it lets go, then start over. A marker already tried once (the page
// may have died during it) is not run again by itself: the failure screen asks.
export async function bootRestore(): Promise<Boot> {
  if (localStorage.getItem(PENDING_KEY) === null) return { ok: true, pending: null, error: null };
  if (!navigator.locks) return boot();
  return navigator.locks.request(LOCK, { ifAvailable: true }, async lock => {
    if (lock) return boot();
    void navigator.locks.request(LOCK, async () => { location.reload(); });
    return { ok: false, pending: null, error: null, waiting: true };
  });
}

// Holding the lock (or no locks at all): the marker read again, as it is now.
async function boot(): Promise<Boot> {
  const p = readPendingWithIntent(localStorage.getItem(PENDING_KEY));
  if (p === null) return { ok: true, pending: null, error: null };
  if (p === 'unreadable') return { ok: false, pending: null, error: t('restore.marker') };
  if (p.tries >= 1 && !p.promote) return { ok: false, pending: p, error: null };
  try {
    await run(p);
    return never(); // reloading
  } catch (e) {
    console.error('restore failed', e);
    const now = readPendingWithIntent(localStorage.getItem(PENDING_KEY));
    return { ok: false, pending: now === 'unreadable' ? null : now, error: describe(e) };
  }
}

// The failure screen's buttons. Each resolves only on failure (success reloads). Under the
// lock the marker is read again: another window may have finished or given up meanwhile
// (no marker: just reload), or switched it to `pre`.
export const currentPending = () => { const p = readPendingWithIntent(localStorage.getItem(PENDING_KEY)); return p === 'unreadable' ? null : p; };
export const retryRestore = () => locked(async () => {
  const p = currentPending();
  if (!p) return reloading();
  await run(p);
  return never();
});
export const restorePre = () => locked(async () => {
  if (localStorage.getItem(PENDING_KEY) === null) return reloading();
  const cur = currentPending();
  if (cur?.promote) { await run(cur); return never(); } // already back on `pre`: only the move is left
  await cleanupAndroidStagedZip().catch(console.error);
  await run({ use: 'pre', tries: 0, ...(cur?.intent ? { intent: cur.intent } : {}) });
  return never();
});
// From Settings after a completed restore: snapshots the current state into `pre`, stages the
// previous `pre` into `staged`, and reloads via PENDING_KEY so the swap itself can be undone too.
export const undoLastRestore = (): Promise<void> => locked(async () => {
  await prepareUndoPlan({ ...stageDeps(), getPre: () => getCopy('pre') });
  return reloading();
});
export const abandonRestore = () => locked(async () => {
  clearSessionIntent();
  localStorage.removeItem(PENDING_KEY);
  await deleteCopy('staged').catch(console.error);
  await cleanupAndroidStagedZip().catch(console.error);
  return reloading();
});
