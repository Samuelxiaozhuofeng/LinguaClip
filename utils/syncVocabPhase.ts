// WebDAV 同步中的双维词汇脑远端基线拉取、自愈校验与 5 步可恢复压缩/清理阶段。
import {
  syncWebdavDelete, syncWebdavGetGz, syncWebdavList, syncWebdavPutGz,
} from './desktop';
import { buildLocalSnapshot } from './syncSnapshotBuild';
import type { WebDavConfig } from './syncConfig';
import { isFatalSyncErr } from './syncTransfers';
import { ACTIVE_PEER_WINDOW_MS, SYNC_FORMAT, type DeviceSnapshot, type SyncPlatform } from './syncTypes';
import { pruneCompactedVocabDelta, readLocalVocabByHash, writeCompactedVocabBase } from './vocabBrain';
import {
  downloadNeededVocabBases, ensureRemoteVocabBases, gcUnusedRemoteVocab, planVocabCompactions, sanitizeVocabBaseRefs,
  type PlannedCompaction, type VocabEntry, type VocabWebDavTransport,
} from './vocabSync';

const vocabTransport: VocabWebDavTransport = {
  getGz: syncWebdavGetGz, putGz: syncWebdavPutGz, list: syncWebdavList, del: syncWebdavDelete,
};

export interface VocabCompactionStageResult {
  aborted: boolean;
  compactedPlans: PlannedCompaction[];
  compactedOpt: Record<string, { newBase: Record<string, VocabEntry>; compactCutTs: number }>;
  supersededVocabHashes: Set<string>;
}

/** Unchanged fast-path self-heal: ensure locally referenced vocab bases exist remotely. */
export async function ensureLocalVocabRemote(cfg: WebDavConfig): Promise<void> {
  const ownVocab = await readLocalVocabByHash().catch(() => ({} as Record<string, string>));
  if (Object.keys(ownVocab).length > 0) {
    await ensureRemoteVocabBases(cfg, vocabTransport, ownVocab, isFatalSyncErr);
  }
}

/** Ensure every vocab base referenced by this device's snapshot exists remotely; return listed remote names if fetched. */
export async function ensureOwnVocabRemote(
  cfg: WebDavConfig,
  vocabByHash: Record<string, string>,
): Promise<Set<string> | null> {
  const checked = await ensureRemoteVocabBases(cfg, vocabTransport, vocabByHash, isFatalSyncErr);
  return checked.remoteNames ?? null;
}

/**
 * Download missing peer vocab bases and unconfirm ETag/cache for any 180d active peer
 * whose referenced vocab base failed to download or verify (so it retries next round).
 */
export async function downloadAndVerifyPeerVocab(args: {
  cfg: WebDavConfig;
  targetKey: string;
  neededVocabHashes: string[];
  localVocabEntriesByHash: Record<string, Record<string, VocabEntry>>;
  peers: DeviceSnapshot[];
  mergeNow: number;
  peerEntryNames: Map<DeviceSnapshot, string>;
  nextPeerEtags: Record<string, string>;
  peerCache: Map<string, { etag: string; snap: DeviceSnapshot }>;
}): Promise<{
  downloadedVocabBases: Record<string, Record<string, VocabEntry>>;
  combinedVocabEntries: Record<string, Record<string, VocabEntry>>;
}> {
  const {
    cfg, targetKey, neededVocabHashes, localVocabEntriesByHash,
    peers, mergeNow, peerEntryNames, nextPeerEtags, peerCache,
  } = args;
  const downloadedVocabBases = neededVocabHashes.length > 0
    ? await downloadNeededVocabBases(cfg, vocabTransport, neededVocabHashes, localVocabEntriesByHash, isFatalSyncErr)
    : {};
  const combinedVocabEntries: Record<string, Record<string, VocabEntry>> =
    Object.keys(downloadedVocabBases).length > 0
      ? { ...localVocabEntriesByHash, ...downloadedVocabBases }
      : localVocabEntriesByHash;
  for (const p of peers) {
    if (p.v > SYNC_FORMAT || Math.max(p.exportedAt, p.lastMergedAt) < mergeNow - ACTIVE_PEER_WINDOW_MS) continue;
    if (Object.values(sanitizeVocabBaseRefs(p.vocabBase)).some(h => !combinedVocabEntries[h])) {
      const entryName = peerEntryNames.get(p);
      if (entryName) {
        delete nextPeerEtags[entryName];
        peerCache.delete(`${targetKey}|${entryName}`);
      }
    }
  }
  return { downloadedVocabBases, combinedVocabEntries };
}

/**
 * Steps 1-2 of crash-recoverable vocab compaction (>= 500 delta):
 * PUT `vocab/<hash>.json.gz` FIRST, then persist local `vocab_base:<lang>`.
 */
export async function runVocabCompactionPhase(args: {
  cfg: WebDavConfig;
  platform: SyncPlatform;
  ownDir: string;
  clipPacks: Record<string, string[]>;
  mergeNow: number;
  localVocabBases: Record<string, { hash: string; entries: Record<string, VocabEntry> }>;
  combinedVocabEntries: Record<string, Record<string, VocabEntry>>;
  peers: DeviceSnapshot[];
  isStale: () => boolean;
}): Promise<VocabCompactionStageResult> {
  const { cfg, platform, ownDir, clipPacks, mergeNow, localVocabBases, combinedVocabEntries, peers, isStale } = args;
  const postApplyVocab = await buildLocalSnapshot({
    platform, ownDir, clipPacks, lastMergedAt: mergeNow, now: mergeNow,
  });
  const knownForCompact: Record<string, Record<string, VocabEntry>> = {
    ...combinedVocabEntries, ...postApplyVocab.vocabEntriesByHash,
  };
  const plannedCompactions = planVocabCompactions({
    localBases: postApplyVocab.vocabBases, localDeltas: postApplyVocab.vocabDeltas,
    peers, knownBasesByHash: knownForCompact, now: mergeNow,
  });
  const compactedPlans: PlannedCompaction[] = [];
  const compactedOpt: Record<string, { newBase: Record<string, VocabEntry>; compactCutTs: number }> = {};
  const supersededVocabHashes = new Set<string>();
  for (const plan of plannedCompactions) {
    if (isStale()) return { aborted: true, compactedPlans, compactedOpt, supersededVocabHashes };
    await syncWebdavPutGz(cfg, `vocab/${plan.newHash}.json.gz`, plan.newJson);
    await writeCompactedVocabBase(plan.lang, plan.newHash, plan.newBase);
    const prevHash = localVocabBases[plan.lang]?.hash;
    if (prevHash && prevHash !== plan.newHash) supersededVocabHashes.add(prevHash);
    compactedPlans.push(plan);
    compactedOpt[plan.lang] = { newBase: plan.newBase, compactCutTs: plan.compactCutTs };
  }
  return { aborted: false, compactedPlans, compactedOpt, supersededVocabHashes };
}

/**
 * Steps 4-5 after L1a publish succeeds:
 * prune compacted delta entries <= compactCutTs, then GC this device's superseded remote bases
 * only when zero 180d active peers reference them.
 */
export async function finalizeVocabCompactionPhase(args: {
  cfg: WebDavConfig;
  compactedPlans: PlannedCompaction[];
  supersededVocabHashes: Set<string>;
  skippedCount: number;
  newerFormat: boolean;
  finalSnapshot: DeviceSnapshot;
  peers: DeviceSnapshot[];
  finalSyncAt: number;
  remoteVocabNames: Set<string> | null;
}): Promise<void> {
  const {
    cfg, compactedPlans, supersededVocabHashes, skippedCount,
    newerFormat, finalSnapshot, peers, finalSyncAt, remoteVocabNames,
  } = args;
  for (const plan of compactedPlans) {
    await pruneCompactedVocabDelta(plan.lang, plan.newBase, plan.compactCutTs);
  }
  if (supersededVocabHashes.size > 0 && skippedCount === 0 && !newerFormat) {
    const activeHashes = new Set<string>(Object.values(finalSnapshot.vocabBase ?? {}));
    for (const p of peers) {
      if (Math.max(p.exportedAt, p.lastMergedAt) >= finalSyncAt - ACTIVE_PEER_WINDOW_MS) {
        for (const h of Object.values(sanitizeVocabBaseRefs(p.vocabBase))) activeHashes.add(h);
      }
    }
    await gcUnusedRemoteVocab(cfg, vocabTransport, activeHashes, supersededVocabHashes, isFatalSyncErr, remoteVocabNames);
  }
}
