// 手机端看图学词只读副本库（IndexedDB `linguaclip_pictures`：scenes / images / meta，不进备份、不碰 localStorage，docs/picture.md §3）。
import { readSupersedeMarks, supersededPeers } from './supersededPeers';
import type { PictureItem } from '../../types';
import type { DictLang } from '../dictionary';
import { isPictureImagePinned, withPictureWriteLock, withSharedRestoreLock } from './localLocks';

export const PICTURE_COPIES_DB = 'linguaclip_pictures';
const DB_VERSION = 1;
const STORE_SCENES = 'scenes';
const STORE_IMAGES = 'images';
const STORE_META = 'meta';

export const LOCAL_PICTURE_FROM = 'local:self';
export const isLocalPictureScene = (s: Pick<LocalPictureScene, 'from'>): boolean => s.from === LOCAL_PICTURE_FROM;

export const VALID_PIC_IMAGE_RE = /^[0-9a-f]{32}\.jpg$/;

export const isValidPictureImageName = (name: unknown): name is string =>
  typeof name === 'string' && VALID_PIC_IMAGE_RE.test(name);

export interface PictureManifestScene {
  id: string;
  name: string;
  lang: DictLang;
  level: 'daily' | 'advanced';
  image: string;
  rev: number;
  items: PictureItem[];
}

export interface PictureManifest {
  v: number;
  at: number;
  scenes: PictureManifestScene[];
}

export interface LocalPictureScene extends PictureManifestScene {
  key: string; // `${from}|${id}`
  from: string; // publishing desktop syncDevId
  at: number; // manifest `at` timestamp
}

export interface PicturePeerMeta {
  from: string;
  appliedAt: number;
  etag?: string;
  readFailed?: boolean;
  /** @deprecated Legacy field from the removed 30-day hide window; ignored on read, cleared on write. */
  hidden?: boolean;
  peerSeenAt?: number;
  source?: 'webdav' | 'offline';
  webdavTarget?: string;
  /** Last `manifest.at` observed from WebDAV for this peer (distinct from `appliedAt`, which may come from an offline pack). */
  webdavManifestAt?: number;
  /** Images confirmed missing (`sync:notfound`) on WebDAV for this peer's current manifest. */
  notFoundImages?: string[];
}

const listeners = new Set<() => void>();
let dbPromise: Promise<IDBDatabase> | null = null;

export function subscribePictureCopies(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function notifyPictureCopiesChanged(): void {
  listeners.forEach(fn => { try { fn(); } catch { /* isolate */ } });
}

export function resetPictureDbForTest(): void {
  dbPromise = null;
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('picture_copies:no_idb'));
  }
  const p = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(PICTURE_COPIES_DB, DB_VERSION);
    req.onerror = () => {
      if (dbPromise === p) dbPromise = null;
      reject(req.error ?? new Error('picture_copies:open_failed'));
    };
    req.onupgradeneeded = (ev) => {
      const db = (ev.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_SCENES)) {
        db.createObjectStore(STORE_SCENES, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_IMAGES)) {
        db.createObjectStore(STORE_IMAGES);
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'from' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { if (dbPromise === p) dbPromise = null; };
      resolve(db);
    };
  });
  dbPromise = p;
  return p;
}

function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('picture_copies:req_failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('picture_copies:tx_failed'));
    tx.onabort = () => reject(tx.error ?? new Error('picture_copies:tx_aborted'));
  });
}

async function getAllKeysCompat(st: IDBObjectStore): Promise<string[]> {
  if (typeof st.getAllKeys === 'function') {
    const raw = await reqPromise(st.getAllKeys());
    return raw.map(k => String(k));
  }
  return [];
}

export async function readAllPictureMeta(): Promise<PicturePeerMeta[]> {
  const db = await openDb();
  const tx = db.transaction([STORE_META], 'readonly');
  const rows = await reqPromise<PicturePeerMeta[]>(tx.objectStore(STORE_META).getAll());
  return Array.isArray(rows) ? rows.filter(r => r && typeof r.from === 'string') : [];
}

export async function getPicturePeerMeta(from: string): Promise<PicturePeerMeta | null> {
  const db = await openDb();
  const tx = db.transaction([STORE_META], 'readonly');
  const row = await reqPromise<PicturePeerMeta | undefined>(tx.objectStore(STORE_META).get(from));
  return row && typeof row.from === 'string' ? row : null;
}

export async function putPicturePeerMeta(meta: PicturePeerMeta): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_META], 'readwrite');
  const store = tx.objectStore(STORE_META);
  const req = store.get(meta.from);
  req.onsuccess = () => {
    const prev = req.result as PicturePeerMeta | undefined;
    const prevAt = prev?.appliedAt ?? 0;
    const metaAt = meta.appliedAt ?? 0;
    const next: PicturePeerMeta = { ...meta, appliedAt: Math.max(prevAt, metaAt) };
    if (prev && prevAt > metaAt) delete next.notFoundImages;
    store.put(next);
  };
  await txDone(tx);
}

/** Add or remove a WebDAV-missing (`sync:notfound`) image filename on a peer's metadata. */
export async function setPeerNotFoundImage(from: string, image: string, missing: boolean): Promise<void> {
  if (!isValidPictureImageName(image)) return;
  const db = await openDb();
  const tx = db.transaction([STORE_META], 'readwrite');
  const store = tx.objectStore(STORE_META);
  const req = store.get(from);
  req.onsuccess = () => {
    const cur = req.result as PicturePeerMeta | undefined;
    const prev = Array.isArray(cur?.notFoundImages) ? cur.notFoundImages : [];
    if (missing) {
      if (prev.includes(image)) return;
      store.put({ ...(cur ?? { from, appliedAt: 0 }), from, hidden: false, notFoundImages: [...prev, image] });
      return;
    }
    if (!cur || !prev.includes(image)) return;
    const next = prev.filter(x => x !== image);
    const updated: PicturePeerMeta = { ...cur, hidden: false };
    if (next.length > 0) updated.notFoundImages = next;
    else delete updated.notFoundImages;
    store.put(updated);
  };
  await txDone(tx);
}

export async function readAllPictureScenes(): Promise<LocalPictureScene[]> {
  const db = await openDb();
  const tx = db.transaction([STORE_SCENES], 'readonly');
  const rows = await reqPromise<LocalPictureScene[]>(tx.objectStore(STORE_SCENES).getAll());
  return Array.isArray(rows) ? rows.filter(r => r && typeof r.key === 'string' && typeof r.id === 'string') : [];
}

export async function listPictureImageKeys(): Promise<Set<string>> {
  const db = await openDb();
  const tx = db.transaction([STORE_IMAGES], 'readonly');
  const keys = await getAllKeysCompat(tx.objectStore(STORE_IMAGES));
  return new Set(keys);
}

export async function getPictureImageBlob(name: string): Promise<Blob | null> {
  if (!isValidPictureImageName(name)) return null;
  const db = await openDb();
  const tx = db.transaction([STORE_IMAGES], 'readonly');
  const val = await reqPromise<Blob | Uint8Array | undefined>(tx.objectStore(STORE_IMAGES).get(name));
  if (!val) return null;
  if (typeof Blob !== 'undefined' && val instanceof Blob) return val;
  if (val instanceof Uint8Array) {
    const copy = new Uint8Array(val.byteLength);
    copy.set(val);
    return new Blob([copy], { type: 'image/jpeg' });
  }
  return null;
}

export async function savePictureImage(name: string, blob: Blob): Promise<void> {
  if (!isValidPictureImageName(name)) throw new Error(`picture:invalid_image:${name}`);
  const db = await openDb();
  const tx = db.transaction([STORE_IMAGES], 'readwrite');
  tx.objectStore(STORE_IMAGES).put(blob, name);
  await txDone(tx);
}

export async function replacePeerScenes(
  from: string,
  at: number,
  scenes: readonly PictureManifestScene[],
  metaPatch?: Partial<Omit<PicturePeerMeta, 'from' | 'appliedAt'>>,
  images?: ReadonlyMap<string, Blob>,
): Promise<boolean> {
  if (from === LOCAL_PICTURE_FROM) throw new Error('picture:reserved_local_from');
  const db = await openDb();
  const withImages = !!images && images.size > 0;
  const tx = db.transaction(withImages ? [STORE_SCENES, STORE_META, STORE_IMAGES] : [STORE_SCENES, STORE_META], 'readwrite');
  const done = txDone(tx);
  const sceneStore = tx.objectStore(STORE_SCENES);
  const metaStore = tx.objectStore(STORE_META);
  const imgStore = withImages ? tx.objectStore(STORE_IMAGES) : null;
  let applied = false;

  const reqMeta = metaStore.get(from);
  reqMeta.onsuccess = () => {
    const prevMeta = reqMeta.result as PicturePeerMeta | undefined;
    if (prevMeta && prevMeta.appliedAt >= at) return;
    applied = true;
    if (imgStore && images) {
      for (const [name, blob] of images) {
        if (isValidPictureImageName(name)) imgStore.put(blob, name);
      }
    }
    const reqScenes = sceneStore.getAll();
    reqScenes.onsuccess = () => {
      const existing = (reqScenes.result as LocalPictureScene[] | undefined) ?? [];
      for (const row of existing) {
        if (row && row.from === from) sceneStore.delete(row.key);
      }
      for (const sc of scenes) {
        sceneStore.put({ ...sc, key: `${from}|${sc.id}`, from, at } as LocalPictureScene);
      }
      const nextMeta: PicturePeerMeta = {
        ...(prevMeta ?? {}),
        ...(metaPatch ?? {}),
        from,
        appliedAt: at,
        hidden: false,
      };
      delete nextMeta.notFoundImages;
      metaStore.put(nextMeta);
    };
  };
  await done;
  return applied;
}

export async function removePeerCopies(from: string): Promise<number> {
  if (from === LOCAL_PICTURE_FROM) return 0;
  const db = await openDb();
  const tx = db.transaction([STORE_SCENES, STORE_META], 'readwrite');
  const done = txDone(tx);
  const sceneStore = tx.objectStore(STORE_SCENES);
  const metaStore = tx.objectStore(STORE_META);
  let removedScenes = 0;
  const reqScenes = sceneStore.getAll();
  reqScenes.onsuccess = () => {
    const existing = (reqScenes.result as LocalPictureScene[] | undefined) ?? [];
    for (const row of existing) {
      if (row && row.from === from) {
        sceneStore.delete(row.key);
        removedScenes++;
      }
    }
    metaStore.delete(from);
  };
  await done;
  await gcUnusedPictureImages();
  return removedScenes;
}

export function gcUnusedPictureImages(): Promise<number> {
  return withPictureWriteLock(async () => {
    const db = await openDb();
    const tx = db.transaction([STORE_SCENES, STORE_IMAGES], 'readwrite');
    const done = txDone(tx);
    const sceneStore = tx.objectStore(STORE_SCENES);
    const imgStore = tx.objectStore(STORE_IMAGES);
    let removed = 0;
    const reqScenes = sceneStore.getAll();
    reqScenes.onsuccess = () => {
      const scenes = (reqScenes.result as LocalPictureScene[] | undefined) ?? [];
      const referenced = new Set<string>();
      for (const s of scenes) {
        if (s && isValidPictureImageName(s.image)) referenced.add(s.image);
      }
      if (typeof imgStore.getAllKeys !== 'function') return;
      const reqKeys = imgStore.getAllKeys();
      reqKeys.onsuccess = () => {
        const keys = ((reqKeys.result as unknown[]) ?? []).filter((k): k is string => typeof k === 'string');
        for (const k of keys) {
          if (!referenced.has(k) && !isPictureImagePinned(k)) {
            imgStore.delete(k);
            removed++;
          }
        }
      };
    };
    await done;
    return removed;
  });
}

export async function getMissingPictureImages(
  allowedPeers?: ReadonlySet<string>,
  opts?: { includeNotFound?: boolean },
): Promise<{ from: string; image: string }[]> {
  const [scenes, metas, haveKeys] = await Promise.all([
    readAllPictureScenes(),
    readAllPictureMeta(),
    listPictureImageKeys(),
  ]);
  const notFoundByPeer = new Map<string, Set<string>>();
  for (const m of metas) {
    if (Array.isArray(m.notFoundImages) && m.notFoundImages.length > 0) {
      notFoundByPeer.set(m.from, new Set(m.notFoundImages));
    }
  }
  const preferred: { from: string; image: string }[] = [];
  const fallback: { from: string; image: string }[] = [];
  for (const s of scenes) {
    if (s.from === LOCAL_PICTURE_FROM || (allowedPeers && !allowedPeers.has(s.from))) continue;
    if (!isValidPictureImageName(s.image) || haveKeys.has(s.image)) continue;
    if (notFoundByPeer.get(s.from)?.has(s.image)) {
      if (opts?.includeNotFound) fallback.push({ from: s.from, image: s.image });
      continue;
    }
    preferred.push({ from: s.from, image: s.image });
  }
  const seen = new Set<string>();
  const out: { from: string; image: string }[] = [];
  for (const item of preferred) {
    if (seen.has(item.image)) continue;
    seen.add(item.image);
    out.push(item);
  }
  const seenFallback = new Set<string>();
  for (const item of fallback) {
    if (seen.has(item.image)) continue;
    const pair = `${item.from}|${item.image}`;
    if (seenFallback.has(pair)) continue;
    seenFallback.add(pair);
    out.push(item);
  }
  return out;
}

function pickLatestById(scenes: readonly LocalPictureScene[]): LocalPictureScene[] {
  const byId = new Map<string, LocalPictureScene>();
  for (const s of scenes) {
    const prev = byId.get(s.id);
    if (
      !prev
      || s.at > prev.at
      || (s.at === prev.at && (s.rev > prev.rev || (s.rev === prev.rev && s.from > prev.from)))
    ) {
      byId.set(s.id, s);
    }
  }
  return [...byId.values()].sort((a, b) => (b.at - a.at) || a.name.localeCompare(b.name));
}

export async function listVisiblePictureScenes(now = Date.now()): Promise<LocalPictureScene[]> {
  const [scenes, haveKeys, metas] = await Promise.all([
    readAllPictureScenes(),
    listPictureImageKeys(),
    readAllPictureMeta(),
  ]);
  const superseded = supersededPeers(scenes, metas, now, readSupersedeMarks());
  const visible = scenes.filter(
    s => !superseded.has(s.from) && s.items.length > 0 && isValidPictureImageName(s.image) && haveKeys.has(s.image),
  );
  return pickLatestById(visible);
}

export async function findVisiblePictureScene(sceneId: string): Promise<LocalPictureScene | null> {
  if (!sceneId) return null;
  const list = await listVisiblePictureScenes();
  return list.find(s => s.id === sceneId) ?? null;
}

export async function listAllLocalPictureSceneRows(): Promise<LocalPictureScene[]> {
  return (await readAllPictureScenes())
    .filter(s => s.from === LOCAL_PICTURE_FROM)
    .sort((a, b) => (b.at - a.at) || a.name.localeCompare(b.name));
}

export async function listLocalPictureScenes(): Promise<LocalPictureScene[]> {
  const [scenes, haveKeys] = await Promise.all([readAllPictureScenes(), listPictureImageKeys()]);
  return scenes
    .filter(s => s.from === LOCAL_PICTURE_FROM && s.items.length > 0 && isValidPictureImageName(s.image) && haveKeys.has(s.image))
    .sort((a, b) => (b.at - a.at) || a.name.localeCompare(b.name));
}

export async function saveLocalPictureScene(scene: PictureManifestScene, blob: Blob, at = Date.now()): Promise<LocalPictureScene> {
  if (!isValidPictureImageName(scene.image)) throw new Error('picture:bad_image_name');
  return withSharedRestoreLock(() => withPictureWriteLock(async () => {
    const db = await openDb();
    const record: LocalPictureScene = { ...scene, key: `${LOCAL_PICTURE_FROM}|${scene.id}`, from: LOCAL_PICTURE_FROM, at };
    const tx = db.transaction([STORE_SCENES, STORE_IMAGES], 'readwrite');
    tx.objectStore(STORE_IMAGES).put(blob, scene.image);
    tx.objectStore(STORE_SCENES).put(record);
    await txDone(tx);
    notifyPictureCopiesChanged();
    return record;
  }), () => { throw new Error('picture:restore_pending'); });
}

export async function deleteLocalPictureScene(sceneId: string): Promise<boolean> {
  if (!sceneId) return false;
  return withSharedRestoreLock(() => withPictureWriteLock(async () => {
    const db = await openDb();
    const tx = db.transaction([STORE_SCENES, STORE_IMAGES], 'readwrite');
    const done = txDone(tx);
    const sceneStore = tx.objectStore(STORE_SCENES);
    const imgStore = tx.objectStore(STORE_IMAGES);
    const key = `${LOCAL_PICTURE_FROM}|${sceneId}`;
    let deleted = false;
    const req = sceneStore.getAll();
    req.onsuccess = () => {
      const rows = (req.result as LocalPictureScene[] | undefined) ?? [];
      const target = rows.find(r => r && r.key === key && r.from === LOCAL_PICTURE_FROM);
      if (!target) return;
      deleted = true;
      sceneStore.delete(key);
      if (isValidPictureImageName(target.image)) {
        const stillUsed = rows.some(r => r && r.key !== key && r.image === target.image);
        if (!stillUsed && !isPictureImagePinned(target.image)) imgStore.delete(target.image);
      }
    };
    await done;
    if (!deleted) return false;
    notifyPictureCopiesChanged();
    return true;
  }), () => false);
}

export function replaceLocalPictureScenes(
  scenes: readonly { scene: PictureManifestScene; at: number }[],
  images: ReadonlyMap<string, Blob>,
): Promise<void> {
  return withPictureWriteLock(async () => {
    const db = await openDb();
    const tx = db.transaction([STORE_SCENES, STORE_IMAGES], 'readwrite');
    const done = txDone(tx);
    const sceneStore = tx.objectStore(STORE_SCENES);
    const imgStore = tx.objectStore(STORE_IMAGES);
    for (const [name, blob] of images) {
      if (isValidPictureImageName(name)) imgStore.put(blob, name);
    }
    const req = sceneStore.getAll();
    req.onsuccess = () => {
      const existing = (req.result as LocalPictureScene[] | undefined) ?? [];
      const removedImages = new Set<string>();
      const keptImages = new Set<string>();
      for (const row of existing) {
        if (!row) continue;
        if (row.from === LOCAL_PICTURE_FROM) {
          sceneStore.delete(row.key);
          if (isValidPictureImageName(row.image)) removedImages.add(row.image);
        } else if (isValidPictureImageName(row.image)) keptImages.add(row.image);
      }
      for (const { scene, at } of scenes) {
        if (isValidPictureImageName(scene.image)) keptImages.add(scene.image);
        sceneStore.put({ ...scene, key: `${LOCAL_PICTURE_FROM}|${scene.id}`, from: LOCAL_PICTURE_FROM, at } as LocalPictureScene);
      }
      for (const img of removedImages) {
        if (!keptImages.has(img) && !isPictureImagePinned(img)) imgStore.delete(img);
      }
    };
    await done;
    notifyPictureCopiesChanged();
  });
}
