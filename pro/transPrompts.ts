// AI prompt construction & chat request helpers for full-episode and selected-line translations.
import { AiError, chat } from '../utils/aiClient';
import { extractLines } from '../utils/aiDrills';
import type { TransTo } from '../utils/transCache';

const REQUEST_TIMEOUT_MS = 90_000;
const SELECTED_TIMEOUT_MS = 45_000;

// Throws when the payload is not a lines array of the right length (batch retry).
export function parseTransResponse(content: string, n: number): (string | null)[] {
  const lines = extractLines(content);
  if (lines.length !== n) throw new Error('lines length mismatch');
  return lines.map(l => (typeof l === 'string' && l.trim() ? l.trim() : null));
}

export function transPrompt(texts: string[], to: TransTo): string {
  const lang = to === 'zh' ? '简体中文' : 'English';
  return `下面是一段视频的连续字幕，共 ${texts.length} 句，每行是「序号<TAB>原文」。请把每句翻译成${lang}，给语言学习者对照理解用：意思准确、口语自然，结合上下文，不加解释。

只输出 JSON：{"lines":["…","…",...]}
- lines 的长度必须等于 ${texts.length}，第 n 项是第 n 句的译文。
- JSON 以外不要输出任何文字。

${texts.map((t, i) => `${i}\t${t.replace(/\s+/g, ' ')}`).join('\n')}`;
}

export function selectedTransPrompt(texts: readonly string[], indices: readonly number[], to: TransTo): string {
  const lang = to === 'zh' ? '简体中文' : 'English';
  const items = indices.map((idx, k) => {
    const ctx: string[] = [];
    if (idx - 2 >= 0) ctx.push(`  [前文] ${texts[idx - 2].replace(/\s+/g, ' ')}`);
    if (idx - 1 >= 0) ctx.push(`  [前文] ${texts[idx - 1].replace(/\s+/g, ' ')}`);
    const target = `${k}\t${texts[idx].replace(/\s+/g, ' ')}`;
    return ctx.length ? `${ctx.join('\n')}\n${target}` : target;
  });
  return `下面是从视频字幕里挑出的 ${indices.length} 句（标注 [前文] 的行仅作只读语境，不要翻译它们）。请只把带「序号<TAB>原文」的这 ${indices.length} 句翻译成${lang}，给语言学习者看意思练口语用：意思准确、口语自然，结合前文语境，不加解释。

只输出 JSON：{"lines":["…","…",...]}
- lines 的长度必须等于 ${indices.length}，第 n 项只对应序号 n 那一句的译文（不含 [前文]）。
- JSON 以外不要输出任何文字。

${items.join('\n\n')}`;
}

export const skipOuterRetry = (err: unknown): boolean =>
  err instanceof AiError && (err.code === 'no_config' || err.code === 'daily_cap' || err.code === 'aborted' || err.code === 'http');

export function defaultTransTo(): TransTo {
  try {
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('linguaclip_lang') : null;
    if (stored === 'en' || stored === 'zh') return stored;
  } catch { /* ignore */ }
  if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }
  return 'zh';
}

export async function askBatchTrans(texts: string[], to: TransTo): Promise<(string | null)[]> {
  const { content } = await chat({
    feature: 'translate',
    messages: [{ role: 'user', content: transPrompt(texts, to) }],
    timeoutMs: REQUEST_TIMEOUT_MS,
    retries: 1,
  });
  return parseTransResponse(content, texts.length);
}

export async function askSelectedTrans(
  texts: readonly string[],
  indices: readonly number[],
  to: TransTo,
  opts: { signal?: AbortSignal; background: boolean },
): Promise<(string | null)[]> {
  const { content } = await chat({
    feature: 'speak',
    messages: [{ role: 'user', content: selectedTransPrompt(texts, indices, to) }],
    timeoutMs: SELECTED_TIMEOUT_MS,
    signal: opts.signal,
    background: opts.background,
    retries: 1,
  });
  return parseTransResponse(content, indices.length);
}
