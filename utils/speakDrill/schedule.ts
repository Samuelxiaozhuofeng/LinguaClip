// 开口练排期、键名与数据结构纯逻辑（Leitner 1/3/7/21 天逐级升档、2000 条上限裁剪、按 videoId 清理）。
import type { DrillComment, DrillItem, DrillRating } from './contract';
import { t } from '../i18n';

export const DAY_MS = 86_400_000;
export const LEITNER_DAYS = [1, 3, 7, 21] as const;
export const MAX_SCHED_ENTRIES = 2000;
export const MAX_NOTES_PER_KEY = 20;

export interface SpeakSchedEntry {
  box: number;
  dueAt: number;
  lastAt: number;
}

export interface StoredAiDrillItem {
  id: string;
  lang: string;
  text: string;
  zh: string;
  aiGroup: string;
  audioPath?: string;
  createdAt: number;
}

export interface StoredDrillNote {
  verdict: DrillComment['verdict'];
  note: string;
  phrase: string;
  phraseZh: string;
  at: number;
}

export type SpeakSchedMap = Record<string, SpeakSchedEntry>;
export type SpeakExcludedMap = Record<string, number>;
export type SpeakNotesMap = Record<string, StoredDrillNote[]>;

/** 素材句键：与 utils/reviewSchedule.ts 的 lineCardId 保持一致。 */
export const lineDrillKey = (videoId: string, start: number): string =>
  `${videoId}|${start.toFixed(2)}`;

/** AI 句键。 */
export const aiDrillKey = (id: string): string => `ai:${id}`;

/** Leitner 1 / 3 / 7 / 21 天排期：1 → 1 天，2 → 3 天，3/4 → 逐级升档（绝不一步跳满 21 天）。 */
export function nextScheduleEntry(
  prev: SpeakSchedEntry | undefined,
  rating: DrillRating,
  now = Date.now(),
): SpeakSchedEntry {
  let box: number;
  if (rating === 1) {
    box = 0;
  } else if (rating === 2) {
    box = 1;
  } else {
    const base = prev ? Math.max(0, Math.min(LEITNER_DAYS.length - 1, prev.box)) : 0;
    box = Math.min(LEITNER_DAYS.length - 1, base + 1);
  }
  const days = LEITNER_DAYS[box];
  return { box, dueAt: now + days * DAY_MS, lastAt: now };
}

export const isSchedDue = (entry: SpeakSchedEntry | undefined, now = Date.now()): boolean =>
  !!entry && entry.dueAt <= now;

/** 超过上限按最近练过时间（lastAt）保留最新的 max 条。 */
export function pruneSchedule(entries: SpeakSchedMap, max = MAX_SCHED_ENTRIES): SpeakSchedMap {
  const keys = Object.keys(entries);
  if (keys.length <= max) return entries;
  keys.sort((a, b) => (entries[b]?.lastAt ?? 0) - (entries[a]?.lastAt ?? 0));
  const out: SpeakSchedMap = {};
  for (let i = 0; i < max; i++) {
    const k = keys[i];
    out[k] = entries[k];
  }
  return out;
}

/** 清除某个 videoId 前缀的所有键，返回是否实际删掉了条目。 */
export function stripVideoPrefix<T>(
  map: Record<string, T>,
  videoId: string,
): { next: Record<string, T>; removed: boolean } {
  const prefix = `${videoId}|`;
  let removed = false;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) {
    if (k.startsWith(prefix)) {
      removed = true;
    } else {
      next[k] = v;
    }
  }
  return { next, removed };
}

/** 将持久化的 AI 句转换为 DrillItem（绝不带 videoId / 不进复习卡）。 */
export function storedAiToDrillItem(s: StoredAiDrillItem, reason: 'ai' | 'due' = 'ai'): DrillItem {
  return {
    key: aiDrillKey(s.id),
    kind: 'ai',
    reason,
    reasonLabel: s.aiGroup,
    lang: s.lang,
    text: s.text,
    zh: s.zh,
    sourceTitle: s.aiGroup,
    aiGroup: s.aiGroup,
    ...(s.audioPath ? { audioPath: s.audioPath } : {}),
  };
}

/** 将 AI 点评格式化为可追加到 ReviewCard.ai 备注栏的简短纯文本。 */
export function formatCommentNote(c: DrillComment): string {
  const verdict = t(
    c.verdict === 'natural'
      ? 'speakDrillCard.noteVerdictNatural'
      : c.verdict === 'stiff'
        ? 'speakDrillCard.noteVerdictStiff'
        : 'speakDrillCard.noteVerdictOff',
  );
  const parts = [`${t('speakDrillCard.notePrefix', { verdict })} ${c.note.trim()}`];
  const phrase = c.phrase.trim();
  if (phrase) {
    const meaning = c.phraseZh.trim();
    parts.push(
      meaning
        ? t('speakDrillCard.noteBetterPhraseWithMeaning', { phrase, meaning })
        : t('speakDrillCard.noteBetterPhrase', { phrase }),
    );
  }
  return parts.join('\n');
}
