// 本地 AI 用量账本：按本机自然日 × 功能记录最近 60 天 token 用量与每日软上限判定。
import type { AIConfig } from '../types';
import type { AiAnyFeature } from './aiConfig';

export const USAGE_STORAGE_KEY = 'linguaclip_ai_usage';

const KEEP_DAYS = 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface UsageBucket {
  input: number;
  output: number;
  calls: number;
  est: boolean;
}

export interface MonthUsage {
  input: number;
  output: number;
  total: number;
  calls: number;
  est: boolean;
  byFeature: Record<string, { input: number; output: number; calls: number }>;
}

type UsageLedger = Record<string, Record<string, UsageBucket>>;

const pad2 = (n: number): string => String(n).padStart(2, '0');

const dayKey = (now: number): string => {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const cutoffKey = (now: number): string => {
  const d = new Date(now);
  d.setDate(d.getDate() - (KEEP_DAYS - 1));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const cleanCount = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

const normalizeBucket = (v: unknown): UsageBucket | null => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return {
    input: cleanCount(o.input),
    output: cleanCount(o.output),
    calls: cleanCount(o.calls),
    est: !!o.est,
  };
};

const readLedger = (): UsageLedger => {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(USAGE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: UsageLedger = {};
    for (const [date, byFeat] of Object.entries(parsed as Record<string, unknown>)) {
      if (!DATE_RE.test(date) || !byFeat || typeof byFeat !== 'object' || Array.isArray(byFeat)) continue;
      const cleanDay: Record<string, UsageBucket> = {};
      for (const [feat, rawBucket] of Object.entries(byFeat as Record<string, unknown>)) {
        const b = normalizeBucket(rawBucket);
        if (b) cleanDay[feat] = b;
      }
      if (Object.keys(cleanDay).length > 0) out[date] = cleanDay;
    }
    return out;
  } catch {
    return {};
  }
};

export const estimateTokens = (text: string): number =>
  text ? Math.ceil(text.length / 4) : 0;

export const recordUsage = (
  feature: AiAnyFeature,
  usage: { input: number; output: number; est?: boolean },
  now = Date.now(),
): void => {
  try {
    if (typeof localStorage === 'undefined') return;
    const ledger = readLedger();
    const today = dayKey(now);
    const cutoff = cutoffKey(now);
    const day = ledger[today] ?? (ledger[today] = {});
    const prev = day[feature] ?? { input: 0, output: 0, calls: 0, est: false };
    day[feature] = {
      input: prev.input + cleanCount(usage.input),
      output: prev.output + cleanCount(usage.output),
      calls: prev.calls + 1,
      est: prev.est || !!usage.est,
    };
    const pruned: UsageLedger = {};
    for (const [date, buckets] of Object.entries(ledger)) {
      if (date >= cutoff) pruned[date] = buckets;
    }
    localStorage.setItem(USAGE_STORAGE_KEY, JSON.stringify(pruned));
  } catch {
    /* ignore storage quota / unavailable errors */
  }
};

export const getTodayTokens = (now = Date.now()): number => {
  const day = readLedger()[dayKey(now)];
  if (!day) return 0;
  let total = 0;
  for (const b of Object.values(day)) total += b.input + b.output;
  return total;
};

export const getMonthUsage = (now = Date.now()): MonthUsage => {
  const monthPrefix = dayKey(now).slice(0, 7);
  const ledger = readLedger();
  let input = 0, output = 0, calls = 0, est = false;
  const byFeature: Record<string, { input: number; output: number; calls: number }> = {};
  for (const [date, day] of Object.entries(ledger)) {
    if (date.slice(0, 7) !== monthPrefix) continue;
    for (const [feat, b] of Object.entries(day)) {
      input += b.input;
      output += b.output;
      calls += b.calls;
      if (b.est) est = true;
      const prev = byFeature[feat] ?? { input: 0, output: 0, calls: 0 };
      byFeature[feat] = {
        input: prev.input + b.input,
        output: prev.output + b.output,
        calls: prev.calls + b.calls,
      };
    }
  }
  return { input, output, total: input + output, calls, est, byFeature };
};

export const isOverDailyCap = (config?: AIConfig, now = Date.now()): boolean => {
  const cap = config?.dailyTokenCap;
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return false;
  return getTodayTokens(now) >= cap;
};

export const clearUsage = (): void => {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(USAGE_STORAGE_KEY);
  } catch {
    /* ignore */
  }
};
