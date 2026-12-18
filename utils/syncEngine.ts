/**
 * Runtime WebDAV sync orchestration engine, L1b/L2 transfers, circuit breakers,
 * zero-race clip unpacking guard, and silent background scheduler (docs/sync.md).
 * Re-exports offline merge pack helpers from `utils/syncPack.ts`.
 * Zero @tauri-apps/* imports and zero `utils/clips.ts` imports (100% PWA-safe).
 */
import {
  syncClipNetworkOk, syncRekeyFiles, syncWebdavGetGz, syncWebdavList, syncWebdavPutGz,
  syncWebdavSupported, syncWebdavTest, type RemoteEntry, type WebDavTestResult,
} from './desktop';
import {
  applyMergeToLocal, buildLocalSnapshot, downloadablePendingClipsList, isClipsUnpacking,
  parsePeerSnapshot, pendingClipsList, remergeWithoutUnreadyRekeys, withRestoreLock,
} from './syncApply';
import {
  clearAudioBudgetNotice, collectLocalAudioHave, hasPendingAudioWork, notifyAudioStateChanged,
  registerAudioSyncHooks, resetAudioRuntimeState, syncAudioPhase,
} from './syncAudio';
import { checkPendingPictureWork, syncPicturesPhase } from './syncPictures';
import { checkPendingKeepWork, syncKeepAudioPhase } from './syncKeepAudio';
import { sha256Hex } from './syncClock';
import {
  createFreshSyncState, getSyncConfig, getSyncDeviceId, getSyncState, isSafeWebDavUrl,
  saveSyncConfig, saveSyncState, webDavTargetKey, type SyncState, type WebDavConfig,
} from './syncConfig';
import { mergeSnapshots } from './syncMerge';
import { getSyncDirtyGen } from './syncMeta';
import {
  exportOfflineSyncPack, previewOfflineSyncPack, registerOfflineAppliedHook,
  type OfflineMergeOptions, type OfflineMergePreview, type PickedSyncPack, type SyncClipsRuntime,
} from './syncPack';
import {
  getSyncRuntimeStatus, notifySyncApplied, refreshRuntime,
  subscribeSyncApplied, subscribeSyncStatus, type SyncRuntimeStatus,
} from './syncRuntime';
import { createSyncScheduler, type SyncSchedulerHandle } from './syncScheduler';
import {
  clearUnuploadableClips, downloadNeededSubs, errStr, isAuthErr, isFatalSyncErr, isTransientErr,
  syncL2Clips, syncLightCaches, uploadMissingSubs,
} from './syncTransfers';
import { isRestorePending } from './picture/localLocks';
import { SYNC_FORMAT, type DeviceSnapshot, type MergeSummary, type SafetyAlert } from './syncTypes';
import {
  downloadAndVerifyPeerVocab, ensureLocalVocabRemote, ensureOwnVocabRemote,
  finalizeVocabCompactionPhase, runVocabCompactionPhase,
} from './syncVocabPhase';
import { notifyVideosChanged } from './fileSystemAccess';
import type { VocabEntry } from './vocabSync';

export {
  exportOfflineSyncPack, previewOfflineSyncPack,
  getSyncRuntimeStatus, notifySyncApplied, subscribeSyncApplied, subscribeSyncStatus,
  type OfflineMergeOptions, type OfflineMergePreview, type PickedSyncPack, type SyncClipsRuntime,
  type SyncRuntimeStatus, type SyncSchedulerHandle,
};

const BACKOFF_MS = [60_000, 180_000, 600_000, 1_800_000];
const ZERO_SUMMARY: MergeSummary = { addedVideos: 0, updatedVideos: 0, removedVideos: 0, addedCards: 0, updatedCards: 0, removedCards: 0 };

export interface SyncRunOptions extends OfflineMergeOptions {
  manual?: boolean; confirmSafety?: boolean; isBusy?: () => boolean;
}

export type SyncRunResult =
  | { status: 'ok'; summary: MergeSummary; uploaded: boolean; clipsDownloaded: number; clipsUploaded: number; newerFormat: boolean }
  | { status: 'skipped'; reason: 'disabled' | 'unsupported' | 'busy' | 'auth_failed' | 'backoff' }
  | { status: 'needs_confirm'; alert: SafetyAlert }
  | { status: 'error'; error: string };

const peerCache = new Map<string, { etag: string; snap: DeviceSnapshot }>();
let inFlight: Promise<SyncRunResult> | null = null;
let queuedBgOpts: SyncRunOptions | null = null;
let configEpoch = 0;

const summaryChanged = (s: MergeSummary) =>
  s.addedVideos + s.updatedVideos + s.removedVideos + s.addedCards + s.updatedCards + s.removedCards > 0;
const snapshotContentHash = (snap: DeviceSnapshot): string =>
  sha256Hex(JSON.stringify({ ...snap, exportedAt: 0, lastMergedAt: 0 }));

registerOfflineAppliedHook(notifySyncApplied);
registerAudioSyncHooks({ onApplied: notifySyncApplied });

/** Register into `utils/clips.ts` (`registerExtraKeptClips`) to prevent sweeping pending or unpacking clips. */
export function createSyncExtraKeptClipsProvider(): () => Promise<string[] | null> {
  return async () => (isClipsUnpacking() ? null : pendingClipsList());
}

/** Validate WebDAV settings, test remote access & create folders, then enable sync (resetting state on target change). */
// Whether clips/<file> is on disk, from the host's pathExists (none on the PWA).
const clipExistsIn = (dir: string, exists?: (p: string) => Promise<boolean>) => {
  if (!exists || !dir) return undefined;
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return (file: string) => exists(`${dir}${sep}clips${sep}${file}`);
};

export async function testAndEnableSync(cfg: WebDavConfig): Promise<WebDavTestResult> {
  if (!isSafeWebDavUrl(cfg.url)) throw new Error('sync:insecure_url');
  const res = await syncWebdavTest(cfg);
  const prevCfg = getSyncConfig();
  const prevState = getSyncState();
  const nextKey = webDavTargetKey(cfg);
  const prevKey = prevState.targetKey || (prevCfg.url.trim() ? webDavTargetKey(prevCfg) : '');
  const targetChanged = !!prevKey && prevKey !== nextKey;

  configEpoch++;
  const nextAutoSyncAudio = cfg.autoSyncAudio ?? prevCfg.autoSyncAudio ?? false;
  saveSyncConfig({ ...cfg, enabled: true, autoSyncAudio: nextAutoSyncAudio, wifiOnlyAudio: cfg.wifiOnlyAudio ?? prevCfg.wifiOnlyAudio ?? true, pictureToPhone: cfg.pictureToPhone ?? prevCfg.pictureToPhone ?? true, keepAudioToPhone: cfg.keepAudioToPhone ?? prevCfg.keepAudioToPhone ?? false });
  saveSyncState(targetChanged
    ? { ...createFreshSyncState(nextKey), dirty: true, ...(prevState.settingAt ? { settingAt: prevState.settingAt } : {}) }
    : { ...prevState, targetKey: nextKey, authFailed: false, failCount: 0, backoffUntil: 0, lastError: null });
  peerCache.clear();
  clearUnuploadableClips();
  if (targetChanged || !prevState.initialized) resetAudioRuntimeState();
  else if (!nextAutoSyncAudio) clearAudioBudgetNotice();
  else notifyAudioStateChanged();
  refreshRuntime({ pendingAlert: null });
  return res;
}

/** Turn off WebDAV auto-sync while keeping saved credentials for easy re-enabling. */
export function disableSync(): void {
  configEpoch++;
  saveSyncConfig({ ...getSyncConfig(), enabled: false });
  saveSyncState({ ...getSyncState(), authFailed: false, failCount: 0, backoffUntil: 0, lastError: null });
  clearUnuploadableClips();
  resetAudioRuntimeState();
  refreshRuntime({ syncing: false, phase: 'idle', pendingAlert: null, lastError: null });
}

async function pullPeers(cfg: WebDavConfig, targetKey: string, entries: RemoteEntry[], useCache: boolean) {
  const nextPeerEtags: Record<string, string> = {}, peers: DeviceSnapshot[] = [];
  const peerEntryNames = new Map<DeviceSnapshot, string>();
  let skippedCount = 0;
  for (const entry of entries) {
    const cacheKey = `${targetKey}|${entry.name}`, cached = peerCache.get(cacheKey);
    if (useCache && !!entry.etag && cached?.etag === entry.etag) {
      peers.push(cached.snap); peerEntryNames.set(cached.snap, entry.name); nextPeerEtags[entry.name] = entry.etag; continue;
    }
    try {
      const snap = parsePeerSnapshot(await syncWebdavGetGz(cfg, `devices/${entry.name}`));
      if (!snap) { skippedCount++; continue; }
      peers.push(snap);
      peerEntryNames.set(snap, entry.name);
      if (entry.etag) { nextPeerEtags[entry.name] = entry.etag; peerCache.set(cacheKey, { etag: entry.etag, snap }); }
    } catch (e) {
      if (isFatalSyncErr(e)) throw e;
      skippedCount++;
      if (!errStr(e).startsWith('sync:corrupt:')) console.warn('sync: skipping peer', entry.name, errStr(e));
    }
  }
  return { peers, nextPeerEtags, skippedCount, peerEntryNames };
}

async function runWebDavSyncInner(opts: SyncRunOptions): Promise<SyncRunResult> {
  const nowFn = opts.now ?? (() => Date.now());
  if (!syncWebdavSupported()) return { status: 'skipped', reason: 'unsupported' };
  const cfg = getSyncConfig();
  if (!cfg.enabled) return { status: 'skipped', reason: 'disabled' };
  if (isRestorePending()) return { status: 'skipped', reason: 'busy' };

  const targetKey = webDavTargetKey(cfg);
  let state = getSyncState();
  if (state.targetKey && state.targetKey !== targetKey) {
    state = { ...createFreshSyncState(targetKey), dirty: true, ...(state.settingAt ? { settingAt: state.settingAt } : {}) };
    saveSyncState(state);
    peerCache.clear();
    clearUnuploadableClips();
  }
  const isManual = !!opts.manual || !!opts.confirmSafety;
  if (!isManual) {
    if (opts.isBusy?.()) return { status: 'skipped', reason: 'busy' };
    if (state.authFailed) return { status: 'skipped', reason: 'auth_failed' };
    if (state.backoffUntil > nowFn()) return { status: 'skipped', reason: 'backoff' };
  }

  const devId = getSyncDeviceId(), ownFile = `${devId}.json.gz`;
  const startGen = getSyncDirtyGen(), startEpoch = configEpoch;
  const abortDisabled = (): SyncRunResult => { refreshRuntime({ syncing: false, phase: 'idle' }); return { status: 'skipped', reason: 'disabled' }; };
  refreshRuntime({ syncing: true, phase: 'pulling', lastError: null });

  try {
    const entries = await syncWebdavList(cfg, 'devices');
    if (configEpoch !== startEpoch) return abortDisabled();
    const remoteHasOwn = entries.some(e => e.name === ownFile);
    const peerEntries = entries.filter(e => e.name !== ownFile && e.name.endsWith('.json.gz'));
    const hasDownloadableClips = cfg.syncClips
      && (await syncClipNetworkOk(cfg.wifiOnlyClips).catch(() => false))
      && (await downloadablePendingClipsList().catch(() => [])).length > 0;
    const hasAudioWork = await hasPendingAudioWork(opts.platform, cfg, state, nowFn());
    const picCheck = await checkPendingPictureWork(opts.platform, cfg, targetKey, devId, entries, nowFn());
    const keepCheck = await checkPendingKeepWork(opts.platform, cfg, targetKey, devId, entries, nowFn());
    const liveBeforeUnchanged = getSyncState();
    const unchanged = state.initialized && !state.dirty && !liveBeforeUnchanged.dirty && !isManual && remoteHasOwn &&
      !hasDownloadableClips && !hasAudioWork && !picCheck.pending && !keepCheck.pending && getSyncDirtyGen() === startGen && configEpoch === startEpoch &&
      peerEntries.length === Object.keys(state.peerEtags).length &&
      peerEntries.every(e => !!e.etag && state.peerEtags[e.name] === e.etag);
    if (unchanged) {
      await ensureLocalVocabRemote(cfg);
      const live = getSyncState();
      if (configEpoch !== startEpoch) return abortDisabled();
      saveSyncState({ ...live, targetKey, dirty: live.dirty || getSyncDirtyGen() !== startGen, lastSyncAt: nowFn(), failCount: 0, backoffUntil: 0, lastError: null });
      refreshRuntime({ syncing: false, phase: 'idle' });
      return { status: 'ok', uploaded: false, clipsDownloaded: 0, clipsUploaded: 0, newerFormat: live.newerFormat, summary: ZERO_SUMMARY };
    }

    const { peers, nextPeerEtags, skippedCount, peerEntryNames } = await pullPeers(cfg, targetKey, peerEntries, !isManual && state.initialized);
    refreshRuntime({ phase: 'merging' });
    const mergeNow = nowFn();
    let syncedGen = getSyncDirtyGen();
    const localBundle = await buildLocalSnapshot({
      platform: opts.platform, ownDir: opts.ownDir, clipPacks: state.clipPacks,
      audioOffers: state.audioOffers, audioAck: state.audioAck, lastMergedAt: state.lastMergedAt, now: mergeNow,
    });
    const localAudioHave = await collectLocalAudioHave(opts.platform, localBundle.rawVideos, opts.pathExists);
    if (localAudioHave.length > 0) localBundle.snapshot.audioHave = localAudioHave;
    const mergeOpts = {
      localPlatform: opts.platform, localOwnDir: opts.ownDir, now: mergeNow,
      initialized: state.initialized, lastSyncAt: state.lastSyncAt,
      subtitles: localBundle.subsByHash, localSubHashes: Object.keys(localBundle.subsByHash),
      localClipFiles: localBundle.localClipFiles, localAudioHave, peersIncomplete: skippedCount > 0,
      vocabEntriesByHash: localBundle.vocabEntriesByHash,
    };
    let result = mergeSnapshots(localBundle.snapshot, peers, mergeOpts);

    if (result.safetyAlert && !opts.confirmSafety) {
      refreshRuntime({ syncing: false, phase: 'idle', pendingAlert: result.safetyAlert });
      return { status: 'needs_confirm', alert: result.safetyAlert };
    }
    refreshRuntime({ pendingAlert: null });

    if (result.safetyAlert || (!state.initialized && peers.length > 0)) {
      try { await opts.savePreSnapshot(); } catch (e) { throw new Error(`sync:pre_failed:${errStr(e)}`); }
    }

    const downloadedSubs = await downloadNeededSubs(cfg, result.neededSubs, localBundle.subsByHash);
    const { downloadedVocabBases, combinedVocabEntries } = await downloadAndVerifyPeerVocab({
      cfg, targetKey, neededVocabHashes: result.neededVocabHashes,
      localVocabEntriesByHash: localBundle.vocabEntriesByHash,
      peers, mergeNow, peerEntryNames, nextPeerEtags, peerCache,
    });
    const finalMergeOpts = { ...mergeOpts, vocabEntriesByHash: combinedVocabEntries };
    if (Object.keys(downloadedVocabBases).length > 0) {
      result = mergeSnapshots(localBundle.snapshot, peers, finalMergeOpts);
    }

    result = remergeWithoutUnreadyRekeys(localBundle, peers, result, downloadedSubs, finalMergeOpts);
    if (configEpoch !== startEpoch) return abortDisabled();

    await withRestoreLock(() => applyMergeToLocal({
      result, downloadedSubs, downloadedVocabBases, platform: opts.platform, localOwnDir: opts.ownDir,
      candidatePathExists: opts.pathExists, rekeyFiles: syncRekeyFiles, onWatchPosUpdated: opts.onWatchPosUpdated,
    }));

    refreshRuntime({ phase: 'pushing' });
    const uploadedSubs = new Set(state.uploadedSubs);
    await uploadMissingSubs(cfg, localBundle.subsByHash, uploadedSubs);
    const uploadedCaches = new Set(state.uploadedCaches);
    await syncLightCaches(cfg, new Set(result.snapshot.videos.map(v => v.id)), uploadedCaches);

    refreshRuntime({ phase: 'clips' });
    const clipRes = await syncL2Clips(
      cfg, devId, state, localBundle.localClipFiles, result.neededClips,
      new Map(result.snapshot.cards.map(c => [c.id, c])), opts.clipsRuntime,
      { retryUnuploadable: isManual, clipExists: clipExistsIn(opts.ownDir, opts.pathExists) },
    );

    // Crash-recoverable vocab compaction (>= 500 delta): PUT vocab/<hash>.json.gz FIRST -> write vocab_base
    // -> publish L1a snapshot carrying vocabBase[lang]=newHash -> prune ONLY delta entries <= compactCutTs.
    const compactRes = await runVocabCompactionPhase({
      cfg, platform: opts.platform, ownDir: opts.ownDir, clipPacks: clipRes.clipPacks,
      mergeNow, localVocabBases: localBundle.vocabBases, combinedVocabEntries, peers,
      isStale: () => configEpoch !== startEpoch,
    });
    if (compactRes.aborted) return abortDisabled();
    const { compactedPlans, compactedOpt, supersededVocabHashes } = compactRes;

    // Push lightweight snapshot first so cards/subs/progress never get blocked by large audio I/O.
    const buildOwn = (
      audioOffers: SyncState['audioOffers'],
      audioHave: string[],
      audioAck: Record<string, string>,
      ts: number,
      compacted?: Record<string, { newBase: Record<string, VocabEntry>; compactCutTs: number }>,
    ) => buildLocalSnapshot({
      platform: opts.platform, ownDir: opts.ownDir, clipPacks: clipRes.clipPacks,
      audioOffers, audioHave, audioAck, lastMergedAt: ts, now: ts, compactedVocab: compacted,
    });
    let remoteVocabNames: Set<string> | null = null;
    const ensureOwnVocab = async (vocabByHash: Record<string, string>) => {
      const names = await ensureOwnVocabRemote(cfg, vocabByHash);
      if (names) remoteVocabNames = names;
    };
    const pushOwn = async (bundle: Awaited<ReturnType<typeof buildLocalSnapshot>>, vocabVerified = false) => {
      await uploadMissingSubs(cfg, bundle.subsByHash, uploadedSubs);
      if (!vocabVerified) await ensureOwnVocab(bundle.vocabByHash);
      await syncWebdavPutGz(cfg, `devices/${ownFile}`, JSON.stringify(bundle.snapshot));
    };

    refreshRuntime({ phase: 'pushing' });
    let finalSyncAt = nowFn(), finalUploaded = false, finalHash = state.lastPublishedHash, audioPushFailed = false;
    const preAudioSt = getSyncState();
    const preAudioAck: Record<string, string> = opts.platform === 'android'
      ? { ...result.localAudioAck, ...Object.fromEntries(Object.entries(preAudioSt.audioAck).filter(([k]) => !(k in state.audioAck) && !(k in result.localAudioAck))) }
      : {};
    syncedGen = getSyncDirtyGen();
    let finalBundle = await buildOwn(preAudioSt.audioOffers, localAudioHave, preAudioAck, finalSyncAt, compactedPlans.length ? compactedOpt : undefined);
    const freshHash = snapshotContentHash(finalBundle.snapshot), changed = summaryChanged(result.summary);
    const needPush = !state.initialized || state.dirty || changed || result.vocabChanged || result.ledgerChanged || compactedPlans.length > 0 || !remoteHasOwn ||
      result.rekeys.length > 0 || clipRes.clipsUploaded > 0 || clipRes.clipsDownloaded > 0 || freshHash !== state.lastPublishedHash;
    if (configEpoch !== startEpoch) return abortDisabled();
    // Self-heal: verify all vocab bases referenced by this device's snapshot exist remotely every round.
    await ensureOwnVocab(finalBundle.vocabByHash);
    if (configEpoch !== startEpoch) return abortDisabled();
    if (needPush) {
      await pushOwn(finalBundle, true);
      finalUploaded = true;
      finalHash = freshHash;
      await finalizeVocabCompactionPhase({
        cfg, compactedPlans, supersededVocabHashes, skippedCount,
        newerFormat: result.newerFormat, finalSnapshot: finalBundle.snapshot,
        peers, finalSyncAt, remoteVocabNames,
      });
    }
    if (configEpoch !== startEpoch) return abortDisabled();

    refreshRuntime({ phase: 'clips' });
    const audioRes = await syncAudioPhase({
      cfg, devId, platform: opts.platform, targetKey, state, result, localAudioHave,
      now: nowFn(), isAuthErr, isStale: () => configEpoch !== startEpoch,
    });
    if (configEpoch !== startEpoch) return abortDisabled();

    if (audioRes.changed) {
      refreshRuntime({ phase: 'pushing' });
      const postSyncAt = nowFn(), postGen = getSyncDirtyGen();
      const postBundle = await buildOwn(audioRes.audioOffers, audioRes.localAudioHave, audioRes.audioAck, postSyncAt);
      if (configEpoch !== startEpoch) return abortDisabled();
      try {
        await pushOwn(postBundle);
        finalUploaded = true; finalHash = snapshotContentHash(postBundle.snapshot);
        finalSyncAt = postSyncAt; finalBundle = postBundle; syncedGen = postGen;
      } catch (e) {
        if (isAuthErr(errStr(e))) throw e;
        console.warn('sync: post-audio snapshot push failed', errStr(e));
        audioPushFailed = true;
      }
    }
    if (configEpoch !== startEpoch) return abortDisabled();
    await syncPicturesPhase({ cfg, devId, platform: opts.platform, targetKey, peers, deviceEntries: entries, remotePictureEntries: picCheck.remoteEntries, now: nowFn(), manual: isManual, isAuthErr, isStale: () => configEpoch !== startEpoch });
    if (configEpoch !== startEpoch) return abortDisabled();
    await syncKeepAudioPhase({ cfg, devId, platform: opts.platform, targetKey, peers, deviceEntries: entries, peersIncomplete: skippedCount > 0, keepEntries: keepCheck.entries, now: nowFn(), manual: isManual, isAuthErr, isStale: () => configEpoch !== startEpoch });
    if (configEpoch !== startEpoch) return abortDisabled();

    const latestSt = getSyncState();
    const allPeersUnusable = peerEntries.length > 0 && peers.every(p => p.v > SYNC_FORMAT);
    const unuploadableSet = new Set(clipRes.unuploadableClips);
    const hasUnuploadedNewClips = cfg.syncClips && finalBundle.localClipFiles.some(f => !clipRes.uploadedClips[f] && !unuploadableSet.has(f));
    const stillDirty = getSyncDirtyGen() !== syncedGen || hasUnuploadedNewClips || audioPushFailed;
    saveSyncState({
      initialized: state.initialized || !allPeersUnusable, dirty: stillDirty,
      lastSyncAt: finalSyncAt, lastMergedAt: finalSyncAt, targetKey, lastPublishedHash: finalHash,
      peerEtags: nextPeerEtags, uploadedSubs: [...uploadedSubs], uploadedCaches: [...uploadedCaches],
      uploadedClips: clipRes.uploadedClips, clipPackSeq: clipRes.clipPackSeq, clipPacks: clipRes.clipPacks,
      audioOffers: latestSt.audioOffers, remoteAudioOffers: latestSt.remoteAudioOffers,
      audioMonthly: latestSt.audioMonthly, audioAutoPending: latestSt.audioAutoPending,
      deliveredAudioIds: latestSt.deliveredAudioIds, audioAck: latestSt.audioAck,
      authFailed: false, failCount: 0, backoffUntil: 0, newerFormat: result.newerFormat, lastError: null,
      ...(latestSt.settingAt ? { settingAt: latestSt.settingAt } : {}),
    });
    notifyAudioStateChanged();
    refreshRuntime({ syncing: false, phase: 'idle', pendingAlert: null });
    if (changed || result.rekeys.length > 0) notifyVideosChanged();
    if (changed || result.vocabChanged || result.ledgerChanged || !state.initialized || clipRes.clipsDownloaded > 0 || audioRes.downloadedCount > 0 || result.rekeys.length > 0) notifySyncApplied();
    return { status: 'ok', summary: result.summary, uploaded: finalUploaded, clipsDownloaded: clipRes.clipsDownloaded, clipsUploaded: clipRes.clipsUploaded, newerFormat: result.newerFormat };
  } catch (e) {
    if (configEpoch !== startEpoch) return abortDisabled();
    const msg = errStr(e);
    if (msg === 'sync:restore_pending' || msg === 'sync:pre_failed:restore_pending') {
      refreshRuntime({ syncing: false, phase: 'idle' });
      return { status: 'skipped', reason: 'busy' };
    }
    const cur = getSyncState();
    if (isAuthErr(msg)) saveSyncState({ ...cur, targetKey, authFailed: true, lastError: 'sync:auth' });
    else if (isTransientErr(msg)) {
      const failCount = cur.failCount + 1, base = BACKOFF_MS[Math.min(failCount - 1, BACKOFF_MS.length - 1)];
      saveSyncState({ ...cur, targetKey, failCount, backoffUntil: nowFn() + Math.round(base * (1 + Math.random() * 0.15)), lastError: msg });
    } else saveSyncState({ ...cur, targetKey, lastError: msg });
    refreshRuntime({ syncing: false, phase: 'idle' });
    return { status: 'error', error: msg };
  }
}

/** Single-flight WebDAV sync entry point; strictly serializes manual runs and coalesces background triggers. */
export async function runWebDavSync(opts: SyncRunOptions): Promise<SyncRunResult> {
  if (inFlight && !opts.manual && !opts.confirmSafety) { queuedBgOpts = opts; return inFlight; }
  while (inFlight) await inFlight;
  const task = runWebDavSyncInner(opts).finally(() => {
    if (inFlight === task) inFlight = null;
    const follow = queuedBgOpts;
    queuedBgOpts = null;
    if (follow && getSyncState().dirty && !follow.isBusy?.()) void runWebDavSync(follow);
  });
  inFlight = task;
  return task;
}

/** Start the silent background sync scheduler (startup +3s, visibility, 30s dirty debounce / 5m cap). */
export function startSyncScheduler(opts: Omit<SyncRunOptions, 'manual' | 'confirmSafety'>): SyncSchedulerHandle {
  return createSyncScheduler(opts, {
    runSync: runWebDavSync,
    onDirty: () => refreshRuntime({ dirty: true }),
    onDismissAlert: () => refreshRuntime({ pendingAlert: null }),
  });
}
