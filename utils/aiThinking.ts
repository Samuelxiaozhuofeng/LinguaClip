// 思考档位（docs/ai-providers.md「思考档位」）：每档（日常快 / 导师 / 批量）存的档位 → 只对白名单模型发顶层 reasoning_effort。
import type { AIConfig } from '../types';
import { tierOf, type AiAnyFeature, type AiTier } from './aiConfig';

export type ThinkingLevel = 'low' | 'medium' | 'high' | 'default';
export const THINKING_LEVELS: ThinkingLevel[] = ['low', 'medium', 'high', 'default'];
export const isThinkingLevel = (v: unknown): v is ThinkingLevel => THINKING_LEVELS.includes(v as ThinkingLevel);

/** A feature follows its tier's level (even with its own model); unset or unknown = low. The AI teacher is always low. */
export const thinkingFor = (feature: AiAnyFeature, config: Pick<AIConfig, 'thinking'>): ThinkingLevel => {
  if (feature === 'teacher') return 'low'; // 写一句的出题与批改: always low, whatever the tier says (docs/expr-write.md)
  const v = config.thinking?.[tierOf(feature)];
  return isThinkingLevel(v) ? v : 'low';
};

/** Settings write: change one tier's level, keep the other tiers' stored values as they are. */
export const withThinkingLevel = (
  thinking: AIConfig['thinking'],
  tier: AiTier,
  level: ThinkingLevel,
): NonNullable<AIConfig['thinking']> => ({ ...thinking, [tier]: level });

type Effort = 'low' | 'medium' | 'high';
const FULL: Record<Effort, Effort> = { low: 'low', medium: 'medium', high: 'high' };
// Providers that only know low / high (medium is folded into high anyway).
const LOW_HIGH: Record<Effort, Effort> = { low: 'low', medium: 'high', high: 'high' };

// A name part ends at the end of the id or at a tag separator: deepseek-flash(-0915 / :free / @001 / .1) yes, deepseek-flashback no.
const SEP = '[-_.:@]';
const fam = (head: string): RegExp => new RegExp(`^(?:${head})(?:$|${SEP})`);

// Checked first, for every family: old Gemini (1.x / 2.x, their -latest too) and non-chat variants as a whole name part.
const EXCLUDED = [
  new RegExp(`^gemini-[0-2](?:$|${SEP})`),
  new RegExp(`(?:^|${SEP})(?:image|tts|live|audio|realtime|embedding|robotics|nano-banana|search|chat)(?:$|${SEP})`),
];

const glmOk = (id: string): boolean => {
  // Minor version may be followed by any separator (glm-5.2.1); a bare major may not take '.', so glm-6.2x never falls back to major 6.
  const m = /^glm-(\d+)(?:\.(\d+)(?=$|[-_.:@])|(?=$|[-_:@]))/.exec(id);
  if (!m) return false;
  const major = Number(m[1]), minor = Number(m[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 2);
};

// Families that accept reasoning_effort, matched on the bare lowercase id. Anything else sends nothing.
const FAMILIES: { test: (id: string) => boolean; map: Record<Effort, Effort> }[] = [
  { test: (id) => fam('gemini-[34]').test(id) || /^gemini-.+-latest$/.test(id), map: FULL },
  { test: (id) => fam('gpt-[56]|gpt-oss').test(id), map: FULL },
  { test: (id) => fam('grok-4\\.\\d+').test(id), map: FULL },
  { test: (id) => fam('deepseek-flash|deepseek-v4').test(id), map: LOW_HIGH },
  { test: (id) => fam('minimax-m[34]|m3\\.1-flash').test(id), map: FULL },
  { test: (id) => fam('qwen4|qwen3\\.8|qwen3\\.6-flash').test(id), map: FULL },
  { test: (id) => fam('kimi-k3').test(id), map: LOW_HIGH },
  { test: glmOk, map: LOW_HIGH },
  { test: (id) => fam('doubao-seed-2').test(id), map: FULL },
];

/** Claude's own API (api.anthropic.com or any *.anthropic.com host, port allowed): never gets reasoning_effort. */
export const isAnthropicHost = (baseUrl: string): boolean => {
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    return host === 'api.anthropic.com' || host.endsWith('.anthropic.com');
  } catch {
    return false;
  }
};

/** What to send as reasoning_effort, or undefined to send nothing (= the request as before this setting). */
export const reasoningEffortFor = (model: string, baseUrl: string, level: ThinkingLevel): Effort | undefined => {
  if (level === 'default' || isAnthropicHost(baseUrl)) return undefined;
  const id = model.trim().toLowerCase().replace(/^.*\//, '');
  if (EXCLUDED.some((re) => re.test(id))) return undefined;
  const f = FAMILIES.find((x) => x.test(id));
  return f ? f.map[level] : undefined;
};

/** The extra chat body field for this feature, or {} (nothing to add). */
export const thinkingExtra = (feature: AiAnyFeature, config: Pick<AIConfig, 'thinking'>, model: string, baseUrl: string): Record<string, unknown> => {
  const effort = reasoningEffortFor(model, baseUrl, thinkingFor(feature, config));
  return effort ? { reasoning_effort: effort } : {};
};

/** The same body without reasoning_effort (the one-time resend after a 400), or null when the body has no such field. */
export const bodyWithoutThinking = (payload: Record<string, unknown>): string | null => {
  if (!('reasoning_effort' in payload)) return null;
  const { reasoning_effort: _dropped, ...plain } = payload;
  return JSON.stringify(plain);
};
