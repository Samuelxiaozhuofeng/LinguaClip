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
import { isPickHoldActive, META_PICK_HOLDS, readPickHoldsFromReviewMeta } from './exprWrite/pickHold';
import { isRestorePending, withExclusiveRestoreLock } from './picture/localLocks';
import { setClip, type ReviewCard } from './review';
import { moveExprVideo, purgeExprVideos, reviseExprVideo } from './speakDrill/exprStore';
import { srtHash } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { mergeCard, type SyncMergeResult } from './syncMerge';
import {
  META_SYNC_CARDS, META_SYNC_PENDING_CLIPS, META_SYNC_REDIRECTS, META_SYNC_TOMBSTONES,
  readSyncMetaFromReviewMeta, type PendingClipEntry,
} from './syncMeta';
import { openSyncReviewDB, settleIdbTx } from './syncPendingClips';
import { META_SYNC_SETTINGS, SAFE_SYNC_SETTING_KEYS, applyLiveLocalStorageMerge } from './syncSettingsApply';
import { headerToVideoRecord, isReadableLocalVideo } from './syncSnapshotBuild';
import type { CardSyncMeta, MergeResult, SyncPlatform, SyncTombstones } from './syncTypes';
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
export {
  clearPendingClips, downloadablePendingClipsList, filterDownloadableClips,
  getPendingClipsMap, isClipsUnpacking, mountExtractedClips, pendingClipsList, withClipsUnpacking,
} from './syncPendingClips';
export const RESTORE_LOCK = 'linguaclip-restore';

/** Run `fn` exclusively under the shared Web Lock `'linguaclip-restore'`, aborting if a restore is pending. */
export function withRestoreLock<T>(fn: () => Promise<T>): Promise<T> {
  return withExclusiveRestoreLock(async () => {
    if (isRestorePending()) throw new Error('sync:restore_pending');
    return fn();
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
  const goneVideoIds: string[] = []; // deleted here by a tombstone / gc floor (「我的表达」clears their sources after)
  const movedVideos: { from: string; to: string; same: boolean; subtitleText?: string }[] = []; // re-keyed: same subtitles → sources move
  const revisedVideos: { id: string; text: string }[] = []; // subtitles replaced by the remote revision: sources found again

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
          if (nextSub && nextSub !== local.subtitleText) revisedVideos.push({ id: v.id, text: nextSub });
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
        if (canRekeyDel || (tomb && tomb.at >= born) || (gcFloorAt > 0 && born > 0 && born <= gcFloorAt)) {
          store.delete(id);
          const to = canRekeyDel ? readyRekeys.find(r => r.from === id)?.to : undefined;
          const toHash = to ? mergedVideos.get(to)?.srtHash ?? (existing.get(to)?.subtitleText ? srtHash(existing.get(to)!.subtitleText) : '') : '';
          const toSubText = to ? ((mergedVideos.get(to)?.srtHash ? downloadedSubs[mergedVideos.get(to)!.srtHash!] : undefined) ?? existing.get(to)?.subtitleText) : undefined;
          if (to) movedVideos.push({ from: id, to, same: !!local.subtitleText && srtHash(local.subtitleText) === toHash, ...(toSubText ? { subtitleText: toSubText } : {}) });
          else goneVideoIds.push(id);
        } else liveVideoIds.add(id);
      }
    };
    await settleIdbTx(tx, 'sync videos');
  }
  // 「我的表达」(this device only, never synced): fire-and-forget, never blocks the merge. Runs after this restore lock is let go.
  if (goneVideoIds.length) void purgeExprVideos(goneVideoIds).catch(e => console.error('[myExpr] purge after sync failed:', e));
  for (const m of movedVideos) void moveExprVideo(m.from, m.to, m.same).catch(e => console.error('[myExpr] move after sync failed:', e));
  for (const r of revisedVideos) void reviseExprVideo(r.id, r.text).catch(e => console.error('[myExpr] revise after sync failed:', e));
  // 看剧标记（仅本机、不同步）：收成一次串行调用，保证删 / 搬 / 重定位不乱序。
  if (goneVideoIds.length || movedVideos.length || revisedVideos.length) {
    void import('./watchMarks').then(m => m.syncWatchMarksBatch({ gone: goneVideoIds, moved: movedVideos, revised: revisedVideos })).catch(e => console.error('[watchMarks] sync batch failed:', e));
  }
  // 原声清单（本机）：换 id 跟着搬，素材被同步删掉只改 orphan，片段一个不删（docs/keep-audio.md §7）。
  if (goneVideoIds.length || movedVideos.length) {
    void import('./keepAudioIds').then(m => m.syncKeepAudioBatch({ gone: goneVideoIds, moved: movedVideos })).catch(e => console.error('[keepAudio] sync batch failed:', e));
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
    const rdb = await openSyncReviewDB();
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

      const killedIds = new Set<string>();
      for (const [cid, fresh] of freshCards) {
        if (mergedCards.has(cid)) continue;
        const born = liveMeta.cardMeta[cid]?.bornAt ?? fresh.createdAt ?? 0;
        const vTomb = fresh.videoId && !isPictureId(fresh.videoId) ? vTombs[fresh.videoId] : undefined;
        const rekeyedAway = !!fresh.videoId && readyRekeyFromSet.has(fresh.videoId) && !skippedVideoSet.has(readyRekeys.find(r => r.from === fresh.videoId)?.to ?? '');
        const killed = ((cTombs[cid] ?? 0) >= born && (cTombs[cid] ?? 0) > 0) ||
          (!!vTomb && !vTomb.keepCards && born <= vTomb.at) || rekeyedAway || (gcFloorAt > 0 && born > 0 && born <= gcFloorAt);
        if (killed) { killedIds.add(cid); cStore.delete(cid); delete nextCardMeta[cid]; delete nextPendingClips[cid]; }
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
      // Drop holds once merged with a peer/published snapshot, deleted, expired, or modified.
      const liveHolds = readPickHoldsFromReviewMeta(liveMetaRows);
      if (Object.keys(liveHolds).length > 0) {
        const nextHolds = { ...liveHolds };
        const applyNow = result.snapshot.exportedAt || Date.now();
        let holdsChanged = false;
        for (const [cid, hold] of Object.entries(nextHolds)) {
          const fresh = freshCards.get(cid);
          if (mergedCards.has(cid) || killedIds.has(cid) || !fresh || !isPickHoldActive(fresh, nextCardMeta[cid], hold, applyNow)) {
            delete nextHolds[cid];
            holdsChanged = true;
          }
        }
        if (holdsChanged) {
          if (Object.keys(nextHolds).length > 0) mStore.put({ id: META_PICK_HOLDS, map: nextHolds });
          else mStore.delete(META_PICK_HOLDS);
        }
      }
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
    await settleIdbTx(tx, 'sync review');
  }

  await setClip([], { kind: 'audio', file: '', from: 0 }).catch(() => {});
  await refreshVocabCache().catch(() => {});
  await refreshLedgerCache().catch(() => {});

  // 5. Re-read live stats, playback/reading positions, readLooked/readGloss & settings before committing.
  applyDaysDev(result.snapshot.daysDev);
  const actualWatchUpdatedIds = await applyLiveLocalStorageMerge({ result, devId, liveVideoIds, readyRekeys });
  if (actualWatchUpdatedIds.length > 0) await args.onWatchPosUpdated?.(actualWatchUpdatedIds);
  // 新装机若通过同步拉来了旧数据（首次标记前），立刻刷新「标记同时加入复习」的老安装判定。
  void import('./markReviewPref').then(m => m.refreshMarkReviewDefault()).catch(() => {});
  return { skippedMissingSubVideos, pendingClipsCount };
}
