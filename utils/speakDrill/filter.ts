// 开口练素材与单句筛选：语种识别、口语长度与噪声过滤、对话权重打分、真学过/已看过进度及缓存读取。
import type { Subtitle, VideoRecord } from '../../types';
import {
  getTransJob,
  isMatchingTransJob,
  reconcileTransCache,
  waitPendingTransPatch,
  type TransTo,
} from '../../pro/transPrep';
import { hashSrt } from '../aiDrills';
import { videoLang } from '../deckLang';
import { readCacheText } from '../desktop';
import { readLevels } from '../levelPrep';
import { isTextOnly, mediaKindOf } from '../mediaKind';
import { readPhrases, type Phrase } from '../phrasePrep';
import { getLooked, getReadPos } from '../readLooked';
import type { ReviewCard } from '../reviewSchedule';
import { buildSections, sectionLengthOf, STARTER_FEED } from '../sections';
import { parseSRT } from '../srtParser';
import { getCustomPos, getWatchPos } from '../storage';
import type { DrillItem, DrillReason, DrillSourceKind } from './contract';
import {
  extractTopicLineLevels,
  mergeLineLevels,
  type Level,
  type SpeakDrillBand,
} from './level';
import {
  lineDrillKey,
  type SpeakExcludedMap,
  type SpeakSchedMap,
  type StoredAiDrillItem,
} from './schedule';

const RE_CJK_CHAR = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const RE_HANGUL = /[\uac00-\ud7af]/g;
const RE_KANA = /[\u3040-\u30ff]/g;
const RE_HAN = /[\u3400-\u9fff]/g;
const RE_MUSIC = /[♪♫🎵🎶]/;
const RE_BRACKET_ONLY = /^(?:\[[^\]]*\]|\([^)]*\)|（[^）]*）|【[^】]*】|\s)+$/;
const RE_SFX_TAG = /\[(?:music|applause|laughter|laughing|sighs?|chuckles?|cheering|groans?|coughs?|inaudible|sfx|sound|silence|音效|音乐|掌声|笑声|叹气)[^\]]*\]/i;

const RE_DIALOGUE_EN = /\b(?:i|i'm|i've|i'd|i'll|me|my|you|you're|you've|you'd|you'll|your|we|we're|let's)\b/i;
const RE_DIALOGUE_JA = /(?:私|僕|俺|あなた|君|ですか|ますか|かな|よね|だね|だよ|でしょ|じゃない|ください|お願い)/;
const RE_DIALOGUE_KO = /(?:나|저|너|당신|우리|세요|까요|해요|해줘|거든요|잖아요)/;
const RE_DIALOGUE_EU = /\b(?:yo|tú|usted|nosotros|je|j'|tu|vous|nous|ich|du|wir|mein|dein|mon|ton|votre)\b/i;
const RE_SPOKEN_MARKER = /(?:\b(?:n't|gonna|wanna|kinda|actually|honestly|basically|sorry|please|thank|excuse me)\b|'(?:m|re|ve|ll|d)\b|すみません|ありがとう|お願い|죄송|감사)/i;

export interface PickerDeps {
  now?: () => number;
  uiLang?: 'zh' | 'en';
  hasAi?: () => boolean;
  listVideos?: () => Promise<VideoRecord[]>;
  getVideo?: (id: string) => Promise<VideoRecord | null>;
  getCards?: () => Promise<ReviewCard[]>;
  readSched?: () => Promise<SpeakSchedMap>;
  readExcluded?: () => Promise<SpeakExcludedMap>;
  readAiItems?: () => Promise<StoredAiDrillItem[]>;
  readTrans?: (recordId: string, lines: Subtitle[], to: TransTo) => Promise<(string | null)[] | null>;
  readLevels?: (recordId: string, lines: Subtitle[]) => Promise<(string | null)[] | null>;
  readTopicsRaw?: (recordId: string) => Promise<string | null>;
  readPhrases?: (recordId: string, subtitleText: string) => Promise<Phrase[]>;
  getWatchPos?: (id: string) => number;
  getReadPos?: (id: string) => number;
  getCustomPos?: (id: string) => number;
  getLooked?: (id: string) => string[];
  getUserLevel?: () => Level | null;
  getSpeakDrillBand?: () => SpeakDrillBand;
}

export interface EpisodeBundle {
  record: VideoRecord;
  lang: string;
  sourceKind: DrillSourceKind;
  lines: Subtitle[];
  trans: (string | null)[] | null;
  levels: (string | null)[] | null;
  phrases: Phrase[];
  cards: ReviewCard[];
  looked: string[];
  studied: boolean;
  watchedMax: number;
}

/** 读单集已缓存译文（只读不调 AI，优先看进行中的内存任务，再读 <id>.trans.json）。 */
export async function readCachedTransLines(
  recordId: string,
  lines: Subtitle[],
  to: TransTo,
): Promise<(string | null)[] | null> {
  if (!lines.length) return null;
  const texts = lines.map(l => l.text);
  const srt = hashSrt(texts.join('\n'));
  const job = getTransJob(recordId);
  if (isMatchingTransJob(job, srt, to, texts.length)) return job.lines.slice();
  await waitPendingTransPatch(recordId).catch(() => {});
  const raw = await readCacheText(recordId, 'trans').catch(() => null);
  if (!raw) return null;
  return reconcileTransCache(raw, texts, to)?.lines ?? null;
}

/** 识别素材语言，补充 deckLang 未单列的 ko / zh 以便准确剔除界面同语种素材。 */
export function resolveDrillLang(record: VideoRecord): string {
  const base = videoLang(record);
  if (base !== 'other') return base;
  const sample = (record.subtitleText || '').slice(0, 4000);
  const letters = sample.replace(/[\s\d\p{P}\p{S}]+/gu, '');
  if (!letters) return 'other';
  const hangul = (letters.match(RE_HANGUL) ?? []).length;
  if (hangul >= 5 && hangul / letters.length >= 0.2) return 'ko';
  const han = (letters.match(RE_HAN) ?? []).length;
  const kana = (letters.match(RE_KANA) ?? []).length;
  if (han >= 5 && kana / letters.length < 0.05 && han / letters.length >= 0.3) return 'zh';
  return 'other';
}

export function sourceKindOf(record: VideoRecord): DrillSourceKind {
  if (record.podcast?.feed === STARTER_FEED) return 'starter';
  const mk = mediaKindOf(record);
  if (mk === 'article') return 'article';
  if (record.podcast || mk === 'audio') return 'podcast';
  return 'video';
}

export function isEligibleRecord(record: VideoRecord, uiLang: 'zh' | 'en'): boolean {
  if (record.generated) return false;
  if (isTextOnly(record)) return false;
  if (!record.subtitleText || !record.subtitleText.trim()) return false;
  return resolveDrillLang(record) !== uiLang;
}

export const normalizeTextForDedup = (text: string): string =>
  text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

export function countLineLength(text: string, lang: string): { isCjk: boolean; count: number } {
  const isCjk = lang === 'ja' || lang === 'zh' || lang === 'ko' || RE_CJK_CHAR.test(text);
  if (isCjk) {
    return { isCjk: true, count: text.replace(/[\s\p{P}\p{S}]+/gu, '').length };
  }
  const words = text.replace(/[^\p{L}\p{N}'’-]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return { isCjk: false, count: words.length };
}

/** 单句口语适宜度过滤：长度（拉丁 4–14 词 / CJK 8–32 字，skipLength 时跳过）、音效/♪、levels==='x'、黑名单、播客头尾 5%。 */
export function isEligibleLine(opts: {
  text: string;
  lang: string;
  lineIndex: number;
  totalLines: number;
  sourceKind: DrillSourceKind;
  level?: string | null;
  excluded?: boolean;
  skipLength?: boolean;
}): boolean {
  if (opts.excluded || opts.level === 'x') return false;
  const raw = opts.text.trim();
  if (!raw) return false;
  if (RE_MUSIC.test(raw) || RE_BRACKET_ONLY.test(raw) || RE_SFX_TAG.test(raw)) return false;

  if (opts.sourceKind === 'podcast' && opts.totalLines >= 40) {
    const edge = Math.floor(opts.totalLines * 0.05);
    if (edge > 0 && (opts.lineIndex < edge || opts.lineIndex >= opts.totalLines - edge)) return false;
  }

  if (opts.skipLength) return true;
  const { isCjk, count } = countLineLength(raw, opts.lang);
  return isCjk ? count >= 8 && count <= 32 : count >= 4 && count <= 14;
}

/** 口语打分：视频 > 播客 > 文章；有我/你/问句与口语标记 > 旁白。 */
export function scoreLine(text: string, lang: string, sourceKind: DrillSourceKind): number {
  let score = sourceKind === 'video' ? 30
    : sourceKind === 'podcast' ? 18
      : sourceKind === 'starter' ? 14
        : 6;
  if (/[?？]/.test(text)) score += 12;
  if (
    RE_DIALOGUE_EN.test(text)
    || RE_DIALOGUE_JA.test(text)
    || RE_DIALOGUE_KO.test(text)
    || RE_DIALOGUE_EU.test(text)
  ) {
    score += 10;
  }
  if (RE_SPOKEN_MARKER.test(text)) score += 5;
  const { isCjk, count } = countLineLength(text, lang);
  if ((isCjk && count >= 12 && count <= 24) || (!isCjk && count >= 6 && count <= 11)) score += 4;
  return score;
}

export function lineIndexAtTime(lines: Subtitle[], sec: number): number {
  if (!lines.length || !Number.isFinite(sec) || sec < 0) return -1;
  let best = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startTime <= sec + 0.05) best = i;
    else break;
  }
  return best;
}

export function findLineIndexByStart(lines: Subtitle[], start: number): number {
  let best = -1;
  let bestDiff = 0.06;
  for (let i = 0; i < lines.length; i++) {
    const d = Math.abs(lines[i].startTime - start);
    if (d < bestDiff) {
      bestDiff = d;
      best = i;
    }
  }
  return best;
}

/** 严格判断“真学过”：绝不单看 lastPracticed（导入时就会写）。 */
export function isTrulyStudied(
  record: VideoRecord,
  cardsForVideo: ReviewCard[],
  positions: { watchPos: number; readPos: number; customPos: number; lookedCount: number },
): boolean {
  return (
    record.totalPracticeTime > 0
    || record.completionRate > 0
    || record.currentSectionIndex > 0
    || record.currentSubtitleIndex > 0
    || positions.watchPos > 0
    || positions.readPos > 0
    || positions.customPos > 0
    || positions.lookedCount > 0
    || cardsForVideo.length > 0
  );
}

/** 已看过部分的最大行号：取听写 / 看剧 / 阅读 / 专项进度与已有卡片位置的最大值。 */
export function watchedMaxIndex(
  record: VideoRecord,
  lines: Subtitle[],
  cardsForVideo: ReviewCard[],
  positions: { watchPos: number; readPos: number; customPos: number; lookedCount: number },
): number {
  if (!lines.length) return -1;
  if (record.completionRate >= 100) return lines.length - 1;
  let maxIdx = -1;

  if (record.currentSectionIndex > 0 || record.currentSubtitleIndex > 0) {
    const sections = buildSections(lines, sectionLengthOf(record));
    const sec = sections[Math.min(record.currentSectionIndex, Math.max(0, sections.length - 1))];
    const sub = sec?.subtitles[Math.min(record.currentSubtitleIndex, Math.max(0, (sec?.subtitles.length ?? 1) - 1))];
    if (sub) maxIdx = Math.max(maxIdx, lineIndexAtTime(lines, sub.startTime));
  }
  if (positions.watchPos > 0) maxIdx = Math.max(maxIdx, lineIndexAtTime(lines, positions.watchPos));
  if (positions.readPos > 0) maxIdx = Math.max(maxIdx, lineIndexAtTime(lines, positions.readPos));
  if (positions.customPos > 0) maxIdx = Math.max(maxIdx, lineIndexAtTime(lines, positions.customPos));
  for (const c of cardsForVideo) {
    if (c.start >= 0) {
      const idx = findLineIndexByStart(lines, c.start);
      if (idx >= 0) maxIdx = Math.max(maxIdx, idx);
    }
  }
  if (maxIdx < 0 && isTrulyStudied(record, cardsForVideo, positions)) return lines.length - 1;
  return maxIdx;
}

export function makeMaterialDrillItem(
  ep: EpisodeBundle,
  lineIndex: number,
  reason: DrillReason,
  reasonLabel?: string,
): DrillItem {
  const line = ep.lines[lineIndex];
  const prevLine = lineIndex > 0 ? ep.lines[lineIndex - 1] : undefined;
  const zhRaw = ep.trans?.[lineIndex];
  const zh = typeof zhRaw === 'string' && zhRaw.trim() ? zhRaw.trim() : null;
  const sourceTitle = ep.record.podcast?.show
    ? `${ep.record.podcast.show} · ${ep.record.displayName}`
    : ep.record.displayName;
  return {
    key: lineDrillKey(ep.record.id, line.startTime),
    kind: ep.sourceKind,
    reason,
    ...(reasonLabel ? { reasonLabel } : {}),
    lang: ep.lang,
    text: line.text.trim(),
    zh,
    videoId: ep.record.id,
    lineIndex,
    start: line.startTime,
    end: line.endTime,
    ...(prevLine?.text.trim()
      ? { prev: { text: prevLine.text.trim(), start: prevLine.startTime, end: prevLine.endTime } }
      : {}),
    sourceTitle,
    ...(ep.record.podcast?.image ? { coverUrl: ep.record.podcast.image } : {}),
  };
}

export async function loadEpisodeBundle(
  record: VideoRecord,
  cardsForVideo: ReviewCard[],
  transTo: TransTo,
  deps: PickerDeps,
  preloadedTopicsRaw?: string | null,
): Promise<EpisodeBundle | null> {
  const lines = parseSRT(record.subtitleText || '');
  if (!lines.length) return null;
  const [trans, rawLevels, phrases, topicsRaw] = await Promise.all([
    (deps.readTrans ?? readCachedTransLines)(record.id, lines, transTo).catch(() => null),
    (deps.readLevels ?? readLevels)(record.id, lines).catch(() => null),
    (deps.readPhrases ?? (async (id, srt) => (await readPhrases(id, srt))?.items ?? []))(record.id, record.subtitleText).catch(() => []),
    preloadedTopicsRaw !== undefined
      ? Promise.resolve(preloadedTopicsRaw)
      : (deps.readTopicsRaw ?? (id => readCacheText(id, 'topics')))(record.id).catch(() => null),
  ]);
  const topicLevels = extractTopicLineLevels(topicsRaw, lines);
  const levels = mergeLineLevels(lines.length, rawLevels, topicLevels);
  const looked = (deps.getLooked ?? getLooked)(record.id);
  const positions = {
    watchPos: (deps.getWatchPos ?? getWatchPos)(record.id),
    readPos: (deps.getReadPos ?? getReadPos)(record.id),
    customPos: (deps.getCustomPos ?? getCustomPos)(record.id),
    lookedCount: looked.length,
  };
  return {
    record,
    lang: resolveDrillLang(record),
    sourceKind: sourceKindOf(record),
    lines,
    trans,
    levels,
    phrases,
    cards: cardsForVideo,
    looked,
    studied: isTrulyStudied(record, cardsForVideo, positions),
    watchedMax: watchedMaxIndex(record, lines, cardsForVideo, positions),
  };
}
