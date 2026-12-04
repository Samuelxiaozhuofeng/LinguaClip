// 开口练难度档位纯逻辑：由用户水平与档位算目标 CEFR 集合、合并 levels.json 与 topics.json 句级等级、按档筛选与话题众数计算。
import type { Subtitle } from '../../types';
import { hashSrt } from '../aiDrills';
import { LEVELS, type Level } from '../customPick';
import type { SpeakDrillBand } from '../storage';

export { LEVELS };
export type { Level, SpeakDrillBand };

export const SPEAK_DRILL_BANDS = ['below', 'same', 'above'] as const;

export type LevelMatch = 'in' | 'unknown' | 'out';

export const isCefrLevel = (v: unknown): v is Level =>
  typeof v === 'string' && (LEVELS as readonly string[]).includes(v);

export const parseSpeakDrillBand = (v: unknown): SpeakDrillBand =>
  v === 'same' || v === 'above' ? v : 'below';

/**
 * 由「我的水平」与「开口练挑哪档句子」计算允许的 CEFR 集合。
 * - 不限 (null) → null（完全照旧，不做难度过滤）
 * - 本级和低一级 ('below')：A1 → ['A1']，B2 → ['B1', 'B2']
 * - 只练本级 ('same')：B2 → ['B2']
 * - 本级和高一级 ('above')：C2 → ['C2']，B2 → ['B2', 'C1']
 */
export function targetLevelsFor(
  userLevel: Level | null,
  band: SpeakDrillBand = 'below',
): Level[] | null {
  if (!userLevel) return null;
  const idx = LEVELS.indexOf(userLevel);
  if (idx < 0) return null;
  if (band === 'same') return [userLevel];
  if (band === 'above') {
    return idx < LEVELS.length - 1 ? [userLevel, LEVELS[idx + 1]] : [userLevel];
  }
  return idx > 0 ? [LEVELS[idx - 1], userLevel] : [userLevel];
}

/**
 * 单句按目标档位归类：
 * - targetLevels 为 null（不限）→ 'in'（全部照旧）
 * - 等级未知（null / undefined / 非 CEFR）→ 'unknown'（其次）
 * - 已知在档内 → 'in'（优先）
 * - 已知在档外 → 'out'（不出）
 */
export function classifyLineLevel(
  lineLevel: string | null | undefined,
  targetLevels: readonly Level[] | null,
): LevelMatch {
  if (!targetLevels) return 'in';
  if (!isCefrLevel(lineLevel)) return 'unknown';
  return targetLevels.includes(lineLevel) ? 'in' : 'out';
}

/** 从已解析的话题数组里提取各行 CEFR 等级（首次有效等级优先）。 */
export function extractTopicLineLevelsFromTopics(
  topics: readonly { lines: readonly { line: number; level?: unknown }[] }[],
): Record<number, Level> {
  const out: Record<number, Level> = {};
  for (const t of topics) {
    for (const entry of t.lines) {
      if (Number.isInteger(entry.line) && entry.line >= 0 && out[entry.line] === undefined && isCefrLevel(entry.level)) {
        out[entry.line] = entry.level;
      }
    }
  }
  return out;
}

/**
 * 从落盘 `<id>.topics.json` 提取各行 CEFR 等级作为 `<id>.levels.json` 的兜底来源。
 * CEFR 等级不依赖界面语言，只要版本=1、字幕 hash 匹配且行时间戳对齐即可采用。
 */
export function extractTopicLineLevels(
  rawTopics: string | null | undefined,
  lines: readonly Pick<Subtitle, 'text' | 'startTime'>[],
): Record<number, Level> | null {
  if (!rawTopics || !lines.length) return null;
  try {
    const data = JSON.parse(rawTopics) as {
      v?: unknown;
      srt?: unknown;
      topics?: unknown;
    };
    const srt = hashSrt(lines.map(l => l.text).join('\n'));
    if (data?.v !== 1 || data.srt !== srt || !Array.isArray(data.topics)) return null;
    const out: Record<number, Level> = {};
    let count = 0;
    for (const t of data.topics) {
      if (!t || typeof t !== 'object' || !Array.isArray((t as { lines?: unknown }).lines)) continue;
      for (const entry of (t as { lines: unknown[] }).lines) {
        if (!entry || typeof entry !== 'object') continue;
        const { line, start, level } = entry as { line?: unknown; start?: unknown; level?: unknown };
        if (
          typeof line !== 'number'
          || !Number.isInteger(line)
          || line < 0
          || line >= lines.length
          || typeof start !== 'number'
          || Math.abs(lines[line].startTime - start) >= 0.01
          || !isCefrLevel(level)
        ) continue;
        if (out[line] === undefined) {
          out[line] = level;
          count++;
        }
      }
    }
    return count > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * 合并单集每句等级：`<id>.levels.json` 优先（保留 'x' 与 CEFR），缺失行再回退到 `<id>.topics.json` 的句级等级。
 * 两者均无任何信息时返回 null。
 */
export function mergeLineLevels(
  lineCount: number,
  levelsCache: readonly (string | null)[] | null | undefined,
  topicLevels: Readonly<Record<number, Level>> | null | undefined,
): (string | null)[] | null {
  if (lineCount <= 0) return null;
  const hasTopic = !!topicLevels && Object.keys(topicLevels).length > 0;
  if (!levelsCache && !hasTopic) return null;
  const out: (string | null)[] = new Array(lineCount).fill(null);
  let any = false;
  for (let i = 0; i < lineCount; i++) {
    const primary = levelsCache?.[i];
    if (primary === 'x' || isCefrLevel(primary)) {
      out[i] = primary;
      any = true;
      continue;
    }
    const fallback = topicLevels?.[i];
    if (isCefrLevel(fallback)) {
      out[i] = fallback;
      any = true;
    }
  }
  return any ? out : null;
}

/** 计算话题内各句等级的众数（无任何已知等级时返回 null；并列时取较低 CEFR，保证确定性）。 */
export function dominantTopicLevel(levels: readonly (string | null | undefined)[]): Level | null {
  const counts = new Map<Level, number>();
  for (const lv of levels) {
    if (isCefrLevel(lv)) counts.set(lv, (counts.get(lv) ?? 0) + 1);
  }
  let best: Level | null = null;
  let bestCount = 0;
  for (const lv of LEVELS) {
    const n = counts.get(lv) ?? 0;
    if (n > bestCount) {
      bestCount = n;
      best = lv;
    }
  }
  return best;
}

/** 按目标档位筛出单集里可挑出的行号（豁免行不受影响；不限则返回原列表副本）。 */
export function pickableIndicesByLevel(
  levels: readonly (string | null)[] | null,
  baseEligible: readonly number[],
  exemptSet: ReadonlySet<number>,
  targetLevels: readonly Level[] | null,
): number[] {
  if (!targetLevels) return [...baseEligible];
  return baseEligible.filter(i => exemptSet.has(i) || classifyLineLevel(levels?.[i], targetLevels) !== 'out');
}
