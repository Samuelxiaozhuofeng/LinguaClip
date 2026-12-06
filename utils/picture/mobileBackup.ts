// Mobile-only picture backup codec (local:self scenes only, never desktop read-only copies;
// enforces 5 MB per-image / 25 MB total limits and SHA-256 prefix verification).
import type { PictureItem } from '../../types';
import type { DictLang } from '../dictionary';
import { validBox } from './boxes';
import { isMobilePictureId } from './ids';
import {
  getPictureImageBlob, isValidPictureImageName, listAllLocalPictureSceneRows,
  type LocalPictureScene, type PictureManifestScene,
} from './localCopies';
import { base64ToBytes, verifyPictureBytes } from './syncCodec';

export const MOBILE_BACKUP_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MOBILE_BACKUP_MAX_TOTAL_BYTES = 25 * 1024 * 1024;

export interface MobilePictureBackupScene extends PictureManifestScene {
  at: number;
}

export interface MobilePictureBackup {
  scenes: MobilePictureBackupScene[];
  images: Record<string, string>;
}

const KNOWN_LANGS = new Set<DictLang>(['en', 'es', 'fr', 'de', 'ja', 'no']);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optStr = (v: unknown): boolean => v === undefined || typeof v === 'string';

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x2000) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x2000)));
  }
  return btoa(parts.join(''));
}

function isValidBackupItem(raw: unknown, seenSlots: Set<number>): raw is PictureItem {
  if (!isObj(raw)) return false;
  if (typeof raw.slot !== 'number' || !Number.isInteger(raw.slot) || raw.slot < 0 || seenSlots.has(raw.slot)) return false;
  if (typeof raw.word !== 'string' || !raw.word.trim() || typeof raw.meaning !== 'string') return false;
  if (!validBox(raw.box)) return false;
  if (!optStr(raw.phonetic) || !optStr(raw.pos) || !optStr(raw.sentence) || !optStr(raw.sentenceMeaning)) return false;
  if (raw.alts !== undefined && (!Array.isArray(raw.alts) || !raw.alts.every(a => typeof a === 'string'))) return false;
  if (raw.gone !== undefined && typeof raw.gone !== 'boolean') return false;
  seenSlots.add(raw.slot);
  return true;
}

export function checkMobilePictureBackup(v: unknown): string | null {
  if (!isObj(v) || !Array.isArray(v.scenes) || !isObj(v.images)) return 'shape';
  const seenIds = new Set<string>();
  const referenced = new Set<string>();
  for (let i = 0; i < v.scenes.length; i++) {
    const s = v.scenes[i];
    if (!isObj(s)) return `scenes[${i}]`;
    if (typeof s.id !== 'string' || !isMobilePictureId(s.id) || seenIds.has(s.id)) return `scenes[${i}].id`;
    if (typeof s.name !== 'string' || !s.name.trim()) return `scenes[${i}].name`;
    if (typeof s.lang !== 'string' || !KNOWN_LANGS.has(s.lang as DictLang)) return `scenes[${i}].lang`;
    if (s.level !== 'daily' && s.level !== 'advanced') return `scenes[${i}].level`;
    if (!isValidPictureImageName(s.image) || !Object.prototype.hasOwnProperty.call(v.images, s.image)) return `scenes[${i}].image`;
    if (typeof s.rev !== 'number' || !Number.isFinite(s.rev) || s.rev < 0) return `scenes[${i}].rev`;
    if (typeof s.at !== 'number' || !Number.isFinite(s.at) || s.at < 0) return `scenes[${i}].at`;
    if (!Array.isArray(s.items) || s.items.length === 0) return `scenes[${i}].items`;
    const seenSlots = new Set<number>();
    if (!s.items.every(it => isValidBackupItem(it, seenSlots))) return `scenes[${i}].items`;
    seenIds.add(s.id);
    referenced.add(s.image);
  }
  let totalBytes = 0;
  for (const [name, b64] of Object.entries(v.images)) {
    if (!isValidPictureImageName(name) || !referenced.has(name) || typeof b64 !== 'string') return `images[${name}]`;
    const bytes = base64ToBytes(b64);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MOBILE_BACKUP_MAX_IMAGE_BYTES) return `images[${name}].size`;
    if (!verifyPictureBytes(name, bytes)) return `images[${name}].sha256`;
    totalBytes += bytes.byteLength;
    if (totalBytes > MOBILE_BACKUP_MAX_TOTAL_BYTES) return 'totalBytes';
  }
  return null;
}

const localScenesSig = (rows: readonly LocalPictureScene[]): string =>
  rows.map(r => `${r.id}:${r.rev}:${r.at}:${r.image}`).join('|');

export async function exportMobilePictureBackup(): Promise<{
  backup: MobilePictureBackup;
  omittedScenes: number;
  changedDuringRead?: boolean;
}> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const localScenes = await listAllLocalPictureSceneRows();
    const beforeSig = localScenesSig(localScenes);
    const scenes: MobilePictureBackupScene[] = [];
    const images: Record<string, string> = {};
    const skippedImages = new Set<string>();
    let totalBytes = 0;
    let omittedScenes = 0;

    for (const sc of localScenes) {
      if (
        !isMobilePictureId(sc.id)
        || !isValidPictureImageName(sc.image)
        || !Array.isArray(sc.items)
        || sc.items.length === 0
      ) {
        omittedScenes++;
        continue;
      }
      const alreadyIncluded = Object.prototype.hasOwnProperty.call(images, sc.image);
      if (!alreadyIncluded) {
        if (skippedImages.has(sc.image)) { omittedScenes++; continue; }
        const blob = await getPictureImageBlob(sc.image);
        if (
          !blob
          || blob.size === 0
          || blob.size > MOBILE_BACKUP_MAX_IMAGE_BYTES
          || totalBytes + blob.size > MOBILE_BACKUP_MAX_TOTAL_BYTES
        ) {
          skippedImages.add(sc.image);
          omittedScenes++;
          continue;
        }
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (
          bytes.byteLength === 0
          || bytes.byteLength > MOBILE_BACKUP_MAX_IMAGE_BYTES
          || totalBytes + bytes.byteLength > MOBILE_BACKUP_MAX_TOTAL_BYTES
          || !verifyPictureBytes(sc.image, bytes)
        ) {
          skippedImages.add(sc.image);
          omittedScenes++;
          continue;
        }
        images[sc.image] = bytesToBase64(bytes);
        totalBytes += bytes.byteLength;
      }
      scenes.push({
        id: sc.id,
        name: sc.name,
        lang: sc.lang,
        level: sc.level,
        image: sc.image,
        rev: sc.rev,
        items: sc.items,
        at: sc.at,
      });
    }

    const afterSig = localScenesSig(await listAllLocalPictureSceneRows());
    if (afterSig === beforeSig) return { backup: { scenes, images }, omittedScenes };
    if (attempt === 1) return { backup: { scenes, images }, omittedScenes, changedDuringRead: true };
  }
  return { backup: { scenes: [], images: {} }, omittedScenes: 0 };
}

export function decodeMobilePictureBackup(b: MobilePictureBackup): {
  scenes: { scene: PictureManifestScene; at: number }[];
  images: Map<string, Blob>;
} {
  const problem = checkMobilePictureBackup(b);
  if (problem) throw new Error(`picture_backup:${problem}`);
  const images = new Map<string, Blob>();
  for (const [name, b64] of Object.entries(b.images)) {
    const bytes = base64ToBytes(b64);
    if (!bytes || !verifyPictureBytes(name, bytes)) throw new Error(`picture_backup:images[${name}]`);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    images.set(name, new Blob([copy], { type: 'image/jpeg' }));
  }
  const scenes = b.scenes.map(s => ({
    at: s.at,
    scene: { id: s.id, name: s.name, lang: s.lang, level: s.level, image: s.image, rev: s.rev, items: s.items },
  }));
  return { scenes, images };
}
