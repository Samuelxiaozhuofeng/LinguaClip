// 句子旁流式 AI 追问（B1.3）：硬控上下文 ≤ 1,200 tokens、最多 6 轮、走 aiStream 快档并支持即刻取消。
import { aiRouter } from './aiConfig';
import { AiError, type ChatMessage, type ChatResult } from './aiClient';
import { streamChat } from './aiStream';
import { visionErrorMeta, visionUiLang } from './aiVisionFormat';
import { estimateTokens } from './aiUsage';
import type { DictLang } from './dictionary';
import { formatVocabStatus, getVocabEntry } from './vocabBrain';

export const MAX_CONTEXT_TOKENS = 1200;
export const MAX_TUTOR_TURNS = 6;
const MAX_CONTEXT_CHARS = MAX_CONTEXT_TOKENS * 4;

export interface TutorContextInput {
  lineText: string;
  before?: string[];
  after?: string[];
  word?: string;
  title?: string;
  lang?: DictLang | null;
  uiLang?: 'zh' | 'en';
  extra?: string;
}

export type TutorTurn = { role: 'user' | 'assistant'; content: string };

export const canAskTutor = (): boolean => aiRouter('tutor') !== null;

export function surroundingLines(
  lines: readonly { text: string }[],
  idx: number,
): { before: string[]; after: string[] } {
  if (idx < 0 || idx >= lines.length) return { before: [], after: [] };
  const before = lines.slice(Math.max(0, idx - 2), idx).map(l => l.text);
  const after = lines.slice(idx + 1, idx + 3).map(l => l.text);
  return { before, after };
}

const cleanInline = (s: string | undefined, maxChars: number): string => {
  if (!s) return '';
  const flat = s.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return maxChars > 1 ? `${flat.slice(0, maxChars - 1)}…` : flat.slice(0, maxChars);
};

/**
 * Pure synchronous context formatter obeying the hard <= 1,200 token budget.
 * Priority: system role > title & language > selected word + vocab status >
 * current sentence > +-1 surrounding lines > +-2 surrounding lines > extra note.
 */
export function formatTutorContext(input: TutorContextInput, vocabStatus = ''): string {
  const ui = input.uiLang === 'en' ? 'en' : 'zh';
  const header = ui === 'en'
    ? 'You are a concise, practical language tutor inside LinguaClip. Answer in English, stay grounded in the current subtitle sentence, and avoid fluff or spoilers.'
    : '你是 LinguaClip 里贴边答疑的语言学习助手。请用简体中文简洁、实用地回答，紧扣当前句子和语境，不废话、不剧透后续剧情。';

  const parts: string[] = [header];
  const metaParts: string[] = [];
  const title = cleanInline(input.title, 80);
  if (title) metaParts.push(ui === 'en' ? `Material: ${title}` : `素材：${title}`);
  if (input.lang) metaParts.push(ui === 'en' ? `Language: ${input.lang}` : `语种：${input.lang}`);
  if (metaParts.length) parts.push(metaParts.join(' | '));

  const word = cleanInline(input.word, 80);
  const status = cleanInline(vocabStatus, 60);
  if (word) {
    const wordLine = ui === 'en'
      ? `Focus word/phrase: ${word}${status ? ` (Learner status: ${status})` : ''}`
      : `关注词/短语：${word}${status ? `（词汇状态：${status}）` : ''}`;
    parts.push(wordLine);
  }

  const remaining = () => MAX_CONTEXT_CHARS - parts.join('\n').length - 1;

  // Current sentence gets first claim on remaining budget (capped to leave room for +-lines if huge).
  const curPrefix = ui === 'en' ? 'Current sentence: ' : '当前句：';
  const curBudget = Math.max(0, remaining() - curPrefix.length);
  const curMax = Math.min(curBudget, Math.max(240, Math.floor(curBudget * 0.65)));
  const curLine = cleanInline(input.lineText, curMax);
  if (curLine && curPrefix.length + curLine.length <= remaining()) {
    parts.push(`${curPrefix}${curLine}`);
  }

  // Up to +-2 surrounding lines (closest +-1 first, then +-2)
  const before2 = (input.before ?? []).filter(Boolean).slice(-2);
  const after2 = (input.after ?? []).filter(Boolean).slice(0, 2);
  const ctxLines: { label: string; text: string }[] = [];
  if (before2.length === 2) {
    ctxLines.push({ label: '-1', text: before2[1] });
    if (after2[0]) ctxLines.push({ label: '+1', text: after2[0] });
    ctxLines.push({ label: '-2', text: before2[0] });
    if (after2[1]) ctxLines.push({ label: '+2', text: after2[1] });
  } else {
    if (before2[0]) ctxLines.push({ label: '-1', text: before2[0] });
    if (after2[0]) ctxLines.push({ label: '+1', text: after2[0] });
    if (after2[1]) ctxLines.push({ label: '+2', text: after2[1] });
  }

  const keptCtx: { order: number; line: string }[] = [];
  const orderMap: Record<string, number> = { '-2': 0, '-1': 1, '+1': 2, '+2': 3 };
  let ctxCharsUsed = 0;
  const ctxHeader = ui === 'en' ? 'Surrounding lines:' : '前后文：';
  const maxPerNeighbor = 320;
  for (const item of ctxLines) {
    const avail = remaining() - (keptCtx.length === 0 ? ctxHeader.length + 1 : 0) - ctxCharsUsed;
    if (avail < 24) break;
    const prefix = `[${item.label}] `;
    const clipped = cleanInline(item.text, Math.min(maxPerNeighbor, avail - prefix.length - 1));
    if (!clipped) continue;
    const formatted = `${prefix}${clipped}`;
    if (formatted.length + 1 > avail) continue;
    keptCtx.push({ order: orderMap[item.label], line: formatted });
    ctxCharsUsed += formatted.length + 1;
  }
  if (keptCtx.length) {
    keptCtx.sort((a, b) => a.order - b.order);
    parts.push(ctxHeader, ...keptCtx.map(x => x.line));
  }

  // Optional reference snippet (e.g. dictionary / breakdown note), only if plenty of room remains.
  if (input.extra) {
    const notePrefix = ui === 'en' ? 'Reference: ' : '参考笔记：';
    const avail = remaining() - notePrefix.length;
    if (avail >= 40) {
      const clipped = cleanInline(input.extra, Math.min(480, avail));
      if (clipped) parts.push(`${notePrefix}${clipped}`);
    }
  }

  let out = parts.join('\n');
  if (estimateTokens(out) > MAX_CONTEXT_TOKENS) {
    out = out.slice(0, MAX_CONTEXT_CHARS);
  }
  return out;
}

/**
 * Async context builder: queries vocabBrain for the selected word (gracefully empty on miss/error)
 * and builds a system prompt strictly <= 1,200 tokens.
 */
export async function buildTutorContext(input: TutorContextInput): Promise<string> {
  const ui = input.uiLang === 'en' ? 'en' : 'zh';
  let status = '';
  if (input.lang && input.word) {
    const entry = await getVocabEntry(input.lang, input.word).catch(() => null);
    status = formatVocabStatus(entry, ui);
  }
  return formatTutorContext(input, status);
}

/**
 * Extract only complete `(user, assistant)` pairs with non-empty content,
 * dropping orphan unanswered `user` turns (e.g. from failed or early-aborted streams)
 * so strict gateways like Claude never receive consecutive `role: 'user'` messages.
 */
export function completedTutorTurns(history: TutorTurn[]): TutorTurn[] {
  const out: TutorTurn[] = [];
  for (let i = 0; i < history.length; i++) {
    const cur = history[i];
    if (cur.role !== 'user' || !cur.content.trim()) continue;
    const next = history[i + 1];
    if (next && next.role === 'assistant' && next.content.trim()) {
      out.push(cur, next);
      i++;
    }
  }
  return out;
}

/**
 * Trim conversation history to at most `maxTurns` (6) turns by dropping the oldest turns first.
 * Each turn is a user prompt (plus its assistant reply when present).
 */
export function trimTutorHistory(history: TutorTurn[], maxTurns = MAX_TUTOR_TURNS): TutorTurn[] {
  if (maxTurns <= 0) return [];
  const clean = history.filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');
  const groups: TutorTurn[][] = [];
  for (const msg of clean) {
    if (msg.role === 'user') {
      groups.push([msg]);
    } else if (
      groups.length > 0 &&
      groups[groups.length - 1].length === 1 &&
      groups[groups.length - 1][0].role === 'user'
    ) {
      groups[groups.length - 1].push(msg);
    } else {
      groups.push([msg]);
    }
  }
  return groups.slice(-maxTurns).flat();
}

export function buildTutorMessages(
  systemContext: string,
  history: TutorTurn[],
  question: string,
): ChatMessage[] {
  const q = question.trim();
  const pairs = completedTutorTurns(history);
  const turns = q
    ? [...trimTutorHistory(pairs, MAX_TUTOR_TURNS - 1), { role: 'user' as const, content: q }]
    : trimTutorHistory(pairs, MAX_TUTOR_TURNS);
  return [{ role: 'system', content: systemContext }, ...turns];
}

export async function askTutorStream(opts: {
  context: TutorContextInput;
  history: TutorTurn[];
  question: string;
  signal?: AbortSignal;
  onDelta?: (chunk: string) => void;
}): Promise<ChatResult> {
  const lang = visionUiLang(opts.context.uiLang);
  const makeAborted = () => {
    const meta = visionErrorMeta('aborted', lang);
    return new AiError(meta.code, meta.message, meta.status, 'aborted', meta.detail);
  };
  if (opts.signal?.aborted) throw makeAborted();
  const systemContext = await buildTutorContext(opts.context);
  if (opts.signal?.aborted) throw makeAborted();
  const messages = buildTutorMessages(systemContext, opts.history, opts.question);
  return streamChat({
    feature: 'tutor',
    messages,
    signal: opts.signal,
    onDelta: opts.onDelta,
    uiLang: lang,
  });
}

export function tutorQuickPrompts(hasWord: boolean, uiLang: 'zh' | 'en'): string[] {
  if (uiLang === 'en') {
    return hasWord
      ? [
          'How is this word used in this sentence?',
          'What are natural everyday alternatives?',
          'Give me 2 short everyday example sentences.',
        ]
      : [
          'Break down the grammar and nuance of this line.',
          'How would a native speaker say this more casually?',
          'Any cultural or tone nuance I should notice?',
        ];
  }
  return hasWord
    ? [
        '这个词在这句里怎么用、带什么语气？',
        '还有哪些更常见或地道的替换说法？',
        '结合日常场景给我造两个短例句。',
      ]
    : [
        '帮我拆一下这句的语法结构和语气。',
        '有没有更口语、更简单的同义表达？',
        '这句里有什么容易听错或文化上的细节？',
      ];
}
