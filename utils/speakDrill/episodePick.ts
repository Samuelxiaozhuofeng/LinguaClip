// 开口练「从一集里练」数据与 AI 编排：单集列表、单集页初始信息、话题分析与缓存写入、本集自己说、按话题/片段出题。
import { mergeTransLines, type TransTo } from '../../pro/transPrep';
import { AiError, chat } from '../aiClient';
import { aiRouter, getAIConfig } from '../aiConfig';
import { isOverDailyCap } from '../aiUsage';
import { readCacheText, writeCacheText } from '../desktop';
import { getLang } from '../i18n';
import { getAllCards } from '../review';
import type { ReviewCard } from '../reviewSchedule';
import { getAllVideoRecords, getVideoRecord } from '../videoStorage';
import { expandSceneWithAi, rerankSceneWithAi, type SpeakAiDeps } from './ai';
import type {
  DrillEpisodeSummary,
  DrillItem,
  DrillReason,
  DrillRoundPlan,
  EpisodePickInfo,
  EpisodeTopicsData,
} from './contract';
import {
  findLineIndexByStart,
  isEligibleLine,
  isEligibleRecord,
  lineIndexAtTime,
  loadEpisodeBundle,
  makeMaterialDrillItem,
  resolveDrillLang,
  scoreLine,
  type EpisodeBundle,
  type PickerDeps,
} from './filter';
import { buildSections, sectionLengthOf } from '../sections';
import { getReadPos } from '../readLooked';
import { getCustomPos, getWatchPos } from '../storage';
import { extractQueryTerms, scanSceneCandidates, type SceneSearchDeps } from './scenes';
import { isSchedDue, lineDrillKey } from './schedule';
import { readSpeakExcluded, readSpeakSchedule } from './store';
import {
  buildTopicsPrompt,
  computeTimeSegments,
  hydrateTopicsWithSamples,
  isShortEpisode,
  parseTopicsCache,
  parseTopicsResponse,
  pickTopicLines,
  segmentIndexForLine,
  srtHashOf,
  TopicsParseError,
  type EligibleCandidate,
  type ParsedTopicsPayload,
  type StoredTopicsCache,
} from './topics';

const TOPICS_TIMEOUT_MS = 60_000;

export type TopicDeps = PickerDeps & SceneSearchDeps & SpeakAiDeps & {
  readTopicsRaw?: (recordId: string) => Promise<string | null>;
  writeTopicsRaw?: (recordId: string, text: string) => Promise<void>;
  mergeTrans?: typeof mergeTransLines;
};

function eligibleIndicesOf(ep: EpisodeBundle, excluded: Record<string, number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < ep.lines.length; i++) {
    const key = lineDrillKey(ep.record.id, ep.lines[i].startTime);
    if (isEligibleLine({
      text: ep.lines[i].text,
      lang: ep.lang,
      lineIndex: i,
      totalLines: ep.lines.length,
      sourceKind: ep.sourceKind,
      level: ep.levels?.[i],
      excluded: !!excluded[key],
    })) {
      out.push(i);
    }
  }
  return out;
}

function explicitProgressPct(ep: EpisodeBundle, deps: TopicDeps): number {
  const { record, lines } = ep;
  if (record.completionRate >= 100) return 100;
  let pct = Math.min(100, Math.max(0, Math.round(record.completionRate || 0)));
  if (!lines.length) return pct;
  let maxIdx = -1;
  if (record.currentSectionIndex > 0 || record.currentSubtitleIndex > 0) {
    const sections = buildSections(lines, sectionLengthOf(record));
    const sec = sections[Math.min(record.currentSectionIndex, Math.max(0, sections.length - 1))];
    const sub = sec?.subtitles[Math.min(record.currentSubtitleIndex, Math.max(0, (sec?.subtitles.length ?? 1) - 1))];
    if (sub) maxIdx = Math.max(maxIdx, lineIndexAtTime(lines, sub.startTime));
  }
  const watchPos = (deps.getWatchPos ?? getWatchPos)(record.id);
  const readPos = (deps.getReadPos ?? getReadPos)(record.id);
  const customPos = (deps.getCustomPos ?? getCustomPos)(record.id);
  if (watchPos > 0) maxIdx = Math.max(maxIdx, lineIndexAtTime(lines, watchPos));
  if (readPos > 0) maxIdx = Math.max(maxIdx, lineIndexAtTime(lines, readPos));
  if (customPos > 0) maxIdx = Math.max(maxIdx, lineIndexAtTime(lines, customPos));
  if (maxIdx >= 0) pct = Math.max(pct, Math.min(100, Math.round(((maxIdx + 1) / lines.length) * 100)));
  return pct;
}

function summarizeEpisode(ep: EpisodeBundle, eligibleCount: number, deps: TopicDeps): DrillEpisodeSummary {
  const { record, lines } = ep;
  const title = record.podcast?.show
    ? `${record.podcast.show} · ${record.displayName}`
    : record.displayName;
  return {
    id: record.id,
    title,
    kind: ep.sourceKind,
    lang: ep.lang,
    progressPct: explicitProgressPct(ep, deps),
    lastStudiedAt: record.lastPracticed || record.dateAdded || 0,
    totalLines: lines.length,
    eligibleLines: eligibleCount,
    studied: ep.studied,
    ...(record.videoPath ? { videoPath: record.videoPath } : {}),
    ...(record.podcast?.image ? { coverUrl: record.podcast.image } : {}),
  };
}

function buildEligibleCandidates(
  ep: EpisodeBundle,
  excluded: Record<string, number>,
  sched: Record<string, { box: number; dueAt: number; lastAt: number }>,
  now: number,
): EligibleCandidate[] {
  const savedSet = new Set<number>();
  const wordMap = new Map<number, string>();
  for (const c of ep.cards) {
    if (c.start < 0) continue;
    const idx = findLineIndexByStart(ep.lines, c.start);
    if (idx < 0) continue;
    if (c.deck === 'line' && c.saved) savedSet.add(idx);
    if (c.deck === 'word' && !c.mastered && c.word && !wordMap.has(idx)) wordMap.set(idx, c.word);
  }
  const phraseMap = new Map<number, string>();
  for (const p of ep.phrases) {
    if (!phraseMap.has(p.line)) phraseMap.set(p.line, p.base || p.text);
  }

  const out: EligibleCandidate[] = [];
  for (const i of eligibleIndicesOf(ep, excluded)) {
    const line = ep.lines[i];
    const key = lineDrillKey(ep.record.id, line.startTime);
    let reason: DrillReason = 'recent';
    let reasonLabel: string | undefined;
    let tier = 3;
    if (isSchedDue(sched[key], now)) { reason = 'due'; tier = 0; }
    else if (savedSet.has(i)) { reason = 'saved'; tier = 1; }
    else if (wordMap.has(i)) { reason = 'word'; reasonLabel = wordMap.get(i); tier = 2; }
    else if (phraseMap.has(i)) { reason = 'phrase'; reasonLabel = phraseMap.get(i); tier = 2; }

    const zhRaw = ep.trans?.[i];
    out.push({
      lineIndex: i,
      text: line.text.trim(),
      tier,
      score: scoreLine(line.text, ep.lang, ep.sourceKind),
      reason,
      reasonLabel,
      hasZh: typeof zhRaw === 'string' && zhRaw.trim().length > 0,
    });
  }
  return out;
}

function makePlan(lang: string, items: DrillItem[], skippedNoZh: number, emptyLibrary: boolean): DrillRoundPlan {
  const breakdown: Partial<Record<DrillReason, number>> = {};
  let missingZh = 0;
  for (const it of items) {
    breakdown[it.reason] = (breakdown[it.reason] ?? 0) + 1;
    if (it.zh === null) missingZh++;
  }
  return { lang, items, breakdown, missingZh, skippedNoZh, emptyLibrary };
}

/** 列出当前语言的全部可练素材（含真学过标记，按最近学习时间降序）。 */
export async function listDrillEpisodesData(lang: string, deps: TopicDeps = {}): Promise<DrillEpisodeSummary[]> {
  const uiLang = deps.uiLang ?? getLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const [records, cards, excluded] = await Promise.all([
    (deps.listVideos ?? getAllVideoRecords)(),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readExcluded ?? readSpeakExcluded)(),
  ]);
  const langRecords = records.filter(r => isEligibleRecord(r, uiLang) && resolveDrillLang(r) === lang);
  if (!langRecords.length) return [];

  const cardsByVideo = new Map<string, ReviewCard[]>();
  for (const c of cards) {
    if (!c.videoId) continue;
    const arr = cardsByVideo.get(c.videoId) ?? [];
    arr.push(c);
    cardsByVideo.set(c.videoId, arr);
  }

  const summaries = (
    await Promise.all(langRecords.map(async r => {
      const ep = await loadEpisodeBundle(r, cardsByVideo.get(r.id) ?? [], transTo, deps);
      if (!ep) return null;
      return summarizeEpisode(ep, eligibleIndicesOf(ep, excluded).length, deps);
    }))
  ).filter((s): s is DrillEpisodeSummary => !!s);

  return summaries.sort((a, b) => b.lastStudiedAt - a.lastStudiedAt);
}

/** 读取单集页初始信息：短集判定、无 AI 三段、已缓存话题（纯读盘，绝不调 AI）。 */
export async function getEpisodePickInfoData(videoId: string, deps: TopicDeps = {}): Promise<EpisodePickInfo | null> {
  const uiLang = deps.uiLang ?? getLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const [record, cards, excluded, rawTopics] = await Promise.all([
    (deps.getVideo ?? getVideoRecord)(videoId),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readExcluded ?? readSpeakExcluded)(),
    (deps.readTopicsRaw ?? (id => readCacheText(id, 'topics')))(videoId).catch(() => null),
  ]);
  if (!record || !isEligibleRecord(record, uiLang)) return null;
  const ep = await loadEpisodeBundle(record, cards.filter(c => c.videoId === videoId), transTo, deps);
  if (!ep) return null;

  const eligible = eligibleIndicesOf(ep, excluded);
  const eligibleSet = new Set(eligible);
  const parsed = parseTopicsCache(rawTopics, ep.lines, eligibleSet, uiLang);
  const cachedTopics = parsed ? hydrateTopicsWithSamples(parsed, ep.trans) : null;
  return {
    summary: summarizeEpisode(ep, eligible.length, deps),
    isShort: isShortEpisode(eligible.length),
    segments: computeTimeSegments(ep.lines, eligible),
    cachedTopics,
  };
}

const shouldRetryOuter = (err: unknown): boolean =>
  err instanceof TopicsParseError || (err instanceof AiError && err.code === 'empty');

/** 用户手动点击「让 AI 看看这集能练什么」后执行：1 次快档调用、坏包重试 1 次、合并译文、落盘缓存。 */
export async function analyzeEpisodeTopicsData(
  videoId: string,
  signal?: AbortSignal,
  deps: TopicDeps = {},
): Promise<EpisodeTopicsData> {
  if (signal?.aborted) throw new AiError('aborted', 'Request aborted');
  const uiLang = deps.uiLang ?? getLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const [record, cards, excluded, rawTopics] = await Promise.all([
    (deps.getVideo ?? getVideoRecord)(videoId),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readExcluded ?? readSpeakExcluded)(),
    (deps.readTopicsRaw ?? (id => readCacheText(id, 'topics')))(videoId).catch(() => null),
  ]);
  if (!record || !isEligibleRecord(record, uiLang)) throw new Error('episode unavailable');
  const ep = await loadEpisodeBundle(record, cards.filter(c => c.videoId === videoId), transTo, deps);
  if (!ep) throw new Error('episode has no subtitles');

  const eligible = eligibleIndicesOf(ep, excluded);
  const eligibleSet = new Set(eligible);
  const cached = parseTopicsCache(rawTopics, ep.lines, eligibleSet, uiLang);
  if (cached) return hydrateTopicsWithSamples(cached, ep.trans);

  if (signal?.aborted) throw new AiError('aborted', 'Request aborted');
  const ready = deps.hasAi ? deps.hasAi() : !!aiRouter('speak');
  if (!ready) throw new AiError('no_config', 'AI provider not configured');
  const capped = deps.overCap ? deps.overCap() : isOverDailyCap(getAIConfig());
  if (capped) throw new AiError('daily_cap', 'Daily AI token cap reached');

  const runChat = deps.runChat ?? chat;
  const prompt = buildTopicsPrompt(ep.lines, eligible, uiLang);
  const askOnce = async (): Promise<ParsedTopicsPayload> => {
    if (signal?.aborted) throw new AiError('aborted', 'Request aborted');
    const { content } = await runChat({
      feature: 'speak',
      messages: [{ role: 'user', content: prompt }],
      signal,
      timeoutMs: TOPICS_TIMEOUT_MS,
      retries: 1,
    });
    return parseTopicsResponse(content, ep.lines, eligibleSet, ep.trans);
  };

  const parsed = await askOnce().catch(err => (
    signal?.aborted || !shouldRetryOuter(err) ? Promise.reject(err) : askOnce()
  ));
  if (signal?.aborted) throw new AiError('aborted', 'Request aborted');

  const texts = ep.lines.map(l => l.text);
  const srt = srtHashOf(ep.lines);
  const cacheObj: StoredTopicsCache = {
    v: 1,
    srt,
    lang: uiLang,
    summary: parsed.summary,
    topics: parsed.topics,
  };

  // 只把本机原本为空的行合并进 <id>.trans.json（绝不覆盖已有译文），并落盘 <id>.topics.json。
  const stillSame = await (deps.getVideo ?? getVideoRecord)(videoId).catch(() => null);
  const sameSrt = !!stillSame && stillSame.subtitleText === record.subtitleText;
  if (sameSrt && !signal?.aborted) {
    if (Object.keys(parsed.zhByLine).length > 0) {
      await (deps.mergeTrans ?? mergeTransLines)(videoId, texts, transTo, parsed.zhByLine, { preferIncoming: false }).catch(() => {});
    }
    await (deps.writeTopicsRaw ?? ((id, text) => writeCacheText(id, 'topics', text)))(videoId, JSON.stringify(cacheObj)).catch(() => {});
  }

  return hydrateTopicsWithSamples(cacheObj, ep.trans, parsed.zhByLine);
}

/** 单集页「都不是？自己说」：复用场景检索的 AI 扩词 + 本地扫 + 精排，范围限定这一集。 */
export async function searchEpisodeCustomData(
  videoId: string,
  query: string,
  signal?: AbortSignal,
  deps: TopicDeps = {},
): Promise<DrillItem[]> {
  const clean = query.trim();
  if (!clean) return [];
  if (signal?.aborted) throw new AiError('aborted', 'Request aborted');

  const uiLang = deps.uiLang ?? getLang();
  const record = await (deps.getVideo ?? getVideoRecord)(videoId);
  if (!record || !isEligibleRecord(record, uiLang)) return [];
  const lang = resolveDrillLang(record);
  const aiReady = (deps.hasAi ? deps.hasAi() : !!aiRouter('speak'))
    && !(deps.overCap ? deps.overCap() : isOverDailyCap(getAIConfig()));

  if (aiReady) {
    try {
      const expanded = await expandSceneWithAi(clean, lang, signal, deps);
      const literal = extractQueryTerms(clean);
      const merged = {
        target: [...new Set([...expanded.target, ...literal.target])],
        zh: [...new Set([...expanded.zh, ...literal.zh])],
      };
      const candidates = await scanSceneCandidates(
        lang,
        merged,
        { label: clean, limit: 25, hasAi: true, videoId },
        deps,
      );
      if (!candidates.length) return [];
      const ranked = await rerankSceneWithAi(clean, lang, candidates, signal, deps);
      return ranked.map(it => ({ ...it, topicLabel: clean }));
    } catch (err) {
      if (signal?.aborted || (err instanceof AiError && err.code === 'aborted')) throw err;
      console.error('[speakDrill] custom episode search AI failed, falling back to local kw:', err);
    }
  }

  const local = await scanSceneCandidates(
    lang,
    extractQueryTerms(clean),
    { label: clean, limit: 10, videoId },
    deps,
  );
  return local.map(it => ({ ...it, topicLabel: clean }));
}

/** 按选中的话题挑出一轮：话题间轮流、不相邻、不够用本集其它可练句补齐、从不让 AI 现编。 */
export async function buildTopicRoundData(
  videoId: string,
  opts: { topics: { title: string; lineIndices: number[] }[]; size: number },
  deps: TopicDeps = {},
): Promise<DrillRoundPlan> {
  const now = (deps.now ?? Date.now)();
  const uiLang = deps.uiLang ?? getLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const hasAi = (deps.hasAi ?? (() => !!aiRouter('translate')))();
  const [record, cards, sched, excluded] = await Promise.all([
    (deps.getVideo ?? getVideoRecord)(videoId),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readSched ?? readSpeakSchedule)(),
    (deps.readExcluded ?? readSpeakExcluded)(),
  ]);
  if (!record || !isEligibleRecord(record, uiLang)) {
    return makePlan(record ? resolveDrillLang(record) : (uiLang === 'zh' ? 'en' : 'ja'), [], 0, true);
  }
  const ep = await loadEpisodeBundle(record, cards.filter(c => c.videoId === videoId), transTo, deps);
  if (!ep) return makePlan(resolveDrillLang(record), [], 0, true);

  const allEligible = buildEligibleCandidates(ep, excluded, sched, now);
  const candByLine = new Map(allEligible.map(c => [c.lineIndex, c]));
  const { picked, skippedNoZh } = pickTopicLines({
    topics: opts.topics,
    allEligible,
    size: opts.size,
    hasAi,
  });

  const items: DrillItem[] = picked.map(({ lineIndex, topicLabel }) => {
    const c = candByLine.get(lineIndex)!;
    const base = makeMaterialDrillItem(ep, lineIndex, c.reason, c.reasonLabel);
    return topicLabel ? { ...base, topicLabel } : base;
  });
  return makePlan(ep.lang, items, skippedNoZh, false);
}

/** 没配 AI 时按选中的时间段（开头 / 中段 / 结尾）挑出一轮。 */
export async function buildSegmentRoundData(
  videoId: string,
  segments: (0 | 1 | 2)[],
  size = 10,
  deps: TopicDeps = {},
): Promise<DrillRoundPlan> {
  const now = (deps.now ?? Date.now)();
  const uiLang = deps.uiLang ?? getLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const hasAi = (deps.hasAi ?? (() => !!aiRouter('translate')))();
  const [record, cards, sched, excluded] = await Promise.all([
    (deps.getVideo ?? getVideoRecord)(videoId),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readSched ?? readSpeakSchedule)(),
    (deps.readExcluded ?? readSpeakExcluded)(),
  ]);
  if (!record || !isEligibleRecord(record, uiLang)) {
    return makePlan(record ? resolveDrillLang(record) : (uiLang === 'zh' ? 'en' : 'ja'), [], 0, true);
  }
  const ep = await loadEpisodeBundle(record, cards.filter(c => c.videoId === videoId), transTo, deps);
  if (!ep) return makePlan(resolveDrillLang(record), [], 0, true);

  const segSet = new Set<0 | 1 | 2>(segments);
  const allEligible = buildEligibleCandidates(ep, excluded, sched, now)
    .filter(c => segSet.has(segmentIndexForLine(ep.lines, c.lineIndex)));
  const candByLine = new Map(allEligible.map(c => [c.lineIndex, c]));
  const { picked, skippedNoZh } = pickTopicLines({
    topics: [],
    allEligible,
    size,
    hasAi,
  });
  const items = picked.map(({ lineIndex }) => {
    const c = candByLine.get(lineIndex)!;
    return makeMaterialDrillItem(ep, lineIndex, c.reason, c.reasonLabel);
  });
  return makePlan(ep.lang, items, skippedNoZh, false);
}
