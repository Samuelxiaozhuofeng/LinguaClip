// 写一句选词的独立文本来源，短词无法可靠猜语种，也没有对应的媒体时码。
import type { DictLang } from '../dictionary';

export const pickSourceId = (lang: string) => `expr-write-${lang}`;
export function pickSourceLang(id: string): DictLang | undefined {
  return /^expr-write-(en|es|fr|de|ja|no)$/.exec(id)?.[1] as DictLang | undefined;
}
