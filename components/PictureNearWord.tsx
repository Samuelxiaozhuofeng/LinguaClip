// 看图学词「差一点」答案展示：用朱红虚线标出目标词，并高亮差别的重音字母或冠词（电脑与手机共用，无 Tauri 依赖）。
import React from 'react';
import type { PictureItem } from '../types';
import type { DictLang } from '../utils/dictionary';
import type { DictKey } from '../utils/i18n';
import { cleanArticle, usesArticle } from '../utils/picture/article';
import { pictureLetters, type PictureJudgeResult } from '../utils/picture/judge';

export interface PictureNearWordProps {
  item: Pick<PictureItem, 'word' | 'article'>;
  lang?: DictLang | string;
  near: PictureJudgeResult;
  className?: string;
}

/** Render near-miss answer with vermilion dashed underline and accent highlight on differing letters or article. */
export const PictureNearWord: React.FC<PictureNearWordProps> = ({ item, lang, near, className }) => {
  const letters = pictureLetters(near.targetWord);
  const marks = near.accentMarks;
  const articleDiff = near.reason === 'article' || near.reason === 'both';
  const rawArt = near.isAlt
    ? undefined
    : (near.expectedArticle
      ?? (lang && usesArticle(lang) ? cleanArticle(item.article, lang as DictLang) : item.article?.trim()));

  const wordSpan = (
    <span className="underline decoration-dashed decoration-accent decoration-2 underline-offset-[6px]">
      {letters.map((ch, idx) => (
        <span key={idx} className={marks?.[idx] ? 'text-accent' : undefined}>
          {ch}
        </span>
      ))}
    </span>
  );

  if (!rawArt) {
    return <span className={className}>{wordSpan}</span>;
  }

  return (
    <span className={className}>
      <span
        className={articleDiff
          ? 'text-accent underline decoration-dashed decoration-accent decoration-2 underline-offset-[6px]'
          : undefined}
      >
        {rawArt}
      </span>
      {!rawArt.endsWith("'") && ' '}
      {wordSpan}
    </span>
  );
};

/** Format concise hint describing why a typed answer scored as a near miss. */
export function nearHintText(
  near: PictureJudgeResult,
  t: (k: DictKey, vars?: Record<string, string | number>) => string,
): string {
  const art = near.expectedArticle ?? '';
  if (near.reason === 'both') return t('picture.nearBoth', { article: art });
  if (near.reason === 'article') return t('picture.nearArticle', { article: art });
  return t('picture.nearAccent');
}
