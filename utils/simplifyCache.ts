// 阅读器单段「简化版」临时内存缓存（B1.3）：仅驻留当前会话内存，不进 IndexedDB/同步，绝不改动原文。
import { chat } from './aiClient';
import type { DictLang } from './dictionary';

const MAX_CACHE_ENTRIES = 200;
const cache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();

const keyOf = (recordId: string, lineId: number, text: string): string =>
  `${recordId}\0${lineId}\0${text}`;

const setBounded = (key: string, value: string): void => {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
    else break;
  }
};

export const getSimplified = (recordId: string, lineId: number, text: string): string | null =>
  cache.get(keyOf(recordId, lineId, text)) ?? null;

export const clearSimplifyCache = (recordId?: string): void => {
  if (!recordId) {
    cache.clear();
    return;
  }
  const prefix = `${recordId}\0`;
  for (const k of cache.keys()) {
    if (k.startsWith(prefix)) cache.delete(k);
  }
};

const stripWrap = (raw: string): string =>
  raw
    .replace(/^```[\w-]*\s*|\s*```$/g, '')
    .replace(/^["'「『]|["'」』]$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

export async function simplifyLine(opts: {
  recordId: string;
  lineId: number;
  text: string;
  lang?: DictLang | null;
  signal?: AbortSignal;
}): Promise<string> {
  const key = keyOf(opts.recordId, opts.lineId, opts.text);
  const hit = cache.get(key);
  if (hit) return hit;

  const running = inflight.get(key);
  if (running) return running;

  const langHint = opts.lang ? ` (${opts.lang})` : '';
  const job = chat({
    feature: 'rewrite',
    signal: opts.signal,
    messages: [
      {
        role: 'system',
        content: `Rewrite the learner's subtitle line into a simpler, clearer, everyday version in the SAME language${langHint}. Preserve the original meaning faithfully. Output ONLY the simplified sentence with no explanation, quotes, or markdown.`,
      },
      { role: 'user', content: opts.text },
    ],
  }).then(res => {
    const clean = stripWrap(res.content);
    if (clean) setBounded(key, clean);
    return clean;
  }).finally(() => {
    if (inflight.get(key) === job) inflight.delete(key);
  });

  inflight.set(key, job);
  return job;
}
