// 看图学词 WebDAV 单向同步编排（电脑发布图片与清单、手机按 ETag / 仅 Wi-Fi 接收，零 Tauri 直调、PWA 安全，docs/picture.md §3）。
import * as desktop from './desktop';
import type { RemoteEntry } from './desktop';
import { stickSupersededPeers } from './picture/stickSuperseded';
import { getAllVideosFromDB } from './fileSystemAccess';
import {
  gcUnusedPictureImages, getMissingPictureImages, getPicturePeerMeta, isValidPictureImageName,
  LOCAL_PICTURE_FROM, notifyPictureCopiesChanged, putPicturePeerMeta, readAllPictureMeta,
  removePeerCopies, replacePeerScenes, savePictureImage, setPeerNotFoundImage,
  type PictureManifest, type PicturePeerMeta,
} from './picture/localCopies';
import {
  applyOfflinePictures, base64ToBytes, buildOfflinePictureExport, buildPublishableScenes,
  isDesktopPlatform, manifestScenesHash, OFFLINE_JSON_PICTURE_MAX_BYTES, parsePictureManifest,
  PICTURE_MANIFEST_VERSION, sha256HexBytes, VALID_PICTURE_DEV_ID, verifyPictureBytes,
  type OfflinePictureExport, type ParsedOfflinePictures,
} from './picture/syncCodec';
import { bumpTs } from './syncClock';
import type { WebDavConfig } from './syncConfig';
import type { DeviceSnapshot, SyncPlatform } from './syncTypes';
import {
  clearStaleTargetFields, errStr, hasStaleTargetFields, isAuthLike, isNotFound, isSeenOnWebDavTarget, webDavDeviceIds,
} from './picture/syncHelpers';

export {
  applyOfflinePictures, base64ToBytes, buildOfflinePictureExport, buildPublishableScenes,
  OFFLINE_JSON_PICTURE_MAX_BYTES, parsePictureManifest, PICTURE_MANIFEST_VERSION,
  sha256HexBytes, verifyPictureBytes,
  type OfflinePictureExport, type ParsedOfflinePictures,
};

export const PICTURE_SYNC_KEY = 'linguaclip_picture_sync';
export const PICTURE_MAX_UPLOAD_PER_ROUND = 50;
export const PICTURE_MAX_DELETE_PER_ROUND = 50;
export const PICTURE_MAX_DOWNLOAD_PER_ROUND = 50;
export const PICTURE_UPLOAD_BACKOFF_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;

interface PictureUploadBackoff {
  fails: number;
  nextRetryAt: number;
}

interface DesktopTargetState {
  uploadedImages: string[];
  publishedHash: string;
  pendingDeletes: string[];
  lastAt: number;
  failedUploads: Record<string, PictureUploadBackoff>;
}

const EMPTY_TARGET_STATE: DesktopTargetState = {
  uploadedImages: [],
  publishedHash: '',
  pendingDeletes: [],
  lastAt: 0,
  failedUploads: {},
};

async function checkLocalPictureExists(name: string): Promise<boolean> {
  if (typeof desktop.pictureFile !== 'function') return true;
  try { return (await desktop.pictureFile(name)) !== null; } catch { return true; }
}

function readPictureSyncStore(): Record<string, DesktopTargetState> {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PICTURE_SYNC_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function getDesktopTargetState(targetKey: string): DesktopTargetState {
  const row = readPictureSyncStore()[targetKey];
  if (!row || typeof row !== 'object') {
    return { ...EMPTY_TARGET_STATE, uploadedImages: [], pendingDeletes: [], failedUploads: {} };
  }
  const strArr = (v: unknown) =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is string => isValidPictureImageName(x)))] : [];
  const failedUploads: Record<string, PictureUploadBackoff> = {};
  if (row.failedUploads && typeof row.failedUploads === 'object' && !Array.isArray(row.failedUploads)) {
    for (const [k, v] of Object.entries(row.failedUploads as Record<string, unknown>)) {
      if (!isValidPictureImageName(k) || !v || typeof v !== 'object') continue;
      const o = v as Record<string, unknown>;
      if (typeof o.fails === 'number' && Number.isFinite(o.fails) && o.fails > 0
        && typeof o.nextRetryAt === 'number' && Number.isFinite(o.nextRetryAt)) {
        failedUploads[k] = { fails: Math.floor(o.fails), nextRetryAt: o.nextRetryAt };
      }
    }
  }
  return {
    uploadedImages: strArr(row.uploadedImages),
    publishedHash: typeof row.publishedHash === 'string' ? row.publishedHash : '',
    pendingDeletes: strArr(row.pendingDeletes),
    lastAt: typeof row.lastAt === 'number' && Number.isFinite(row.lastAt) ? row.lastAt : 0,
    failedUploads,
  };
}

function saveDesktopTargetState(targetKey: string, state: DesktopTargetState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const store = readPictureSyncStore();
    store[targetKey] = state;
    localStorage.setItem(PICTURE_SYNC_KEY, JSON.stringify(store));
  } catch { /* ignore quota */ }
}

// --- Unchanged early-exit probe (called once per WebDAV sync round) ---

export interface PendingPictureCheck {
  pending: boolean;
  remoteEntries: RemoteEntry[] | null;
}

export async function checkPendingPictureWork(
  platform: SyncPlatform,
  cfg: WebDavConfig,
  targetKey: string,
  _devId: string,
  deviceEntries: readonly RemoteEntry[],
  now: number,
): Promise<PendingPictureCheck> {
  if (isDesktopPlatform(platform)) {
    try {
      const records = await getAllVideosFromDB();
      const desired = cfg.pictureToPhone === false ? [] : buildPublishableScenes(records);
      const st = getDesktopTargetState(targetKey);
      const uploaded = new Set(st.uploadedImages);
      const desiredImgs = new Set(desired.map(s => s.image));
      if (st.pendingDeletes.length > 0) return { pending: true, remoteEntries: null };
      for (const img of desiredImgs) {
        if (uploaded.has(img)) continue;
        if (st.failedUploads[img] && st.failedUploads[img].nextRetryAt > now) continue;
        if (!(await checkLocalPictureExists(img))) continue;
        return { pending: true, remoteEntries: null };
      }
      for (const img of uploaded) if (!desiredImgs.has(img)) return { pending: true, remoteEntries: null };
      const ready = desired.filter(s => uploaded.has(s.image));
      const hash = manifestScenesHash(ready);
      const needsManifest = (ready.length > 0 || st.publishedHash !== '') && hash !== st.publishedHash;
      return { pending: needsManifest, remoteEntries: null };
    } catch {
      return { pending: false, remoteEntries: null };
    }
  }

  if (platform !== 'android') return { pending: false, remoteEntries: null };

  // Phone: list `pictures/` once per round and check ETag / readFailed / missing images / gone peers.
  let remoteEntries: RemoteEntry[];
  try {
    remoteEntries = await desktop.syncWebdavList(cfg, 'pictures');
  } catch (e) {
    if (isAuthLike(e)) throw e;
    if (isNotFound(e)) remoteEntries = [];
    else return { pending: false, remoteEntries: null };
  }

  try {
    const devIds = webDavDeviceIds(deviceEntries);
    const metas = await readAllPictureMeta();
    const metaByFrom = new Map(metas.map(m => [m.from, m]));

    for (const m of metas) {
      if (m.from === LOCAL_PICTURE_FROM) continue;
      if (!devIds.has(m.from) && isSeenOnWebDavTarget(m, targetKey)) return { pending: true, remoteEntries };
      const targetChanged = !!m.webdavTarget && m.webdavTarget !== targetKey;
      if (m.hidden || (targetChanged && hasStaleTargetFields(m))) {
        const nextMeta = { ...m, hidden: false };
        if (targetChanged) clearStaleTargetFields(nextMeta);
        await putPicturePeerMeta(nextMeta);
        Object.assign(m, nextMeta);
        if (targetChanged) clearStaleTargetFields(m);
      }
    }
    const missing = await getMissingPictureImages(devIds);
    for (const e of remoteEntries) {
      if (!e.name.endsWith('.json.gz')) continue;
      const from = e.name.slice(0, -8);
      if (!VALID_PICTURE_DEV_ID.test(from) || !devIds.has(from)) continue;
      const m = metaByFrom.get(from);
      if (!m || m.readFailed || !e.etag || m.etag !== e.etag) {
        return { pending: true, remoteEntries };
      }
    }
    if (missing.length > 0) {
      const netOk = await desktop.syncClipNetworkOk(cfg.wifiOnlyClips).catch(() => false);
      if (netOk) return { pending: true, remoteEntries };
    }
    return { pending: false, remoteEntries };
  } catch {
    return { pending: false, remoteEntries };
  }
}

// --- Desktop publish ---

async function publishPicturesToWebDav(args: SyncPicturesPhaseArgs): Promise<void> {
  if (typeof desktop.syncUploadPicture !== 'function') return;
  const records = await getAllVideosFromDB();
  const desired = args.cfg.pictureToPhone === false ? [] : buildPublishableScenes(records);
  const st = getDesktopTargetState(args.targetKey);
  const uploaded = new Set(st.uploadedImages);
  const pendingDeletes = new Set(st.pendingDeletes);
  const failedUploads: Record<string, PictureUploadBackoff> = { ...st.failedUploads };
  const desiredImgs = new Set(desired.map(s => s.image));

  for (const img of desiredImgs) pendingDeletes.delete(img);
  for (const img of Object.keys(failedUploads)) {
    if (!desiredImgs.has(img) || uploaded.has(img)) delete failedUploads[img];
  }

  // 1) Upload missing images (max 50 requests/round; skip missing local files & respect failure backoff).
  let uploads = 0;
  for (const img of desiredImgs) {
    if (args.isStale() || uploads >= PICTURE_MAX_UPLOAD_PER_ROUND) break;
    if (uploaded.has(img)) continue;
    if (!(await checkLocalPictureExists(img))) {
      delete failedUploads[img];
      continue;
    }
    const prevFail = failedUploads[img];
    if (!args.manual && prevFail && prevFail.nextRetryAt > args.now) continue;
    uploads++;
    try {
      await desktop.syncUploadPicture(args.cfg, `pictures/${args.devId}/${img}`, img);
      uploaded.add(img);
      delete failedUploads[img];
    } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      const fails = (prevFail?.fails ?? 0) + 1;
      const delay = PICTURE_UPLOAD_BACKOFF_MS[Math.min(fails - 1, PICTURE_UPLOAD_BACKOFF_MS.length - 1)];
      failedUploads[img] = { fails, nextRetryAt: args.now + delay };
      console.warn('sync: picture upload failed', img, errStr(e));
    }
  }
  if (args.isStale()) return;

  st.uploadedImages = [...uploaded];
  st.pendingDeletes = [...pendingDeletes];
  st.failedUploads = failedUploads;
  saveDesktopTargetState(args.targetKey, st);

  // 2) Publish manifest listing ONLY scenes whose image is already on WebDAV.
  const readyScenes = desired.filter(s => uploaded.has(s.image));
  const nextHash = manifestScenesHash(readyScenes);
  let manifestOk = true;
  if ((readyScenes.length > 0 || st.publishedHash !== '') && nextHash !== st.publishedHash) {
    const manifestAt = bumpTs(st.lastAt, args.now);
    const manifest: PictureManifest = { v: PICTURE_MANIFEST_VERSION, at: manifestAt, scenes: readyScenes };
    try {
      await desktop.syncWebdavPutGz(args.cfg, `pictures/${args.devId}.json.gz`, JSON.stringify(manifest));
      st.publishedHash = nextHash;
      st.lastAt = manifestAt;
      for (const img of [...uploaded]) {
        if (!desiredImgs.has(img)) {
          uploaded.delete(img);
          pendingDeletes.add(img);
        }
      }
      st.uploadedImages = [...uploaded];
      st.pendingDeletes = [...pendingDeletes];
      saveDesktopTargetState(args.targetKey, st);
    } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      console.warn('sync: picture manifest publish failed', errStr(e));
      manifestOk = false;
    }
  } else if (nextHash === st.publishedHash) {
    for (const img of [...uploaded]) {
      if (!desiredImgs.has(img)) {
        uploaded.delete(img);
        pendingDeletes.add(img);
      }
    }
  }
  if (args.isStale() || !manifestOk) return;

  // 3) Delete unreferenced images (max 50 requests/round; failures stay queued for next round).
  let deletes = 0;
  for (const img of [...pendingDeletes]) {
    if (args.isStale() || deletes >= PICTURE_MAX_DELETE_PER_ROUND) break;
    deletes++;
    try {
      await desktop.syncWebdavDelete(args.cfg, `pictures/${args.devId}/${img}`);
      pendingDeletes.delete(img);
    } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      console.warn('sync: picture delete failed', img, errStr(e));
    }
  }
  st.uploadedImages = [...uploaded];
  st.pendingDeletes = [...pendingDeletes];
  saveDesktopTargetState(args.targetKey, st);
}

// --- Phone receive ---

async function receivePicturesFromWebDav(args: SyncPicturesPhaseArgs): Promise<void> {
  if (typeof desktop.syncWebdavGetBytes !== 'function') return;
  let remoteEntries = args.remotePictureEntries;
  if (!remoteEntries) {
    try {
      remoteEntries = await desktop.syncWebdavList(args.cfg, 'pictures');
    } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      if (isNotFound(e)) remoteEntries = [];
      else return;
    }
  }
  if (args.isStale()) return;

  const devIds = webDavDeviceIds(args.deviceEntries);
  const remoteByDev = new Map<string, RemoteEntry>();
  for (const e of remoteEntries) {
    if (!e.name.endsWith('.json.gz')) continue;
    const from = e.name.slice(0, -8);
    if (VALID_PICTURE_DEV_ID.test(from)) remoteByDev.set(from, e);
  }

  let changed = false;
  // Judge supersession before this round's manifests can remove the shared scenes it depends on.
  await stickSupersededPeers(args.now).catch(() => false);

  // 1) Remove copies of desktops previously seen on THIS WebDAV target whose `devices/<id>.json.gz` disappeared;
  // also clear any legacy `hidden: true` flag even if a corrupt `devices/` snapshot keeps `from` out of `args.peers`.
  const existingMetas = await readAllPictureMeta();
  for (const m of existingMetas) {
    if (m.from === LOCAL_PICTURE_FROM) continue;
    if (!devIds.has(m.from) && isSeenOnWebDavTarget(m, args.targetKey)) {
      await removePeerCopies(m.from);
      changed = true;
    } else if (m.hidden || (m.webdavTarget && m.webdavTarget !== args.targetKey && hasStaleTargetFields(m))) {
      const nextMeta = { ...m, hidden: false };
      if (m.webdavTarget && m.webdavTarget !== args.targetKey) clearStaleTargetFields(nextMeta);
      await putPicturePeerMeta(nextMeta);
    }
  }
  if (args.isStale()) return;

  const webdavStamp = { source: 'webdav' as const, webdavTarget: args.targetKey };
  const markReadFailed = async (from: string, lastSeen: number, targetChanged: boolean) => {
    const latest = await getPicturePeerMeta(from);
    const next: PicturePeerMeta = {
      ...(latest ?? {}), from, appliedAt: latest?.appliedAt ?? 0, etag: latest?.etag,
      hidden: false, readFailed: true, peerSeenAt: lastSeen, ...webdavStamp,
    };
    if (targetChanged) clearStaleTargetFields(next);
    await putPicturePeerMeta(next);
  };

  // 2) Inspect desktop peers from `devices/` snapshots: keep all present peers visible regardless of sync age.
  for (const peer of args.peers) {
    if (args.isStale()) return;
    if (!isDesktopPlatform(peer.platform) || !VALID_PICTURE_DEV_ID.test(peer.devId)) continue;
    const from = peer.devId;
    const lastSeen = Math.max(peer.exportedAt || 0, peer.lastMergedAt || 0);
    let curMeta = await getPicturePeerMeta(from);
    const targetChanged = !!curMeta?.webdavTarget && curMeta.webdavTarget !== args.targetKey;

    if (curMeta && (curMeta.hidden || targetChanged)) {
      const nextMeta: PicturePeerMeta = { ...curMeta, hidden: false, peerSeenAt: lastSeen, ...webdavStamp };
      if (targetChanged) clearStaleTargetFields(nextMeta);
      curMeta = nextMeta;
      await putPicturePeerMeta(curMeta);
    }

    const entry = remoteByDev.get(from);
    if (!entry) {
      if (curMeta && (curMeta.peerSeenAt !== lastSeen || curMeta.webdavTarget !== args.targetKey)) {
        await putPicturePeerMeta({ ...curMeta, hidden: false, peerSeenAt: lastSeen, ...webdavStamp });
      }
      continue;
    }

    const needRead = !curMeta || !!curMeta.readFailed || targetChanged || !entry.etag || curMeta.etag !== entry.etag;
    if (!needRead) {
      if (curMeta.peerSeenAt !== lastSeen || curMeta.webdavTarget !== args.targetKey) {
        await putPicturePeerMeta({ ...curMeta, hidden: false, peerSeenAt: lastSeen, ...webdavStamp });
      }
      continue;
    }

    let raw: string;
    try {
      raw = await desktop.syncWebdavGetGz(args.cfg, `pictures/${from}.json.gz`);
    } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      await markReadFailed(from, lastSeen, targetChanged);
      continue;
    }

    const parsed = parsePictureManifest(raw);
    if (!parsed) {
      await markReadFailed(from, lastSeen, targetChanged);
      continue;
    }

    const latestMeta = await getPicturePeerMeta(from);
    const appliedAt = latestMeta?.appliedAt ?? 0;
    if (parsed.at <= appliedAt) {
      const sameManifest = !targetChanged && latestMeta?.webdavTarget === args.targetKey
        && (!entry.etag || latestMeta.etag === entry.etag) && latestMeta.webdavManifestAt === parsed.at;
      const keepNotFound = sameManifest && latestMeta.notFoundImages?.length ? { notFoundImages: latestMeta.notFoundImages } : {};
      await putPicturePeerMeta({
        from, appliedAt, etag: entry.etag ?? undefined, webdavManifestAt: parsed.at,
        hidden: false, readFailed: false, peerSeenAt: lastSeen, ...webdavStamp, ...keepNotFound,
      });
      continue;
    }

    if (await replacePeerScenes(from, parsed.at, parsed.scenes, {
      etag: entry.etag ?? undefined, webdavManifestAt: parsed.at,
      hidden: false, readFailed: false, peerSeenAt: lastSeen, ...webdavStamp,
    })) changed = true;
  }

  if (args.isStale()) return;

  // 3) GC images no longer referenced by any copy.
  if (await gcUnusedPictureImages() > 0) changed = true;

  // 4) Download missing images respecting "clips Wi-Fi only" setting (max 50/round) + SHA-256 verify.
  const netOk = await desktop.syncClipNetworkOk(args.cfg.wifiOnlyClips).catch(() => false);
  if (netOk) {
    const missing = await getMissingPictureImages(devIds, { includeNotFound: !!args.manual });
    const fetched = new Set<string>();
    let attempts = 0;
    for (const { from, image } of missing) {
      if (args.isStale() || attempts >= PICTURE_MAX_DOWNLOAD_PER_ROUND) break;
      if (fetched.has(image)) continue;
      attempts++;
      try {
        const b64 = await desktop.syncWebdavGetBytes(args.cfg, `pictures/${from}/${image}`);
        const bytes = base64ToBytes(b64);
        if (!bytes || !verifyPictureBytes(image, bytes)) {
          console.warn('sync: picture hash mismatch, skipping', image);
          continue;
        }
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        await savePictureImage(image, new Blob([copy], { type: 'image/jpeg' }));
        fetched.add(image);
        if (args.manual) await setPeerNotFoundImage(from, image, false);
        changed = true;
      } catch (e) {
        if (args.isAuthErr(errStr(e))) throw e;
        if (isNotFound(e)) await setPeerNotFoundImage(from, image, true);
        else console.warn('sync: picture download failed', image, errStr(e));
      }
    }
  }

  if (await stickSupersededPeers(args.now).catch(() => false)) changed = true;
  if (changed) notifyPictureCopiesChanged();
}

export interface SyncPicturesPhaseArgs {
  cfg: WebDavConfig;
  devId: string;
  platform: SyncPlatform;
  targetKey: string;
  peers: readonly DeviceSnapshot[];
  deviceEntries: readonly RemoteEntry[];
  remotePictureEntries: RemoteEntry[] | null;
  now: number;
  manual?: boolean;
  isAuthErr: (msg: string) => boolean;
  isStale: () => boolean;
}

/** Run the one-way picture sync phase; swallows all errors except auth so card sync never backs off. */
export async function syncPicturesPhase(args: SyncPicturesPhaseArgs): Promise<void> {
  try {
    if (isDesktopPlatform(args.platform)) {
      await publishPicturesToWebDav(args);
    } else if (args.platform === 'android') {
      await receivePicturesFromWebDav(args);
    }
  } catch (e) {
    if (args.isAuthErr(errStr(e))) throw e;
    console.warn('sync: pictures phase error', errStr(e));
  }
}
