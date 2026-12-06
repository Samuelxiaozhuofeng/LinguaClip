/**
 * Offline lossless merge packs (.zip for Desktop/Android, .json for iPhone PWA & cross-export),
 * sharing the exact same merge & apply engine as WebDAV sync (docs/sync.md).
 * Zero @tauri-apps/* imports (100% PWA-safe).
 */
import * as desktop from './desktop';
import type { ReviewCard, setClip } from './review';
import {
  applyMergeToLocal, buildLocalSnapshot, filterDownloadableClips, mountExtractedClips,
  parsePeerSnapshot, remergeWithoutUnreadyRekeys, withClipsUnpacking, withRestoreLock,
  type LocalSnapshotBundle,
} from './syncApply';
import { getSyncConfig, getSyncState } from './syncConfig';
import { mergeSnapshots, type SyncMergeOptions } from './syncMerge';
import { notifyVideosChanged } from './fileSystemAccess';
import { notifySyncDirty } from './syncMeta';
import {
  applyOfflinePictures, buildOfflinePictureExport, isDesktopPlatform, parsePictureManifest,
  type ParsedOfflinePictures,
} from './picture/syncCodec';
import {
  SYNC_FORMAT, type DeviceSnapshot, type MergeSummary, type NeededClip,
  type SafetyAlert, type SyncPlatform,
} from './syncTypes';
import { parseAndVerifyVocabBase, sanitizeVocabBaseRefs, type VocabEntry } from './vocabSync';

const SYNC_PACK_JSON_FORMAT = 'linguaclip-sync-pack';

export interface SyncClipsRuntime { findVideo: (c: ReviewCard) => Promise<string | null>; setClip?: typeof setClip }

export interface OfflineMergeOptions {
  platform: SyncPlatform; ownDir: string;
  savePreSnapshot: () => Promise<void>;
  onWatchPosUpdated?: (ids: string[]) => Promise<void>;
  clipsRuntime?: SyncClipsRuntime;
  pathExists?: (p: string) => Promise<boolean>;
  now?: () => number;
}

export type PickedSyncPack = { kind: 'zip'; path: string; cleanup?: () => Promise<void> } | { kind: 'json'; text: string };

export interface OfflineMergePreview {
  peerPlatform: SyncPlatform; peerVideos: number; peerCards: number; localVideos: number; localCards: number;
  pictureCount?: number;
  summary: MergeSummary; safetyAlert: SafetyAlert | null; newerFormat: boolean;
  apply: () => Promise<{ summary: MergeSummary; clipsUnpacked: number }>; cancel: () => Promise<void>;
}

const errStr = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const clipWantedNames = (items: NeededClip[]) =>
  [...new Set(items.flatMap(x => (x.clip.image ? [x.clip.file, x.clip.image] : [x.clip.file])))];

let onAppliedHook: (() => void) | null = null;
export function registerOfflineAppliedHook(fn: () => void): void { onAppliedHook = fn; }

/** Export an offline sync merge pack (Desktop/Android `.zip` or `.json` for iPhone PWA, PWA `.json`). */
export async function exportOfflineSyncPack(opts: {
  platform: SyncPlatform; ownDir: string; format?: 'zip' | 'json'; shareTitle?: string; dest?: string | null;
  now?: number; maxPictureJsonBytes?: number;
}): Promise<{ videos: number; cards: number; path?: string; json?: string; omittedImages?: number } | null> {
  const now = opts.now ?? Date.now(), state = getSyncState();
  const local = await buildLocalSnapshot({ platform: opts.platform, ownDir: opts.ownDir, clipPacks: state.clipPacks, lastMergedAt: state.lastMergedAt, now });
  const date = new Date(now).toLocaleDateString('sv-SE');
  const counts = { videos: local.snapshot.videos.length, cards: local.snapshot.cards.length };
  const fmt = opts.platform === 'pwa' ? 'json' : (opts.format ?? 'zip');
  const readPictureB64 = typeof desktop.pictureB64 === 'function' ? desktop.pictureB64 : undefined;
  const picExp = await buildOfflinePictureExport({
    platform: opts.platform,
    pictureToPhone: getSyncConfig().pictureToPhone !== false,
    format: fmt,
    now,
    maxJsonBytes: opts.maxPictureJsonBytes,
    readPictureB64,
  });

  if (fmt === 'json') {
    const vocab = Object.keys(local.vocabByHash).length > 0 ? local.vocabByHash : undefined;
    const pictures = picExp ? { manifest: picExp.manifest, images: picExp.jsonImages ?? {} } : undefined;
    const json = JSON.stringify({
      format: SYNC_PACK_JSON_FORMAT, v: SYNC_FORMAT, snapshot: local.snapshot, subs: local.subsByHash,
      ...(vocab ? { vocab } : {}),
      ...(pictures ? { pictures } : {}),
    });
    const omitted = picExp && picExp.omittedImages > 0 ? { omittedImages: picExp.omittedImages } : {};
    const name = `LinguaClip-sync-${date}.json`;
    if (opts.platform === 'pwa') {
      if (typeof File !== 'undefined' && typeof document !== 'undefined') {
        const file = new File([json], name, { type: 'application/json' });
        if (typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] })) {
          try { await navigator.share({ files: [file], title: opts.shareTitle ?? name }); return { ...counts, json, ...omitted }; }
          catch (e) { if (e instanceof DOMException && e.name === 'AbortError') return null; }
        }
        const url = URL.createObjectURL(file), a = document.createElement('a');
        a.href = url; a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      return { ...counts, json, ...omitted };
    }
    let dest: string | null = opts.dest ?? null;
    if ((opts.platform === 'mac' || opts.platform === 'windows') && opts.dest === undefined) {
      dest = await desktop.pickSyncPackDest(name, 'json');
      if (!dest) return null;
    }
    const written = await desktop.syncWriteMergeJson(dest, json);
    if (opts.platform === 'android') await desktop.shareSyncPackFile(written, opts.shareTitle ?? 'LinguaClip Sync', 'application/json');
    return { ...counts, path: written, json, ...omitted };
  }

  let dest: string | null = opts.dest ?? null;
  if ((opts.platform === 'mac' || opts.platform === 'windows') && opts.dest === undefined) {
    dest = await desktop.pickSyncPackDest(`LinguaClip-sync-${date}.zip`, 'zip');
    if (!dest) return null;
  }
  const vocabPairs = Object.entries(local.vocabByHash) as [string, string][];
  const pictureManifest: [string, string] | undefined = picExp
    ? [local.snapshot.devId, JSON.stringify(picExp.manifest)]
    : undefined;
  const pictureFiles = picExp && picExp.imageFiles.length > 0 ? picExp.imageFiles : undefined;
  const written = await desktop.syncWriteMergePack(
    dest, JSON.stringify(local.snapshot), Object.entries(local.subsByHash) as [string, string][],
    local.localClipFiles, vocabPairs.length > 0 ? vocabPairs : undefined,
    pictureManifest, pictureFiles,
  );
  if (opts.platform === 'android') await desktop.shareSyncPackFile(written, opts.shareTitle ?? 'LinguaClip Sync', 'application/zip');
  return { ...counts, path: written };
}

function verifyPackVocabEntries(entries: [string, unknown][]): Record<string, Record<string, VocabEntry>> {
  const out: Record<string, Record<string, VocabEntry>> = {};
  for (const [hash, raw] of entries) {
    if (typeof raw !== 'string') throw new Error('sync:corrupt:vocab_sha256');
    const parsed = parseAndVerifyVocabBase(raw, hash);
    if (!parsed) throw new Error('sync:corrupt:vocab_sha256');
    out[hash] = parsed;
  }
  return out;
}

function assertReferencedVocabPresent(
  peerSnap: DeviceSnapshot,
  packVocab: Record<string, Record<string, VocabEntry>>,
): void {
  for (const hash of Object.values(sanitizeVocabBaseRefs(peerSnap.vocabBase))) {
    if (!packVocab[hash]) throw new Error('sync:corrupt:vocab_sha256');
  }
}

async function parseOfflinePack(picked: PickedSyncPack, platform: SyncPlatform): Promise<{
  peerSnap: DeviceSnapshot;
  packSubs: Record<string, string>;
  packVocab: Record<string, Record<string, VocabEntry>>;
  packClips: Set<string>;
  packPictures: ParsedOfflinePictures[];
}> {
  const skipPictures = isDesktopPlatform(platform);
  if (picked.kind === 'zip') {
    const content = await desktop.syncReadMergePack(picked.path), peerSnap = parsePeerSnapshot(content.snapshotJson);
    if (!peerSnap) throw new Error('sync:corrupt:snapshot');
    const packVocab = content.vocab ? verifyPackVocabEntries(content.vocab) : {};
    assertReferencedVocabPresent(peerSnap, packVocab);
    const packPictures: ParsedOfflinePictures[] = [];
    if (!skipPictures) {
      const availableNames = new Set(content.pictureImageNames ?? []);
      const readImageB64 = (name: string): Promise<string | null> =>
        availableNames.has(name) && typeof desktop.syncReadMergePackPicture === 'function'
          ? desktop.syncReadMergePackPicture(picked.path, name)
          : Promise.resolve(null);
      for (const [from, rawManifest] of content.pictureManifests ?? []) {
        const manifest = parsePictureManifest(rawManifest);
        if (manifest) packPictures.push({ from, manifest, readImageB64 });
      }
    }
    return { peerSnap, packSubs: Object.fromEntries(content.subs), packVocab, packClips: new Set(content.clipNames), packPictures };
  }
  let raw: unknown;
  try { raw = JSON.parse(picked.text); } catch { throw new Error('sync:corrupt:json'); }
  const obj = raw as { format?: unknown; v?: unknown; snapshot?: unknown; subs?: unknown; vocab?: unknown; pictures?: unknown } | null;
  if (!obj || typeof obj !== 'object' || obj.format !== SYNC_PACK_JSON_FORMAT) throw new Error('sync:corrupt:format');
  if (typeof obj.v === 'number' && obj.v > SYNC_FORMAT) throw new Error('sync:newer_format');
  const peerSnap = parsePeerSnapshot(JSON.stringify(obj.snapshot));
  if (!peerSnap) throw new Error('sync:corrupt:snapshot');
  const packSubs: Record<string, string> = {};
  if (obj.subs && typeof obj.subs === 'object' && !Array.isArray(obj.subs)) {
    for (const [h, txt] of Object.entries(obj.subs as Record<string, unknown>)) if (typeof txt === 'string') packSubs[h] = txt;
  }
  let packVocab: Record<string, Record<string, VocabEntry>> = {};
  if (obj.vocab !== undefined) {
    if (!obj.vocab || typeof obj.vocab !== 'object' || Array.isArray(obj.vocab)) throw new Error('sync:corrupt:vocab_sha256');
    packVocab = verifyPackVocabEntries(Object.entries(obj.vocab as Record<string, unknown>));
  }
  assertReferencedVocabPresent(peerSnap, packVocab);
  const packPictures: ParsedOfflinePictures[] = [];
  if (!skipPictures && obj.pictures && typeof obj.pictures === 'object' && !Array.isArray(obj.pictures)) {
    const pic = obj.pictures as { manifest?: unknown; images?: unknown };
    const manifest = parsePictureManifest(pic.manifest);
    if (manifest) {
      const images: Record<string, string> = {};
      if (pic.images && typeof pic.images === 'object' && !Array.isArray(pic.images)) {
        for (const [name, b64] of Object.entries(pic.images as Record<string, unknown>)) {
          if (typeof b64 === 'string') images[name] = b64;
        }
      }
      packPictures.push({ from: peerSnap.devId, manifest, images });
    }
  }
  return { peerSnap, packSubs, packVocab, packClips: new Set<string>(), packPictures };
}

/**
 * Merge options for an offline pack, shared by preview and apply. A pack shows one device, never the
 * whole set, so it is always `peersIncomplete`: the GC floor is not advanced (docs/sync.md §3「水位 GC」)
 * and Android audio is not judged delivered from it.
 */
export function offlineMergeOpts(o: {
  platform: SyncPlatform; ownDir: string; now: number; lastSyncAt: number;
  local: Pick<LocalSnapshotBundle, 'subsByHash' | 'localClipFiles' | 'vocabEntriesByHash'>;
  packSubs: Record<string, string>; packVocab: Record<string, Record<string, VocabEntry>>;
}): SyncMergeOptions {
  return {
    localPlatform: o.platform, localOwnDir: o.ownDir, now: o.now, initialized: true, lastSyncAt: o.lastSyncAt,
    subtitles: { ...o.local.subsByHash, ...o.packSubs }, localSubHashes: Object.keys(o.local.subsByHash),
    localClipFiles: o.local.localClipFiles, vocabEntriesByHash: { ...o.local.vocabEntriesByHash, ...o.packVocab },
    peersIncomplete: true,
  };
}

/** Parse and dry-run an offline `.zip` or `.json` sync pack, re-merging fresh local state at apply time. */
export async function previewOfflineSyncPack(picked: PickedSyncPack, opts: OfflineMergeOptions): Promise<OfflineMergePreview> {
  const { peerSnap, packSubs, packVocab, packClips, packPictures } = await parseOfflinePack(picked, opts.platform);
  const nowFn = opts.now ?? (() => Date.now());
  const previewNow = nowFn(), state = getSyncState();
  const local = await buildLocalSnapshot({ platform: opts.platform, ownDir: opts.ownDir, clipPacks: state.clipPacks, lastMergedAt: state.lastMergedAt, now: previewNow });
  const previewRes = mergeSnapshots(local.snapshot, [peerSnap], offlineMergeOpts({
    platform: opts.platform, ownDir: opts.ownDir, now: previewNow, lastSyncAt: state.lastSyncAt, local, packSubs, packVocab,
  }));
  const cleanup = async () => { if (picked.kind === 'zip') await picked.cleanup?.().catch(() => {}); };
  const pictureCount = packPictures.reduce((n, p) => n + p.manifest.scenes.length, 0);

  return {
    peerPlatform: peerSnap.platform, peerVideos: peerSnap.videos.length, peerCards: peerSnap.cards.length,
    localVideos: local.snapshot.videos.length, localCards: local.snapshot.cards.length,
    ...(pictureCount > 0 ? { pictureCount } : {}),
    summary: previewRes.summary, safetyAlert: previewRes.safetyAlert, newerFormat: previewRes.newerFormat, cancel: cleanup,
    apply: async () => {
      try {
        try { await opts.savePreSnapshot(); } catch (e) { throw new Error(`sync:pre_failed:${errStr(e)}`); }
        let appliedSummary = previewRes.summary;
        let appliedNeededClips = previewRes.neededClips;
        let appliedCards = previewRes.snapshot.cards;
        await withRestoreLock(async () => {
          const applyNow = nowFn(), stNow = getSyncState();
          const freshLocal = await buildLocalSnapshot({
            platform: opts.platform, ownDir: opts.ownDir, clipPacks: stNow.clipPacks, lastMergedAt: stNow.lastMergedAt, now: applyNow,
          });
          const mergeOpts = offlineMergeOpts({
            platform: opts.platform, ownDir: opts.ownDir, now: applyNow, lastSyncAt: stNow.lastSyncAt, local: freshLocal, packSubs, packVocab,
          });
          const combinedSubs = { ...freshLocal.subsByHash, ...packSubs };
          const freshRes = remergeWithoutUnreadyRekeys(
            freshLocal, [peerSnap], mergeSnapshots(freshLocal.snapshot, [peerSnap], mergeOpts), combinedSubs, mergeOpts,
          );
          appliedSummary = freshRes.summary;
          appliedNeededClips = freshRes.neededClips;
          appliedCards = freshRes.snapshot.cards;
          await applyMergeToLocal({
            result: freshRes, downloadedSubs: combinedSubs, downloadedVocabBases: packVocab,
            platform: opts.platform, localOwnDir: opts.ownDir,
            candidatePathExists: opts.pathExists, rekeyFiles: desktop.syncRekeyFiles, onWatchPosUpdated: opts.onWatchPosUpdated,
          });
        });
        notifySyncDirty();
        notifyVideosChanged(); // video-list readers (cross-appear index) reload, like after a WebDAV sync
        let pictureErr: unknown = null;
        if (packPictures.length > 0) {
          try { await applyOfflinePictures(opts.platform, packPictures); }
          catch (e) { pictureErr = e; }
        }
        let clipsUnpacked = 0;
        if (picked.kind === 'zip' && appliedNeededClips.length > 0 && packClips.size > 0) {
          const cardMap = new Map(appliedCards.map(c => [c.id, c]));
          const toUnpack = await filterDownloadableClips(appliedNeededClips.filter(x => packClips.has(x.clip.file)), cardMap, opts.clipsRuntime?.findVideo);
          if (toUnpack.length > 0) {
            clipsUnpacked = await withClipsUnpacking(async () =>
              mountExtractedClips(toUnpack, await desktop.syncUnpackMergePack(picked.path, clipWantedNames(toUnpack)), opts.clipsRuntime?.setClip));
          }
        }
        onAppliedHook?.();
        if (pictureErr !== null) {
          throw new Error(`sync:picture_apply_failed:${errStr(pictureErr)}`);
        }
        return { summary: appliedSummary, clipsUnpacked };
      } finally { await cleanup(); }
    },
  };
}
