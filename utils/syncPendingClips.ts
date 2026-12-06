// 跨设备同步待下载片段队列、解包防清扫锁与片段挂载辅助（PWA 安全，零 Tauri / clips 依赖）。
import { readAll, setClip, type Clip, type ReviewCard } from './review';
import { META_SYNC_PENDING_CLIPS, readSyncMetaFromReviewMeta, type PendingClipEntry } from './syncMeta';
import type { NeededClip } from './syncTypes';

const REVIEW_DB = 'linguaclip_review';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const settleIdbTx = (tx: IDBTransaction, what: string): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error(`${what} failed`));
    tx.onabort = () => reject(tx.error ?? new Error(`${what} aborted`));
  });

export function openSyncReviewDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(REVIEW_DB, 1);
    req.onupgradeneeded = () => {
      for (const n of ['cards', 'meta']) {
        if (!req.result.objectStoreNames.contains(n)) req.result.createObjectStore(n, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open review database'));
  });
}

let clipsUnpackingDepth = 0;
export const isClipsUnpacking = (): boolean => clipsUnpackingDepth > 0;
export async function withClipsUnpacking<T>(fn: () => Promise<T>): Promise<T> {
  clipsUnpackingDepth++;
  try { return await fn(); } finally { clipsUnpackingDepth--; }
}

/** Read pending (not-yet-downloaded) clip map from `linguaclip_review.meta`. */
export async function getPendingClipsMap(): Promise<Record<string, PendingClipEntry>> {
  return readSyncMetaFromReviewMeta((await readAll()).meta).pendingClips;
}

/** Return unique filenames of ALL pending clips so `clips.ts` sweep protects them. */
export async function pendingClipsList(): Promise<string[]> {
  const out = new Set<string>();
  for (const clip of Object.values(await getPendingClipsMap())) {
    if (clip.file) out.add(clip.file);
    if (clip.image) out.add(clip.image);
  }
  return [...out];
}

/** Return unique filenames of pending clips that actually have an uploaded remote pack. */
export async function downloadablePendingClipsList(): Promise<string[]> {
  const out = new Set<string>();
  for (const clip of Object.values(await getPendingClipsMap())) {
    if (!clip.packName) continue;
    if (clip.file) out.add(clip.file);
    if (clip.image) out.add(clip.image);
  }
  return [...out];
}

/** Remove mounted card IDs from `sync_pending_clips` after their clip files land on disk. */
export async function clearPendingClips(cardIds: string[]): Promise<void> {
  if (cardIds.length === 0) return;
  const rdb = await openSyncReviewDB();
  const tx = rdb.transaction(['meta'], 'readwrite');
  const mStore = tx.objectStore('meta');
  const req = mStore.get(META_SYNC_PENDING_CLIPS);
  req.onsuccess = () => {
    const row = req.result;
    const map = isRecord(row) && isRecord(row.map) ? { ...(row.map as Record<string, PendingClipEntry>) } : {};
    let changed = false;
    for (const id of cardIds) if (id in map) { delete map[id]; changed = true; }
    if (changed) mStore.put({ id: META_SYNC_PENDING_CLIPS, map });
  };
  await settleIdbTx(tx, 'clear pending clips');
}

/** Skip needed clips whose source video exists locally (can be cut locally for free). */
export async function filterDownloadableClips(
  items: NeededClip[], cardMap: Map<string, ReviewCard>, findVideo?: (c: ReviewCard) => Promise<string | null>,
): Promise<NeededClip[]> {
  if (!findVideo) return items;
  const out: NeededClip[] = [];
  for (const item of items) {
    const card = cardMap.get(item.cardId);
    if (card && await findVideo(card).catch(() => null)) continue;
    out.push(item);
  }
  return out;
}

/** Mount extracted clip files onto cards via `setClip(..., true)` and clear them from `sync_pending_clips`. */
export async function mountExtractedClips(
  items: NeededClip[], extracted: string[], mountClip: typeof setClip = setClip,
): Promise<number> {
  const got = new Set(extracted), mountedIds: string[] = [];
  for (const item of items) {
    if (!got.has(item.clip.file)) continue;
    const clip: Clip = item.clip.image && !got.has(item.clip.image)
      ? { kind: item.clip.kind, file: item.clip.file, from: item.clip.from } : item.clip;
    await mountClip([item.cardId], clip, true);
    mountedIds.push(item.cardId);
  }
  if (mountedIds.length > 0) await clearPendingClips(mountedIds);
  return mountedIds.length;
}
