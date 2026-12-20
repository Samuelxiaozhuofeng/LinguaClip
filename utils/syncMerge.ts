/**
 * Pure snapshot-level multi-device merge engine (docs/sync.md).
 *
 * Guarantees commutativity, associativity, and idempotency across Desktop, Android,
 * and iPhone PWA without network IO, without @tauri-apps/* imports, and without
 * ever calling `Date.now()`.
 */
import type { ReviewCard } from './review';
import { isPictureId } from './picture/ids';
import { pickSourceLang } from './exprWrite/source';
import { mergeCard } from './syncCardMerge';
import { withResetAt } from './reviewFocusPure';
import { mergeAudioRelay } from './syncAudioMerge';
import { mergePositions, mergeReadLookedAndGloss } from './syncPositions';
import { computeMergeSummaryAndAlert } from './syncSafety';
import {
  buildRedirects, buildWinnerAlignmentIndex, mergeDaysDev, mergeSettings, mergeTwoVideos, rekeyBounds,
  remapCardIdString, remapSnapshot, resolveVideoPathForLocal, sortObj,
} from './syncRekey';
import {
  ACTIVE_PEER_WINDOW_MS, SYNC_FORMAT, TOMBSTONE_GC_AGE_MS,
  type CardSyncMeta, type DeviceSnapshot, type MergeOptions, type MergeResult, type NeededClip,
  type SyncPlatform, type SyncTombstones, type SyncVideoHeader, type VideoTombstone,
} from './syncTypes';
import { mergeVocabSnapshots, type VocabEntry } from './vocabSync';
import {
  mergeLedgerDev, mergeVocabMonthly, sameLedgerDev, sameVocabMonthly,
  sanitizeLedgerDev, sanitizeVocabMonthly,
} from './growthLedger';

export * from './syncTypes';
export { mergeCard, mergeSignedTs, sameFsrs } from './syncCardMerge';

export interface SyncMergeOptions extends MergeOptions {
  /** Locally known vocab bases by SHA-256 hash (local vocab_base:* + vocab_peer_cache + downloaded/pack bases). */
  vocabEntriesByHash?: Record<string, Record<string, VocabEntry>>;
}

export interface SyncMergeResult extends MergeResult {
  neededVocabHashes: string[];
  activeVocabHashes: string[];
  adoptedVocabBases: Record<string, { hash: string; entries: Record<string, VocabEntry> }>;
  vocabChanged: boolean;
  ledgerChanged: boolean;
}

function findPackForClip(clipPacks: Record<string, string[]> | undefined, file: string): string | undefined {
  if (!clipPacks) return undefined;
  for (const name of Object.keys(clipPacks).sort()) {
    if (clipPacks[name]?.includes(file)) return name;
  }
  return undefined;
}

/** Merge `local` snapshot with zero or more `peers` snapshots deterministically. */
export function mergeSnapshots(
  local: DeviceSnapshot,
  peers: DeviceSnapshot[],
  opts: SyncMergeOptions,
): SyncMergeResult {
  let newerFormat = false;
  const validPeers: DeviceSnapshot[] = [];
  for (const p of peers) {
    if (!p || typeof p.devId !== 'string' || !p.devId) continue;
    if (p.v > SYNC_FORMAT) { newerFormat = true; continue; }
    validPeers.push(p);
  }
  validPeers.sort((a, b) => (a.devId < b.devId ? -1 : a.devId > b.devId ? 1 : 0));
  const allSnapshots = [local, ...validPeers];
  const sortedSnapshots = [...allSnapshots].sort((a, b) => (a.devId < b.devId ? -1 : a.devId > b.devId ? 1 : 0));

  // 1. Resolve idRedirects & podcast/starter UUID splits
  const idRedirects = buildRedirects(sortedSnapshots);
  const resolveId = (id: string) => idRedirects[id] ?? id;
  const alignIndex = buildWinnerAlignmentIndex(sortedSnapshots, idRedirects, opts.subtitles);

  const localRekeySet = new Map<string, string>();
  const noteRekey = (id: string) => { if (isPictureId(id)) return; const to = resolveId(id); if (to !== id) localRekeySet.set(id, to); };
  for (const v of local.videos) noteRekey(v.id);
  for (const c of local.cards) if (c.videoId) noteRekey(c.videoId);
  for (const k of Object.keys(local.tombstones.videos ?? {})) noteRekey(k);
  for (const k of Object.keys(local.posAt ?? {})) noteRekey(k);
  const rekeys = Array.from(localRekeySet.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([from, to]) => ({ from, to }));

  const bounds = rekeyBounds(sortedSnapshots); // cards moved onto another id: cut / stamped against both ids' boundaries
  const mappedLocal = remapSnapshot(local, idRedirects, alignIndex, bounds);
  const mappedPeers = validPeers.map(p => remapSnapshot(p, idRedirects, alignIndex, bounds));
  const origLocalVideos = new Map(mappedLocal.videos);
  const origLocalCards = new Map(mappedLocal.cards);

  // 2. Anti-zombie prevention via gcFloorAt (both stale local drawer devices AND stale/abandoned remote peers)
  const remoteGcFloorAt = validPeers.reduce((m, p) => Math.max(m, p.tombstones.gcFloorAt ?? 0), 0);
  const prevGcFloorAt = Math.max(local.tombstones.gcFloorAt ?? 0, remoteGcFloorAt);
  const activePeers = mappedPeers.filter(
    mp => Math.max(mp.snapshot.exportedAt, mp.snapshot.lastMergedAt) >= opts.now - ACTIVE_PEER_WINDOW_MS,
  );
  const activePeerSet = new Set(activePeers);
  const localStale = opts.lastSyncAt > 0 && remoteGcFloorAt > 0 && opts.lastSyncAt < remoteGcFloorAt;
  const isPeerStale = (mp: (typeof mappedPeers)[number]) =>
    prevGcFloorAt > 0 && (mp.snapshot.lastMergedAt < prevGcFloorAt || !activePeerSet.has(mp));

  if (prevGcFloorAt > 0) {
    const activeLiveV = new Set<string>();
    const activeLiveC = new Set<string>();
    const collectLive = (m: typeof mappedLocal) => {
      for (const vid of m.videos.keys()) activeLiveV.add(vid);
      for (const cid of m.cards.keys()) activeLiveC.add(cid);
    };
    const pruneStale = (m: typeof mappedLocal, cutoff: number) => {
      for (const [vid, v] of Array.from(m.videos.entries())) {
        if ((v.bornAt ?? v.dateAdded ?? 0) <= cutoff && !activeLiveV.has(vid)) m.videos.delete(vid);
      }
      for (const [cid, c] of Array.from(m.cards.entries())) {
        if ((m.cardMeta[cid]?.bornAt ?? c.createdAt ?? 0) <= cutoff && !activeLiveC.has(cid)) {
          m.cards.delete(cid);
          delete m.cardMeta[cid];
        }
      }
    };
    if (!localStale) collectLive(mappedLocal);
    for (const mp of mappedPeers) if (!isPeerStale(mp)) collectLive(mp);
    if (localStale) pruneStale(mappedLocal, Math.min(remoteGcFloorAt, opts.lastSyncAt));
    for (const mp of mappedPeers) if (isPeerStale(mp)) pruneStale(mp, prevGcFloorAt);
  }

  // 3. Merge tombstones
  const allMapped = [mappedLocal, ...mappedPeers];
  const mergedVTombs: Record<string, VideoTombstone> = {};
  const mergedCTombs: Record<string, number> = {};
  for (const m of allMapped) {
    for (const [vid, tomb] of Object.entries(m.vTombs)) {
      const prev = mergedVTombs[vid];
      if (!prev || tomb.at > prev.at) mergedVTombs[vid] = { at: tomb.at, ...(tomb.keepCards ? { keepCards: true } : {}) };
      else if (tomb.at === prev.at && tomb.keepCards) mergedVTombs[vid] = { at: prev.at, keepCards: true };
    }
    for (const [cid, at] of Object.entries(m.cTombs)) {
      if (!mergedCTombs[cid] || at > mergedCTombs[cid]) mergedCTombs[cid] = at;
    }
  }

  // 4. Merge Videos + videoPath isolation
  const allVideoIds = new Set<string>();
  for (const m of allMapped) for (const vid of m.videos.keys()) allVideoIds.add(vid);
  const mergedVideosMap = new Map<string, SyncVideoHeader>();
  const candidateRemappedPaths: Record<string, string> = {};

  for (const vid of Array.from(allVideoIds).sort()) {
    const versions = allMapped
      .map(m => ({ video: m.videos.get(vid), devId: m.snapshot.devId }))
      .filter((x): x is { video: SyncVideoHeader; devId: string } => !!x.video)
      .sort((a, b) => (a.devId < b.devId ? -1 : a.devId > b.devId ? 1 : 0));
    if (versions.length === 0) continue;

    const maxBorn = versions.reduce((mx, x) => Math.max(mx, x.video.bornAt ?? x.video.dateAdded ?? 0), 0);
    const tomb = mergedVTombs[vid];
    if (tomb && tomb.at >= maxBorn) continue;
    if (tomb && maxBorn > tomb.at) delete mergedVTombs[vid];

    let acc = versions[0].video, accDev = versions[0].devId;
    for (let i = 1; i < versions.length; i++) {
      acc = mergeTwoVideos(acc, accDev, versions[i].video, versions[i].devId);
      accDev = acc.updatedBy ?? accDev;
    }

    const peerSources = mappedPeers
      .map(mp => ({ video: mp.videos.get(vid), platform: mp.snapshot.platform, ownDir: mp.snapshot.ownDir }))
      .filter((x): x is { video: SyncVideoHeader; platform: SyncPlatform; ownDir: string } => !!x.video);
    const resolvedPath = resolveVideoPathForLocal(acc, mappedLocal.videos.get(vid), peerSources, opts, candidateRemappedPaths);
    const finalVideo: SyncVideoHeader = { ...acc };
    if (resolvedPath !== undefined) finalVideo.videoPath = resolvedPath; else delete finalVideo.videoPath;
    mergedVideosMap.set(vid, finalVideo);
  }

  // 5. Merge Cards + tombstones + keptOrphans + neededClips
  const localClipSet = new Set<string>(opts.localClipFiles ?? []);
  for (const c of mappedLocal.cards.values()) if (c.clip?.file) localClipSet.add(c.clip.file);

  const allCardIds = new Set<string>();
  for (const m of allMapped) for (const cid of m.cards.keys()) allCardIds.add(cid);
  const mergedCardsMap = new Map<string, ReviewCard>();
  const mergedCardMeta: Record<string, CardSyncMeta> = {};
  const neededClips: NeededClip[] = [];
  const keptOrphansSet = new Set<string>();

  for (const m of allMapped) {
    for (const oid of m.snapshot.keptOrphans ?? []) {
      keptOrphansSet.add(m.cardIdMap.get(oid) ?? remapCardIdString(oid, idRedirects));
    }
  }

  for (const cid of Array.from(allCardIds).sort()) {
    const versions = allMapped
      .map(m => ({ card: m.cards.get(cid), meta: m.cardMeta[cid], devId: m.snapshot.devId, clipPacks: m.snapshot.clipPacks }))
      .filter((x): x is { card: ReviewCard; meta: CardSyncMeta; devId: string; clipPacks: Record<string, string[]> | undefined } => !!x.card)
      .sort((a, b) => (a.devId < b.devId ? -1 : a.devId > b.devId ? 1 : 0));
    if (versions.length === 0) continue;

    const maxBorn = versions.reduce((mx, x) => Math.max(mx, x.meta?.bornAt || x.card.createdAt || 0), 0);
    const vid = versions[0].card.videoId;
    const vTomb = vid ? mergedVTombs[vid] : undefined;
    if (vTomb && !vTomb.keepCards && maxBorn <= vTomb.at) {
      if (!mergedCTombs[cid] || vTomb.at > mergedCTombs[cid]) mergedCTombs[cid] = vTomb.at;
    }

    const cTomb = mergedCTombs[cid];
    if (cTomb && cTomb >= maxBorn) continue;
    if (cTomb && maxBorn > cTomb) delete mergedCTombs[cid];

    let accCard = versions[0].card;
    let accMeta = versions[0].meta ?? { bornAt: accCard.createdAt || 0 };
    const accDev = versions[0].devId;
    for (let i = 1; i < versions.length; i++) {
      const res = mergeCard(accCard, accMeta, accDev, versions[i].card, versions[i].meta, versions[i].devId);
      accCard = res.card;
      accMeta = res.meta;
    }
    // Re-born over a tombstone: the delete time becomes resetAt, so an old offline device's
    // previous-life focus spans / stop state never come back (docs/relisten.md「同步」).
    if (cTomb && maxBorn > cTomb) ({ card: accCard, meta: accMeta } = withResetAt(accCard, accMeta, cTomb));

    const localCard = mappedLocal.cards.get(cid);
    const liveVideo = accCard.videoId ? mergedVideosMap.get(accCard.videoId) : undefined;
    const finalCard: ReviewCard = { ...accCard };
    if (localCard?.videoPath !== undefined) finalCard.videoPath = localCard.videoPath;
    else if (liveVideo?.videoPath !== undefined) finalCard.videoPath = liveVideo.videoPath;
    else delete finalCard.videoPath;

    if (localCard?.clip) {
      finalCard.clip = localCard.clip;
    } else {
      delete finalCard.clip;
      const peerWithClip = versions
        .filter(x => x.devId !== local.devId && x.card.clip)
        .sort((a, b) => {
          const fa = a.card.clip!.file, fb = b.card.clip!.file;
          return fa !== fb ? (fa < fb ? -1 : 1) : (a.devId < b.devId ? -1 : 1);
        })[0];
      if (peerWithClip?.card.clip) {
        if (localClipSet.has(peerWithClip.card.clip.file)) {
          finalCard.clip = peerWithClip.card.clip;
        } else {
          const packName = findPackForClip(peerWithClip.clipPacks, peerWithClip.card.clip.file);
          neededClips.push({ cardId: cid, clip: peerWithClip.card.clip, fromDevId: peerWithClip.devId, ...(packName ? { packName } : {}) });
        }
      }
    }

    mergedCardsMap.set(cid, finalCard);
    mergedCardMeta[cid] = accMeta;
    if (vTomb?.keepCards || isPictureId(finalCard.videoId) || pickSourceLang(finalCard.videoId)) keptOrphansSet.add(cid);
  }
  const keptOrphans = Array.from(keptOrphansSet).filter(id => mergedCardsMap.has(id)).sort();

  // 6. 90-day GC across 180-day active peers: only raises gcFloorAt, tombstones are kept for good.
  // Only a round that saw every peer (none unreadable, none newer-format) may raise it; otherwise
  // (and for offline packs, see offlineMergeOpts) the highest existing floor just carries over.
  let gcFloorAt = Math.max(local.tombstones.gcFloorAt ?? 0, remoteGcFloorAt);
  const minActiveMergedAt = activePeers.length > 0
    ? activePeers.reduce((mn, mp) => Math.min(mn, mp.snapshot.lastMergedAt), opts.now)
    : opts.now;
  const gcCutoff = Math.min(minActiveMergedAt, opts.now - TOMBSTONE_GC_AGE_MS);
  if (gcCutoff > 0 && !opts.peersIncomplete && !newerFormat) {
    for (const tomb of Object.values(mergedVTombs)) if (tomb.at < gcCutoff && tomb.at > gcFloorAt) gcFloorAt = tomb.at;
    for (const at of Object.values(mergedCTombs)) if (at < gcCutoff && at > gcFloorAt) gcFloorAt = at;
  }

  // 7. Merge daysDev, positions, readLooked/readGloss, settings, neededSubs
  const { daysDev, projectedDays } = mergeDaysDev(allSnapshots);
  const { positions, posAt, watchPosUpdatedIds } = mergePositions(local, allSnapshots, mergedVideosMap, resolveId);
  const mergedSettings = mergeSettings(allSnapshots);
  const { readLooked: mergedReadLooked, readGloss: mergedReadGloss } = mergeReadLookedAndGloss(sortedSnapshots, mergedVideosMap, resolveId);

  const localSubSet = opts.localSubHashes
    ? new Set<string>(opts.localSubHashes)
    : new Set<string>(local.videos.map(v => v.srtHash).filter(Boolean));
  const neededSubs = Array.from(
    new Set(Array.from(mergedVideosMap.values()).map(v => v.srtHash).filter(h => !!h && !localSubSet.has(h))),
  ).sort();

  // 8. Summary & safety circuit breaker
  const { summary, safetyAlert } = computeMergeSummaryAndAlert({
    local, validPeers, origLocalVideos, origLocalCards, mergedVideosMap, mergedCardsMap, initialized: opts.initialized,
  });
  const tombstones: SyncTombstones = { videos: sortObj(mergedVTombs), cards: sortObj(mergedCTombs), ...(gcFloorAt > 0 ? { gcFloorAt } : {}) };

  // 8.5 Compressed audio relay (desktop -> android, offerId ack & delete-on-delivery)
  const audio = mergeAudioRelay({ local, validPeers, mergedVideosMap, opts, newerFormat, resolveId });

  // 8.6 Dual-dimension vocab brain CRDT merge (optional fields, 0.11.0 backwards-compatible)
  const vocab = mergeVocabSnapshots({
    local, validPeers, activePeers: activePeers.map(mp => mp.snapshot),
    vocabEntriesByHash: opts.vocabEntriesByHash,
  });

  // 8.7 Permanent monthly growth ledger & monthly vocab snapshots CRDT merge (0.11.0 backwards-compatible)
  const mergedLedger = mergeLedgerDev(...allSnapshots.map(s => s.ledger));
  const mergedVocabMonthly = mergeVocabMonthly(...allSnapshots.map(s => s.vocabMonthly));
  const ledgerChanged =
    !sameLedgerDev(sanitizeLedgerDev(local.ledger), mergedLedger) ||
    !sameVocabMonthly(sanitizeVocabMonthly(local.vocabMonthly), mergedVocabMonthly);

  const snapshot: DeviceSnapshot = {
    v: SYNC_FORMAT, devId: local.devId, platform: opts.localPlatform, ownDir: opts.localOwnDir,
    exportedAt: opts.now, lastMergedAt: opts.now,
    videos: Array.from(mergedVideosMap.values()), cards: Array.from(mergedCardsMap.values()),
    cardMeta: sortObj(mergedCardMeta), tombstones, daysDev, positions, posAt,
    ...(Object.keys(mergedReadLooked).length > 0 ? { readLooked: mergedReadLooked } : {}),
    ...(Object.keys(mergedReadGloss).length > 0 ? { readGloss: mergedReadGloss } : {}),
    ...(keptOrphans.length > 0 ? { keptOrphans } : {}),
    ...(Object.keys(idRedirects).length > 0 ? { idRedirects } : {}),
    ...(Object.keys(mergedSettings).length > 0 ? { settings: mergedSettings } : {}),
    ...(local.clipPacks ? { clipPacks: local.clipPacks } : {}),
    ...(Object.keys(audio.localAudioOffers).length > 0 ? { audioOffers: audio.localAudioOffers } : {}),
    ...(audio.localAudioHaveOut.length > 0 ? { audioHave: audio.localAudioHaveOut } : {}),
    ...(Object.keys(audio.localAudioAck).length > 0 ? { audioAck: audio.localAudioAck } : {}),
    ...(Object.keys(vocab.vocabBase).length > 0 ? { vocabBase: vocab.vocabBase } : {}),
    ...(Object.keys(vocab.vocabDelta).length > 0 ? { vocabDelta: vocab.vocabDelta } : {}),
    ...(Object.keys(mergedLedger).length > 0 ? { ledger: mergedLedger } : {}),
    ...(Object.keys(mergedVocabMonthly).length > 0 ? { vocabMonthly: mergedVocabMonthly } : {}),
  };

  return {
    snapshot, projectedDays, rekeys, keptOrphans, watchPosUpdatedIds, neededClips, neededSubs,
    candidateRemappedPaths: sortObj(candidateRemappedPaths),
    availableAudioOffers: audio.availableAudioOffers, staleAudioVideoIds: audio.staleAudioVideoIds,
    deliveredAudioIds: audio.deliveredAudioIds, localAudioAck: audio.localAudioAck, newerFormat, summary, safetyAlert,
    neededVocabHashes: vocab.neededVocabHashes,
    activeVocabHashes: vocab.activeVocabHashes,
    adoptedVocabBases: vocab.adoptedVocabBases,
    vocabChanged: vocab.vocabChanged,
    ledgerChanged,
  };
}
