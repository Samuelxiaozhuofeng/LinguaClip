// WebDAV L1b 字幕/轻量缓存与 L2 复习片段包的双向增量传输
import {
  readCacheText, syncClipNetworkOk, syncDownloadClipPack, syncUploadClipPack,
  syncWebdavGetGz, syncWebdavList, syncWebdavPutGz, writeCacheText,
  type RemoteEntry,
} from './desktop';
import type { ReviewCard } from './review';
import { clearPendingClips, filterDownloadableClips, mountExtractedClips, withClipsUnpacking } from './syncApply';
import type { SyncState, WebDavConfig } from './syncConfig';
import type { SyncClipsRuntime } from './syncPack';
import type { NeededClip } from './syncTypes';

const SYNC_CACHE_KINDS = ['trans', 'breakdown', 'cloze', 'keywords', 'phrases', 'levels', 'segments'] as const;
const SYNC_CACHE_KIND_SET = new Set<string>(SYNC_CACHE_KINDS);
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

/** Synchronize L1b lightweight AI caches (`caches/<videoId>.<kind>.json.gz`, <= 2 MB, excluding `words`). */
export async function syncLightCaches(cfg: WebDavConfig, liveVideoIds: Set<string>, uploadedCaches: Set<string>): Promise<void> {
  for (const vid of liveVideoIds) {
    for (const kind of SYNC_CACHE_KINDS) {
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
  try { remoteCaches = await syncWebdavList(cfg, 'caches'); } catch (e) { if (isFatalSyncErr(e)) throw e; return; }
  for (const entry of remoteCaches) {
    if (!entry.name.endsWith('.json.gz') || (entry.size && entry.size > MAX_CACHE_BYTES)) continue;
    const stem = entry.name.slice(0, -8), dot = stem.lastIndexOf('.');
    if (dot <= 0) continue;
    const vid = stem.slice(0, dot), kind = stem.slice(dot + 1);
    if (!liveVideoIds.has(vid) || !SYNC_CACHE_KIND_SET.has(kind)) continue;
    const k = kind as typeof SYNC_CACHE_KINDS[number];
    if (await readCacheText(vid, k).catch(() => null)) { uploadedCaches.add(`${vid}.${kind}`); continue; }
    try {
      const text = await syncWebdavGetGz(cfg, `caches/${entry.name}`);
      if (utf8Len(text) <= MAX_CACHE_BYTES) { await writeCacheText(vid, k, text); uploadedCaches.add(`${vid}.${kind}`); }
    } catch (e) { if (isFatalSyncErr(e)) throw e; }
  }
}

export interface SyncL2ClipsResult {
  uploadedClips: Record<string, string>;
  clipPacks: Record<string, string[]>;
  clipPackSeq: number;
  clipsUploaded: number;
  clipsDownloaded: number;
}

/** Upload newly created L2 review clips in packs and download needed remote clips with zero-race guard. */
export async function syncL2Clips(
  cfg: WebDavConfig, devId: string, state: SyncState, localClipFiles: string[],
  neededClips: NeededClip[], cardMap: Map<string, ReviewCard>, clipsRuntime?: SyncClipsRuntime,
): Promise<SyncL2ClipsResult> {
  const uploadedClips = { ...state.uploadedClips };
  const clipPacks: Record<string, string[]> = Object.fromEntries(Object.entries(state.clipPacks).map(([k, v]) => [k, [...v]]));
  let clipPackSeq = state.clipPackSeq, clipsUploaded = 0, clipsDownloaded = 0;
  if (!cfg.syncClips || !(await syncClipNetworkOk(cfg.wifiOnlyClips).catch(() => false))) {
    return { uploadedClips, clipPacks, clipPackSeq, clipsUploaded, clipsDownloaded };
  }

  let remaining = localClipFiles.filter(f => !uploadedClips[f]);
  while (remaining.length > 0) {
    const nextSeq = clipPackSeq + 1, packName = `${devId}-${nextSeq}.zip`;
    const packed = await syncUploadClipPack(cfg, `clip-packs/${packName}`, remaining);
    if (packed.length === 0) break;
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
  return { uploadedClips, clipPacks, clipPackSeq, clipsUploaded, clipsDownloaded };
}
