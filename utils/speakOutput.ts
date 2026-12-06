// 学后 3 分钟输出闭环（B2.3，默认关闭）：挑 2～3 个本集关键词口头/打字复述，
// 再用短语造句 → 快档模型只给 1 处最地道改法 + Edge TTS 跟读（仅用户主动点击才存卡）。
import type { Subtitle, VideoRecord } from '../types';
import { chat, type ChatMessage, type ChatOptions, type ChatResult } from './aiClient';
import { estimateTokens } from './aiUsage';
import type { DictLang } from './dictionary';
import { lemmatizeTokens } from './lemmatize';
import * as Review from './review';
import { parseSRT } from './srtParser';
import { saveWordGuarded, type WordSaveOutcome } from './storyStudio';

export interface SpeakFeedback {
  natural: string;
  why: string;
}

export interface SpeakFeedbackResult extends SpeakFeedback {
  usage: { input: number; output: number; est: boolean };
}

export interface SpeakOutputDeps {
  runChat?: (opts: ChatOptions) => Promise<ChatResult>;
}

const escHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Pick 2–3 episode keywords/phrases for Step 1 retell & Step 2 sentence making. */
export function pickOutputPrompts(opts: {
  keywords?: readonly string[];
  phrases?: readonly string[];
  looked?: readonly { word: string; line: Subtitle }[];
  lines?: readonly Subtitle[];
  lang?: DictLang | null;
  limit?: number;
}): { keywords: string[]; phrases: string[] } {
  const limit = Math.max(1, opts.limit ?? 3);
  const seen = new Set<string>();
  const keywords: string[] = [];
  const push = (list: string[], raw: string, max: number) => {
    if (list.length >= max) return;
    const clean = raw.trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) return;
    seen.add(key);
    list.push(clean);
  };

  for (const k of opts.keywords ?? []) push(keywords, k, limit);
  for (const w of opts.looked ?? []) push(keywords, w.word, limit);
  if (keywords.length < limit && opts.lines?.length) {
    const lang = opts.lang ?? 'en';
    const text = opts.lines.map(l => l.text).join(' ');
    for (const tok of lemmatizeTokens(text, lang, { unique: true })) {
      if (tok.length >= 4 || lang === 'ja') push(keywords, tok, limit);
    }
  }

  const phraseSeen = new Set<string>();
  const phrases: string[] = [];
  const addPhrase = (raw: string) => {
    const clean = raw.trim();
    const key = clean.toLowerCase();
    if (!clean || phraseSeen.has(key) || phrases.length >= 5) return;
    phraseSeen.add(key);
    phrases.push(clean);
  };
  for (const p of opts.phrases ?? []) addPhrase(p);
  for (const k of keywords) addPhrase(k);

  return { keywords, phrases };
}

/** Build fast-tier AI prompt asking for ONLY 1 most natural improvement (no 0–100 score!). */
export function buildSpeakFeedbackMessages(
  sentence: string,
  phrase: string,
  lang: string,
  uiLang: 'zh' | 'en' = 'zh',
): ChatMessage[] {
  const explainLang = uiLang === 'en' ? 'English' : 'Simplified Chinese';
  const sys = [
    'You are a concise, encouraging language coach.',
    'Give ONLY ONE most natural way a native speaker would say the learner’s sentence, plus ONE short sentence explaining why.',
    'Do NOT give scores, ratings, or long lists.',
    `Write "why" in ${explainLang}. Reply strictly as JSON: {"natural":"...","why":"..."}.`,
  ].join(' ');
  const user = [
    `Target language: ${lang || 'same as learner sentence'}`,
    phrase.trim() ? `Target phrase: ${phrase.trim()}` : '',
    `Learner sentence: ${sentence.trim()}`,
  ].filter(Boolean).join('\n');
  return [{ role: 'system', content: sys }, { role: 'user', content: user }];
}

export function estimateSpeakTokens(
  sentence: string,
  phrase: string,
  lang: string,
  uiLang: 'zh' | 'en' = 'zh',
): number {
  const msgs = buildSpeakFeedbackMessages(sentence, phrase, lang, uiLang);
  return estimateTokens(msgs.map(m => m.content).join('\n')) + 120;
}

/** Parse `{ natural, why }` strictly from fast-tier AI response. */
export function parseSpeakFeedback(raw: string): SpeakFeedback | null {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
      const natural = typeof parsed.natural === 'string' ? parsed.natural.trim() : '';
      const why = typeof parsed.why === 'string' ? parsed.why.trim() : '';
      if (natural) return { natural, why };
    } catch { /* fall through */ }
  }
  return null;
}

/** Request ONLY 1 most natural improvement from fast-tier AI (`feature: 'speak'`). */
export async function requestSpeakFeedback(
  opts: {
    sentence: string;
    phrase?: string;
    lang?: string;
    uiLang?: 'zh' | 'en';
    signal?: AbortSignal;
  },
  deps: SpeakOutputDeps = {},
): Promise<SpeakFeedbackResult> {
  const sentence = opts.sentence.trim();
  if (!sentence) throw new Error('speak:empty');
  const runChat = deps.runChat ?? chat;
  const messages = buildSpeakFeedbackMessages(sentence, opts.phrase ?? '', opts.lang ?? '', opts.uiLang ?? 'zh');
  const res = await runChat({
    feature: 'speak',
    messages,
    json: true,
    temperature: 0.4,
    signal: opts.signal,
  });
  const parsed = parseSpeakFeedback(res.content);
  if (!parsed) throw new Error('speak:bad_response');
  return { ...parsed, usage: res.usage };
}

function findMatchingSubtitleSpan(
  phrase: string,
  lines?: readonly Subtitle[],
  subtitleText?: string,
  phraseLine?: number,
): { start: number; end: number } {
  const needle = phrase.trim().toLowerCase();
  const full = subtitleText ? parseSRT(subtitleText) : [];
  // The phrase's own line first (a favourite line can merely contain the same words), then text matches.
  if (phraseLine !== undefined && Number.isInteger(phraseLine) && phraseLine >= 0 && phraseLine < full.length) {
    const byLine = full[phraseLine];
    if (byLine.endTime > byLine.startTime) return { start: byLine.startTime, end: byLine.endTime };
  }
  if (needle) {
    for (const pool of [lines ?? [], full]) {
      const exact = pool.find(l => l.endTime > l.startTime && l.text.toLowerCase().includes(needle));
      if (exact) return { start: exact.startTime, end: exact.endTime };
    }
  }
  // Unmatched phrase saves as a silent text card (cardHasAudio treats end <= start as silent).
  return { start: 0, end: 0 };
}

/** Explicit-click-only save of the learner's improved sentence as a word card (respects generated guard). */
export async function saveSpeakCard(opts: {
  record: Pick<VideoRecord, 'id' | 'videoFileName' | 'generated'> & { subtitleText?: string };
  phrase: string;
  phraseLine?: number;
  userSentence: string;
  feedback: SpeakFeedback;
  lang?: DictLang | null;
  lines?: readonly Subtitle[];
}): Promise<WordSaveOutcome> {
  const trimmedPhrase = opts.phrase.trim();
  const word = (trimmedPhrase || opts.feedback.natural.split(/\s+/).slice(0, 4).join(' ')).trim();
  const definition = `<b>${escHtml(word)}</b><br/>${escHtml(opts.feedback.natural)}`;
  const span = findMatchingSubtitleSpan(word, opts.lines, opts.record.subtitleText, trimmedPhrase ? opts.phraseLine : undefined);
  const existingId = Review.wordCardId(opts.record.id, span.start, word);
  if (await Review.getCard(existingId)) return 'already_exists';
  return saveWordGuarded({
    ref: {
      videoId: opts.record.id,
      videoName: opts.record.videoFileName,
      text: opts.feedback.natural,
      start: span.start,
      end: span.end,
    },
    word,
    definition,
    example: opts.userSentence.trim(),
    ai: opts.feedback.why,
    generated: opts.record.generated,
    lang: opts.lang,
  });
}
