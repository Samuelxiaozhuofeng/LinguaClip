// 生成素材写词卡时的真实来源去重判定（桌面与手机共用，零 Tauri 依赖）：比较前剥离图片词卡冠词并守住语种边界。
import type { DictLang } from './dictionary';
import { lemmatize } from './lemmatize';
import { barePictureWord } from './picture/article';
import { isPictureId, langFromPictureId } from './picture/ids';
import { pickSourceLang } from './exprWrite/source';
import type { ReviewCard } from './review';

function matchesTargetWord(
  candidate: string,
  normTarget: string,
  lang: DictLang | null | undefined,
  lemmaTarget: string,
): boolean {
  if (candidate.toLowerCase() === normTarget) return true;
  if (lang && lemmaTarget && lemmatize(candidate, lang) === lemmaTarget) return true;
  return false;
}

/** True when the deck already holds a real-source word card matching `word` (surface or lemma, stripping articles on img-* cards within language). */
export function hasRealSourceWordCard(
  cards: readonly Pick<ReviewCard, 'deck' | 'word' | 'videoId'>[],
  word: string,
  lang?: DictLang | null,
  generatedVideoIds?: ReadonlySet<string>,
): boolean {
  const trimmed = word.trim();
  if (!trimmed) return false;
  const normTarget = trimmed.toLowerCase();
  const lemmaTarget = lang ? lemmatize(trimmed, lang) : '';
  for (const c of cards) {
    if (c.deck !== 'word' || !c.word) continue;
    if (generatedVideoIds?.has(c.videoId)) continue;
    const sourceLang = isPictureId(c.videoId) ? langFromPictureId(c.videoId) : pickSourceLang(c.videoId);
    if (lang && sourceLang && sourceLang !== lang) continue;
    const raw = c.word.trim();
    if (!raw) continue;
    if (matchesTargetWord(raw, normTarget, lang, lemmaTarget)) return true;
    const bare = barePictureWord(raw, c.videoId, sourceLang ?? lang).trim();
    if (bare && bare !== raw && matchesTargetWord(bare, normTarget, lang, lemmaTarget)) return true;
  }
  return false;
}
