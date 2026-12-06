// 看图学词冠词清洗、拼合、剥离与识图提示词规范（仅 de/fr/es/no 使用，零 Tauri 依赖，电脑和手机共用）。
import type { PictureItem } from '../../types';
import type { DictLang } from '../dictionary';
import { isPictureId, langFromPictureId } from './ids';

export const ARTICLE_LANGS = new Set<DictLang>(['de', 'fr', 'es', 'no']);

const VALID_ARTICLES: Partial<Record<DictLang, ReadonlySet<string>>> = {
  de: new Set(['der', 'die', 'das', 'ein', 'eine']),
  fr: new Set(['le', 'la', "l'", 'les', 'un', 'une', 'des']),
  es: new Set(['el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas']),
  no: new Set(['en', 'ei', 'et']),
};

const STRIP_RE: Partial<Record<DictLang, RegExp>> = {
  de: /^(?:der|die|das|ein|eine)\s+(.+)$/i,
  fr: /^(?:(?:le|la|les|un|une|des)\s+|l['’]\s*)(.+)$/i,
  es: /^(?:el|la|los|las|un|una|unos|unas)\s+(.+)$/i,
  no: /^(?:en|ei|et)\s+(.+)$/i,
};

export function usesArticle(lang?: string | null): boolean {
  return !!lang && ARTICLE_LANGS.has(lang as DictLang);
}

/** Normalize and validate an article for `lang`; always returns `undefined` for `en` / `ja`. */
export function cleanArticle(raw: unknown, lang: DictLang): string | undefined {
  const allowed = VALID_ARTICLES[lang];
  if (!allowed || typeof raw !== 'string') return undefined;
  let s = raw.normalize('NFC').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  if (s.startsWith("l'")) s = "l'";
  return allowed.has(s) ? s : undefined;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Remove a duplicated leading article from `word` when AI repeats `article` inside `word`. */
export function stripDuplicateArticle(word: string, article?: string): string {
  const w = word.trim();
  if (!w || !article) return w;
  const art = article.normalize('NFC').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  if (!art) return w;
  if (art === "l'") {
    const m = /^l['’]\s*(.+)$/i.exec(w);
    return m ? m[1].trim() : w;
  }
  const m = new RegExp(`^${escapeRe(art)}\\s+(.+)$`, 'i').exec(w);
  return m ? m[1].trim() : w;
}

/** Format display word with leading article when `article` is present (e.g. `der Tisch`, `l'armoire`, `en stol`). */
export function formatPictureWord(
  item: Pick<PictureItem, 'word' | 'article'>,
  lang?: string | null,
): string {
  const w = item.word.trim();
  if (!w) return '';
  if (lang !== undefined && lang !== null && !usesArticle(lang)) return w;
  const rawArt = item.article?.trim();
  if (!rawArt) return w;
  const art = usesArticle(lang)
    ? cleanArticle(rawArt, lang as DictLang)
    : rawArt.normalize('NFC').replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  if (!art) return w;
  const normalizedArt = art.startsWith("l'") ? "l'" : art;
  const bare = stripDuplicateArticle(w, normalizedArt);
  return normalizedArt.endsWith("'") ? `${normalizedArt}${bare}` : `${normalizedArt} ${bare}`;
}

/** Strip a valid leading article for `lang`, preserving original case of the bare noun. */
export function stripPictureArticle(word: string, lang?: string | null): string {
  const w = word.trim();
  if (!w || !usesArticle(lang)) return w;
  const re = STRIP_RE[lang as DictLang];
  if (!re) return w;
  const m = re.exec(w);
  return m ? m[1].trim() : w;
}

/** Strip a leading article only for picture-word cards (`img-*`), returning bare word for lookup/voice/vocab. */
export function barePictureWord(
  word: string,
  videoId?: string,
  lang?: string | null,
): string {
  const w = word.trim();
  if (!w || !videoId || !isPictureId(videoId)) return word;
  return stripPictureArticle(w, usesArticle(lang) ? lang : langFromPictureId(videoId));
}

export interface ArticlePromptSpec {
  jsonExample: string;
  wordRuleSuffix: string;
  articleRule: string;
  posRule: string;
}

/** Prompt instructions for vision detection when the target language uses noun articles. */
export function articlePromptSpec(lang: DictLang): ArticlePromptSpec | null {
  if (!usesArticle(lang)) return null;
  if (lang === 'de') {
    return {
      jsonExample: '"article":"<der|die|das>",',
      wordRuleSuffix: ' (keep the article in "article", NOT in "word")',
      articleRule: '- article: German definite article ("der", "die", or "das", lowercase; "die" for plural nouns; omit if not a noun).',
      posRule: '- pos: short part-of-speech tag including gender/plural for nouns: "n.m.", "n.f.", "n.n.", or "n.pl.". ',
    };
  }
  if (lang === 'fr') {
    return {
      jsonExample: '"article":"<le|la|l\'|les>",',
      wordRuleSuffix: ' (keep the article in "article", NOT in "word")',
      articleRule: '- article: French definite article ("le", "la", "l\'", or "les", lowercase; omit if not a noun).',
      posRule: '- pos: short part-of-speech tag with gender/plural for nouns: "n.m.", "n.f.", "n.m.pl.", or "n.f.pl." (essential when article is "l\'" or "les").',
    };
  }
  if (lang === 'es') {
    return {
      jsonExample: '"article":"<el|la|los|las>",',
      wordRuleSuffix: ' (keep the article in "article", NOT in "word")',
      articleRule: '- article: Spanish definite article ("el", "la", "los", or "las", lowercase; omit if not a noun).',
      posRule: '- pos: short part-of-speech tag with gender/plural for nouns: "n.m.", "n.f.", "n.m.pl.", or "n.f.pl.".',
    };
  }
  return {
    jsonExample: '"article":"<en|ei|et>",',
    wordRuleSuffix: ' (keep the article in "article", NOT in "word")',
    articleRule: '- article: Norwegian Bokmål indefinite article ("en", "ei", or "et", lowercase) for singular nouns; omit "" for plural nouns or non-nouns.',
    posRule: '- pos: short part-of-speech tag such as "n." or "n.pl.".',
  };
}
