// 开口练图片词卡适配：从图片记录或卡片兜底解析例句与中文句意、构造 Picture 类型 DrillItem 与去重键。
import type { PictureBox, VideoRecord } from '../../types';
import type { ReviewCard } from '../reviewSchedule';
import { validBox } from '../picture/boxes';
import { findPictureItemForCard } from '../picture/crossModule';
import { langFromPictureId } from '../picture/ids';
import type { DrillItem } from './contract';
import { normalizeTextForDedup } from './filter';
import { lineDrillKey } from './schedule';

export interface ResolvedPictureWordDrill {
  hasSentence: boolean;
  sentence: string;
  zh: string;
  /** zh 是另一种界面语言写的（如英文界面里的中文句意）：不上题面，开练时按例句补当前语言的提示。 */
  hintStale: boolean;
  slot: number;
  key: string;
  pictureImage?: string;
  pictureBox?: PictureBox;
}

const RE_HTML_TAG = /<[a-z/][^>]*>/i;

/** True only for single-sentence plain text translations (rejects dict HTML / foreign dict examples). */
export function isPlainPictureMeaning(
  raw?: string,
  cardLang?: string | null,
  uiLang: 'zh' | 'en' = 'zh',
): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (RE_HTML_TAG.test(trimmed)) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  if (/[.!?。！？]\s*\S/.test(trimmed)) return false;
  if (cardLang === 'ja' && /[\u3040-\u30ff]/.test(trimmed)) return false;
  if (/[\u4e00-\u9fff]/.test(trimmed)) return true;
  if (uiLang === 'zh') return false;
  if (cardLang === 'en') return false;
  return !/[àâäçéèêëîïôöùûüÿœæäöüßñ¿¡åø]/i.test(trimmed);
}

/** 提示句是否和界面语言对得上：中文界面要有汉字，英文界面不能有汉字。 */
export const hintFitsUi = (hint: string, uiLang: 'zh' | 'en'): boolean =>
  /[\u4e00-\u9fff]/.test(hint) === (uiLang === 'zh');

/** Resolve picture word card sentence & prompt meaning from live scene item or preserved card fields. */
export function resolvePictureWordDrill(
  card: ReviewCard,
  rec: VideoRecord | undefined,
  uiLang: 'zh' | 'en' = 'zh',
): ResolvedPictureWordDrill {
  const item = findPictureItemForCard(rec, card);
  const word = (card.word ?? '').trim();

  const hasSlot = Number.isInteger(card.start) && card.start >= 0;
  let sentence = '';
  let zh = '';
  if (item) {
    sentence = (item.sentence ?? '').trim();
    zh = (item.sentenceMeaning ?? '').trim();
  } else {
    const rawText = (card.text ?? '').trim();
    const fromDict = RE_HTML_TAG.test(card.definition ?? '');
    if (rawText && normalizeTextForDedup(rawText) !== normalizeTextForDedup(word)) {
      sentence = rawText;
      zh = hasSlot && !fromDict && isPlainPictureMeaning(card.example, langFromPictureId(card.videoId), uiLang)
        ? card.example!.trim()
        : '';
    }
  }

  const slot = item?.slot ?? (Number.isInteger(card.start) && card.start >= 0 ? card.start : -1);
  const key = slot >= 0
    ? lineDrillKey(card.videoId || '', slot)
    : `${card.videoId || ''}|card:${card.id}`;

  return {
    hasSentence: Boolean(sentence && zh),
    sentence,
    zh,
    hintStale: Boolean(zh) && !hintFitsUi(zh, uiLang),
    slot,
    key,
    pictureImage: rec?.mediaKind === 'image' ? rec.picture?.image : undefined,
    pictureBox: item && validBox(item.box) ? item.box : undefined,
  };
}

/** Build a lightweight Speak Drill item for a picture word card (TTS playback, optional scene visual). */
export function makePictureDrillItem(opts: {
  key: string;
  lang: string;
  text: string;
  zh: string | null;
  videoId: string;
  slot: number;
  sourceTitle: string;
  focusWord?: string;
  pictureImage?: string;
  pictureBox?: PictureBox;
}): DrillItem {
  return {
    key: opts.key,
    kind: 'picture',
    reason: 'word',
    ...(opts.focusWord ? { reasonLabel: opts.focusWord } : {}),
    lang: opts.lang,
    text: opts.text,
    zh: opts.zh,
    videoId: opts.videoId,
    ...(opts.slot >= 0 ? { start: opts.slot, end: opts.slot } : {}),
    sourceTitle: opts.sourceTitle,
    ...(opts.pictureImage ? { pictureImage: opts.pictureImage } : {}),
    ...(opts.pictureBox && validBox(opts.pictureBox) ? { pictureBox: opts.pictureBox } : {}),
  };
}
