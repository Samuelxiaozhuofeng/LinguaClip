// WebDAV L1b 字幕/轻量缓存与 L2 复习片段包的双向增量传输
import {
  readCacheText, syncClipNetworkOk, syncDownloadClipPack, syncUploadClipPack,
  syncWebdavGetGz, syncWebdavList, syncWebdavPutGz, writeCacheText,
  type RemoteEntry,
} from './desktop';
import type { ReviewCard } from './review';
import { clearPendingClips, filterDownloadableClips, mountExtractedClips, withClipsUnpacking } from './syncApply';
import { webDavTargetKey, type SyncState, type WebDavConfig } from './syncConfig';
import type { SyncClipsRuntime } from './syncPack';
import type { NeededClip } from './syncTypes';
import { getTransSyncMerger, inspectTransCache, mergeTransCacheRaw } from './transCache';

const SYNC_CACHE_KINDS = ['trans', 'breakdown', 'cloze', 'keywords', 'phrases', 'levels', 'segments'] as const;
const IMMUTABLE_CACHE_KINDS = ['breakdown', 'cloze', 'keywords', 'phrases', 'levels', 'segments'] as const;
const IMMUTABLE_CACHE_KIND_SET = new Set<string>(IMMUTABLE_CACHE_KINDS);
const MAX_CACHE_BYTES = 2 * 1024 * 1024;

export const errStr = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const isAuthErr = (m: string) => m === 'sync:auth' || m.startsWith('sync:auth:');
export const isTransientErr = (m: string) => m === 'sync:ratelimit' || m.startsWith('sync:network:') || m.startsWith('sync:http:5');
export const isFatalSyncErr = (e: unknown) => { const m = errStr(e); return isAuthErr(m) || isTransientErr(m); };

const utf8Len = (s: string) => new TextEncoder().encode(s).byteLength;
const clipWantedNames = (items: NeededClip[]) => [...new Set(items.flatMap(x => (x.clip.image ? [x.clip.file, x.clip.image] : [x.clip.file])))];

/** Download missing L1b subtitles (`subs/<hash>.srt.gz`) into a copy of `localSubs`. */
export async function downloadNeededSubs(
  cfg: WebDavConfig, neededSubs: string[], localSubs: Record<string, string>,
): Promise<Record<string, string>> {
  const downloadedSubs: Record<string, string> = { ...localSubs };
  for (const hash of neededSubs) {
    try { downloadedSubs[hash] = await syncWebdavGetGz(cfg, `subs/${hash}.srt.gz`); }
    catch (e) { if (isFatalSyncErr(e)) throw e; console.warn('sync: missing subtitle', hash, errStr(e)); }
  }
  return downloadedSubs;
}

/** Upload local L1b subtitles not yet recorded in `uploadedSubs`. */
export async function uploadMissingSubs(
  cfg: WebDavConfig, subs: Record<string, string>, uploadedSubs: Set<string>,
): Promise<void> {
  for (const [hash, srt] of Object.entries(subs)) {
    if (!hash || !srt || uploadedSubs.has(hash)) continue;
    await syncWebdavPutGz(cfg, `subs/${hash}.srt.gz`, srt);
    uploadedSubs.add(hash);
  }
}

const transMarkerPrefix = (vid: string) => `${vid}.trans#`;

function readTransMarker(uploadedCaches: Set<string>, vid: string): { fp: string; rtag: string } | null {
  const prefix = transMarkerPrefix(vid);
  for (const entry of uploadedCaches) {
    if (!entry.startsWith(prefix)) continue;
    const body = entry.slice(prefix.length);
    const bar = body.lastIndexOf('|');
    return bar >= 0 ? { fp: body.slice(0, bar), rtag: body.slice(bar + 1) } : { fp: body, rtag: '' };
  }
  return null;
}

function setTransMarker(uploadedCaches: Set<string>, vid: string, fp: string, rtag: string): void {
  const legacy = `${vid}.trans`;
  const prefix = transMarkerPrefix(vid);
  for (const entry of [...uploadedCaches]) {
    if (entry === legacy || entry.startsWith(prefix)) uploadedCaches.delete(entry);
  }
  uploadedCaches.add(`${prefix}${fp}|${rtag}`);
}

const remoteTagOf = (entry: RemoteEntry | undefined): string =>
  entry?.etag?.trim() ? entry.etag.trim() : typeof entry?.size === 'number' ? `sz:${entry.size}` : '';

async function syncTransCaches(
  cfg: WebDavConfig,
  liveVideoIds: Set<string>,
  uploadedCaches: Set<string>,
  remoteTransMap: Map<string, RemoteEntry>,
): Promise<void> {
  const merger = getTransSyncMerger();
  for (const vid of liveVideoIds) {
    let localText = await readCacheText(vid, 'trans').catch(() => null);
    const remoteEntry = remoteTransMap.get(vid);
    if (!localText && !remoteEntry) continue;

    const curRtag = remoteTagOf(remoteEntry);
    const prev = readTransMarker(uploadedCaches, vid);
    let localFp = localText ? inspectTransCache(localText).fp : '';

    if (localText && remoteEntry && prev && prev.fp === localFp && curRtag && prev.rtag === curRtag) {
      continue;
    }

    if (remoteEntry) {
      let remoteText: string;
      try {
        remoteText = await syncWebdavGetGz(cfg, `caches/${remoteEntry.name}`);
      } catch (e) {
        if (isFatalSyncErr(e)) throw e;
        continue;
      }
      if (utf8Len(remoteText) > MAX_CACHE_BYTES) continue;

      let mergeRes;
      if (merger) {
        mergeRes = await merger(vid, remoteText);
      } else {
        const latestLocal = await readCacheText(vid, 'trans').catch(() => null);
        mergeRes = mergeTransCacheRaw(latestLocal, remoteText);
        if (mergeRes.localChanged && utf8Len(mergeRes.mergedRaw) <= MAX_CACHE_BYTES) {
          await writeCacheText(vid, 'trans', mergeRes.mergedRaw);
        }
      }
      localText = mergeRes.mergedRaw;
      localFp = inspectTransCache(localText).fp;

      if (mergeRes.remoteMissingLines && utf8Len(localText) <= MAX_CACHE_BYTES) {
        try {
          const putEtag = await syncWebdavPutGz(cfg, `caches/${vid}.trans.json.gz`, localText);
          setTransMarker(uploadedCaches, vid, localFp, putEtag?.trim() || '');
        } catch (e) {
          if (isFatalSyncErr(e)) throw e;
        }
      } else {
        setTransMarker(uploadedCaches, vid, localFp, curRtag);
      }
      continue;
    }

    if (!localText) continue;
    if (utf8Len(localText) > MAX_CACHE_BYTES) {
      setTransMarker(uploadedCaches, vid, localFp, '');
      continue;
    }
    try {
      const putEtag = await syncWebdavPutGz(cfg, `caches/${vid}.trans.json.gz`, localText);
      setTransMarker(uploadedCaches, vid, localFp, putEtag?.trim() || '');
    } catch (e) {
      if (isFatalSyncErr(e)) throw e;
    }
  }
}

/** Synchronize L1b lightweight AI caches (`caches/<videoId>.<kind>.json.gz`, <= 2 MB, excluding `words`). */
export async function syncLightCaches(cfg: WebDavConfig, liveVideoIds: Set<string>, uploadedCaches: Set<string>): Promise<void> {
  // Non-trans caches are immutable once generated: upload once, download if missing.
  for (const vid of liveVideoIds) {
    for (const kind of IMMUTABLE_CACHE_KINDS) {
      const key = `${vid}.${kind}`;
      if (uploadedCaches.has(key)) continue;
      const text = await readCacheText(vid, kind).catch(() => null);
      if (!text) continue;
      if (utf8Len(text) > MAX_CACHE_BYTES) { uploadedCaches.add(key); continue; }
      try { await syncWebdavPutGz(cfg, `caches/${key}.json.gz`, text); uploadedCaches.add(key); }
      catch (e) { if (isFatalSyncErr(e)) throw e; }
    }
  }

  let remoteCaches: RemoteEntry[];
  try {
    remoteCaches = await syncWebdavList(cfg, 'caches');
  } catch (e) {
    if (isFatalSyncErr(e)) throw e;
    if (errStr(e) === 'sync:notfound') remoteCaches = [];
    else return;
  }

  const remoteTransMap = new Map<string, RemoteEntry>();
  for (const entry of remoteCaches) {
    if (!entry.name.endsWith('.json.gz') || (entry.size && entry.size > MAX_CACHE_BYTES)) continue;
    const stem = entry.name.slice(0, -8), dot = stem.lastIndexOf('.');
    if (dot <= 0) continue;
    const vid = stem.slice(0, dot), kind = stem.slice(dot + 1);
    if (!liveVideoIds.has(vid)) continue;
    if (kind === 'trans') {
      remoteTransMap.set(vid, entry);
      continue;
    }
    if (!IMMUTABLE_CACHE_KIND_SET.has(kind)) continue;
    const k = kind as typeof SYNC_CACHE_KINDS[number];
    if (await readCacheText(vid, k).catch(() => null)) { uploadedCaches.add(`${vid}.${kind}`); continue; }
    try {
      const text = await syncWebdavGetGz(cfg, `caches/${entry.name}`);
      if (utf8Len(text) <= MAX_CACHE_BYTES) { await writeCacheText(vid, k, text); uploadedCaches.add(`${vid}.${kind}`); }
    } catch (e) { if (isFatalSyncErr(e)) throw e; }
  }

  // `trans` caches may be partially populated (e.g. speak-drill): fingerprint-track & merge per line.
  await syncTransCaches(cfg, liveVideoIds, uploadedCaches, remoteTransMap);
}

// In-memory per-(target, device) clip filenames that could not be packed in this session, stopping
// 30s dirty spin loops without persisting extra state. Value = the file was on disk (too big: wait
// for a manual sync) or not (missing: retried as soon as a re-cut puts a file with that name back).
const unuploadableByScope = new Map<string, Map<string, boolean>>();

const clipScopeKey = (cfg: WebDavConfig, devId: string) => `${webDavTargetKey(cfg)}|${devId}`;
// No way to look (PWA): treated as on disk, so a skipped clip just waits for a manual sync.
type ClipExists = ((file: string) => Promise<boolean>) | undefined;
const clipOnDisk = (exists: ClipExists, f: string) => (exists ? exists(f).catch(() => false) : Promise.resolve(true));

async function markUnuploadable(scope: string, files: string[], exists: ClipExists): Promise<void> {
  let m = unuploadableByScope.get(scope);
  if (!m) { m = new Map(); unuploadableByScope.set(scope, m); }
  for (const f of files) m.set(f, await clipOnDisk(exists, f));
}

export function clearUnuploadableClips(scope?: string): void {
  if (scope === undefined) unuploadableByScope.clear();
  else unuploadableByScope.delete(scope);
}

export interface SyncL2ClipsResult {
  uploadedClips: Record<string, string>;
  clipPacks: Record<string, string[]>;
  clipPackSeq: number;
  clipsUploaded: number;
  clipsDownloaded: number;
  unuploadableClips: string[];
}

/** Upload newly created L2 review clips in packs and download needed remote clips with zero-race guard. */
export async function syncL2Clips(
  cfg: WebDavConfig, devId: string, state: SyncState, localClipFiles: string[],
  neededClips: NeededClip[], cardMap: Map<string, ReviewCard>, clipsRuntime?: SyncClipsRuntime,
  opts?: { retryUnuploadable?: boolean; clipExists?: (file: string) => Promise<boolean> },
): Promise<SyncL2ClipsResult> {
  const uploadedClips = { ...state.uploadedClips };
  const clipPacks: Record<string, string[]> = Object.fromEntries(Object.entries(state.clipPacks).map(([k, v]) => [k, [...v]]));
  let clipPackSeq = state.clipPackSeq, clipsUploaded = 0, clipsDownloaded = 0;
  const scope = clipScopeKey(cfg, devId);
  if (opts?.retryUnuploadable) unuploadableByScope.delete(scope);
  const existingUnuploadable = unuploadableByScope.get(scope);
  if (existingUnuploadable) {
    const localSet = new Set(localClipFiles);
    for (const [f, wasOnDisk] of [...existingUnuploadable]) {
      if (!localSet.has(f) || uploadedClips[f] || (!wasOnDisk && await clipOnDisk(opts?.clipExists, f))) existingUnuploadable.delete(f);
    }
    if (existingUnuploadable.size === 0) unuploadableByScope.delete(scope);
  }
  if (!cfg.syncClips || !(await syncClipNetworkOk(cfg.wifiOnlyClips).catch(() => false))) {
    return {
      uploadedClips, clipPacks, clipPackSeq, clipsUploaded, clipsDownloaded,
      unuploadableClips: [...(unuploadableByScope.get(scope)?.keys() ?? [])],
    };
  }

  const skipSet = unuploadableByScope.get(scope);
  let remaining = localClipFiles.filter(f => !uploadedClips[f] && !skipSet?.has(f));
  while (remaining.length > 0) {
    const nextSeq = clipPackSeq + 1, packName = `${devId}-${nextSeq}.zip`;
    const packed = await syncUploadClipPack(cfg, `clip-packs/${packName}`, remaining);
    if (packed.length === 0) {
      await markUnuploadable(scope, remaining, opts?.clipExists);
      break;
    }
    clipPackSeq = nextSeq; clipPacks[packName] = packed;
    const packedSet = new Set(packed);
    for (const f of packed) uploadedClips[f] = packName;
    clipsUploaded += packed.length;
    remaining = remaining.filter(f => !packedSet.has(f));
  }

  const withPack = neededClips.filter(x => !!x.packName);
  const downloadable = await filterDownloadableClips(withPack, cardMap, clipsRuntime?.findVideo);
  if (clipsRuntime?.findVideo && downloadable.length < withPack.length) {
    const dlIds = new Set(downloadable.map(x => x.cardId));
    const localPlayableIds = withPack.filter(x => !dlIds.has(x.cardId)).map(x => x.cardId);
    if (localPlayableIds.length > 0) await clearPendingClips(localPlayableIds).catch(() => {});
  }
  const byPack = new Map<string, NeededClip[]>();
  for (const item of downloadable) byPack.set(item.packName!, [...(byPack.get(item.packName!) ?? []), item]);
  if (byPack.size > 0) {
    await withClipsUnpacking(async () => {
      for (const [packName, items] of byPack) {
        let extracted: string[];
        try { extracted = await syncDownloadClipPack(cfg, `clip-packs/${packName}`, clipWantedNames(items)); }
        catch (e) { if (isFatalSyncErr(e)) throw e; continue; }
        clipsDownloaded += await mountExtractedClips(items, extracted, clipsRuntime?.setClip);
      }
    });
  }
  return {
    uploadedClips, clipPacks, clipPackSeq, clipsUploaded, clipsDownloaded,
    unuploadableClips: [...(unuploadableByScope.get(scope)?.keys() ?? [])],
  };
}
