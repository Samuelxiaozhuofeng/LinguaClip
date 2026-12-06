// 看图学词同步纯编解码与离线包读写（字节 SHA-256 校验、清单构建/解析、.zip/.json 离线包图片导出与应用，零 Tauri 直调）。
import { stickSupersededPeers } from './stickSuperseded';
import type { PictureItem, VideoRecord } from '../../types';
import type { DictLang } from '../dictionary';
import { getAllVideosFromDB } from '../fileSystemAccess';
import { isImage } from '../mediaKind';
import { cleanArticle } from './article';
import { validBox } from './boxes';
import { isPictureId, langFromPictureId } from './ids';
import {
  gcUnusedPictureImages, getPictureImageBlob, getPicturePeerMeta, isValidPictureImageName, listPictureImageKeys,
  notifyPictureCopiesChanged, replacePeerScenes, savePictureImage,
  type PictureManifest, type PictureManifestScene, type PicturePeerMeta,
} from './localCopies';
import { retainPictureImages, withPictureWriteLock } from './localLocks';
import { sha256Hex } from '../syncClock';
import type { SyncPlatform } from '../syncTypes';

export const PICTURE_MANIFEST_VERSION = 1;
export const OFFLINE_JSON_PICTURE_MAX_BYTES = 25 * 1024 * 1024;
export const VALID_PICTURE_DEV_ID = /^[A-Za-z0-9_-]{1,128}$/;

const KNOWN_LANGS = new Set<DictLang>(['en', 'es', 'fr', 'de', 'ja', 'no']);
export const isDesktopPlatform = (p: SyncPlatform): boolean => p === 'mac' || p === 'windows';

// --- Pure-JS SHA-256 on raw bytes (works in Node, HTTP, Chrome 95, Safari) ---

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const HEX = '0123456789abcdef';
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function sha256HexBytes(msg: Uint8Array): string {
  const msgLen = msg.length;
  const totalLen = Math.ceil((msgLen + 9) / 64) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(msg, 0);
  buf[msgLen] = 0x80;
  const bitLen = msgLen * 8;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);
  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  let out = '';
  for (let i = 0; i < 8; i++) {
    const v = h[i];
    out += HEX[(v >>> 28) & 15] + HEX[(v >>> 24) & 15] + HEX[(v >>> 20) & 15] + HEX[(v >>> 16) & 15]
      + HEX[(v >>> 12) & 15] + HEX[(v >>> 8) & 15] + HEX[(v >>> 4) & 15] + HEX[v & 15];
  }
  return out;
}

export function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function verifyPictureBytes(name: string, bytes: Uint8Array): boolean {
  if (!isValidPictureImageName(name) || bytes.byteLength === 0) return false;
  return `${sha256HexBytes(bytes).slice(0, 32)}.jpg` === name;
}

// --- Manifest build & strict parse ---

export function buildPublishableScenes(records: readonly VideoRecord[]): PictureManifestScene[] {
  const out: PictureManifestScene[] = [];
  for (const r of records) {
    if (!isImage(r) || !r.picture) continue;
    if (!isValidPictureImageName(r.picture.image)) continue;
    const items = Array.isArray(r.picture.items) ? r.picture.items.filter(it => it && validBox(it.box)) : [];
    if (items.length === 0) continue;
    const rawLang = (r.lang as DictLang | undefined) ?? langFromPictureId(r.id);
    if (!rawLang || !KNOWN_LANGS.has(rawLang)) continue;
    out.push({
      id: r.id,
      name: (r.displayName || r.videoFileName || r.id).trim() || r.id,
      lang: rawLang,
      level: r.picture.level === 'advanced' ? 'advanced' : 'daily',
      image: r.picture.image,
      rev: typeof r.picture.rev === 'number' && Number.isFinite(r.picture.rev) ? r.picture.rev : 0,
      items,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

export const manifestScenesHash = (scenes: readonly PictureManifestScene[]): string =>
  sha256Hex(JSON.stringify(scenes));

function parseItem(raw: unknown, lang: DictLang): PictureItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.slot !== 'number' || !Number.isInteger(o.slot) || o.slot < 0) return null;
  if (typeof o.word !== 'string' || !o.word.trim()) return null;
  if (typeof o.meaning !== 'string') return null;
  if (!validBox(o.box)) return null;
  const article = cleanArticle(o.article, lang);
  return {
    slot: o.slot,
    word: o.word,
    ...(article ? { article } : {}),
    meaning: o.meaning,
    ...(typeof o.phonetic === 'string' ? { phonetic: o.phonetic } : {}),
    ...(typeof o.pos === 'string' ? { pos: o.pos } : {}),
    ...(Array.isArray(o.alts) ? { alts: o.alts.filter((a): a is string => typeof a === 'string') } : {}),
    box: [o.box[0], o.box[1], o.box[2], o.box[3]],
    ...(typeof o.sentence === 'string' ? { sentence: o.sentence } : {}),
    ...(typeof o.sentenceMeaning === 'string' ? { sentenceMeaning: o.sentenceMeaning } : {}),
    ...(o.gone === true ? { gone: true } : {}),
  };
}

export function parsePictureManifest(raw: unknown): PictureManifest | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const m = obj as Record<string, unknown>;
  if (m.v !== PICTURE_MANIFEST_VERSION) return null;
  if (typeof m.at !== 'number' || !Number.isFinite(m.at) || m.at < 0) return null;
  if (!Array.isArray(m.scenes)) return null;

  const scenes: PictureManifestScene[] = [];
  for (const s of m.scenes) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
    const o = s as Record<string, unknown>;
    if (typeof o.id !== 'string' || !isPictureId(o.id)) return null;
    if (typeof o.name !== 'string' || !o.name.trim()) return null;
    if (typeof o.lang !== 'string' || !KNOWN_LANGS.has(o.lang as DictLang)) return null;
    if (!isValidPictureImageName(o.image)) return null;
    if (!Array.isArray(o.items)) return null;
    const lang = o.lang as DictLang;
    const items = o.items.map(it => parseItem(it, lang)).filter((it): it is PictureItem => it !== null);
    if (items.length === 0) continue;
    scenes.push({
      id: o.id,
      name: o.name,
      lang: o.lang as DictLang,
      level: o.level === 'advanced' ? 'advanced' : 'daily',
      image: o.image,
      rev: typeof o.rev === 'number' && Number.isFinite(o.rev) ? o.rev : 0,
      items,
    });
  }
  return { v: PICTURE_MANIFEST_VERSION, at: m.at, scenes };
}

// --- Offline sync pack export & apply (D5) ---

export interface OfflinePictureExport {
  manifest: PictureManifest;
  imageFiles: string[];
  jsonImages?: Record<string, string>;
  omittedImages: number;
}

export async function buildOfflinePictureExport(opts: {
  platform: SyncPlatform;
  pictureToPhone: boolean;
  format: 'zip' | 'json';
  now: number;
  maxJsonBytes?: number;
  readPictureB64?: (name: string, maxSide: number) => Promise<string>;
}): Promise<OfflinePictureExport | null> {
  if (!isDesktopPlatform(opts.platform)) return null;
  const records = await getAllVideosFromDB();
  const rawScenes = opts.pictureToPhone !== false ? buildPublishableScenes(records) : [];

  const recMap = new Map(records.map(r => [r.id, r]));
  const prioritized = [...rawScenes].sort((a, b) => {
    const ra = recMap.get(a.id), rb = recMap.get(b.id);
    const pa = ra?.lastPracticed ?? ra?.dateAdded ?? 0;
    const pb = rb?.lastPracticed ?? rb?.dateAdded ?? 0;
    return (pb - pa) || a.id.localeCompare(b.id);
  });

  const manifest: PictureManifest = { v: PICTURE_MANIFEST_VERSION, at: opts.now, scenes: rawScenes };
  const orderedImages = [...new Set(prioritized.map(s => s.image))];

  if (opts.format === 'zip') {
    return { manifest, imageFiles: orderedImages, omittedImages: 0 };
  }

  const cap = opts.maxJsonBytes ?? OFFLINE_JSON_PICTURE_MAX_BYTES;
  const jsonImages: Record<string, string> = {};
  let totalBytes = 0;
  let omittedImages = 0;

  for (const img of orderedImages) {
    if (typeof opts.readPictureB64 !== 'function') { omittedImages++; continue; }
    let b64: string;
    try {
      b64 = await opts.readPictureB64(img, 1600);
    } catch {
      omittedImages++;
      continue;
    }
    const rawBytes = Math.floor((b64.replace(/=+$/, '').length * 3) / 4);
    if (rawBytes <= 0 || totalBytes + rawBytes > cap) {
      omittedImages++;
      continue;
    }
    totalBytes += rawBytes;
    jsonImages[img] = b64;
  }

  return { manifest, imageFiles: Object.keys(jsonImages), jsonImages, omittedImages };
}

export interface ParsedOfflinePictures {
  from: string;
  manifest: PictureManifest;
  images?: Record<string, string>;
  readImageB64?: (name: string) => Promise<string | null>;
}

/** Apply offline pack pictures on phone ONLY at confirm/apply time (never during preview; desktop ignores). */
export async function applyOfflinePictures(
  platform: SyncPlatform,
  packs: readonly ParsedOfflinePictures[],
): Promise<boolean> {
  if (isDesktopPlatform(platform) || packs.length === 0) return false;
  let changed = false;
  const haveKeys = await listPictureImageKeys();
  // Same as the WebDAV round: judge supersession before and after applying (docs/picture.md §3).
  await stickSupersededPeers(Date.now()).catch(() => false);

  try {
    for (const pack of packs) {
      if (!VALID_PICTURE_DEV_ID.test(pack.from)) continue;
      const prevMeta: PicturePeerMeta | null = await getPicturePeerMeta(pack.from);
      if (pack.manifest.at <= (prevMeta?.appliedAt ?? 0)) continue;

      // Pin wanted images while decoding & serialize final completeness check + scene commit with local deletes.
      const wantedImages = [...new Set(pack.manifest.scenes.map(s => s.image).filter(isValidPictureImageName))];
      const decodedCache = new Map<string, Blob>();
      const decodeImage = async (name: string): Promise<Blob | null> => {
        const cached = decodedCache.get(name);
        if (cached) return cached;
        const b64 = pack.readImageB64
          ? await pack.readImageB64(name)
          : (pack.images?.[name] ?? null);
        if (typeof b64 !== 'string') return null;
        const bytes = base64ToBytes(b64);
        if (!bytes || !verifyPictureBytes(name, bytes)) {
          throw new Error(`picture:hash_mismatch:${name}`);
        }
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const blob = new Blob([copy], { type: 'image/jpeg' });
        decodedCache.set(name, blob);
        return blob;
      };
      const ensurePackImages = async (keys: Set<string>): Promise<void> => {
        for (const name of wantedImages) {
          if (keys.has(name)) continue;
          const blob = await decodeImage(name);
          if (!blob) continue;
          await savePictureImage(name, blob);
          keys.add(name);
        }
      };
      const releasePins = retainPictureImages(wantedImages);
      try {
        await ensurePackImages(haveKeys);
        await withPictureWriteLock(async () => {
          const freshKeys = await listPictureImageKeys();
          await ensurePackImages(freshKeys);
          const commitImages = new Map<string, Blob>();
          for (const name of wantedImages) {
            const blob = decodedCache.get(name) ?? (await getPictureImageBlob(name)) ?? (await decodeImage(name));
            if (blob) commitImages.set(name, blob);
          }
          await replacePeerScenes(pack.from, pack.manifest.at, pack.manifest.scenes, {
            etag: prevMeta?.etag,
            readFailed: false,
            hidden: false,
            peerSeenAt: pack.manifest.at,
            source: prevMeta?.source ?? 'offline',
            ...(prevMeta?.webdavTarget ? { webdavTarget: prevMeta.webdavTarget } : {}),
          }, commitImages);
          for (const k of freshKeys) haveKeys.add(k);
        });
      } finally {
        releasePins();
      }
      changed = true;
    }
  } finally {
    if (await stickSupersededPeers(Date.now()).catch(() => false)) changed = true;
    if (changed) {
      await gcUnusedPictureImages().catch(() => {});
      notifyPictureCopiesChanged();
    }
  }
  return changed;
}
