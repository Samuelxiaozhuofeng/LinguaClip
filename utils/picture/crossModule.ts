// 看图学词在查词弹窗、复习翻面朗读与卡片列表中的纯规则判定（零 Tauri/React 依赖，三端与自检共用）。
import type { PictureItem, VideoRecord } from '../../types';
import { cardHasAudio, type MediaRecordLike } from '../mediaKind';
import type { ReviewCard } from '../reviewSchedule';
import { isPictureId } from './ids';

/** Picture word lookups always use dict -> TTS, ignoring global "wordVoice = 'clip'". */
export function isWordTtsMode(videoId: string | undefined | null, wordVoice: 'clip' | 'tts'): boolean {
  return (!!videoId && isPictureId(videoId)) || wordVoice === 'tts';
}

/** Desktop review auto-pronounces picture word cards on flip when there is no video/clip source. */
export function shouldAutoPlayWordOnFlip(opts: {
  isPic: boolean;
  isWord: boolean;
  hasSource: boolean;
}): boolean {
  return opts.isPic && opts.isWord && !opts.hasSource;
}

/** Whether a review library row can be played/listened to (keeps `cardHasAudio` intact for clips/sync). */
export function isCardListPlayable(
  card: Pick<ReviewCard, 'deck' | 'videoId' | 'start' | 'end' | 'videoPath' | 'clip' | 'word'>,
  rec?: Partial<MediaRecordLike> | null,
): boolean {
  if (cardHasAudio(card, rec)) return true;
  return isPictureId(card.videoId) && card.deck === 'word' && !!(card.word && card.word.trim());
}

/** Prefer the live scene record's display name when present, else fall back to the card's stored videoName. */
export function pictureCardSceneName(
  card: Pick<ReviewCard, 'videoName'>,
  rec?: { displayName?: string } | null,
): string {
  return rec?.displayName?.trim() || card.videoName?.trim() || '';
}

/** Locate the matching `PictureItem` for a picture-derived review card (slot, then exact sentence, then word). */
export function findPictureItemForCard(
  rec: Pick<VideoRecord, 'mediaKind' | 'picture'> | undefined | null,
  card: Pick<ReviewCard, 'start' | 'word'> & { text?: string },
): PictureItem | undefined {
  if (!rec || rec.mediaKind !== 'image' || !rec.picture) return undefined;
  const items = rec.picture.items;
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const hasSlot = Number.isInteger(card.start) && card.start >= 0;
  if (hasSlot) {
    const bySlot = items.find(it => it.slot === card.start);
    if (bySlot) return bySlot;
  }
  const needle = (card.word ?? '').trim().toLowerCase();
  const textNeedle = (card.text ?? '').trim().toLowerCase();
  const hasDistinctSentence = Boolean(textNeedle && textNeedle !== needle);
  if (hasDistinctSentence) {
    const bySentence = items.find(it => (it.sentence ?? '').trim().toLowerCase() === textNeedle);
    if (bySentence) return bySentence;
  }
  if (needle && (hasSlot || !hasDistinctSentence)) {
    return items.find(it => it.word.trim().toLowerCase() === needle);
  }
  return undefined;
}
