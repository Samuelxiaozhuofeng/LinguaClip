// Shared constants, types, storage/zip/picture helpers, and proxying fetch for browser dev mocks.

declare const __DEV_HOME__: string;

export type Args = Record<string, any>;
export type Zip = { manifest: string; data: string; files?: Record<string, string> };
export type SyncFile = { content: string; etag: string; size: number };
export type SyncAudioMeta = { sha256: string; bytes: number; durSec: number };
export type SyncPack = {
  snapshotJson: string;
  subs: [string, string][];
  clips: Record<string, string>;
  vocab?: [string, string][];
  pictureManifests?: [string, string][];
  pictureImages?: [string, string][];
};

export const UNHANDLED = Symbol('unhandled');

export const DEV_HOME = __DEV_HOME__;
export const FIXTURE = `${__DEV_HOME__}/Movies/LinguaClip/Me at the zoo [jNQXAC9IVRw]`;
export const OWN = `${__DEV_HOME__}/Movies/LinguaClip`;
export const BACKUPS = `${OWN}/backups`;

export const SYNC_FILES_KEY = '__mock_sync_webdav';
export const SYNC_PACKS_KEY = '__mock_sync_merge_packs';
export const SYNC_CLIPS_KEY = '__mock_sync_clips';
export const SYNC_MEDIA_KEY = '__mock_sync_media';

export const VALID_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const VALID_SHA = /^[0-9a-f]{64}$/;
export const SAFE_CLIP = /^[A-Za-z0-9._-]+$/;
export const VALID_PIC_NAME = /^[0-9a-f]{32}\.jpg$/;
export const VALID_PACK_ID = /^[a-z0-9_-]{1,64}$/;
export const MOCK_PIC_NAME = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg';
export const MOCK_PIC_URL = '/picture-mock.jpg';

// Commas stay as they are: vite's /@fs doesn't find a file whose name has an encoded one (%2C).
export const fsUrl = (path: string) => '/@fs' + path.split('/').map(p => encodeURIComponent(p).replace(/%2C/g, ',')).join('/');
export const cache = new Map<string, string>(); // write_cache stays in memory

export const byteLen = (s: string) => new TextEncoder().encode(s).byteLength;

export const loadObj = <T extends Record<string, any>>(key: string): T => {
  try { return JSON.parse(sessionStorage.getItem(key) || '{}') as T; } catch { return {} as T; }
};

export const saveObj = (key: string, v: unknown) => sessionStorage.setItem(key, JSON.stringify(v));

export const storeProxy = <T extends Record<string, any>>(key: string) => new Proxy({} as T, {
  get: (_, prop) => (typeof prop === 'string' ? loadObj<T>(key)[prop] : undefined),
  has: (_, prop) => typeof prop === 'string' && prop in loadObj<T>(key),
  set: (_, prop, val) => { if (typeof prop === 'string') { const d = loadObj<T>(key); (d as any)[prop] = val; saveObj(key, d); } return true; },
  deleteProperty: (_, prop) => { if (typeof prop === 'string') { const d = loadObj<T>(key); delete d[prop]; saveObj(key, d); } return true; },
  ownKeys: () => Reflect.ownKeys(loadObj<T>(key)),
  getOwnPropertyDescriptor: (_, prop) => {
    const d = loadObj<T>(key);
    return typeof prop === 'string' && prop in d ? { configurable: true, enumerable: true, value: d[prop], writable: true } : undefined;
  },
});

export const mockSha256Hex = (seed: string) => {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < seed.length; i++) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  let out = '';
  for (let i = 0; i < 8; i++) {
    h1 = Math.imul(h1 ^ (h2 >>> 13) ^ i, 0x27d4eb2d) >>> 0;
    h2 = Math.imul(h2 ^ (h1 >>> 15) ^ (i * 31), 0x165667b1) >>> 0;
    out += h1.toString(16).padStart(8, '0');
  }
  return out;
};

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
export const stamp = (d: Date, long: boolean) => long
  ? `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${pad(d.getMilliseconds(), 3)}`
  : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export const zips = (): Record<string, Zip> => JSON.parse(sessionStorage.getItem('__mock_backups') || '{}');
export const setZips = (z: Record<string, Zip>) => sessionStorage.setItem('__mock_backups', JSON.stringify(z));
export const inBackups = (path: string) => path.startsWith(`${BACKUPS}/`) && !path.slice(BACKUPS.length + 1).includes('/');
export const readZip = (path: string) => {
  const z = zips()[path];
  if (!inBackups(path) || !z) throw 'missing:backup';
  return z;
};

export const mockPicUrlOf = (name: string): string | null => {
  if (!VALID_PIC_NAME.test(name)) throw 'picture:invalid_name';
  const map = loadObj<Record<string, string | null>>('__mock_pictures');
  if (name in map) return map[name];
  return name === MOCK_PIC_NAME ? MOCK_PIC_URL : null;
};

export const saveMockPic = (name: string, url = MOCK_PIC_URL) => {
  const map = loadObj<Record<string, string | null>>('__mock_pictures');
  map[name] = url;
  saveObj('__mock_pictures', map);
};

// Cross-origin requests go through vite's /__proxy (see vite.config.ts).
export const proxyFetch: typeof window.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!/^https?:\/\//.test(url) || url.startsWith(location.origin)) return window.fetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set('x-proxy-url', url);
  // One address for every target: the browser's cache would hand one feed back for all.
  return window.fetch('/__proxy', { ...init, headers, cache: 'no-store' });
};
