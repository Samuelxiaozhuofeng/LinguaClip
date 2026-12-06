// 安卓 AnkiDroid 图片词卡带框截图合成与沙盒临时落盘（读本地副本 Blob → canvas 合成 → 写 files/images，发完即删并记录崩溃待清理清单）。
import { validBox } from '../utils/picture/boxes';
import { compositePictureToJpegBase64 } from '../utils/picture/ankiImage';
import { findPictureItemForCard } from '../utils/picture/crossModule';
import { findVisiblePictureScene, getPictureImageBlob } from '../utils/picture/localCopies';
import type { ReviewCard } from '../utils/reviewSchedule';
import { stageAndroidAnkiImageFile } from './platform/ankiDroidStage';

export const ANKI_TEMP_IMAGES_KEY = 'linguaclip_anki_temp_images'; // 本机待清理安卓 AnkiDroid 临时截图路径，不进备份与同步

function readPendingAnkiImages(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(ANKI_TEMP_IMAGES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
  } catch {
    return [];
  }
}

function writePendingAnkiImages(paths: string[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (paths.length === 0) localStorage.removeItem(ANKI_TEMP_IMAGES_KEY);
    else localStorage.setItem(ANKI_TEMP_IMAGES_KEY, JSON.stringify(paths));
  } catch { /* ignore storage failure */ }
}

/** Record a staged Android Anki temp image path so forced process kills still sweep it next export. */
export function recordPendingAnkiImage(path: string): void {
  if (!path) return;
  const list = readPendingAnkiImages();
  if (!list.includes(path)) writePendingAnkiImages([...list, path]);
}

/** Remove a staged Android Anki temp image path from the crash-recovery list once deleted. */
export function forgetPendingAnkiImage(path: string): void {
  if (!path) return;
  const list = readPendingAnkiImages();
  if (!list.includes(path)) return;
  writePendingAnkiImages(list.filter(p => p !== path));
}

/** Sweep any stale Android Anki temp images left by an interrupted export before starting a new batch. */
export async function sweepPendingAnkiImages(removeFile: (path: string) => Promise<void>): Promise<void> {
  const list = readPendingAnkiImages();
  for (const p of list) {
    try {
      await removeFile(p);
      forgetPendingAnkiImage(p);
    } catch { /* keep for next retry */ }
  }
}

/** Read local mobile picture copy, composite the item highlight box onto JPEG, and return raw base64. */
export async function buildMobilePictureAnkiBase64(
  card: Pick<ReviewCard, 'videoId' | 'start' | 'word'>,
): Promise<string | undefined> {
  if (!card.videoId) return undefined;
  const scene = await findVisiblePictureScene(card.videoId).catch(() => null);
  if (!scene?.image) return undefined;
  const item = findPictureItemForCard({ mediaKind: 'image', picture: scene }, card);
  if (!item || !validBox(item.box)) return undefined;

  const blob = await getPictureImageBlob(scene.image).catch(() => null);
  if (!blob || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
  const url = URL.createObjectURL(blob);
  try {
    const b64 = await compositePictureToJpegBase64(url, item.box);
    return b64 || undefined;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Stage a JPEG base64 image inside Android app filesDir so `AnkiDroidBridge.addMedia` can grant FileProvider access. */
export function stageAndroidAnkiImage(jpegB64: string): Promise<string> {
  return stageAndroidAnkiImageFile(jpegB64);
}
