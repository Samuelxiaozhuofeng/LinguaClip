// 手机端看图学词只读副本库（IndexedDB `linguaclip_pictures`：scenes / images / meta，不进备份、不碰 localStorage，docs/picture.md §3）。
import type { PictureItem } from '../../types';
import type { DictLang } from '../dictionary';

export const PICTURE_COPIES_DB = 'linguaclip_pictures';
const DB_VERSION = 1;
const STORE_SCENES = 'scenes';
const STORE_IMAGES = 'images';
const STORE_META = 'meta';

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
  hidden?: boolean;
  peerSeenAt?: number;
  source?: 'webdav' | 'offline';
  webdavTarget?: string;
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
  tx.objectStore(STORE_META).put(meta);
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
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_SCENES, STORE_META], 'readwrite');
  const done = txDone(tx);
  const sceneStore = tx.objectStore(STORE_SCENES);
  const metaStore = tx.objectStore(STORE_META);

  const reqScenes = sceneStore.getAll();
  reqScenes.onsuccess = () => {
    const existing = (reqScenes.result as LocalPictureScene[] | undefined) ?? [];
    for (const row of existing) {
      if (row && row.from === from) sceneStore.delete(row.key);
    }
    for (const sc of scenes) {
      const record: LocalPictureScene = {
        ...sc,
        key: `${from}|${sc.id}`,
        from,
        at,
      };
      sceneStore.put(record);
    }
    const reqMeta = metaStore.get(from);
    reqMeta.onsuccess = () => {
      const prevMeta = reqMeta.result as PicturePeerMeta | undefined;
      const nextMeta: PicturePeerMeta = {
        ...(prevMeta ?? {}),
        ...(metaPatch ?? {}),
        from,
        appliedAt: at,
      };
      metaStore.put(nextMeta);
    };
  };
  await done;
}

export async function removePeerCopies(from: string): Promise<number> {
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

export async function gcUnusedPictureImages(): Promise<number> {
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
        if (!referenced.has(k)) {
          imgStore.delete(k);
          removed++;
        }
      }
    };
  };
  await done;
  return removed;
}

export async function getMissingPictureImages(
  allowedPeers?: ReadonlySet<string>,
): Promise<{ from: string; image: string }[]> {
  const [scenes, metas, haveKeys] = await Promise.all([
    readAllPictureScenes(),
    readAllPictureMeta(),
    listPictureImageKeys(),
  ]);
  const hiddenPeers = new Set(metas.filter(m => m.hidden).map(m => m.from));
  const seen = new Set<string>();
  const out: { from: string; image: string }[] = [];
  for (const s of scenes) {
    if (allowedPeers && !allowedPeers.has(s.from)) continue;
    if (hiddenPeers.has(s.from)) continue;
    if (!isValidPictureImageName(s.image)) continue;
    if (haveKeys.has(s.image) || seen.has(s.image)) continue;
    seen.add(s.image);
    out.push({ from: s.from, image: s.image });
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

export async function listVisiblePictureScenes(): Promise<LocalPictureScene[]> {
  const [scenes, metas, haveKeys] = await Promise.all([
    readAllPictureScenes(),
    readAllPictureMeta(),
    listPictureImageKeys(),
  ]);
  const hiddenPeers = new Set(metas.filter(m => m.hidden).map(m => m.from));
  const visible = scenes.filter(
    s => !hiddenPeers.has(s.from) && s.items.length > 0 && isValidPictureImageName(s.image) && haveKeys.has(s.image),
  );
  return pickLatestById(visible);
}

export async function findVisiblePictureScene(sceneId: string): Promise<LocalPictureScene | null> {
  if (!sceneId) return null;
  const list = await listVisiblePictureScenes();
  return list.find(s => s.id === sceneId) ?? null;
}
