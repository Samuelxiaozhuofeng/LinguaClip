// 删除图片素材：永不写素材墓碑（tombstones.videos），保留卡仅删本机记录，不保留则逐张删本机已知卡（写卡墓碑）。
import { deleteCards, getAllCards, keepOrphans } from '../review';
import { deleteVideoRecord } from '../videoStorage';
import { cancelGenPolling } from './genJobs';
import { cancelDetectJob } from './jobs';
import { cancelPrewarm } from './prewarmVoice';

/**
 * Remove a picture-word record locally (docs/picture.md §1 删除 & red line 7).
 * - Never calls `deleteVideoCards`, so NO `tombstones.videos` entry is ever written.
 * - `keepCards = true`: deletes only the local record and ensures its cards stay in `kept_orphans`.
 * - `keepCards = false`: deletes the local record and deletes each locally known card individually via `deleteCards`
 *   (writing card tombstones only, so cards added offline on a phone aren't wiped by a video tombstone).
 * - Original image file on disk is kept untouched in phase 1 (auto/pre backups may still reference it).
 */
export async function removePictureRecord(videoId: string, keepCards: boolean): Promise<{ deletedCards: number }> {
  cancelDetectJob(videoId);
  cancelGenPolling(videoId);
  cancelPrewarm(videoId);
  await deleteVideoRecord(videoId);
  const mine = (await getAllCards()).filter(c => c.videoId === videoId);
  if (keepCards) {
    if (mine.length) keepOrphans(mine.map(c => c.id));
    return { deletedCards: 0 };
  }
  if (mine.length) {
    await deleteCards(mine.map(c => c.id));
  }
  return { deletedCards: mine.length };
}
