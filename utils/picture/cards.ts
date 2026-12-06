// 看图学词与复习卡片的槽位映射及建卡（按 (videoId, slot) 查重、写 kept_orphans、零 Tauri 依赖，电脑和手机共用）。
import type { PictureItem } from '../../types';
import type { DictLang } from '../dictionary';
import { addWord, getAllCards, getCard, keepOrphans, wordCardId, type LineRef } from '../review';
import type { ReviewCard } from '../reviewSchedule';
import { formatPictureWord } from './article';
import { isPictureId } from './ids';
export { findPictureItemForCard } from './crossModule';

/** Sentinel `start`/`end` for words saved from a picture card's example sentence (never a valid slot >= 0). */
export const PICTURE_EXAMPLE_SLOT = -1;

export interface PictureCardSource {
  id: string;
  name: string;
  lang: DictLang;
}

const inFlightBySlot = new Map<string, Promise<ReviewCard | null>>();

export function isPictureSlotCard(
  card: Pick<ReviewCard, 'deck' | 'videoId' | 'start'>,
  videoId?: string,
): boolean {
  return card.deck === 'word'
    && Number.isInteger(card.start)
    && card.start >= 0
    && (videoId ? card.videoId === videoId : isPictureId(card.videoId));
}

export function cardForSlot(
  cards: readonly ReviewCard[],
  videoId: string,
  slot: number,
): ReviewCard | undefined {
  if (!Number.isInteger(slot) || slot < 0) return undefined;
  return cards.find(c => c.deck === 'word' && c.videoId === videoId && c.start === slot);
}

export function countPictureReviewSlots(
  cards: readonly ReviewCard[],
  videoId: string,
): number {
  const slots = new Set<number>();
  for (const c of cards) {
    if (isPictureSlotCard(c, videoId)) slots.add(c.start);
  }
  return slots.size;
}

function formatPictureDefinition(item: Pick<PictureItem, 'meaning' | 'phonetic'>): string {
  return [item.meaning?.trim(), item.phonetic?.trim()].filter(Boolean).join(' ');
}

/**
 * Add a picture item to the word review deck (docs/picture.md red lines 2–4).
 * Deduplicates by `(videoId, slot)` so renaming a word never creates a second card,
 * records the card id in `linguaclip_kept_orphans`, and never throws to block practice.
 */
export async function addPictureCard(
  src: PictureCardSource,
  item: PictureItem,
  ai = '',
): Promise<ReviewCard | null> {
  const idWord = item.word.trim();
  if (!src.id || !idWord || !Number.isInteger(item.slot) || item.slot < 0) return null;
  const word = formatPictureWord(item, src.lang);

  const key = `${src.id}|${item.slot}`;
  const prev = inFlightBySlot.get(key);
  if (prev) return prev;

  const work = (async (): Promise<ReviewCard | null> => {
    try {
      const existing = cardForSlot(await getAllCards(), src.id, item.slot);
      if (existing) {
        keepOrphans([existing.id]);
        return existing;
      }

      const text = item.sentence?.trim() || word;
      const definition = formatPictureDefinition(item);
      const example = item.sentenceMeaning?.trim() || '';
      const ref: LineRef = {
        videoId: src.id,
        videoName: src.name,
        text,
        start: item.slot,
        end: item.slot,
      };
      await addWord(ref, word, definition, example, ai, idWord);
      const id = wordCardId(src.id, item.slot, idWord);
      const card = await getCard(id);
      if (card) keepOrphans([card.id]);
      return card;
    } catch (err) {
      console.error('addPictureCard failed:', err);
      return null;
    } finally {
      if (inFlightBySlot.get(key) === work) inFlightBySlot.delete(key);
    }
  })();

  inFlightBySlot.set(key, work);
  return work;
}
