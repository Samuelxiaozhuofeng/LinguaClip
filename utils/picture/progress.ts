// 看图学词掌握进度纯计算（答对过的 slot 与已加复习卡 slot 取并集，判断单张图片是否学完，零 React 依赖）。
import type { VideoRecord } from '../../types';

export interface PictureProgress {
  total: number;
  done: number;
  inReview: number;
  pct: number;
  finished: boolean;
}

/**
 * Compute real mastery progress for a picture scene as the union of:
 * - `record.picture.doneSlots` (answered right in Look & Type or Listen & Tap)
 * - `cardSlots` (already added to the word review deck)
 * Only active (`!gone`) items contribute to `total` and `done`.
 */
export function calcPictureProgress(
  record: VideoRecord,
  cardSlots?: ReadonlySet<number>,
): PictureProgress {
  const pic = record.picture;
  if (!pic || (!pic.image && pic.gen)) {
    return { total: 0, done: 0, inReview: 0, pct: 0, finished: false };
  }
  const active = (pic.items ?? []).filter(it => !it.gone && it.word.trim().length > 0);
  const activeSet = new Set(active.map(it => it.slot));
  const doneSet = new Set<number>();

  if (Array.isArray(pic.doneSlots)) {
    for (const s of pic.doneSlots) {
      if (Number.isInteger(s) && s >= 0 && activeSet.has(s)) doneSet.add(s);
    }
  }
  if (cardSlots) {
    for (const s of cardSlots) {
      if (Number.isInteger(s) && s >= 0 && activeSet.has(s)) doneSet.add(s);
    }
  }

  const total = active.length;
  const done = doneSet.size;
  const inReview = cardSlots?.size ?? 0;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return {
    total,
    done,
    inReview,
    pct,
    finished: total > 0 && done >= total,
  };
}
