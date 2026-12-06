// 看图学词打词判对（NFC/连字符等价空格/冠词核对/重音差一点/单复数/alts/日语读音与假名互认）与点击命中判定（零 Tauri 依赖，电脑和手机共用）。
import type { PictureItem } from '../../types';
import type { DictLang } from '../dictionary';
import { cleanArticle, stripDuplicateArticle } from './article';
import { validBox } from './boxes';

const ARTICLES: Record<DictLang, RegExp | null> = {
  en: /^(?:a|an|the)\s+/,
  fr: /^(?:le|la|les|un|une|des)\s+|^l'\s*/,
  de: /^(?:der|die|das|ein|eine)\s+/,
  es: /^(?:el|la|los|las|un|una|unos|unas)\s+/,
  no: /^(?:en|ei|et)\s+/,
  ja: null,
};

const ARTICLE_EXTRACT: Record<DictLang, RegExp | null> = {
  en: /^(a|an|the)\s+(.*)$/,
  fr: /^(?:(le|la|les|un|une|des)\s+|(l')\s*)(.*)$/,
  de: /^(der|die|das|ein|eine)\s+(.*)$/,
  es: /^(el|la|los|las|un|una|unos|unas)\s+(.*)$/,
  no: /^(en|ei|et)\s+(.*)$/,
  ja: null,
};

export type PictureJudgeVerdict = 'right' | 'near' | 'wrong';
export type PictureNearReason = 'accent' | 'article' | 'both';

export interface PictureJudgeResult {
  verdict: PictureJudgeVerdict;
  reason?: PictureNearReason;
  /** Per-letter flags aligned to `pictureLetters(targetWord)` (without leading article). */
  accentMarks?: boolean[];
  /** Expected article (`item.article`) when `reason === 'article' || reason === 'both'`. */
  expectedArticle?: string;
  /** True when the near-miss matched an `alt` rather than the primary word. */
  isAlt?: boolean;
  /** Target word display string (without leading article for primary item). */
  targetWord: string;
}

const hasKana = (s: string): boolean => /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s);
const kataToHira = (s: string): string =>
  s.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
const stripMarks = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '');

/** Split text into visual letters (a base codepoint plus any combining diacritics). */
export const pictureLetters = (s: string): string[] => s.match(/\P{M}\p{M}*/gu) ?? [];

function normalizeNonJaBase(s: string): string {
  return String(s ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[-–—]/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N}\s']/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanBareEdge(s: string): string {
  return s.replace(/^['\s]+|['\s]+$/g, '').replace(/\s+/g, ' ').trim();
}

export function normalizeAnswer(s: string, lang: DictLang): string {
  if (lang === 'ja') {
    return kataToHira(String(s ?? '').normalize('NFKC').toLowerCase()).replace(/[^\p{L}\p{N}ー]/gu, '');
  }
  let out = normalizeNonJaBase(s);
  const articleRe = ARTICLES[lang];
  if (articleRe) {
    out = out.replace(articleRe, '');
  }
  return cleanBareEdge(out);
}

function extractTyped(s: string, lang: DictLang): { article: string | null; bare: string } {
  if (lang === 'ja') return { article: null, bare: normalizeAnswer(s, 'ja') };
  const base = normalizeNonJaBase(s);
  const re = ARTICLE_EXTRACT[lang];
  if (!re) return { article: null, bare: cleanBareEdge(base) };
  const m = re.exec(base);
  if (!m) return { article: null, bare: cleanBareEdge(base) };
  const article = (m[1] || m[2] || '').trim() || null;
  const rest = m[m.length - 1] ?? '';
  return { article, bare: cleanBareEdge(rest) };
}

type NumberDiff = 'same' | 'plural_typed' | 'plural_cand';

interface BareMatch {
  numberDiff: NumberDiff;
  accentMarks?: boolean[];
}

function stripLeadingArticleForDisplay(display: string, lang: DictLang): string {
  const trimmed = display.trim();
  const re = ARTICLE_EXTRACT[lang];
  if (!re) return trimmed;
  const base = trimmed.normalize('NFC').replace(/[’‘]/g, "'");
  const m = new RegExp(re.source, 'i').exec(base);
  return m ? (m[m.length - 1] ?? '').trim() : trimmed;
}

function mapMarksToDisplay(display: string, candBare: string, bareMarks: boolean[], lang: DictLang): boolean[] {
  const dispLetters = pictureLetters(display);
  const withoutArt = stripLeadingArticleForDisplay(display, lang);
  const artSkip = withoutArt.length < display.trim().length
    ? Math.max(0, dispLetters.length - pictureLetters(withoutArt).length)
    : 0;
  const candLetters = pictureLetters(candBare);
  // Extract per-letter (non-space, non-apostrophe) flags from bareMarks aligned to candBare.
  const bareWordMarks: boolean[] = [];
  for (let i = 0; i < candLetters.length; i++) {
    if (/[\p{L}\p{N}]/u.test(stripMarks(candLetters[i]))) bareWordMarks.push(!!bareMarks[i]);
  }
  const out = new Array<boolean>(dispLetters.length).fill(false);
  let wi = 0;
  for (let k = artSkip; k < dispLetters.length; k++) {
    const ch = dispLetters[k].normalize('NFC');
    if (/[\p{L}\p{N}]/u.test(stripMarks(ch))) {
      if (wi < bareWordMarks.length) out[k] = bareWordMarks[wi];
      wi++;
    }
  }
  return out;
}

function matchBareWord(
  typedBare: string,
  candBare: string,
  candDisplay: string,
  lang: DictLang,
): BareMatch | null {
  if (!typedBare || !candBare) return null;
  if (typedBare === candBare) return { numberDiff: 'same' };
  if (typedBare === `${candBare}s` || typedBare === `${candBare}es`) return { numberDiff: 'plural_typed' };
  if (candBare === `${typedBare}s` || candBare === `${typedBare}es`) return { numberDiff: 'plural_cand' };

  // Accent-only check (preserving singular/plural inflection direction).
  const tl = pictureLetters(typedBare);
  const cl = pictureLetters(candBare);
  const sameStripped = (a: string[], b: string[], len: number): boolean => {
    for (let i = 0; i < len; i++) {
      if (stripMarks(a[i]) !== stripMarks(b[i])) return false;
    }
    return true;
  };

  let compareLen = 0;
  let numberDiff: NumberDiff = 'same';
  if (tl.length === cl.length && sameStripped(tl, cl, cl.length)) {
    compareLen = cl.length;
  } else {
    const tTail = tl.slice(cl.length).join('');
    if (tl.length > cl.length && (tTail === 's' || tTail === 'es') && sameStripped(tl, cl, cl.length)) {
      compareLen = cl.length;
      numberDiff = 'plural_typed';
    } else {
      const cTail = cl.slice(tl.length).join('');
      if (cl.length > tl.length && (cTail === 's' || cTail === 'es') && sameStripped(tl, cl, tl.length)) {
        compareLen = tl.length;
        numberDiff = 'plural_cand';
      }
    }
  }
  if (!compareLen) return null;

  const bareMarks = new Array<boolean>(cl.length).fill(false);
  let diffCount = 0;
  for (let i = 0; i < compareLen; i++) {
    if (tl[i] !== cl[i]) {
      bareMarks[i] = true;
      diffCount++;
    }
  }
  if (diffCount === 0) return null;
  return { numberDiff, accentMarks: mapMarksToDisplay(candDisplay, candBare, bareMarks, lang) };
}

function canFrElide(bare: string): boolean {
  return /^[aeiouàâæéèêëîïôœùûüh]/i.test(bare);
}

function startsWithH(bare: string): boolean {
  return /^h/i.test(bare);
}

function isArticleAcceptable(
  typedArticle: string,
  expectedArticle: string,
  lang: DictLang,
  pos: string | undefined,
  numberDiff: NumberDiff,
  candBare: string,
): boolean {
  const p = (pos ?? '').toLowerCase();
  const isPluralPos = /\bpl\b|\bpl\./.test(p) || p.includes('pl.');
  const expMasc = /\bn\.?m\b|m\.pl/.test(p);
  const expFem = /\bn\.?f\b|f\.pl/.test(p);
  const expNeut = /\bn\.?n\b/.test(p);

  if (lang === 'de') {
    const expIsPlural = isPluralPos && (expectedArticle === 'die' || expectedArticle === 'eine');
    if (numberDiff === 'plural_typed') {
      return !expIsPlural && typedArticle === 'die';
    }
    if (numberDiff === 'plural_cand') {
      if (expectedArticle !== 'die') return false;
      if (expMasc && !expFem && !expNeut) return typedArticle === 'der' || typedArticle === 'ein';
      if (expFem && !expMasc && !expNeut) return typedArticle === 'die' || typedArticle === 'eine';
      if (expNeut && !expMasc && !expFem) return typedArticle === 'das' || typedArticle === 'ein';
      return typedArticle === 'die';
    }
    if (expIsPlural) return typedArticle === 'die';
    if (expectedArticle === 'der') return typedArticle === 'der' || typedArticle === 'ein';
    if (expectedArticle === 'das') return typedArticle === 'das' || typedArticle === 'ein';
    if (expectedArticle === 'die') return typedArticle === 'die' || typedArticle === 'eine';
    if (expectedArticle === 'ein') {
      if (expMasc && !expNeut) return typedArticle === 'der' || typedArticle === 'ein';
      if (expNeut && !expMasc) return typedArticle === 'das' || typedArticle === 'ein';
      return typedArticle === 'der' || typedArticle === 'das' || typedArticle === 'ein';
    }
    if (expectedArticle === 'eine') return typedArticle === 'die' || typedArticle === 'eine';
    return false;
  }

  if (lang === 'fr') {
    const expIsPlural = expectedArticle === 'les' || expectedArticle === 'des' || isPluralPos;
    const isMasc = expMasc || expectedArticle === 'le' || expectedArticle === 'un';
    const isFem = expFem || expectedArticle === 'la' || expectedArticle === 'une';
    const elides = canFrElide(candBare);
    const hStart = startsWithH(candBare);
    const allowLe = !elides || hStart;
    if (numberDiff === 'plural_typed') {
      return !expIsPlural && (typedArticle === 'les' || typedArticle === 'des');
    }
    if (numberDiff === 'plural_cand') {
      if (!expIsPlural) return false;
      const mascOk = typedArticle === 'un' || (elides && typedArticle === "l'") || (allowLe && typedArticle === 'le');
      const femOk = typedArticle === 'une' || (elides && typedArticle === "l'") || (allowLe && typedArticle === 'la');
      if (isMasc && !isFem) return mascOk;
      if (isFem && !isMasc) return femOk;
      return mascOk || femOk;
    }
    if (expIsPlural) return typedArticle === 'les' || typedArticle === 'des';
    if (expectedArticle === 'le') return typedArticle === 'le' || typedArticle === 'un' || (elides && !hStart && typedArticle === "l'");
    if (expectedArticle === 'un') return typedArticle === 'un' || (elides && typedArticle === "l'") || (allowLe && typedArticle === 'le');
    if (expectedArticle === 'la') return typedArticle === 'la' || typedArticle === 'une' || (elides && !hStart && typedArticle === "l'");
    if (expectedArticle === 'une') return typedArticle === 'une' || (elides && typedArticle === "l'") || (allowLe && typedArticle === 'la');
    if (expectedArticle === "l'") {
      if (isMasc && !isFem) return typedArticle === "l'" || typedArticle === 'un';
      if (isFem && !isMasc) return typedArticle === "l'" || typedArticle === 'une';
      return typedArticle === "l'" || typedArticle === 'un' || typedArticle === 'une';
    }
    return false;
  }

  if (lang === 'es') {
    const expIsPlural = expectedArticle === 'los' || expectedArticle === 'las' || expectedArticle === 'unos' || expectedArticle === 'unas' || isPluralPos;
    const isMasc = expMasc || expectedArticle === 'el' || expectedArticle === 'los' || expectedArticle === 'un' || expectedArticle === 'unos';
    const isFem = expFem || expectedArticle === 'la' || expectedArticle === 'las' || expectedArticle === 'una' || expectedArticle === 'unas';
    if (numberDiff === 'plural_typed') {
      if (expIsPlural) return false;
      if (isMasc && !isFem) return typedArticle === 'los' || typedArticle === 'unos';
      if (isFem && !isMasc) return typedArticle === 'las' || typedArticle === 'unas';
      return false;
    }
    if (numberDiff === 'plural_cand') {
      if (!expIsPlural) return false;
      if (isMasc && !isFem) return typedArticle === 'el' || typedArticle === 'un';
      if (isFem && !isMasc) return typedArticle === 'la' || typedArticle === 'una';
      return false;
    }
    if (expectedArticle === 'los' || expectedArticle === 'unos') return typedArticle === 'los' || typedArticle === 'unos';
    if (expectedArticle === 'las' || expectedArticle === 'unas') return typedArticle === 'las' || typedArticle === 'unas';
    if (expectedArticle === 'el' || expectedArticle === 'un') return typedArticle === 'el' || typedArticle === 'un';
    if (expectedArticle === 'la' || expectedArticle === 'una') return typedArticle === 'la' || typedArticle === 'una';
    return false;
  }

  // Norwegian Bokmål: exact article match on singular (en / ei / et); every feminine noun may also take `en`.
  if (numberDiff === 'plural_typed') return false;
  return typedArticle === expectedArticle || (expectedArticle === 'ei' && typedArticle === 'en');
}

function isInflectedPlural(sing: string, plur: string, lang: DictLang): boolean {
  if (sing.length < 3 || plur.length <= sing.length) return false;
  if (plur === `${sing}s` || plur === `${sing}es`) return true;
  if (lang === 'fr') {
    if (plur === `${sing}x`) return true;
    if (sing.endsWith('al') && plur === `${sing.slice(0, -1)}ux`) return true;
    if (sing.endsWith('ail') && plur === `${sing.slice(0, -3)}aux`) return true;
  } else if (lang === 'de') {
    if (
      plur === `${sing}n`
      || plur === `${sing}en`
      || plur === `${sing}e`
      || plur === `${sing}er`
      || plur === `${sing}se`
    ) return true;
  } else if (lang === 'es') {
    if (sing.endsWith('z') && plur === `${sing.slice(0, -1)}ces`) return true;
  } else if (lang === 'no') {
    if (plur === `${sing}r` || plur === `${sing}er` || plur === `${sing}e`) return true;
  }
  return false;
}

/** Determine whether an alt bare word is a spelling or inflection variant of primaryBare. */
function inflectionRelation(altBare: string, primaryBare: string, lang: DictLang): NumberDiff | null {
  if (!altBare || !primaryBare) return null;
  const sa = stripMarks(altBare);
  const sb = stripMarks(primaryBare);
  if (sa === sb) return 'same';
  if (isInflectedPlural(sb, sa, lang)) return 'plural_typed';
  if (isInflectedPlural(sa, sb, lang)) return 'plural_cand';
  return null;
}

function combineNumberDiff(rel: NumberDiff, typedToAlt: NumberDiff): NumberDiff {
  if (rel === 'same') return typedToAlt;
  if (rel === 'plural_typed') return typedToAlt === 'plural_cand' ? 'same' : 'plural_typed';
  return typedToAlt === 'plural_typed' ? 'same' : 'plural_cand';
}

export function judgePictureAnswer(
  input: string,
  item: Pick<PictureItem, 'word' | 'article' | 'pos' | 'phonetic' | 'alts'>,
  lang: DictLang,
): PictureJudgeResult {
  const primaryDisplay = item.article ? stripDuplicateArticle(item.word, item.article) : item.word.trim();
  const targetWord = primaryDisplay || item.word.trim();

  if (lang === 'ja') {
    const typed = normalizeAnswer(input, 'ja');
    if (!typed) return { verdict: 'wrong', targetWord };
    const candidates = [item.word, ...(item.alts ?? [])];
    if (item.phonetic && hasKana(item.phonetic)) candidates.push(item.phonetic);
    const ok = candidates.some(c => {
      const n = normalizeAnswer(c, 'ja');
      return !!n && n === typed;
    });
    return { verdict: ok ? 'right' : 'wrong', targetWord };
  }

  const typed = extractTyped(input, lang);
  if (!typed.bare) return { verdict: 'wrong', targetWord };

  const expectedArticle = cleanArticle(item.article, lang);
  let bestNear: PictureJudgeResult | null = null;
  const pickNear = (next: PictureJudgeResult) => {
    if (!bestNear) { bestNear = next; return; }
    const rank = (r: PictureJudgeResult) => (r.reason === 'both' ? 1 : 2);
    if (rank(next) > rank(bestNear)) bestNear = next;
  };

  const scoreCandidate = (
    display: string,
    accentMarks: boolean[] | undefined,
    articleOk: boolean,
    isAlt: boolean,
  ): PictureJudgeResult => {
    if (!accentMarks && articleOk) return { verdict: 'right', targetWord: display };
    const altFlag = isAlt ? { isAlt: true as const } : {};
    if (accentMarks && !articleOk && expectedArticle) {
      return { verdict: 'near', reason: 'both', accentMarks, expectedArticle, ...altFlag, targetWord: display };
    }
    if (accentMarks) {
      return { verdict: 'near', reason: 'accent', accentMarks, ...altFlag, targetWord: display };
    }
    return { verdict: 'near', reason: 'article', expectedArticle, ...altFlag, targetWord: display };
  };

  // 1. Primary word (enforces expectedArticle when typedArticle is provided)
  const primaryBare = normalizeAnswer(primaryDisplay, lang);
  const primaryMatch = matchBareWord(typed.bare, primaryBare, targetWord, lang);
  if (primaryMatch) {
    const articleOk = !typed.article || !expectedArticle
      || isArticleAcceptable(typed.article, expectedArticle, lang, item.pos, primaryMatch.numberDiff, primaryBare);
    const res = scoreCandidate(targetWord, primaryMatch.accentMarks, articleOk, false);
    if (res.verdict === 'right') return res;
    pickNear(res);
  }

  // 2. Synonyms (`alts`): independent synonyms bypass primary article gender; spelling/inflection variants stay bound
  for (const rawAlt of item.alts ?? []) {
    const altDisplay = rawAlt.trim();
    if (!altDisplay) continue;
    const altBare = normalizeAnswer(altDisplay, lang);
    const m = matchBareWord(typed.bare, altBare, altDisplay, lang);
    if (!m) continue;
    const rel = inflectionRelation(altBare, primaryBare, lang);
    if (!rel) {
      const res = scoreCandidate(altDisplay, m.accentMarks, true, true);
      if (res.verdict === 'right') return res;
      pickNear(res);
      continue;
    }
    const combinedDiff = combineNumberDiff(rel, m.numberDiff);
    const articleOk = !typed.article || !expectedArticle
      || isArticleAcceptable(typed.article, expectedArticle, lang, item.pos, combinedDiff, altBare);
    const res = scoreCandidate(altDisplay, m.accentMarks, articleOk, rel !== 'same');
    if (res.verdict === 'right') return res;
    pickNear(res);
  }

  return bestNear ?? { verdict: 'wrong', targetWord };
}

export function isCorrect(
  input: string,
  item: Pick<PictureItem, 'word' | 'article' | 'pos' | 'phonetic' | 'alts'>,
  lang: DictLang,
): boolean {
  return judgePictureAnswer(input, item, lang).verdict === 'right';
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
