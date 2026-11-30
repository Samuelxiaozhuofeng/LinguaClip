// 统一媒体形态（视频 / 音频 / 文章）与复习卡片有声判定（纯逻辑，零 Tauri 依赖，三端共用）。
import type { MediaKind, VideoRecord } from '../types';
import type { ReviewCard } from './review';

export type MediaRecordLike = Pick<VideoRecord, 'mediaKind' | 'podcast' | 'videoPath' | 'videoFileName'>;

const AUDIO_EXT_RE = /\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i;

export function mediaKindOf(r?: Partial<MediaRecordLike> | null): MediaKind {
  if (r?.mediaKind === 'video' || r?.mediaKind === 'audio' || r?.mediaKind === 'article') {
    return r.mediaKind;
  }
  if (r?.podcast || AUDIO_EXT_RE.test(r?.videoFileName || '')) {
    return 'audio';
  }
  return 'video';
}

export function isTextOnly(r?: Partial<MediaRecordLike> | null): boolean {
  return !!r && mediaKindOf(r) === 'article' && !r.videoPath;
}

export function cardHasAudio(
  card: Pick<ReviewCard, 'clip' | 'videoId' | 'start'> & { end?: number; videoPath?: string },
  record?: Partial<MediaRecordLike> | null,
): boolean {
  if (card.clip) return true;
  if (record) {
    if (isTextOnly(record)) return false;
  } else if (!card.videoPath) {
    return false;
  }
  if (card.end !== undefined && card.end <= card.start) return false;
  return card.start >= 0 && !!card.videoId;
}
