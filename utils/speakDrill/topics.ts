// 开口练「从一集里练」纯逻辑：短集判定、时间三段切分、话题提示词、AI 回包与缓存核对、按话题轮流不相邻挑句。
import type { Subtitle } from '../../types';
import { hashSrt } from '../aiDrills';
import type {
  DrillReason,
  EpisodeTimeSegment,
  EpisodeTopic,
  EpisodeTopicsData,
} from './contract';
import { normalizeTextForDedup } from './filter';
import { dominantTopicLevel, isCefrLevel, type Level } from './level';

export const SHORT_EPISODE_THRESHOLD = 25;
export const MAX_TOPICS = 5;
export const MIN_LINES_PER_TOPIC = 2;
const MAX_INPUT_WORDS = 20_000;
const RE_CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

export interface StoredTopic {
  title: string;
  desc: string;
  lines: { line: number; start: number; level?: Level }[];
}

export interface StoredTopicsCache {
  v: 1;
  srt: string;
  lang: 'zh' | 'en';
  summary: string;
  topics: StoredTopic[];
}

export interface ParsedTopicsPayload {
  summary: string;
  topics: StoredTopic[];
  zhByLine: Record<number, string>;
}

export interface EligibleCandidate {
  lineIndex: number;
  text: string;
  tier: number;
  score: number;
  reason: DrillReason;
  reasonLabel?: string;
  hasZh: boolean;
  /** 0 = 档内或豁免（优先），1 = 等级未知（其次）。 */
  levelRank?: 0 | 1;
}

export const isShortEpisode = (eligibleCount: number): boolean => eligibleCount < SHORT_EPISODE_THRESHOLD;

export const srtHashOf = (lines: readonly Pick<Subtitle, 'text'>[]): string =>
  hashSrt(lines.map(l => l.text).join('\n'));

const cleanStr = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

export class TopicsParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TopicsParseError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function extractJsonObject(content: string): Record<string, unknown> {
  const fence = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : content;
  const match = body.match(/\{[\s\S]*\}/);
  if (!match) throw new TopicsParseError('no JSON object');
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch (err) {
    throw new TopicsParseError(err instanceof Error ? err.message : 'invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TopicsParseError('bad JSON shape');
  return parsed as Record<string, unknown>;
}

/** 按时间把整集均分 3 段（开头 / 中段 / 结尾），返回某句所属的段号（0 | 1 | 2）。 */
export function segmentIndexForLine(lines: readonly Subtitle[], lineIndex: number): 0 | 1 | 2 {
  if (!lines.length || lineIndex < 0 || lineIndex >= lines.length) return 0;
  const minStart = lines[0].startTime;
  const maxEnd = Math.max(lines[lines.length - 1].endTime, lines[lines.length - 1].startTime);
  const span = maxEnd - minStart;
  if (span <= 0) {
    const ratio = lineIndex / Math.max(1, lines.length);
    return ratio < 1 / 3 ? 0 : ratio < 2 / 3 ? 1 : 2;
  }
  const pos = (lines[lineIndex].startTime - minStart) / span;
  if (pos < 1 / 3) return 0;
  if (pos < 2 / 3) return 1;
  return 2;
}

/** 没配 AI 时的三段切分：返回每段的时间范围（秒）和该段内通过过滤的可练句数。 */
export function computeTimeSegments(
  lines: readonly Subtitle[],
  eligibleIndices: readonly number[],
): EpisodeTimeSegment[] {
  const minStart = lines[0]?.startTime ?? 0;
  const maxEnd = lines.length
    ? Math.max(lines[lines.length - 1].endTime, lines[lines.length - 1].startTime, minStart)
    : minStart;
  const span = Math.max(0, maxEnd - minStart);
  const counts: [number, number, number] = [0, 0, 0];
  for (const idx of eligibleIndices) {
    if (idx < 0 || idx >= lines.length) continue;
    counts[segmentIndexForLine(lines, idx)]++;
  }
  return ([0, 1, 2] as const).map(index => ({
    index,
    startSec: Math.round(minStart + (span * index) / 3),
    endSec: Math.round(minStart + (span * (index + 1)) / 3),
    eligibleCount: counts[index],
  }));
}

/** 构造发给快档 AI 的单集话题分析提示词（只发可练句，保留 parseSRT 原序号，超 2 万词截断）。 */
export function buildTopicsPrompt(
  lines: readonly Subtitle[],
  eligibleIndices: readonly number[],
  lang: 'zh' | 'en',
): string {
  const rows: string[] = [];
  let words = 0;
  for (const idx of eligibleIndices) {
    const line = lines[idx];
    if (!line) continue;
    const text = line.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    words += RE_CJK.test(text) ? Math.ceil(text.length / 2) : text.split(' ').length;
    if (words > MAX_INPUT_WORDS && rows.length > 0) break;
    rows.push(`${idx}\t${text}`);
  }
  const out = lang === 'zh' ? '简体中文' : 'English';
  return `下面是一集语言学习素材的字幕，每行格式为「序号<TAB>原文」（序号是原字幕行号，请原样引用）。

请帮想练口语的学习者整理这集里能练的 3 到 5 个实用口语话题：
1. summary：1–2 句话概括这集讲什么，用${out}，80 字以内。
2. topics：3–5 个话题，按实用程度排序。每个话题包含：
   - title：简短话题名（用${out}，4–10 字 / 2–5 words）。
   - desc：一句大白话说明这个话题练什么表达（用${out}，30 字以内）。
   - lines：4–10 个最适合拿来开口复述的句子序号整数（必须来自下面列表，不要编造）。
   - zh：对象，键是 lines 里每个序号的字符串形式，值是该句自然准确的${out}翻译（每一句都要给）。
   - levels：对象，键是 lines 里每个序号的字符串形式，值是该句口语 CEFR 难度（只能是 "A1" "A2" "B1" "B2" "C1" "C2" 之一）。

只输出 JSON：{"summary":"…","topics":[{"title":"…","desc":"…","lines":[12,40],"zh":{"12":"…","40":"…"},"levels":{"12":"B1","40":"B2"}}]}
JSON 以外不要输出任何文字。

${rows.join('\n')}`;
}

/** 核对 AI 话题回包：坏 JSON / 结构错 / 全空抛错；越界/被过滤/重复/无译文行丢弃；<2 句的话题丢弃；最多 5 个。 */
export function parseTopicsResponse(
  content: string,
  lines: readonly Subtitle[],
  eligibleSet: ReadonlySet<number>,
  existingTrans?: readonly (string | null)[] | null,
): ParsedTopicsPayload {
  const data = extractJsonObject(content);
  const summary = cleanStr(data.summary, 160);
  if (!summary || !Array.isArray(data.topics)) throw new TopicsParseError('bad topics shape');

  const topics: StoredTopic[] = [];
  const zhByLine: Record<number, string> = {};

  for (const raw of data.topics) {
    if (topics.length >= MAX_TOPICS) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const title = cleanStr(item.title, 40);
    const desc = cleanStr(item.desc, 100);
    if (!title || !Array.isArray(item.lines)) continue;

    const rawZh = item.zh && typeof item.zh === 'object' && !Array.isArray(item.zh)
      ? (item.zh as Record<string, unknown>)
      : null;
    const rawLevels = item.levels && typeof item.levels === 'object' && !Array.isArray(item.levels)
      ? (item.levels as Record<string, unknown>)
      : null;

    const seen = new Set<number>();
    const valid: { line: number; level?: Level }[] = [];
    const topicZh: Record<number, string> = {};
    for (const rawLine of item.lines) {
      let n: unknown = rawLine;
      let inlineLevel: unknown;
      if (rawLine && typeof rawLine === 'object' && !Array.isArray(rawLine)) {
        n = (rawLine as { line?: unknown }).line;
        inlineLevel = (rawLine as { level?: unknown }).level;
      }
      if (typeof n !== 'number' || !Number.isInteger(n)) continue;
      if (n < 0 || n >= lines.length || !eligibleSet.has(n) || seen.has(n)) continue;
      const existing = existingTrans?.[n]?.trim() || '';
      const aiTranslated = rawZh ? cleanStr(rawZh[String(n)], 240) : '';
      const alreadyZh = zhByLine[n] || '';
      if (!existing && !aiTranslated && !alreadyZh) continue;
      seen.add(n);
      const rawLv = isCefrLevel(inlineLevel) ? inlineLevel : rawLevels?.[String(n)];
      const level = isCefrLevel(rawLv) ? rawLv : undefined;
      valid.push(level ? { line: n, level } : { line: n });
      if (aiTranslated && !zhByLine[n]) topicZh[n] = aiTranslated;
    }
    if (valid.length < MIN_LINES_PER_TOPIC) continue;

    for (const [k, v] of Object.entries(topicZh)) {
      const idx = Number(k);
      if (!zhByLine[idx]) zhByLine[idx] = v;
    }

    topics.push({
      title,
      desc,
      lines: valid.map(({ line: idx, level }) => ({
        line: idx,
        start: lines[idx].startTime,
        ...(level ? { level } : {}),
      })),
    });
  }

  if (topics.length === 0) throw new TopicsParseError('no valid topics');
  return { summary, topics, zhByLine };
}

/** 校验落盘的 `<id>.topics.json`：版本/字幕 hash/界面语言不符、JSON 坏、或有效话题为 0 一律返回 null。 */
export function parseTopicsCache(
  raw: string | null,
  lines: readonly Subtitle[],
  eligibleSet?: ReadonlySet<number>,
  expectedLang?: 'zh' | 'en',
): StoredTopicsCache | null {
  if (!raw || !lines.length) return null;
  try {
    const data = JSON.parse(raw) as Partial<StoredTopicsCache>;
    if (
      data?.v !== 1
      || data.srt !== srtHashOf(lines)
      || (data.lang !== 'zh' && data.lang !== 'en')
      || (expectedLang !== undefined && data.lang !== expectedLang)
      || typeof data.summary !== 'string'
      || !data.summary.trim()
      || !Array.isArray(data.topics)
    ) {
      return null;
    }

    const topics: StoredTopic[] = [];
    for (const t of data.topics) {
      if (topics.length >= MAX_TOPICS) break;
      if (!t || typeof t !== 'object' || typeof t.title !== 'string' || !t.title.trim() || !Array.isArray(t.lines)) {
        continue;
      }
      const seen = new Set<number>();
      const validLines: { line: number; start: number; level?: Level }[] = [];
      for (const entry of t.lines) {
        if (
          !entry
          || typeof entry !== 'object'
          || !Number.isInteger(entry.line)
          || typeof entry.start !== 'number'
          || entry.line < 0
          || entry.line >= lines.length
          || seen.has(entry.line)
        ) continue;
        if (Math.abs(lines[entry.line].startTime - entry.start) >= 0.01) continue;
        if (eligibleSet && !eligibleSet.has(entry.line)) continue;
        seen.add(entry.line);
        validLines.push({
          line: entry.line,
          start: entry.start,
          ...(isCefrLevel(entry.level) ? { level: entry.level } : {}),
        });
      }
      if (validLines.length < MIN_LINES_PER_TOPIC) continue;
      topics.push({
        title: t.title.trim(),
        desc: typeof t.desc === 'string' ? t.desc.trim() : '',
        lines: validLines,
      });
    }
    if (!topics.length) return null;
    return { v: 1, srt: data.srt, lang: data.lang, summary: data.summary.trim(), topics };
  } catch {
    return null;
  }
}

/** 给缓存的话题补上 2 句界面语言示例、话题众数等级（levels.json 优先于 topics.json），并在设了水平时按可练集合筛出每话题句数。 */
export function hydrateTopicsWithSamples(
  cache: StoredTopicsCache,
  trans: readonly (string | null)[] | null,
  aiZh?: Readonly<Record<number, string>>,
  opts?: {
    mergedLevels?: readonly (string | null)[] | null;
    pickableSet?: ReadonlySet<number> | null;
  },
): EpisodeTopicsData {
  const topics: EpisodeTopic[] = cache.topics.map(t => {
    const resolvedLines = t.lines.map(entry => {
      const fromMerged = opts?.mergedLevels?.[entry.line];
      const level = isCefrLevel(fromMerged) ? fromMerged : entry.level;
      return level ? { line: entry.line, start: entry.start, level } : { line: entry.line, start: entry.start };
    });
    const dominantLevel = dominantTopicLevel(resolvedLines.map(e => e.level));
    const visibleLines = opts?.pickableSet
      ? resolvedLines.filter(e => opts.pickableSet!.has(e.line))
      : resolvedLines;

    const samples: string[] = [];
    const seenSampleLine = new Set<number>();
    const sampleOrder = opts?.pickableSet
      ? [...visibleLines, ...resolvedLines.filter(e => !opts.pickableSet!.has(e.line))]
      : resolvedLines;
    for (const entry of sampleOrder) {
      if (seenSampleLine.has(entry.line)) continue;
      seenSampleLine.add(entry.line);
      const existing = trans?.[entry.line]?.trim();
      const fallback = aiZh?.[entry.line]?.trim();
      const text = existing || fallback;
      if (text) {
        samples.push(text);
        if (samples.length >= 2) break;
      }
    }
    return {
      title: t.title,
      desc: t.desc,
      lines: visibleLines,
      samples,
      ...(dominantLevel ? { dominantLevel } : {}),
    };
  });
  return { ...cache, topics };
}

/** 按选中的话题挑句（纯函数）：话题间轮流取、全轮不相邻、去重、不够用本集其它可练句补齐、严格不超过 size。 */
export function pickTopicLines(opts: {
  topics: readonly { title: string; lineIndices: readonly number[] }[];
  allEligible: readonly EligibleCandidate[];
  size: number;
  hasAi: boolean;
}): { picked: { lineIndex: number; topicLabel?: string }[]; skippedNoZh: number } {
  const limit = Math.max(1, opts.size);
  const byLine = new Map<number, EligibleCandidate>();
  for (const c of opts.allEligible) byLine.set(c.lineIndex, c);

  const picked: { lineIndex: number; topicLabel?: string }[] = [];
  const pickedLines: number[] = [];
  const pickedSet = new Set<number>();
  const pickedTexts = new Set<string>();
  const skippedNoZh = new Set<number>();

  const canTake = (lineIndex: number): boolean => {
    const cand = byLine.get(lineIndex);
    if (!cand || pickedSet.has(lineIndex)) return false;
    if (!opts.hasAi && !cand.hasZh) {
      skippedNoZh.add(lineIndex);
      return false;
    }
    const norm = normalizeTextForDedup(cand.text);
    if (!norm || pickedTexts.has(norm)) return false;
    if (pickedLines.some(prev => Math.abs(prev - lineIndex) <= 1)) return false;
    return true;
  };

  const commit = (lineIndex: number, topicLabel?: string) => {
    const cand = byLine.get(lineIndex)!;
    picked.push(topicLabel ? { lineIndex, topicLabel } : { lineIndex });
    pickedLines.push(lineIndex);
    pickedSet.add(lineIndex);
    pickedTexts.add(normalizeTextForDedup(cand.text));
  };

  const queues = opts.topics.map(t => {
    const uniq = [...new Set(t.lineIndices)];
    uniq.sort((a, b) => (byLine.get(a)?.levelRank ?? 0) - (byLine.get(b)?.levelRank ?? 0));
    return { title: t.title, lines: uniq, cursor: 0 };
  });
  let progressed = true;
  while (picked.length < limit && progressed) {
    progressed = false;
    for (const q of queues) {
      if (picked.length >= limit) break;
      while (q.cursor < q.lines.length) {
        const idx = q.lines[q.cursor++];
        if (canTake(idx)) {
          commit(idx, q.title);
          progressed = true;
          break;
        }
      }
    }
  }

  if (picked.length < limit) {
    const tiers = [...new Set(opts.allEligible.map(c => c.tier))].sort((a, b) => a - b);
    for (const tier of tiers) {
      if (picked.length >= limit) break;
      const pool = opts.allEligible.filter(c => c.tier === tier);
      while (picked.length < limit) {
        let best: EligibleCandidate | null = null;
        let bestScore = -Infinity;
        for (const c of pool) {
          if (!canTake(c.lineIndex)) continue;
          let dyn = c.score;
          if (pickedLines.length > 0) {
            const minDist = Math.min(...pickedLines.map(li => Math.abs(li - c.lineIndex)));
            dyn += Math.min(minDist, 25) * 0.6;
          }
          if (dyn > bestScore) {
            bestScore = dyn;
            best = c;
          }
        }
        if (!best) break;
        commit(best.lineIndex);
      }
    }
  }

  return { picked, skippedNoZh: skippedNoZh.size };
}

/** 计算单集页「开始练 X 句」的可练上限：合并全局可练句与已选「自己说」豁免句，供按钮文案与禁用共用。 */
export function computeEpisodeTopicTargetCount(opts: {
  eligibleLines: number;
  pickableLines?: readonly number[];
  customSelected: boolean;
  customLineIndices?: readonly number[];
  roundSize: number;
}): number {
  const customIndices = opts.customSelected
    ? (opts.customLineIndices ?? []).filter((n): n is number => Number.isInteger(n) && n >= 0)
    : [];
  let available: number;
  if (opts.pickableLines) {
    const union = new Set<number>(opts.pickableLines);
    for (const idx of customIndices) union.add(idx);
    available = union.size;
  } else {
    available = Math.max(opts.eligibleLines, new Set(customIndices).size);
  }
  return Math.min(Math.max(1, opts.roundSize), available);
}
