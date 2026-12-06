// 开口练「我的生词」数据与出题逻辑：只读复习库单词卡（新→旧、已掌握分组）、按原句去重合并角标，不按难度/长度过滤但去黑名单。
import type { TransTo } from '../../pro/transPrep';
import type { Subtitle, VideoRecord } from '../../types';
import { aiRouter } from '../aiConfig';
import { cardLangs } from '../deckLang';
import { getLang } from '../i18n';
import { getAllCards } from '../review';
import type { ReviewCard } from '../reviewSchedule';
import { parseSRT } from '../srtParser';
import { getAllVideoRecords } from '../videoStorage';
import { isPictureId } from '../picture/ids';
import type { DrillItem, DrillReason, DrillRoundPlan, DrillWordEntry } from './contract';
import {
  findLineIndexByStart,
  loadEpisodeBundle,
  makeMaterialDrillItem,
  normalizeTextForDedup,
  resolveDrillLang,
  type EpisodeBundle,
  type PickerDeps,
} from './filter';
import { lineDrillKey } from './schedule';
import { makePictureDrillItem, resolvePictureWordDrill, type ResolvedPictureWordDrill } from './pictureWords';
import { readSpeakExcluded } from './store';

const DEFAULT_WORDS_ROUND_SIZE = 10;
const RE_HANGUL = /[\uac00-\ud7af]/g;
const RE_KANA = /[\u3040-\u30ff]/g;
const RE_HAN = /[\u3400-\u9fff]/g;
const RE_LATIN_WORD = /^[\p{L}\p{N}'’-]+$/u;
const ORPHAN_STOPWORDS: Record<string, Set<string>> = {
  en: new Set(['the', 'and', 'is', 'you', 'to', 'of', 'it', 'that', 'what', 'this', 'have', 'with', 'are', 'was', 'i', 'my', "it's", "don't"]),
  es: new Set(['el', 'la', 'que', 'y', 'los', 'las', 'es', 'por', 'se', 'una', 'con', 'para', 'lo', 'qué', 'está', 'pero', 'yo', 'muy']),
  fr: new Set(['le', 'la', 'les', 'et', 'est', 'que', 'je', 'vous', 'pas', 'une', 'des', 'du', 'il', 'ce', 'qui', "c'est", 'ne', 'mais']),
  de: new Set(['der', 'die', 'das', 'und', 'ist', 'ich', 'nicht', 'zu', 'ein', 'eine', 'sie', 'es', 'mit', 'den', 'dem', 'auf', 'wir', 'du']),
  no: new Set(['og', 'skal', 'ikke', 'jeg', 'det', 'på', 'som', 'har', 'til', 'hvor', 'av', 'hva', 'meg', 'deg', 'seg', 'noe', 'nå', 'mye']),
};

export interface HighlightSegment {
  text: string;
  bold: boolean;
}

/** 把原句拆成普通片段与加粗词片段（用于列表页淡灰原句中突出单词）。 */
export function highlightWordSegments(sentence: string, word: string): HighlightSegment[] {
  const cleanWord = word.trim();
  if (!sentence) return [];
  if (!cleanWord) return [{ text: sentence, bold: false }];

  const escaped = cleanWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const isLatin = RE_LATIN_WORD.test(cleanWord);
  // 拉丁词先尝试词边界匹配（避免 "in" 误高亮 "think"），找不到再退回子串匹配（覆盖词形变化）。
  const patterns = isLatin
    ? [new RegExp(`(?<![\\p{L}\\p{N}'’-])${escaped}(?![\\p{L}\\p{N}'’-])`, 'giu'), new RegExp(escaped, 'giu')]
    : [new RegExp(escaped, 'giu')];

  for (const re of patterns) {
    const matches = [...sentence.matchAll(re)];
    if (matches.length === 0) continue;
    const out: HighlightSegment[] = [];
    let cursor = 0;
    for (const m of matches) {
      const idx = m.index ?? -1;
      if (idx < cursor) continue;
      if (idx > cursor) out.push({ text: sentence.slice(cursor, idx), bold: false });
      out.push({ text: m[0], bold: true });
      cursor = idx + m[0].length;
    }
    if (cursor < sentence.length) out.push({ text: sentence.slice(cursor), bold: false });
    return out;
  }

  return [{ text: sentence, bold: false }];
}

/** 按词或原句不区分大小写过滤单词列表。 */
export function filterDrillWords(words: DrillWordEntry[], query: string): DrillWordEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return words;
  return words.filter(w =>
    w.word.toLowerCase().includes(q) || w.text.toLowerCase().includes(q),
  );
}

/** 计算一组可练单词卡按原句去重后的唯一句子数。 */
export function countUniqueWordSentences(words: DrillWordEntry[]): number {
  const keys = new Set<string>();
  for (const w of words) {
    if (w.videoMissing || w.lineMissing || w.pictureNoSentence) continue;
    keys.add(w.sentenceKey);
  }
  return keys.size;
}

function sourceTitleOf(record: VideoRecord | undefined, fallbackName: string): string {
  if (!record) return fallbackName || '';
  return record.podcast?.show
    ? `${record.podcast.show} · ${record.displayName}`
    : record.displayName;
}

function fallbackOrphanLang(text: string): string {
  const letters = text.replace(/[\s\d\p{P}\p{S}]+/gu, '');
  if (!letters) return 'other';
  const kana = (letters.match(RE_KANA) ?? []).length;
  if (kana >= 2 && kana / letters.length >= 0.15) return 'ja';
  const hangul = (letters.match(RE_HANGUL) ?? []).length;
  if (hangul >= 2 && hangul / letters.length >= 0.2) return 'ko';
  const han = (letters.match(RE_HAN) ?? []).length;
  if (han >= 2 && kana / letters.length < 0.05 && han / letters.length >= 0.3) return 'zh';

  // 原视频已删且只剩 1 句短句时，detectLang 要求 ≥3 个停用词可能判成 other；
  // 此处仅在无平局的唯一胜出语种（≥1 命中）时回退识别，避免灰掉的「原视频已删」卡凭空消失。
  const words = text.toLowerCase().replace(/[’`]/g, "'").match(/[\p{L}']+/gu) ?? [];
  if (words.length === 0) return 'other';
  let best = 'other';
  let bestScore = 0;
  let tied = false;
  for (const [lang, set] of Object.entries(ORPHAN_STOPWORDS)) {
    const score = words.filter(w => set.has(w)).length;
    if (score > bestScore) {
      best = lang;
      bestScore = score;
      tied = false;
    } else if (score > 0 && score === bestScore) {
      tied = true;
    }
  }
  return bestScore >= 1 && !tied ? best : 'other';
}

function resolveWordCardLangs(cards: ReviewCard[], records: VideoRecord[]): Map<string, string> {
  const byVideo = new Map<string, VideoRecord>(records.map(r => [r.id, r]));
  const baseLangs = cardLangs(cards, records);
  const out = new Map<string, string>();
  for (const c of cards) {
    const rec = c.videoId ? byVideo.get(c.videoId) : undefined;
    if (rec) {
      out.set(c.id, resolveDrillLang(rec));
      continue;
    }
    const base = baseLangs.get(c.id) ?? 'other';
    out.set(c.id, base === 'other' ? fallbackOrphanLang(c.text || c.word || '') : base);
  }
  return out;
}

function compareCardsNewestFirst(a: ReviewCard, b: ReviewCard): number {
  const diff = (b.createdAt || 0) - (a.createdAt || 0);
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
}

/**
 * 列出当前语言的单词卡：按未掌握（新→旧）在前、已掌握（新→旧）在后；
 * 找不到原视频记录的卡标 videoMissing = true，原句在改过的字幕里找不到标 lineMissing = true，绝不写入或修改复习库。
 */
export async function listDrillWordsData(
  lang: string,
  deps: PickerDeps = {},
): Promise<DrillWordEntry[]> {
  if (!lang) return [];
  const uiLang: 'zh' | 'en' = (deps.uiLang ?? getLang()) === 'en' ? 'en' : 'zh';
  const [records, cards] = await Promise.all([
    (deps.listVideos ?? getAllVideoRecords)(),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
  ]);

  const wordCards = cards.filter(c => c.deck === 'word' && Boolean(c.word && c.word.trim()));
  if (wordCards.length === 0) return [];

  const videoById = new Map<string, VideoRecord>(records.map(r => [r.id, r]));
  const langById = resolveWordCardLangs(wordCards, records);

  const matched = wordCards.filter(c => langById.get(c.id) === lang);
  const unmastered = matched.filter(c => !c.mastered).sort(compareCardsNewestFirst);
  const mastered = matched.filter(c => Boolean(c.mastered)).sort(compareCardsNewestFirst);

  const parsedLines = new Map<string, Subtitle[]>();
  const getLines = (rec: VideoRecord): Subtitle[] => {
    const cached = parsedLines.get(rec.id);
    if (cached) return cached;
    const lines = parseSRT(rec.subtitleText || '');
    parsedLines.set(rec.id, lines);
    return lines;
  };

  const toEntry = (c: ReviewCard): DrillWordEntry => {
    const isPic = isPictureId(c.videoId);
    const rec = c.videoId ? videoById.get(c.videoId) : undefined;
    if (isPic) {
      const pic = resolvePictureWordDrill(c, rec, uiLang);
      return {
        id: c.id,
        word: (c.word ?? '').trim(),
        text: pic.hasSentence ? pic.sentence : (c.text ?? '').trim(),
        videoId: c.videoId || '',
        start: pic.slot,
        sourceTitle: sourceTitleOf(rec, c.videoName || ''),
        createdAt: c.createdAt || 0,
        mastered: Boolean(c.mastered),
        videoMissing: false,
        lineMissing: false,
        pictureNoSentence: !pic.hasSentence,
        sentenceKey: pic.key,
      };
    }
    const videoMissing = !rec || !rec.subtitleText || !rec.subtitleText.trim();
    const lines = videoMissing ? [] : getLines(rec);
    const lineIdx = videoMissing ? -1 : findCardLineIndexInLines(lines, c);
    const lineMissing = !videoMissing && lineIdx < 0;
    const startSec = !videoMissing && lineIdx >= 0
      ? lines[lineIdx].startTime
      : (Number.isFinite(c.start) ? c.start : -1);
    return {
      id: c.id,
      word: (c.word ?? '').trim(),
      text: (c.text ?? '').trim(),
      videoId: c.videoId || '',
      start: startSec,
      sourceTitle: sourceTitleOf(rec, c.videoName || ''),
      createdAt: c.createdAt || 0,
      mastered: Boolean(c.mastered),
      videoMissing,
      lineMissing,
      sentenceKey: lineDrillKey(c.videoId || '', startSec),
    };
  };

  return [...unmastered.map(toEntry), ...mastered.map(toEntry)];
}

/** 按开始秒定位且必须与卡原句规范化原文一致；不一致则按原文在本集重定位（重复句取最接近原开始秒的）；
 *  再不行、但开始秒那行含这个词（学后输出存的卡 text 是 AI 改写，不是原句）就用那行；仍找不到返回 -1。 */
export function findCardLineIndexInLines(
  lines: readonly Subtitle[],
  card: Pick<ReviewCard, 'start' | 'text'> & { word?: string },
): number {
  const targetNorm = normalizeTextForDedup(card.text || '');
  if (!targetNorm) return -1;
  const hasStart = Number.isFinite(card.start) && card.start >= 0;
  if (hasStart) {
    const byStart = findLineIndexByStart(lines as Subtitle[], card.start);
    if (byStart >= 0 && normalizeTextForDedup(lines[byStart].text) === targetNorm) return byStart;
  }
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < lines.length; i++) {
    if (normalizeTextForDedup(lines[i].text) !== targetNorm) continue;
    if (!hasStart) return i;
    const dist = Math.abs(lines[i].startTime - card.start);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0 || !hasStart) return bestIdx;
  const wordNorm = normalizeTextForDedup(card.word || '');
  const byStart = findLineIndexByStart(lines as Subtitle[], card.start);
  if (wordNorm && byStart >= 0 && normalizeTextForDedup(lines[byStart].text).includes(wordNorm)) return byStart;
  return -1;
}

function summarizePlan(lang: string, items: DrillItem[], skippedNoZh: number): DrillRoundPlan {
  const breakdown: Partial<Record<DrillReason, number>> = {};
  let missingZh = 0;
  for (const it of items) {
    breakdown[it.reason] = (breakdown[it.reason] ?? 0) + 1;
    if (it.zh === null) missingZh++;
  }
  return { lang, items, breakdown, missingZh, skippedNoZh, emptyLibrary: false };
}

/**
 * 按勾选的单词卡（或没勾时取列表顶部最近 X 个）构造开口练轮次：
 * - 按 videoId + start 找回行号，走 makeMaterialDrillItem；
 * - 同句去重，多个词落在同一句时合并角标为「a / b」（题面渲染为「生词 · a / b」）；
 * - 不按难度过滤、不按长度过滤、不受每集 ≤3 句限制，但仍去黑名单；
 * - 原视频缺失的卡跳过；无 AI 时跳过缺中文的句子，有 AI 时留给 fillMissingZh 补译。
 */
export async function buildWordsRoundData(
  lang: string,
  opts: { cardIds?: string[]; size?: number } = {},
  deps: PickerDeps = {},
): Promise<DrillRoundPlan> {
  const uiLang = deps.uiLang ?? getLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const hasAi = (deps.hasAi ?? (() => !!aiRouter('translate')))();
  const size = Math.max(1, opts.size ?? DEFAULT_WORDS_ROUND_SIZE);

  if (!lang) return summarizePlan('', [], 0);

  const [records, cards, excluded] = await Promise.all([
    (deps.listVideos ?? getAllVideoRecords)(),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readExcluded ?? readSpeakExcluded)(),
  ]);

  const wordCards = cards.filter(c => c.deck === 'word' && Boolean(c.word && c.word.trim()));
  if (wordCards.length === 0) return summarizePlan(lang, [], 0);

  const videoById = new Map<string, VideoRecord>(records.map(r => [r.id, r]));
  const langById = resolveWordCardLangs(wordCards, records);
  const langCards = wordCards.filter(c => langById.get(c.id) === lang);

  const unmastered = langCards.filter(c => !c.mastered).sort(compareCardsNewestFirst);
  const mastered = langCards.filter(c => Boolean(c.mastered)).sort(compareCardsNewestFirst);
  const ordered = [...unmastered, ...mastered];

  const explicitIds = opts.cardIds && opts.cardIds.length > 0 ? new Set(opts.cardIds) : null;

  const cardsByVideo = new Map<string, ReviewCard[]>();
  for (const c of cards) {
    if (!c.videoId) continue;
    const arr = cardsByVideo.get(c.videoId) ?? [];
    arr.push(c);
    cardsByVideo.set(c.videoId, arr);
  }

  const bundleCache = new Map<string, EpisodeBundle | null>();
  const getBundle = async (videoId: string): Promise<EpisodeBundle | null> => {
    if (bundleCache.has(videoId)) return bundleCache.get(videoId) ?? null;
    const rec = videoById.get(videoId);
    if (!rec || !rec.subtitleText || !rec.subtitleText.trim()) {
      bundleCache.set(videoId, null);
      return null;
    }
    const bundle = await loadEpisodeBundle(rec, cardsByVideo.get(videoId) ?? [], transTo, deps);
    bundleCache.set(videoId, bundle);
    return bundle;
  };

  type MergedEntry =
    | { kind: 'material'; ep: EpisodeBundle; lineIndex: number; key: string; words: string[]; wordNorms: Set<string> }
    | { kind: 'picture'; card: ReviewCard; pic: ResolvedPictureWordDrill; key: string; words: string[]; wordNorms: Set<string> };

  const mergedOrder: MergedEntry[] = [];
  const mergedByKey = new Map<string, MergedEntry>();
  const skippedNoZhKeys = new Set<string>();

  const pushWordOrCreate = (key: string, word: string, create: () => MergedEntry, full: boolean) => {
    const wordNorm = word.toLowerCase();
    const existing = mergedByKey.get(key);
    if (existing) {
      if (word && !existing.wordNorms.has(wordNorm)) {
        existing.wordNorms.add(wordNorm);
        existing.words.push(word);
      }
      return;
    }
    if (full) return;
    const entry = create();
    mergedByKey.set(key, entry);
    mergedOrder.push(entry);
  };

  const collectFrom = async (list: ReviewCard[]): Promise<boolean> => {
    let hasMatchedLine = false;
    for (const card of list) {
      // Full: add no new sentences, but keep merging words into ones already picked.
      const full = mergedOrder.length >= size;
      if (!card.videoId) continue;
      const word = (card.word ?? '').trim();

      if (isPictureId(card.videoId)) {
        const rec = videoById.get(card.videoId);
        const pic = resolvePictureWordDrill(card, rec, transTo);
        if (!pic.hasSentence || excluded[pic.key]) continue;
        // 旧提示是另一种界面语言：有 AI 开练时按例句补；没 AI 就没有能用的提示，这句不出。
        if (pic.hintStale && !hasAi) {
          skippedNoZhKeys.add(pic.key);
          continue;
        }
        hasMatchedLine = true;
        pushWordOrCreate(
          pic.key,
          word,
          () => ({
            kind: 'picture',
            card,
            pic,
            key: pic.key,
            words: word ? [word] : [],
            wordNorms: new Set(word ? [word.toLowerCase()] : []),
          }),
          full,
        );
        continue;
      }

      if (full && !bundleCache.has(card.videoId)) continue;
      const ep = await getBundle(card.videoId);
      if (!ep) continue;

      const lineIndex = findCardLineIndexInLines(ep.lines, card);
      if (lineIndex < 0) continue;
      hasMatchedLine = true;

      const line = ep.lines[lineIndex];
      const key = lineDrillKey(ep.record.id, line.startTime);
      if (excluded[key]) continue;

      const zhRaw = ep.trans?.[lineIndex];
      const hasZh = typeof zhRaw === 'string' && zhRaw.trim() !== '';
      if (!hasAi && !hasZh) {
        skippedNoZhKeys.add(key);
        continue;
      }

      pushWordOrCreate(
        key,
        word,
        () => ({
          kind: 'material',
          ep,
          lineIndex,
          key,
          words: word ? [word] : [],
          wordNorms: new Set(word ? [word.toLowerCase()] : []),
        }),
        full,
      );
    }
    return hasMatchedLine;
  };

  if (explicitIds) {
    await collectFrom(ordered.filter(c => explicitIds.has(c.id)));
  } else {
    const hasMatchedUnmastered = await collectFrom(unmastered);
    if (!hasMatchedUnmastered && mastered.length > 0) {
      await collectFrom(mastered);
    }
  }

  const items: DrillItem[] = mergedOrder.slice(0, size).map(m => {
    const focus = m.words.join(' / ') || undefined;
    if (m.kind === 'picture') {
      const rec = videoById.get(m.card.videoId);
      return makePictureDrillItem({
        key: m.key,
        lang: langById.get(m.card.id) || lang,
        text: m.pic.sentence,
        zh: m.pic.hintStale ? null : m.pic.zh,
        videoId: m.card.videoId,
        slot: m.pic.slot,
        sourceTitle: sourceTitleOf(rec, m.card.videoName || ''),
        focusWord: focus,
        pictureImage: m.pic.pictureImage,
        pictureBox: m.pic.pictureBox,
      });
    }
    return makeMaterialDrillItem(m.ep, m.lineIndex, 'word', focus);
  });

  return summarizePlan(lang, items, skippedNoZhKeys.size);
}
