// 开口练自动配一轮与单集选句：按优先级（到期≤50% → 收藏 → 生词/词组 → 7天真学过已看部分 → 兜底）、防霸屏、不相邻与跨集去重。
import type { TransTo } from '../../pro/transPrep';
import { aiRouter } from '../aiConfig';
import { getLang } from '../i18n';
import { getAllCards } from '../review';
import type { ReviewCard } from '../reviewSchedule';
import { getSpeakDrillBand, getUserLevel } from '../storage';
import { getAllVideoRecords, getVideoRecord } from '../videoStorage';
import { isPictureId, langFromPictureId } from '../picture/ids';
import type { DrillItem, DrillReason, DrillRoundPlan } from './contract';
import { classifyLineLevel, targetLevelsFor } from './level';
import {
  findLineIndexByStart,
  isEligibleLine,
  isEligibleRecord,
  loadEpisodeBundle,
  makeMaterialDrillItem,
  normalizeTextForDedup,
  resolveDrillLang,
  scoreLine,
  type EpisodeBundle,
  type PickerDeps,
} from './filter';
import { DAY_MS, isSchedDue, lineDrillKey, storedAiToDrillItem } from './schedule';
import { readSpeakAiItems, readSpeakExcluded, readSpeakSchedule } from './store';

export * from './filter';

const DEFAULT_ROUND_SIZE = 10;
const DEFAULT_EPISODE_SIZE = 5;
const MAX_AI_PER_ROUND = 2;
const RECENT_WINDOW_MS = 7 * DAY_MS;

interface Candidate {
  item: DrillItem;
  tier: number;
  score: number;
  videoId?: string;
  lineIndex?: number;
  isAi: boolean;
}

function summarizePlan(
  lang: string,
  items: DrillItem[],
  skippedNoZh: number,
  emptyLibrary: boolean,
): DrillRoundPlan {
  const breakdown: Partial<Record<DrillReason, number>> = {};
  let missingZh = 0;
  for (const it of items) {
    breakdown[it.reason] = (breakdown[it.reason] ?? 0) + 1;
    if (it.zh === null) missingZh++;
  }
  return { lang, items, breakdown, missingZh, skippedNoZh, emptyLibrary };
}

function selectSpacedCandidates(
  candidates: Candidate[],
  opts: { size: number; maxPerEp: number; maxDue: number; maxAi: number; hasAi: boolean },
): { items: DrillItem[]; skippedNoZh: number } {
  const picked: DrillItem[] = [];
  const pickedKeys = new Set<string>();
  const pickedTexts = new Set<string>();
  const epPickedLines = new Map<string, number[]>();
  const skippedKeys = new Set<string>();
  let dueCount = 0;
  let aiCount = 0;

  const canPick = (c: Candidate): boolean => {
    if (pickedKeys.has(c.item.key)) return false;
    const norm = normalizeTextForDedup(c.item.text);
    if (!norm || pickedTexts.has(norm)) return false;
    if (c.item.reason === 'due' && dueCount >= opts.maxDue) return false;
    if (c.isAi && aiCount >= opts.maxAi) return false;
    if (c.videoId !== undefined && c.lineIndex !== undefined) {
      const prevLines = epPickedLines.get(c.videoId) ?? [];
      if (prevLines.length >= opts.maxPerEp) return false;
      if (prevLines.some(li => Math.abs(li - c.lineIndex!) <= 1)) return false;
    }
    return true;
  };

  // 按档位顺序（due → saved → word/phrase → recent → fallback）逐档贪心选句；
  // 同档内动态给“离本集已选行更远、已选句数更少的集”加分，天然分散不扎堆。
  const tiers = [...new Set(candidates.map(c => c.tier))].sort((a, b) => a - b);
  for (const tier of tiers) {
    if (picked.length >= opts.size) break;
    const pool = candidates.filter(c => c.tier === tier);
    while (picked.length < opts.size) {
      let bestIdx = -1;
      let bestScore = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i];
        if (!canPick(c)) continue;
        if (!opts.hasAi && c.item.zh === null) {
          skippedKeys.add(c.item.key);
          continue;
        }
        let dyn = c.score;
        if (c.videoId !== undefined && c.lineIndex !== undefined) {
          const prevLines = epPickedLines.get(c.videoId) ?? [];
          dyn -= prevLines.length * 14;
          if (prevLines.length > 0) {
            const minDist = Math.min(...prevLines.map(li => Math.abs(li - c.lineIndex!)));
            dyn += Math.min(minDist, 25) * 0.6;
          }
        }
        if (dyn > bestScore) {
          bestScore = dyn;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      const chosen = pool[bestIdx];
      picked.push(chosen.item);
      pickedKeys.add(chosen.item.key);
      pickedTexts.add(normalizeTextForDedup(chosen.item.text));
      if (chosen.item.reason === 'due') dueCount++;
      if (chosen.isAi) aiCount++;
      if (chosen.videoId !== undefined && chosen.lineIndex !== undefined) {
        const arr = epPickedLines.get(chosen.videoId) ?? [];
        arr.push(chosen.lineIndex);
        epPickedLines.set(chosen.videoId, arr);
      }
    }
  }
  return { items: picked, skippedNoZh: skippedKeys.size };
}

export async function listDrillLangsData(deps: PickerDeps = {}): Promise<{ lang: string; count: number }[]> {
  const uiLang = deps.uiLang ?? getLang();
  const [records, cards] = await Promise.all([
    (deps.listVideos ?? getAllVideoRecords)(),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
  ]);
  const counts = new Map<string, number>();
  for (const r of records) {
    if (!isEligibleRecord(r, uiLang)) continue;
    const lang = resolveDrillLang(r);
    counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  const picScenesByLang = new Map<string, Set<string>>();
  for (const c of cards) {
    if (c.deck !== 'word' || !isPictureId(c.videoId) || !c.word?.trim()) continue;
    const lang = langFromPictureId(c.videoId);
    if (!lang || lang === uiLang) continue;
    let set = picScenesByLang.get(lang);
    if (!set) { set = new Set(); picScenesByLang.set(lang, set); }
    set.add(c.videoId);
  }
  for (const [lang, scenes] of picScenesByLang) {
    if (!counts.has(lang)) counts.set(lang, scenes.size);
  }
  return [...counts.entries()]
    .map(([lang, count]) => ({ lang, count }))
    .sort((a, b) => b.count - a.count || a.lang.localeCompare(b.lang));
}

function latestPictureWordLang(cards: readonly ReviewCard[], uiLang: string): string | undefined {
  let bestLang: string | undefined;
  let bestAt = -Infinity;
  for (const c of cards) {
    if (c.deck !== 'word' || !isPictureId(c.videoId) || !c.word?.trim()) continue;
    const lang = langFromPictureId(c.videoId);
    if (!lang || lang === uiLang) continue;
    const at = Number.isFinite(c.createdAt) ? c.createdAt : 0;
    if (at > bestAt) {
      bestAt = at;
      bestLang = lang;
    }
  }
  return bestLang;
}

export async function buildAutoRoundData(
  opts: { lang?: string; size?: number } = {},
  deps: PickerDeps = {},
): Promise<DrillRoundPlan> {
  const now = (deps.now ?? Date.now)();
  const uiLang = deps.uiLang ?? getLang();
  const size = Math.max(1, opts.size ?? DEFAULT_ROUND_SIZE);
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const hasAi = (deps.hasAi ?? (() => !!aiRouter('translate')))();
  const targetLevels = targetLevelsFor(
    (deps.getUserLevel ?? getUserLevel)(),
    (deps.getSpeakDrillBand ?? getSpeakDrillBand)(),
  );

  const [records, cards, sched, excluded, aiItems] = await Promise.all([
    (deps.listVideos ?? getAllVideoRecords)(),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readSched ?? readSpeakSchedule)(),
    (deps.readExcluded ?? readSpeakExcluded)(),
    (deps.readAiItems ?? readSpeakAiItems)(),
  ]);

  const eligibleAll = records.filter(r => isEligibleRecord(r, uiLang));
  let targetLang = opts.lang;
  if (!targetLang) {
    const sorted = [...eligibleAll].sort((a, b) => (b.lastPracticed ?? 0) - (a.lastPracticed ?? 0));
    targetLang = sorted[0]
      ? resolveDrillLang(sorted[0])
      : (aiItems[0]?.lang ?? latestPictureWordLang(cards, uiLang) ?? (uiLang === 'zh' ? 'en' : 'ja'));
  }

  const langRecords = eligibleAll.filter(r => resolveDrillLang(r) === targetLang);
  const langAi = aiItems.filter(a => a.lang === targetLang && !excluded[`ai:${a.id}`]);
  if (langRecords.length === 0) {
    const eligibleAi = langAi.filter(a => {
      const entry = sched[`ai:${a.id}`];
      return !entry || isSchedDue(entry, now);
    });
    const fallbackAi = eligibleAi.slice(0, Math.min(MAX_AI_PER_ROUND, size)).map(a =>
      storedAiToDrillItem(a, isSchedDue(sched[`ai:${a.id}`], now) ? 'due' : 'ai'),
    );
    return summarizePlan(targetLang, fallbackAi, 0, true);
  }

  const cardsByVideo = new Map<string, ReviewCard[]>();
  for (const c of cards) {
    if (!c.videoId) continue;
    const arr = cardsByVideo.get(c.videoId) ?? [];
    arr.push(c);
    cardsByVideo.set(c.videoId, arr);
  }

  const bundles = (
    await Promise.all(langRecords.map(r => loadEpisodeBundle(r, cardsByVideo.get(r.id) ?? [], transTo, deps)))
  ).filter((b): b is EpisodeBundle => !!b);

  if (bundles.length === 0) return summarizePlan(targetLang, [], 0, true);

  const candidates: Candidate[] = [];
  for (const a of langAi) {
    const key = `ai:${a.id}`;
    const entry = sched[key];
    if (isSchedDue(entry, now)) {
      candidates.push({
        item: storedAiToDrillItem(a, 'due'),
        tier: 0,
        score: 50 + Math.max(0, (now - entry.dueAt) / DAY_MS),
        isAi: true,
      });
    } else if (!entry) {
      candidates.push({ item: storedAiToDrillItem(a, 'ai'), tier: 4, score: 12, isAi: true });
    }
  }

  for (const ep of bundles) {
    const savedMap = new Map<number, ReviewCard>();
    const wordMap = new Map<number, string>();
    for (const c of ep.cards) {
      if (c.start < 0) continue;
      const idx = findLineIndexByStart(ep.lines, c.start);
      if (idx < 0) continue;
      if (c.deck === 'line' && c.saved) savedMap.set(idx, c);
      if (c.deck === 'word' && !c.mastered && c.word && !wordMap.has(idx)) wordMap.set(idx, c.word);
    }
    const phraseMap = new Map<number, string>();
    for (const p of ep.phrases) {
      if (!phraseMap.has(p.line)) phraseMap.set(p.line, p.base || p.text);
    }

    const recentBoost = ep.studied && now - (ep.record.lastPracticed || 0) <= RECENT_WINDOW_MS ? 20 : 0;

    for (let i = 0; i < ep.lines.length; i++) {
      const line = ep.lines[i];
      const key = lineDrillKey(ep.record.id, line.startTime);
      const schedEntry = sched[key];
      const due = isSchedDue(schedEntry, now);
      if (!isEligibleLine({
        text: line.text,
        lang: ep.lang,
        lineIndex: i,
        totalLines: ep.lines.length,
        sourceKind: ep.sourceKind,
        level: ep.levels?.[i],
        excluded: !!excluded[key],
        skipLength: due,
      })) continue;

      const baseScore = scoreLine(line.text, ep.lang, ep.sourceKind);

      if (due && schedEntry) {
        const overdue = Math.min(30, Math.max(0, (now - schedEntry.dueAt) / DAY_MS) * 2);
        candidates.push({
          item: makeMaterialDrillItem(ep, i, 'due'),
          tier: 0,
          score: baseScore + overdue + (schedEntry.box === 0 ? 15 : 0),
          videoId: ep.record.id,
          lineIndex: i,
          isAi: false,
        });
        continue;
      }

      if (schedEntry && schedEntry.dueAt > now) continue;

      if (savedMap.has(i)) {
        candidates.push({
          item: makeMaterialDrillItem(ep, i, 'saved'),
          tier: 1,
          score: baseScore + (savedMap.get(i)?.mastered ? -5 : 10),
          videoId: ep.record.id,
          lineIndex: i,
          isAi: false,
        });
      } else if (wordMap.has(i)) {
        candidates.push({
          item: makeMaterialDrillItem(ep, i, 'word', wordMap.get(i)),
          tier: 2,
          score: baseScore + 12,
          videoId: ep.record.id,
          lineIndex: i,
          isAi: false,
        });
      } else if (phraseMap.has(i) && ep.studied && i <= ep.watchedMax) {
        candidates.push({
          item: makeMaterialDrillItem(ep, i, 'phrase', phraseMap.get(i)),
          tier: 2,
          score: baseScore + 8 + recentBoost * 0.3,
          videoId: ep.record.id,
          lineIndex: i,
          isAi: false,
        });
      } else if (ep.studied && i <= ep.watchedMax) {
        const match = classifyLineLevel(ep.levels?.[i], targetLevels);
        if (match === 'out') continue;
        candidates.push({
          item: makeMaterialDrillItem(ep, i, 'recent'),
          tier: match === 'in' ? 3 : 3.5,
          score: baseScore + recentBoost,
          videoId: ep.record.id,
          lineIndex: i,
          isAi: false,
        });
      } else {
        const match = classifyLineLevel(ep.levels?.[i], targetLevels);
        if (match === 'out') continue;
        candidates.push({
          item: makeMaterialDrillItem(ep, i, 'fallback'),
          tier: match === 'in' ? 4 : 4.5,
          score: baseScore,
          videoId: ep.record.id,
          lineIndex: i,
          isAi: false,
        });
      }
    }
  }

  const maxPerEp = bundles.length >= 3 ? 3 : size;
  const { items, skippedNoZh } = selectSpacedCandidates(candidates, {
    size,
    maxPerEp,
    maxDue: Math.floor(size / 2),
    maxAi: MAX_AI_PER_ROUND,
    hasAi,
  });

  return summarizePlan(targetLang, items, skippedNoZh, false);
}

/** 单集选句（默认 5 句）：挑本集口语高分且不相邻的句子，优先到期/收藏/生词/词组。 */
export async function buildEpisodeRoundData(
  videoId: string,
  size = DEFAULT_EPISODE_SIZE,
  deps: PickerDeps = {},
): Promise<DrillRoundPlan> {
  const now = (deps.now ?? Date.now)();
  const uiLang = deps.uiLang ?? getLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const hasAi = (deps.hasAi ?? (() => !!aiRouter('translate')))();
  const count = Math.max(1, size);
  const targetLevels = targetLevelsFor(
    (deps.getUserLevel ?? getUserLevel)(),
    (deps.getSpeakDrillBand ?? getSpeakDrillBand)(),
  );

  const [record, cards, sched, excluded] = await Promise.all([
    (deps.getVideo ?? getVideoRecord)(videoId),
    (deps.getCards ?? getAllCards)().catch(() => [] as ReviewCard[]),
    (deps.readSched ?? readSpeakSchedule)(),
    (deps.readExcluded ?? readSpeakExcluded)(),
  ]);

  if (!record || !isEligibleRecord(record, uiLang)) {
    return summarizePlan(record ? resolveDrillLang(record) : (uiLang === 'zh' ? 'en' : 'ja'), [], 0, true);
  }
  const ep = await loadEpisodeBundle(record, cards.filter(c => c.videoId === videoId), transTo, deps);
  if (!ep) return summarizePlan(resolveDrillLang(record), [], 0, true);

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

  const candidates: Candidate[] = [];
  for (let i = 0; i < ep.lines.length; i++) {
    const line = ep.lines[i];
    const key = lineDrillKey(record.id, line.startTime);
    const due = isSchedDue(sched[key], now);
    if (!isEligibleLine({
      text: line.text,
      lang: ep.lang,
      lineIndex: i,
      totalLines: ep.lines.length,
      sourceKind: ep.sourceKind,
      level: ep.levels?.[i],
      excluded: !!excluded[key],
      skipLength: due,
    })) continue;

    let reason: DrillReason = 'recent';
    let reasonLabel: string | undefined;
    let tier = 3;
    let exempt = false;
    if (due) { reason = 'due'; tier = 0; exempt = true; }
    else if (savedSet.has(i)) { reason = 'saved'; tier = 1; exempt = true; }
    else if (wordMap.has(i)) { reason = 'word'; reasonLabel = wordMap.get(i); tier = 2; exempt = true; }
    else if (phraseMap.has(i)) { reason = 'phrase'; reasonLabel = phraseMap.get(i); tier = 2; }

    if (!exempt) {
      const match = classifyLineLevel(ep.levels?.[i], targetLevels);
      if (match === 'out') continue;
      if (match === 'unknown') tier = reason === 'phrase' ? 4 : 4.5;
    }

    candidates.push({
      item: makeMaterialDrillItem(ep, i, reason, reasonLabel),
      tier,
      score: scoreLine(line.text, ep.lang, ep.sourceKind),
      videoId: record.id,
      lineIndex: i,
      isAi: false,
    });
  }

  const { items, skippedNoZh } = selectSpacedCandidates(candidates, {
    size: count,
    maxPerEp: count,
    maxDue: count,
    maxAi: 0,
    hasAi,
  });
  return summarizePlan(ep.lang, items, skippedNoZh, false);
}
