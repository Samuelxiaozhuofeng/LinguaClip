// 看图学词打词判对（NFC/冠词/标点/单复数/alts/日语假名）与点击命中判定（零 Tauri 依赖，电脑和手机共用）。
import type { PictureItem } from '../../types';
import type { DictLang } from '../dictionary';
import { validBox } from './boxes';

const ARTICLES: Record<DictLang, RegExp | null> = {
  en: /^(?:a|an|the)\s+/,
  fr: /^(?:le|la|les|un|une|des)\s+|^l'\s*/,
  de: /^(?:der|die|das|ein|eine)\s+/,
  es: /^(?:el|la|los|las|un|una|unos|unas)\s+/,
  no: /^(?:en|ei|et)\s+/,
  ja: null,
};

export function normalizeAnswer(s: string, lang: DictLang): string {
  let out = String(s ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}\s'-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const articleRe = ARTICLES[lang];
  if (articleRe) {
    out = out.replace(articleRe, '');
  }
  return out.replace(/^['-]+|['-]+$/g, '').replace(/\s+/g, ' ').trim();
}

export function isCorrect(
  input: string,
  item: Pick<PictureItem, 'word' | 'alts'>,
  lang: DictLang,
): boolean {
  const a = normalizeAnswer(input, lang);
  if (!a) return false;
  const candidates = [item.word, ...(item.alts ?? [])];
  return candidates.some((w) => {
    const b = normalizeAnswer(w, lang);
    if (!b) return false;
    if (a === b) return true;
    if (lang === 'ja') return false;
    return a === `${b}s` || a === `${b}es` || b === `${a}s` || b === `${a}es`;
  });
}

export function hitTarget(
  target: Pick<PictureItem, 'box'>,
  x1000: number,
  y1000: number,
): boolean {
  if (!Number.isFinite(x1000) || !Number.isFinite(y1000)) return false;
  if (!validBox(target.box)) return false;
  const [ymin, xmin, ymax, xmax] = target.box;
  return x1000 >= xmin && x1000 <= xmax && y1000 >= ymin && y1000 <= ymax;
}

export function hitItem(
  items: readonly PictureItem[],
  x1000: number,
  y1000: number,
): PictureItem | null {
  let best: PictureItem | null = null;
  let bestArea = Infinity;
  for (const item of items) {
    if (!hitTarget(item, x1000, y1000)) continue;
    const [ymin, xmin, ymax, xmax] = item.box;
    const area = (ymax - ymin) * (xmax - xmin);
    if (area < bestArea) {
      bestArea = area;
      best = item;
    }
  }
  return best;
}
