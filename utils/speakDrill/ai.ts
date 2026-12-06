// 开口练 AI 能力：挑中句子补译、场景扩词/精排、AI 编口语短句 + Edge TTS、AI 点评。
// 所有 AI 调用走 utils/aiClient.ts（快档 feature: 'speak'），计入 aiUsage；都只在用户点了才发，属主动操作，
// 不受每日用量上限拦（docs/ai-providers.md）。提示句与点评说明跟界面语言（提示词在 ./aiPrompts.ts）。
import { translateSelectedLines } from '../../pro/transPrep';
import { AiError, chat, type ChatOptions, type ChatResult } from '../aiClient';
import { aiRouter } from '../aiConfig';
import * as Desktop from '../desktop';
import { getLang, t, type Lang } from '../i18n';
import { voicePairFor } from '../speech';
import { commentPrompt, expandScenePrompt, generateScenePrompt, hintMaxLen, pictureHintsPrompt } from './aiPrompts';
import type { DrillComment, DrillItem, TranslateSelectedLines } from './contract';
import { storedAiToDrillItem, type StoredAiDrillItem } from './schedule';
import { appendSpeakAiItems } from './store';

const AI_TIMEOUT_MS = 25_000;
const SCENE_RERANK_MIN = 5;
const SCENE_RERANK_MAX = 10;

export interface SpeakAiDeps {
  runChat?: (opts: ChatOptions) => Promise<ChatResult>;
  hasAi?: () => boolean;
  /** 界面语言（默认 getLang()）：决定提示句 / 点评说明用中文还是英文。 */
  uiLang?: Lang;
  translateLines?: TranslateSelectedLines;
  synthesizeLine?: (id: string, text: string, voice: string) => Promise<string | undefined>;
  trashFile?: (path: string) => Promise<void>;
  saveAiItems?: (items: StoredAiDrillItem[]) => Promise<void>;
  now?: () => number;
}

function assertAiReady(deps: SpeakAiDeps): void {
  const ready = deps.hasAi ? deps.hasAi() : !!aiRouter('speak');
  if (!ready) throw new AiError('no_config', 'AI provider not configured');
}

const uiOf = (deps: SpeakAiDeps): Lang => deps.uiLang ?? getLang();

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AiError('aborted', 'Request aborted');
}

function extractJsonObject(content: string): Record<string, unknown> {
  const fence = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : content;
  const match = body.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('no JSON object');
  const parsed = JSON.parse(match[0]);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad JSON shape');
  return parsed as Record<string, unknown>;
}

const cleanStr = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** 只给缺提示的句子按集分组补译成界面语言（调用 pro/transPrep 的 translateSelectedLines）；失败的句子被剔除。
 *  用户点开开口练才发：background:false，不受每日用量上限拦。 */
export async function fillMissingZhImpl(
  items: DrillItem[],
  signal?: AbortSignal,
  deps: SpeakAiDeps = {},
): Promise<DrillItem[]> {
  checkAborted(signal);
  const byVideo = new Map<string, Set<number>>();
  const pictures: DrillItem[] = [];
  for (const it of items) {
    if (it.zh !== null) continue;
    if (it.kind === 'picture') {
      pictures.push(it);
      continue;
    }
    if (!it.videoId || it.lineIndex === undefined) continue;
    const set = byVideo.get(it.videoId) ?? new Set<number>();
    set.add(it.lineIndex);
    byVideo.set(it.videoId, set);
  }
  if (byVideo.size === 0 && pictures.length === 0) return items.filter(it => it.zh !== null && it.zh.trim().length > 0);

  const runTranslate = deps.translateLines ?? translateSelectedLines;
  const to = uiOf(deps) === 'en' ? 'en' : 'zh';
  const translatedByVideo = new Map<string, Record<number, string>>();

  await Promise.all(
    [...byVideo.entries()].map(async ([videoId, indexSet]) => {
      try {
        const res = await runTranslate(videoId, [...indexSet].sort((a, b) => a - b), {
          ...(signal ? { signal } : {}),
          background: false,
          to,
        });
        if (res && typeof res === 'object') translatedByVideo.set(videoId, res);
      } catch (err) {
        if (signal?.aborted || (err instanceof AiError && err.code === 'aborted')) throw err;
        console.error('[speakDrill] translateSelectedLines failed for', videoId, err);
      }
    }),
  );

  const pictureHints = pictures.length ? await fillPictureHints(pictures, signal, deps) : new Map<string, string>();

  checkAborted(signal);
  const out: DrillItem[] = [];
  for (const it of items) {
    if (it.zh !== null) {
      if (it.zh.trim()) out.push(it);
      continue;
    }
    if (it.kind === 'picture') {
      const zh = pictureHints.get(it.key);
      if (zh) out.push({ ...it, zh });
      continue;
    }
    if (!it.videoId || it.lineIndex === undefined) continue;
    const zh = translatedByVideo.get(it.videoId)?.[it.lineIndex]?.trim();
    if (zh) out.push({ ...it, zh });
  }
  return out;
}

/** 图片词例句的提示（旧句意是另一种界面语言时）：一次快档调用，只在本轮内存里用、不写回；失败的句子剔除。 */
async function fillPictureHints(
  pictures: DrillItem[],
  signal: AbortSignal | undefined,
  deps: SpeakAiDeps,
): Promise<Map<string, string>> {
  const hints = new Map<string, string>();
  const ui = uiOf(deps);
  try {
    const { content } = await (deps.runChat ?? chat)({
      feature: 'speak',
      messages: [{ role: 'user', content: pictureHintsPrompt(pictures.map(p => p.text), ui) }],
      signal,
      timeoutMs: AI_TIMEOUT_MS,
      retries: 1,
    });
    const data = extractJsonObject(content);
    const list = Array.isArray(data.hints) ? data.hints : [];
    pictures.forEach((p, i) => {
      const h = cleanStr(list[i], hintMaxLen(ui));
      if (h) hints.set(p.key, h);
    });
  } catch (err) {
    if (signal?.aborted || (err instanceof AiError && err.code === 'aborted')) throw err;
    console.error('[speakDrill] picture hints failed', err);
  }
  return hints;
}

/** 快档扩词：把用户的自由场景描述扩展为目标语高频口语词/短语 + 中文检索词。 */
export async function expandSceneWithAi(
  query: string,
  lang: string,
  signal?: AbortSignal,
  deps: SpeakAiDeps = {},
): Promise<{ target: string[]; zh: string[] }> {
  checkAborted(signal);
  assertAiReady(deps);
  const runChat = deps.runChat ?? chat;
  const prompt = expandScenePrompt(query, lang, uiOf(deps));

  const { content } = await runChat({
    feature: 'speak',
    messages: [{ role: 'user', content: prompt }],
    signal,
    timeoutMs: AI_TIMEOUT_MS,
    retries: 1,
  });
  const data = extractJsonObject(content);
  const target = Array.isArray(data.target)
    ? data.target.map(s => cleanStr(s, 40)).filter(Boolean).slice(0, 24)
    : [];
  const zh = Array.isArray(data.zh)
    ? data.zh.map(s => cleanStr(s, 20)).filter(Boolean).slice(0, 14)
    : [];
  return { target, zh };
}

/** 快档精排：从本地初筛出的 30–50 句候选里挑出 5–10 句最贴合场景、最适合开口练的句子。 */
export async function rerankSceneWithAi(
  query: string,
  lang: string,
  candidates: DrillItem[],
  signal?: AbortSignal,
  deps: SpeakAiDeps = {},
): Promise<DrillItem[]> {
  if (candidates.length <= SCENE_RERANK_MIN) return candidates;
  checkAborted(signal);
  assertAiReady(deps);
  const runChat = deps.runChat ?? chat;
  const pool = candidates.slice(0, 50);
  const rows = pool.map((c, i) => `${i}\t${c.text}${c.zh ? `\t(${c.zh})` : ''}`).join('\n');
  const prompt = `场景：「${query}」（目标语言：${lang}）。
下面是从用户素材库初筛出的候选台词，每行格式为「编号<TAB>原文<TAB>(中文)」。
请从中挑出 ${SCENE_RERANK_MIN} 到 ${SCENE_RERANK_MAX} 句最贴合「${query}」场景、最自然地道、最值得开口复述的句子，按贴合度从高到低排序。
只输出 JSON：{"indices":[0,3,5]}，只填编号整数，不要输出其他文字。

${rows}`;

  const { content } = await runChat({
    feature: 'speak',
    messages: [{ role: 'user', content: prompt }],
    signal,
    timeoutMs: AI_TIMEOUT_MS,
    retries: 1,
  });
  const data = extractJsonObject(content);
  if (!Array.isArray(data.indices)) return pool.slice(0, 8);
  const seen = new Set<number>();
  const picked: DrillItem[] = [];
  for (const raw of data.indices) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw >= pool.length || seen.has(raw)) continue;
    seen.add(raw);
    picked.push(pool[raw]);
    if (picked.length >= SCENE_RERANK_MAX) break;
  }
  return picked.length ? picked : pool.slice(0, 8);
}

/** Rust `cache::valid_id` 只认十六进制与连字符（≤80 字符）；用标准 UUID 避免 tts_article 拒收。 */
export function makeAiAudioId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${hex(4)}-${hex(12)}`;
}

async function defaultSynthesizeLine(id: string, text: string, voice: string): Promise<string | undefined> {
  try {
    const res = await Desktop.ttsArticle(id, [text], voice);
    return res?.audioPath || undefined;
  } catch {
    return undefined;
  }
}

/** AI 编句 + Edge TTS：为某个场景生成 6–8 句短口语（1–2 句、带中文），只存开口练数据，永不写 VideoRecord/ReviewCard。 */
export async function generateSceneImpl(
  query: string,
  lang: string,
  signal?: AbortSignal,
  deps: SpeakAiDeps = {},
): Promise<DrillItem[]> {
  const group = query.trim();
  if (!group) return [];
  checkAborted(signal);
  assertAiReady(deps);
  const runChat = deps.runChat ?? chat;
  const prompt = generateScenePrompt(group, lang, uiOf(deps));

  const { content } = await runChat({
    feature: 'speak',
    messages: [{ role: 'user', content: prompt }],
    signal,
    timeoutMs: AI_TIMEOUT_MS,
    retries: 1,
  });
  checkAborted(signal);

  const data = extractJsonObject(content);
  const rawItems = Array.isArray(data.items) ? data.items : [];
  const parsed: { text: string; zh: string }[] = [];
  const seen = new Set<string>();
  const hintMax = hintMaxLen(uiOf(deps));
  for (const row of rawItems) {
    if (!row || typeof row !== 'object') continue;
    const text = cleanStr((row as Record<string, unknown>).text, 220);
    const zh = cleanStr((row as Record<string, unknown>).zh, hintMax);
    if (!text || !zh) continue;
    const norm = text.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    parsed.push({ text, zh });
    if (parsed.length >= 8) break;
  }
  if (!parsed.length) throw new Error('AI returned no valid drill sentences');

  const now = (deps.now ?? Date.now)();
  const [voice] = voicePairFor(lang);
  const synth = deps.synthesizeLine ?? defaultSynthesizeLine;
  const prefix = now.toString(36);
  const rand = Math.random().toString(36).slice(2, 6);

  const trash = deps.trashFile ?? Desktop.trashFile;
  const createdAudioPaths: string[] = [];

  // 逐句合成单句 MP3（并发 2），单句失败时静默退回无 audioPath（前端改用系统朗读）。
  const stored: StoredAiDrillItem[] = new Array(parsed.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < parsed.length) {
      const i = cursor++;
      if (signal?.aborted) return;
      const itemId = `${prefix}_${rand}_${i}`;
      let audioPath: string | undefined;
      try {
        audioPath = await synth(makeAiAudioId(), parsed[i].text, voice);
      } catch {
        audioPath = undefined;
      }
      if (audioPath) createdAudioPaths.push(audioPath);
      if (signal?.aborted) return;
      stored[i] = {
        id: itemId,
        lang,
        text: parsed[i].text,
        zh: parsed[i].zh,
        aiGroup: group,
        ...(audioPath ? { audioPath } : {}),
        createdAt: now,
      };
    }
  };
  await Promise.all([worker(), worker()]);
  if (signal?.aborted) {
    const unique = [...new Set(createdAudioPaths)];
    await Promise.all(unique.map(p => Promise.resolve(trash(p)).catch(() => {})));
    checkAborted(signal);
  }

  const finalStored = stored.filter(Boolean);
  await (deps.saveAiItems ?? appendSpeakAiItems)(finalStored).catch(console.error);
  return finalStored.map(s => storedAiToDrillItem(s, 'ai'));
}

/** AI 点评：快档、~250 token，严格输出 verdict + 大白话点评 + 1 个可立刻套用的地道短语及中文。 */
export async function commentOnImpl(
  item: DrillItem,
  said: string,
  signal?: AbortSignal,
  deps: SpeakAiDeps = {},
): Promise<DrillComment> {
  checkAborted(signal);
  assertAiReady(deps);
  const runChat = deps.runChat ?? chat;
  const cleanSaid = said.trim();
  const prompt = commentPrompt(item.lang, item.zh, item.text, cleanSaid, uiOf(deps));

  const { content } = await runChat({
    feature: 'speak',
    messages: [{ role: 'user', content: prompt }],
    signal,
    timeoutMs: AI_TIMEOUT_MS,
    retries: 1,
  });
  const data = extractJsonObject(content);
  const rawVerdict = cleanStr(data.verdict, 16).toLowerCase();
  const verdict: DrillComment['verdict'] =
    rawVerdict === 'natural' || rawVerdict === 'stiff' || rawVerdict === 'off' ? rawVerdict : 'stiff';
  const note = cleanStr(data.note, 160) || t('speakDrillCard.commentFallback');
  const phrase = cleanStr(data.phrase, 120) || item.text;
  const phraseZh = cleanStr(data.phraseZh, 60);
  return { verdict, note, phrase, phraseZh };
}
