// AI 素材工坊（B2.3）：手动触发用生词编故事或 A/B 双人对话、本地 lemmatize 覆盖校验、
// Edge TTS 双声线合成（403/PWA 优雅降级纯文本）以及 generated: true 防 FSRS 污染守卫。
import type { VideoRecord } from '../types';
import { chat, type ChatMessage, type ChatOptions, type ChatResult } from './aiClient';
import { estimateTokens } from './aiUsage';
import { articleToSrt } from './articleSplit';
import * as Desktop from './desktop';
import type { TtsArticleProgress, TtsArticleResult } from './desktop';
import type { DictLang } from './dictionary';
import { saveVideoToDB } from './fileSystemAccess';
import { detectLang } from './langDetect';
import { lemmatize, lemmatizeTokens } from './lemmatize';
import * as Review from './review';
import type { LineRef, ReviewCard } from './review';
import { voicePairFor } from './speech';
import { parseSRT } from './srtParser';
import { getLibraryFilter, saveLibraryFilter } from './storage';
import { bumpTs } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { getAllVideoRecords } from './videoStorage';
import { inferVideoLang, type VocabEntry } from './vocabBrain';
import { invalidateWordsCache } from './wordTimes';

export type StoryMode = 'story' | 'dialogue';
export type WordSaveOutcome = 'saved' | 'already_exists';

export interface StudioTargetWord {
  word: string;
  lemma: string;
  reason: 'blindspot' | 'due' | 'hard' | 'learning';
}

export interface StudioTargetsResult {
  targets: StudioTargetWord[];
  topic: string;
}

export interface DialogueTurn {
  speaker: 'A' | 'B';
  text: string;
  voice: string;
}

export interface CoverageReport {
  targets: string[];
  hit: string[];
  missed: string[];
  ratio: number;
}

export interface StoryEstimate {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface StoryGenerateResult {
  record: VideoRecord;
  title: string;
  mode: StoryMode;
  text: string;
  turns: DialogueTurn[];
  coverage: CoverageReport;
  audioReady: boolean;
  audioFallbackReason?: string;
  usage: { input: number; output: number; est: boolean };
}

export interface StoryStudioDeps {
  runChat?: (opts: ChatOptions) => Promise<ChatResult>;
  synthesize?: (
    id: string,
    lines: string[],
    voice: string,
    rate: string,
    onProgress?: (p: TtsArticleProgress) => void,
    voices?: string[],
  ) => Promise<TtsArticleResult>;
  writeWords?: (id: string, text: string) => Promise<void>;
  saveRecord?: (record: VideoRecord) => Promise<void>;
}

const LANG_NAMES: Record<string, string> = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German',
  it: 'Italian', pt: 'Portuguese', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', no: 'Norwegian',
};

const safeStem = (title: string): string => {
  const cleaned = title.replace(/[/\\\0:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return !cleaned || cleaned === '.' || cleaned === '..' ? 'AI Story' : cleaned;
};

// --- Hard Anti-FSRS-Pollution Word Card Guard (for generated: true materials) ---

/** True when the deck already holds a real-source word card matching `word` (surface or lemma). */
export function hasRealSourceWordCard(
  cards: readonly Pick<ReviewCard, 'deck' | 'word' | 'videoId'>[],
  word: string,
  lang?: DictLang | null,
  generatedVideoIds?: ReadonlySet<string>,
): boolean {
  const trimmed = word.trim();
  if (!trimmed) return false;
  const normTarget = trimmed.toLowerCase();
  const lemmaTarget = lang ? lemmatize(trimmed, lang) : '';
  for (const c of cards) {
    if (c.deck !== 'word' || !c.word) continue;
    if (generatedVideoIds?.has(c.videoId)) continue;
    const cw = c.word.trim();
    if (!cw) continue;
    if (cw.toLowerCase() === normTarget) return true;
    if (lang && lemmaTarget && lemmatize(cw, lang) === lemmaTarget) return true;
  }
  return false;
}

/**
 * Guarded word-card writer: when `generated === true`, refuses to overwrite or duplicate
 * any word that already has a real-source word card (`'already_exists'`), preserving real examples.
 */
export async function saveWordGuarded(opts: {
  ref: LineRef;
  word: string;
  definition: string;
  example?: string;
  ai?: string;
  generated?: boolean;
  lang?: DictLang | null;
  ifNewOnly?: boolean;
  writers?: {
    addWord?: typeof Review.addWord;
    addWordIfNew?: typeof Review.addWordIfNew;
    getAllCards?: typeof Review.getAllCards;
    getAllRecords?: typeof getAllVideoRecords;
  };
}): Promise<WordSaveOutcome> {
  const getAllCardsFn = opts.writers?.getAllCards ?? Review.getAllCards;
  const getAllRecordsFn = opts.writers?.getAllRecords ?? getAllVideoRecords;
  if (opts.generated) {
    const [cards, records] = await Promise.all([
      typeof getAllCardsFn === 'function' ? getAllCardsFn().catch(() => [] as ReviewCard[]) : Promise.resolve([] as ReviewCard[]),
      typeof getAllRecordsFn === 'function' ? getAllRecordsFn().catch(() => [] as VideoRecord[]) : Promise.resolve([] as VideoRecord[]),
    ]);
    const genIds = new Set<string>([opts.ref.videoId]);
    for (const r of records) if (r.generated) genIds.add(r.id);
    if (hasRealSourceWordCard(cards, opts.word, opts.lang, genIds)) {
      return 'already_exists';
    }
  }
  if (opts.ifNewOnly) {
    const fn = opts.writers?.addWordIfNew ?? Review.addWordIfNew;
    await fn(opts.ref, opts.word, opts.definition);
  } else {
    const fn = opts.writers?.addWord ?? Review.addWord;
    await fn(opts.ref, opts.word, opts.definition, opts.example ?? '', opts.ai ?? '');
  }
  return 'saved';
}

// --- Local Target Picker (8–12 recent hard / due / listen-blindspot words + latest topic) ---

function cardMatchesLang(card: ReviewCard, lang: DictLang, recordLangs: Map<string, DictLang>): boolean {
  const known = recordLangs.get(card.videoId);
  if (known) return known === lang;
  const guessed = detectLang([card.text, card.word ?? '']);
  return guessed ? guessed === lang : false;
}

/** Locally pick 8–12 target words prioritizing listen blindspots (r===3 && l===1), due cards, hard cards, and learning words. */
export function pickStudioTargets(
  lang: DictLang,
  cards: readonly ReviewCard[],
  vocabEntries: Readonly<Record<string, VocabEntry>>,
  recentRecords: readonly VideoRecord[],
  opts: { now?: number; min?: number; max?: number } = {},
): StudioTargetsResult {
  const now = opts.now ?? Date.now();
  const max = Math.max(1, opts.max ?? 12);
  const recordLangs = new Map<string, DictLang>();
  for (const r of recentRecords) {
    const rl = inferVideoLang(r);
    if (rl) recordLangs.set(r.id, rl);
  }

  const realRecords = recentRecords
    .filter(r => !r.generated && !r.importJob)
    .sort((a, b) => (b.lastPracticed || b.dateAdded) - (a.lastPracticed || a.dateAdded));
  const topic = realRecords.find(r => recordLangs.get(r.id) === lang)?.displayName
    ?? realRecords[0]?.displayName
    ?? '';

  const picked: StudioTargetWord[] = [];
  const seen = new Set<string>();
  const add = (word: string, reason: StudioTargetWord['reason']) => {
    if (picked.length >= max) return;
    const clean = word.trim();
    if (!clean) return;
    const lemma = lemmatize(clean, lang) || clean.toLowerCase();
    if (!lemma || seen.has(lemma)) return;
    seen.add(lemma);
    picked.push({ word: clean, lemma, reason });
  };

  // 1. Listen blindspots (r === 3 && l === 1), newest miss first.
  const blindspots = Object.entries(vocabEntries)
    .filter(([, e]) => e[0] === 3 && e[3] === 1)
    .sort((a, b) => (b[1][4] - a[1][4]) || (a[0] < b[0] ? -1 : 1));
  for (const [lemma] of blindspots) add(lemma, 'blindspot');

  // 2. Due word cards in this language (most lapses / lowest stability / earliest due first).
  const langWordCards = cards.filter(c => c.deck === 'word' && !!c.word && Review.inReview(c) && cardMatchesLang(c, lang, recordLangs));
  const dueCards = langWordCards
    .filter(c => Review.isDue(c, now))
    .sort((a, b) => (b.fsrs.lapses - a.fsrs.lapses) || (a.fsrs.stability - b.fsrs.stability) || (a.fsrs.due - b.fsrs.due));
  for (const c of dueCards) add(c.word!, 'due');

  // 3. Hard / struggling word cards (lapses > 0 or high difficulty or low stability).
  const hardCards = langWordCards
    .filter(c => c.fsrs.lapses > 0 || c.fsrs.difficulty >= 6 || c.fsrs.stability < 7)
    .sort((a, b) => (b.fsrs.lapses - a.fsrs.lapses) || (b.fsrs.difficulty - a.fsrs.difficulty) || (b.createdAt - a.createdAt));
  for (const c of hardCards) add(c.word!, 'hard');

  // 4. Other learning / missed-by-ear / looked-up vocab entries & remaining word cards.
  const learningEntries = Object.entries(vocabEntries)
    .filter(([, e]) => e[0] === 2 || e[3] === 1 || e[0] === 1)
    .sort((a, b) => (Math.max(b[1][1], b[1][4]) - Math.max(a[1][1], a[1][4])) || (a[0] < b[0] ? -1 : 1));
  for (const [lemma] of learningEntries) add(lemma, 'learning');
  for (const c of langWordCards) add(c.word!, 'learning');

  return { targets: picked, topic };
}

// --- Prompt, Token Estimation, Dialogue Parser & Local Coverage Validator ---

export function buildStoryMessages(
  lang: DictLang,
  targets: readonly string[],
  topic: string,
  mode: StoryMode,
): ChatMessage[] {
  const langName = LANG_NAMES[lang] ?? lang;
  const formatInstr = mode === 'dialogue'
    ? 'Write a natural two-host podcast dialogue (10 to 14 short turns). Every line in "body" MUST start with "A: " or "B: " alternating speakers.'
    : 'Write a natural short story (8 to 12 concise spoken sentences, one sentence per line in "body").';
  const sys = [
    `You write concise, natural ${langName} listening practice materials.`,
    formatInstr,
    'Weave EVERY target word naturally into the text (inflected forms are fine).',
    'No translations, no explanations, no markdown. Reply strictly as JSON: {"title":"...","body":"..."}.',
  ].join(' ');
  const user = [
    `Language: ${langName}`,
    topic.trim() ? `Topic / inspired by: ${topic.trim()}` : 'Topic: everyday life',
    `Target words (${targets.length}): ${targets.join(', ')}`,
  ].join('\n');
  return [{ role: 'system', content: sys }, { role: 'user', content: user }];
}

export function estimateStoryTokens(
  lang: DictLang,
  targets: readonly string[],
  topic: string,
  mode: StoryMode,
): StoryEstimate {
  const msgs = buildStoryMessages(lang, targets, topic, mode);
  const promptTokens = estimateTokens(msgs.map(m => m.content).join('\n'));
  const outputTokens = mode === 'dialogue' ? 420 : 320;
  return { promptTokens, outputTokens, totalTokens: promptTokens + outputTokens };
}

const SPEAKER_RE = /^(?:\*\*)?(?:(?:speaker|host)\s*)?([AB])(?:\*\*)?\s*[:：]\s*(.+)$/i;

/** Parse A/B dual-host dialogue lines and assign alternating Edge neural voices via `voicePairFor`. */
export function parseDialogueLines(body: string, lang: string): DialogueTurn[] {
  const [voiceA, voiceB] = voicePairFor(lang);
  const rawLines = body.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const turns: DialogueTurn[] = [];
  let nextFallback: 'A' | 'B' = 'A';
  for (const raw of rawLines) {
    const m = SPEAKER_RE.exec(raw);
    if (m) {
      const speaker = m[1].toUpperCase() === 'B' ? 'B' : 'A';
      const text = m[2].trim();
      if (!text) continue;
      turns.push({ speaker, text, voice: speaker === 'A' ? voiceA : voiceB });
      nextFallback = speaker === 'A' ? 'B' : 'A';
    } else {
      const speaker = nextFallback;
      turns.push({ speaker, text: raw, voice: speaker === 'A' ? voiceA : voiceB });
      nextFallback = speaker === 'A' ? 'B' : 'A';
    }
  }
  return turns;
}

/** Locally check which target words appear in `text` via `lemmatize` (zero AI retries). */
export function checkTargetCoverage(
  text: string,
  targets: readonly string[],
  lang: DictLang,
): CoverageReport {
  const cleanTargets = targets.map(t => t.trim()).filter(Boolean);
  if (cleanTargets.length === 0) return { targets: [], hit: [], missed: [], ratio: 1 };

  const textLemmas = new Set(lemmatizeTokens(text, lang, { includeStopwords: true, unique: true }));
  const lowerText = text.toLowerCase();
  const hit: string[] = [];
  const missed: string[] = [];

  for (const word of cleanTargets) {
    const trimmed = word.trim();
    const lower = trimmed.toLowerCase();
    let matched = false;
    if (/\s/.test(trimmed)) {
      if (lowerText.includes(lower)) {
        matched = true;
      } else {
        const parts = lemmatizeTokens(trimmed, lang, { includeStopwords: true, unique: true });
        matched = parts.length > 0 && parts.every(p => textLemmas.has(p));
      }
    } else {
      const lemma = lemmatize(trimmed, lang);
      if (lemma && textLemmas.has(lemma)) matched = true;
      else if (lang === 'ja' && text.includes(trimmed)) matched = true;
      else if (lowerText.includes(lower) && new RegExp(`(^|[^\\p{L}\\p{N}])${lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}\\p{N}]|$)`, 'u').test(lowerText)) {
        matched = true;
      }
    }
    if (matched) hit.push(word);
    else missed.push(word);
  }
  return { targets: cleanTargets, hit, missed, ratio: hit.length / cleanTargets.length };
}

export function parseStoryResponse(raw: string, fallbackTitle: string): { title: string; body: string } {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(stripped.slice(start, end + 1)) as { title?: unknown; body?: unknown; text?: unknown; lines?: unknown };
      const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : fallbackTitle;
      const body = typeof parsed.body === 'string' && parsed.body.trim()
        ? parsed.body.trim()
        : typeof parsed.text === 'string' && parsed.text.trim()
          ? parsed.text.trim()
          : Array.isArray(parsed.lines)
            ? parsed.lines.filter((x): x is string => typeof x === 'string').join('\n').trim()
            : '';
      if (body) return { title, body };
    } catch { /* fall back to plain text */ }
  }
  return { title: fallbackTitle, body: stripped };
}

/**
 * Manual-trigger-only AI Story Studio pipeline:
 * 1) Calls fast-tier `chat({ feature: 'story' })` ONCE (never silently retries on coverage).
 * 2) Locally validates target-word coverage via `lemmatize`.
 * 3) Synthesizes via `ttsArticle` (alternating VOICES / VOICES_B for A/B dialogue) into
 *    `mediaKind: 'audio', generated: true`, gracefully falling back to pure-text
 *    `mediaKind: 'article', generated: true` on PWA or Edge TTS failure.
 */
export async function generateStoryMaterial(
  opts: {
    lang: DictLang;
    targets: readonly string[];
    topic?: string;
    mode: StoryMode;
    signal?: AbortSignal;
    onTtsProgress?: (p: TtsArticleProgress) => void;
  },
  deps: StoryStudioDeps = {},
): Promise<StoryGenerateResult> {
  const runChat = deps.runChat ?? chat;
  const synthesize = deps.synthesize ?? Desktop.ttsArticle;
  const writeWords = deps.writeWords ?? ((id: string, text: string) => Desktop.writeCacheText(id, 'words', text));
  const saveRecord = deps.saveRecord ?? saveVideoToDB;

  const topic = (opts.topic ?? '').trim();
  const messages = buildStoryMessages(opts.lang, opts.targets, topic, opts.mode);
  const res = await runChat({
    feature: 'story',
    messages,
    json: true,
    temperature: 0.7,
    signal: opts.signal,
  });

  const fallbackTitle = topic || (opts.mode === 'dialogue' ? 'AI Dialogue' : 'AI Story');
  const { title, body } = parseStoryResponse(res.content, fallbackTitle);
  if (!body.trim()) throw new Error('story:empty');

  const coverage = checkTargetCoverage(body, opts.targets, opts.lang);
  const [voiceA] = voicePairFor(opts.lang);
  const turns: DialogueTurn[] = opts.mode === 'dialogue'
    ? parseDialogueLines(body, opts.lang)
    : articleToSrt(body).lines.map(text => ({ speaker: 'A', text, voice: voiceA }));
  const lines = turns.map(t => t.text).filter(Boolean);
  if (lines.length === 0) throw new Error('story:empty');

  const id = crypto.randomUUID();
  const now = Date.now();
  const stem = safeStem(title);
  let audioReady = false;
  let audioFallbackReason: string | undefined;
  let audioPath: string | undefined;
  let createdAudioPath: string | undefined;
  let wordsWritten = false;
  let subtitleText = '';
  let totalSubtitles = lines.length;

  const cleanupArtifacts = async () => {
    const desk = Desktop as Partial<typeof Desktop> & { deleteCacheTexts?: (i: string) => Promise<void> };
    const tasks: Promise<unknown>[] = [];
    if (createdAudioPath && typeof desk.trashFile === 'function') {
      tasks.push(desk.trashFile(createdAudioPath).catch(() => {}));
    }
    createdAudioPath = undefined;
    if (wordsWritten) {
      wordsWritten = false;
      if (typeof desk.deleteCacheTexts === 'function') tasks.push(desk.deleteCacheTexts(id).catch(() => {}));
      else if (typeof desk.cacheFilePath === 'function' && typeof desk.trashFile === 'function') {
        tasks.push(desk.cacheFilePath(id, 'words').then(p => desk.trashFile!(p)).catch(() => {}));
      }
      invalidateWordsCache(id);
    }
    if (tasks.length > 0) await Promise.allSettled(tasks);
  };

  if (opts.signal?.aborted) throw new Error('aborted');

  try {
    const voices = turns.map(t => t.voice);
    const ttsRes = await synthesize(id, lines, voiceA, '+0%', opts.onTtsProgress, voices);
    if (ttsRes?.audioPath) createdAudioPath = ttsRes.audioPath;
    if (opts.signal?.aborted) { await cleanupArtifacts(); throw new Error('aborted'); }
    const parsedSubs = parseSRT(ttsRes.srt);
    if (!ttsRes.audioPath || parsedSubs.length === 0) throw new Error('tts:empty_result');
    audioReady = true;
    audioPath = ttsRes.audioPath;
    subtitleText = ttsRes.srt;
    totalSubtitles = parsedSubs.length;
    const mappedWords = Array.isArray(ttsRes.words)
      ? ttsRes.words
          .filter(x => x && typeof x.word === 'string' && Number.isFinite(x.start) && Number.isFinite(x.end))
          .map(x => ({ w: x.word, from: Math.round(x.start * 1000), to: Math.round(x.end * 1000) }))
      : [];
    if (mappedWords.length > 0) {
      try {
        await writeWords(id, JSON.stringify(mappedWords));
        wordsWritten = true;
        invalidateWordsCache(id);
      } catch (e) { console.error(e); }
    }
  } catch (err) {
    await cleanupArtifacts();
    if (opts.signal?.aborted) throw new Error('aborted');
    // PWA (tts:unsupported), Edge 403, or offline: gracefully degrade to pure-text generated article.
    audioReady = false;
    audioPath = undefined;
    audioFallbackReason = err instanceof Error ? err.message : String(err);
    const fallback = articleToSrt(lines.join('\n'));
    subtitleText = fallback.srt;
    totalSubtitles = fallback.lines.length;
  }

  if (opts.signal?.aborted) { await cleanupArtifacts(); throw new Error('aborted'); }

  const record: VideoRecord = {
    id, displayName: title, videoFileName: audioReady ? `${stem}.mp3` : `${stem}.txt`, subtitleFileName: '', subtitleText,
    ...(audioPath ? { videoPath: audioPath } : {}),
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles, completionRate: 0,
    dateAdded: now, lastPracticed: now, totalPracticeTime: 0,
    mediaKind: audioReady ? 'audio' : 'article', generated: true, lang: opts.lang,
    subsAt: bumpTs(0, now), subsBy: getSyncDeviceId(),
  };

  try {
    await saveRecord(record);
  } catch (err) {
    await cleanupArtifacts();
    throw err;
  }
  try {
    const filter = getLibraryFilter();
    // Generated audio stories have no `podcast` field, so they belong under 'video' (not 'podcast').
    if (filter !== 'all' && ((audioReady && filter !== 'video') || (!audioReady && filter !== 'article'))) {
      saveLibraryFilter('all');
    }
  } catch { /* ignore in test environments without storage */ }

  return {
    record, title, mode: opts.mode, text: body, turns, coverage,
    audioReady, audioFallbackReason, usage: res.usage,
  };
}
