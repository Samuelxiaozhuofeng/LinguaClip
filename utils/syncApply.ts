/**
 * Local snapshot collection and incremental non-destructive IDB merge apply
 * for cross-device sync (docs/sync.md).
 * Zero @tauri-apps/* imports, zero `utils/clips.ts` imports (PWA-safe), zero IDB `clear()`.
 */
import type { VideoRecord } from '../types';
import type { RekeyFilesResult } from './desktop';
import { getAllVideosFromDB, initDB } from './fileSystemAccess';
import { isImage } from './mediaKind';
import { isPictureId } from './picture/ids';
import { readAll, setClip, type Clip, type ReviewCard } from './review';
import { srtHash } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { mergeCard, type SyncMergeResult } from './syncMerge';
import {
  META_SYNC_CARDS, META_SYNC_PENDING_CLIPS, META_SYNC_REDIRECTS, META_SYNC_TOMBSTONES,
  readSyncMetaFromReviewMeta, type PendingClipEntry,
} from './syncMeta';
import { META_SYNC_SETTINGS, SAFE_SYNC_SETTING_KEYS, applyLiveLocalStorageMerge } from './syncSettingsApply';
import { headerToVideoRecord, isReadableLocalVideo } from './syncSnapshotBuild';
import type { CardSyncMeta, MergeResult, NeededClip, SyncPlatform, SyncTombstones } from './syncTypes';
import { applyDaysDev } from './today';
import {
  extractLedgerFromReviewMeta, mergeLedgerDev, mergeVocabMonthly, META_SYNC_LEDGER, refreshLedgerCache,
} from './growthLedger';
import { mergeRelistenState } from './relisten';
import { refreshVocabCache } from './vocabBrain';
import {
  entryDominatedBy, extractVocabFromReviewMeta, mergeVocabMaps, META_VOCAB_PEER_CACHE, prunePeerCache,
  VOCAB_BASE_PREFIX, VOCAB_DELTA_PREFIX, type VocabEntry,
} from './vocabSync';

export { SAFE_SYNC_SETTING_KEYS };
export {
  buildLocalSnapshot, parsePeerSnapshot, remergeWithoutUnreadyRekeys,
  type BuildSnapshotOptions, type LocalSnapshotBundle,
} from './syncSnapshotBuild';
export const RESTORE_LOCK = 'linguaclip-restore';
const REVIEW_DB = 'linguaclip_review';

let clipsUnpackingDepth = 0;
export const isClipsUnpacking = (): boolean => clipsUnpackingDepth > 0;
export async function withClipsUnpacking<T>(fn: () => Promise<T>): Promise<T> {
  clipsUnpackingDepth++;
  try { return await fn(); } finally { clipsUnpackingDepth--; }
}

/** Run `fn` exclusively under the shared Web Lock `'linguaclip-restore'` when available. */
export function withRestoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks?.request ? locks.request(RESTORE_LOCK, fn) : fn();
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const settleTx = (tx: IDBTransaction, what: string): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error(`${what} failed`));
    tx.onabort = () => reject(tx.error ?? new Error(`${what} aborted`));
  });

function openReviewDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(REVIEW_DB, 1);
    req.onupgradeneeded = () => { for (const n of ['cards', 'meta']) if (!req.result.objectStoreNames.contains(n)) req.result.createObjectStore(n, { keyPath: 'id' }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open review database'));
  });
}

export interface ApplyMergeArgs {
  result: MergeResult | SyncMergeResult;
  downloadedSubs: Record<string, string>;
  downloadedVocabBases?: Record<string, Record<string, VocabEntry>>;
  platform: SyncPlatform;
  localOwnDir: string;
  candidatePathExists?: (p: string) => Promise<boolean>;
  rekeyFiles?: (from: string, to: string) => Promise<RekeyFilesResult | number>;
  onWatchPosUpdated?: (ids: string[]) => Promise<void>;
}

export interface ApplyMergeStats {
  skippedMissingSubVideos: string[];
  pendingClipsCount: number;
}

/** Incrementally apply a `MergeResult` to IDB & localStorage without ever clearing stores or reloading. */
export async function applyMergeToLocal(args: ApplyMergeArgs): Promise<ApplyMergeStats> {
  const { result, downloadedSubs } = args;
  const devId = getSyncDeviceId();
  const mergedVideos = new Map(result.snapshot.videos.map(v => [v.id, v]));

  // 1. Only execute rekeys whose winning target already has readable local subtitles or has its subtitle ready.
  const preExisting = new Map<string, VideoRecord>(((await getAllVideosFromDB()) as VideoRecord[]).map(r => [r.id, r]));
  const candidateRekeys = result.rekeys.filter(({ to }) => {
    if (isReadableLocalVideo(preExisting.get(to))) return true;
    const w = mergedVideos.get(to);
    return !!(w?.srtHash && downloadedSubs[w.srtHash]);
  });
  const readyRekeys: { from: string; to: string }[] = [];
  const movedMediaPaths = new Map<string, string>();
  const movedMediaByWinner = new Map<string, string>();

  for (const r of candidateRekeys) {
    try {
      const res = await args.rekeyFiles?.(r.from, r.to);
      if (res && typeof res === 'object' && Array.isArray(res.mediaPaths)) {
        for (const [oldP, newP] of res.mediaPaths) {
          movedMediaPaths.set(oldP, newP);
          if (!movedMediaByWinner.has(r.to)) movedMediaByWinner.set(r.to, newP);
        }
      }
      readyRekeys.push(r);
    } catch (e) { console.warn('sync rekeyFiles failed:', r.from, r.to, e); }
  }
  const readyRekeyFromSet = new Set(readyRekeys.map(r => r.from));

  // 2. Probe Mac↔Windows candidate remapped paths before opening any IDB transaction.
  const verifiedPaths: Record<string, string> = {};
  if (args.candidatePathExists) {
    await Promise.all(Object.entries(result.candidateRemappedPaths).map(async ([vid, p]) => {
      try { if (p && await args.candidatePathExists!(p)) verifiedPaths[vid] = p; } catch { /* unverified */ }
    }));
  }

  const rawVTombs = result.snapshot.tombstones.videos ?? {};
  const vTombs: typeof rawVTombs = {};
  for (const [vid, tomb] of Object.entries(rawVTombs)) {
    if (!isPictureId(vid)) vTombs[vid] = tomb;
  }
  const gcFloorAt = result.snapshot.tombstones.gcFloorAt ?? 0;
  const skippedMissingSubVideos: string[] = [];
  const skippedVideoSet = new Set<string>();
  const liveVideoIds = new Set<string>();

  // 3. Videos: single incremental readwrite transaction (never `clear()`).
  {
    const db = await initDB();
    const tx = db.transaction(['videos'], 'readwrite');
    const store = tx.objectStore('videos');
    const allReq = store.getAll();
    allReq.onsuccess = () => {
      const existing = new Map<string, VideoRecord>(((allReq.result as VideoRecord[] | undefined) ?? []).map(r => [r.id, r]));
      const remapPathIfMoved = (p?: string) => (p && movedMediaPaths.has(p) ? movedMediaPaths.get(p)! : p);
      for (const v of result.snapshot.videos) {
        // Ignore incoming picture record headers (never create or overwrite local picture records).
        if (v.mediaKind === 'image' || isPictureId(v.id)) continue;
        const local = existing.get(v.id);
        if (local) {
          liveVideoIds.add(v.id);
          if (local.importJob || isImage(local) || isPictureId(local.id)) continue;
          const localHash = local.subtitleText ? srtHash(local.subtitleText) : '';
          const subMissing = !!(v.srtHash && v.srtHash !== localHash && !downloadedSubs[v.srtHash]);
          const nextSub = v.srtHash && v.srtHash !== localHash && downloadedSubs[v.srtHash] ? downloadedSubs[v.srtHash] : local.subtitleText;
          const localP = remapPathIfMoved(local.videoPath);
          const nextPath = localP !== undefined ? localP : (movedMediaByWinner.get(v.id) ?? verifiedPaths[v.id] ?? remapPathIfMoved(v.videoPath));
          const mergedRec = headerToVideoRecord(v, nextSub, nextPath);
          if (subMissing) {
            mergedRec.subtitleText = local.subtitleText;
            mergedRec.totalSubtitles = local.totalSubtitles;
            mergedRec.videoFileName = local.videoFileName;
            if (local.mediaKind !== undefined) mergedRec.mediaKind = local.mediaKind;
            else delete mergedRec.mediaKind;
            if (local.subsAt !== undefined) mergedRec.subsAt = local.subsAt;
            else delete mergedRec.subsAt;
            if (local.subsBy !== undefined) mergedRec.subsBy = local.subsBy;
            else delete mergedRec.subsBy;
          }
          if ((local.lastPracticed || 0) > (v.lastPracticed || 0)) {
            Object.assign(mergedRec, {
              currentSubtitleIndex: local.currentSubtitleIndex, currentSectionIndex: local.currentSectionIndex,
              completionRate: local.completionRate, lastPracticed: local.lastPracticed,
              totalPracticeTime: Math.max(local.totalPracticeTime || 0, v.totalPracticeTime || 0),
            });
          }
          const mergedRelisten = mergeRelistenState(local.relisten, v.relisten);
          if (mergedRelisten) mergedRec.relisten = mergedRelisten;
          else delete mergedRec.relisten;
          store.put(mergedRec);
        } else {
          const subText = v.srtHash ? downloadedSubs[v.srtHash] : undefined;
          if (!subText) { skippedMissingSubVideos.push(v.id); skippedVideoSet.add(v.id); continue; }
          liveVideoIds.add(v.id);
          const nextPath = movedMediaByWinner.get(v.id) ?? verifiedPaths[v.id] ?? remapPathIfMoved(v.videoPath);
          store.put(headerToVideoRecord(v, subText, nextPath));
        }
      }
      for (const [id, local] of existing) {
        // Skip local image records: they never enter sync snapshots, so remote absence / tombstones / gcFloorAt never deletes them.
        if (mergedVideos.has(id) || local.importJob || isImage(local) || isPictureId(id)) { liveVideoIds.add(id); continue; }
        const tomb = vTombs[id], born = local.dateAdded || 0;
        const canRekeyDel = readyRekeyFromSet.has(id) && !skippedVideoSet.has(readyRekeys.find(r => r.from === id)?.to ?? '');
        if (canRekeyDel || (tomb && tomb.at >= born) || (gcFloorAt > 0 && born > 0 && born <= gcFloorAt)) store.delete(id);
        else liveVideoIds.add(id);
      }
    };
    await settleTx(tx, 'sync videos');
  }

  // 4. Cards & sync metadata: single incremental readwrite transaction with concurrent re-merge.
  const neededClipMap = new Map<string, PendingClipEntry>(
    result.neededClips.map(n => [n.cardId, { ...n.clip, ...(n.packName ? { packName: n.packName } : {}) }]),
  );
  const mergedCards = new Map(result.snapshot.cards.map(c => [c.id, c]));
  const cTombs = result.snapshot.tombstones.cards ?? {};
  const nextRedirects: Record<string, string> = {};
  for (const [from, to] of Object.entries(result.snapshot.idRedirects ?? {})) {
    if (!skippedVideoSet.has(to)) nextRedirects[from] = to;
  }
  let pendingClipsCount = 0;

  {
    const rdb = await openReviewDB();
    const tx = rdb.transaction(['cards', 'meta'], 'readwrite');
    const cStore = tx.objectStore('cards'), mStore = tx.objectStore('meta');
    const cAllReq = cStore.getAll(), mAllReq = mStore.getAll();
    let cardsReady = false, metaReady = false;

    const run = () => {
      if (!cardsReady || !metaReady) return;
      const freshCards = new Map<string, ReviewCard>(((cAllReq.result as ReviewCard[] | undefined) ?? []).map(c => [c.id, c]));
      const liveMeta = readSyncMetaFromReviewMeta((mAllReq.result as Record<string, unknown>[] | undefined) ?? []);
      const nextCardMeta: Record<string, CardSyncMeta> = { ...result.snapshot.cardMeta };
      const nextTombs: SyncTombstones = {
        videos: { ...vTombs }, cards: { ...cTombs }, ...(gcFloorAt > 0 ? { gcFloorAt } : {}),
      };
      for (const [vid, t] of Object.entries(liveMeta.tombstones.videos)) {
        if (isPictureId(vid)) continue;
        if (!nextTombs.videos[vid] || t.at > nextTombs.videos[vid].at) nextTombs.videos[vid] = t;
      }
      for (const [cid, at] of Object.entries(liveMeta.tombstones.cards)) {
        if (!nextTombs.cards[cid] || at > nextTombs.cards[cid]) nextTombs.cards[cid] = at;
      }
      const nextPendingClips: Record<string, PendingClipEntry> = { ...liveMeta.pendingClips };

      for (const [cid, mergedCard] of mergedCards) {
        const fresh = freshCards.get(cid);
        const targetMeta = result.snapshot.cardMeta[cid] ?? { bornAt: mergedCard.createdAt || 0 };
        if (!fresh && (liveMeta.tombstones.cards[cid] ?? 0) >= targetMeta.bornAt) {
          delete nextCardMeta[cid]; delete nextPendingClips[cid]; continue;
        }
        let finalCard: ReviewCard = { ...mergedCard }, finalMeta: CardSyncMeta = targetMeta;
        if (fresh) {
          const remerged = mergeCard(fresh, liveMeta.cardMeta[cid], devId, mergedCard, targetMeta, result.snapshot.devId);
          finalCard = remerged.card; finalMeta = remerged.meta;
          if (fresh.videoPath !== undefined) finalCard.videoPath = fresh.videoPath;
        }
        if (finalCard.videoPath && movedMediaPaths.has(finalCard.videoPath)) {
          finalCard.videoPath = movedMediaPaths.get(finalCard.videoPath)!;
        } else if (finalCard.videoId && movedMediaByWinner.has(finalCard.videoId) && (!finalCard.videoPath || movedMediaPaths.has(finalCard.videoPath))) {
          finalCard.videoPath = movedMediaByWinner.get(finalCard.videoId)!;
        } else if (finalCard.videoPath === undefined && finalCard.videoId && verifiedPaths[finalCard.videoId]) {
          finalCard.videoPath = verifiedPaths[finalCard.videoId];
        }
        if (fresh?.clip) { finalCard.clip = fresh.clip; delete nextPendingClips[cid]; }
        else if (neededClipMap.has(cid)) { delete finalCard.clip; nextPendingClips[cid] = neededClipMap.get(cid)!; }
        cStore.put(finalCard);
        nextCardMeta[cid] = finalMeta;
      }

      for (const [cid, fresh] of freshCards) {
        if (mergedCards.has(cid)) continue;
        const born = liveMeta.cardMeta[cid]?.bornAt ?? fresh.createdAt ?? 0;
        const vTomb = fresh.videoId && !isPictureId(fresh.videoId) ? vTombs[fresh.videoId] : undefined;
        const rekeyedAway = !!fresh.videoId && readyRekeyFromSet.has(fresh.videoId) && !skippedVideoSet.has(readyRekeys.find(r => r.from === fresh.videoId)?.to ?? '');
        const killed = ((cTombs[cid] ?? 0) >= born && (cTombs[cid] ?? 0) > 0) ||
          (!!vTomb && !vTomb.keepCards && born <= vTomb.at) || rekeyedAway || (gcFloorAt > 0 && born > 0 && born <= gcFloorAt);
        if (killed) { cStore.delete(cid); delete nextCardMeta[cid]; delete nextPendingClips[cid]; }
        else if (liveMeta.cardMeta[cid]) nextCardMeta[cid] = liveMeta.cardMeta[cid];
      }

      for (const cid of Object.keys(nextPendingClips)) {
        const fresh = freshCards.get(cid);
        if ((!mergedCards.has(cid) && !fresh) || fresh?.clip) delete nextPendingClips[cid];
      }
      pendingClipsCount = Object.keys(nextPendingClips).length;

      mStore.put({ id: META_SYNC_CARDS, map: nextCardMeta });
      mStore.put({ id: META_SYNC_TOMBSTONES, videos: nextTombs.videos, cards: nextTombs.cards, ...(nextTombs.gcFloorAt !== undefined ? { gcFloorAt: nextTombs.gcFloorAt } : {}) });
      mStore.put({ id: META_SYNC_PENDING_CLIPS, map: nextPendingClips });
      mStore.put({ id: META_SYNC_REDIRECTS, map: nextRedirects });
      if (result.snapshot.settings) mStore.put({ id: META_SYNC_SETTINGS, map: result.snapshot.settings });

      // Atomically persist merged vocab_base (adopted), vocab_delta (re-merged with live lookups & pruned against effectiveBase), and vocab_peer_cache.
      const liveMetaRows = (mAllReq.result as Record<string, unknown>[] | undefined) ?? [];
      const liveVocab = extractVocabFromReviewMeta(liveMetaRows);
      const syncRes = result as Partial<SyncMergeResult>;
      const adoptedBases = syncRes.adoptedVocabBases ?? {};
      for (const [lang, adopted] of Object.entries(adoptedBases)) {
        if (!liveVocab.bases[lang]) {
          mStore.put({ id: `${VOCAB_BASE_PREFIX}${lang}`, hash: adopted.hash, entries: adopted.entries });
        }
      }
      const incomingDeltas = result.snapshot.vocabDelta ?? {};
      const vocabLangs = new Set<string>([
        ...Object.keys(incomingDeltas),
        ...Object.keys(adoptedBases),
        ...Object.keys(liveVocab.deltas),
      ]);
      for (const lang of vocabLangs) {
        const effectiveBase = liveVocab.bases[lang]?.entries ?? adoptedBases[lang]?.entries;
        const mergedDelta = mergeVocabMaps(incomingDeltas[lang], liveVocab.deltas[lang]?.entries);
        const cleanedDelta: Record<string, VocabEntry> = {};
        for (const k of Object.keys(mergedDelta).sort()) {
          const e = mergedDelta[k];
          if (effectiveBase && entryDominatedBy(e, effectiveBase[k])) continue;
          cleanedDelta[k] = e;
        }
        if (Object.keys(cleanedDelta).length > 0) {
          mStore.put({ id: `${VOCAB_DELTA_PREFIX}${lang}`, entries: cleanedDelta });
        } else if (liveVocab.deltas[lang]) {
          mStore.delete(`${VOCAB_DELTA_PREFIX}${lang}`);
        }
      }
      const activeVocabHashes = syncRes.activeVocabHashes ?? [];
      if (args.downloadedVocabBases || Object.keys(liveVocab.peerCache).length > 0) {
        const nextPeerCache = prunePeerCache(liveVocab.peerCache, args.downloadedVocabBases, activeVocabHashes);
        if (Object.keys(nextPeerCache).length > 0) mStore.put({ id: META_VOCAB_PEER_CACHE, byHash: nextPeerCache });
        else if (Object.keys(liveVocab.peerCache).length > 0) mStore.delete(META_VOCAB_PEER_CACHE);
      }

      // Atomically re-merge & persist permanent monthly growth ledger so in-flight ticks are never lost.
      const liveLedgerData = extractLedgerFromReviewMeta(liveMetaRows);
      const nextLedger = mergeLedgerDev(liveLedgerData.ledger, result.snapshot.ledger);
      const nextVocabMonthly = mergeVocabMonthly(liveLedgerData.vocabMonthly, result.snapshot.vocabMonthly);
      if (Object.keys(nextLedger).length > 0 || Object.keys(nextVocabMonthly).length > 0) {
        mStore.put({ id: META_SYNC_LEDGER, ledger: nextLedger, vocabMonthly: nextVocabMonthly });
      }
    };
    cAllReq.onsuccess = () => { cardsReady = true; run(); };
    mAllReq.onsuccess = () => { metaReady = true; run(); };
    await settleTx(tx, 'sync review');
  }

  await setClip([], { kind: 'audio', file: '', from: 0 }).catch(() => {});
  await refreshVocabCache().catch(() => {});
  await refreshLedgerCache().catch(() => {});

  // 5. Re-read live stats, playback/reading positions, readLooked/readGloss & settings before committing.
  applyDaysDev(result.snapshot.daysDev);
  const actualWatchUpdatedIds = await applyLiveLocalStorageMerge({ result, devId, liveVideoIds, readyRekeys });
  if (actualWatchUpdatedIds.length > 0) await args.onWatchPosUpdated?.(actualWatchUpdatedIds);
  return { skippedMissingSubVideos, pendingClipsCount };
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
  const rdb = await openReviewDB();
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
  await settleTx(tx, 'clear pending clips');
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
