// 跨素材旧原声重遇倒排索引（懒构建，每词保留最多 5 条不同素材的真实原句，优先卡片/收藏句，零 Tauri 依赖）。
import type { VideoRecord } from '../types';
import type { DictLang } from './dictionary';
import { getAllVideosFromDB, subscribeVideos } from './fileSystemAccess';
import { jaReady, subscribeJa } from './japanese';
import { detectLang } from './langDetect';
import { lemmatize, lemmatizeTokens } from './lemmatize';
import * as ReviewMod from './review';
import type { Clip, ReviewCard } from './review';
import { parseSRT } from './srtParser';
import { getCrossAppear } from './storage';
import { inferVideoLang } from './vocabBrain';

export interface CrossAppearance {
  videoId: string;
  videoName: string;
  text: string;
  start: number;
  end: number;
  hasCard: boolean;
  clip?: Clip;
  videoPath?: string;
}

export interface CrossAppearIndex {
  byKey: Map<string, CrossAppearance[]>;
  /** Short orphan cards from deleted videos whose language couldn't be determined by >=3 stopwords. */
  unresolvedLatinCards: { cand: CrossAppearance; word?: string }[];
}

const MAX_STORED_PER_LEMMA = 8;
const DEFAULT_LIMIT = 5;
const HAS_KANA = /[\u3040-\u30ff]/;
const LATIN_LANGS: DictLang[] = ['en', 'es', 'fr', 'de', 'no'];

const scoreOf = (a: CrossAppearance): number =>
  (a.hasCard ? 4 : 0) + (a.clip ? 2 : 0) + (a.videoPath ? 1 : 0);

function addCandidate(
  buckets: Map<string, Map<string, CrossAppearance>>,
  key: string,
  cand: CrossAppearance,
): void {
  let byVideo = buckets.get(key);
  if (!byVideo) { byVideo = new Map(); buckets.set(key, byVideo); }
  const sourceKey = cand.videoId || `orphan:${cand.videoName}:${cand.text.slice(0, 32)}`;
  const prev = byVideo.get(sourceKey);
  if (!prev || scoreOf(cand) > scoreOf(prev)) {
    if (byVideo.size < MAX_STORED_PER_LEMMA || prev) {
      byVideo.set(sourceKey, cand);
    } else {
      let worstKey = '', worstScore = Infinity;
      for (const [k, v] of byVideo) {
        const s = scoreOf(v);
        if (s < worstScore) { worstScore = s; worstKey = k; }
      }
      if (worstKey && scoreOf(cand) > worstScore) {
        byVideo.delete(worstKey);
        byVideo.set(sourceKey, cand);
      }
    }
  }
}

/** Pure inverted-index builder over `videos` and `cards` (prioritizing saved/review cards). */
export function buildCrossAppearIndex(videos: VideoRecord[], cards: ReviewCard[]): CrossAppearIndex {
  const buckets = new Map<string, Map<string, CrossAppearance>>();
  const unresolvedLatinCards: { cand: CrossAppearance; word?: string }[] = [];
  const videoById = new Map<string, VideoRecord>();
  const videoLangById = new Map<string, DictLang>();
  const generatedIds = new Set<string>();

  for (const v of videos) {
    if (v.generated) { generatedIds.add(v.id); continue; }
    if (v.importJob) continue;
    videoById.set(v.id, v);
    const l = inferVideoLang(v);
    if (l) videoLangById.set(v.id, l);
  }

  // Group orphan cards by videoId so multiple cards from one deleted video vote on language together.
  const orphanTextsByVideo = new Map<string, string[]>();
  for (const c of cards) {
    if (c.videoId && generatedIds.has(c.videoId)) continue;
    if (c.videoId && !videoLangById.has(c.videoId)) {
      orphanTextsByVideo.set(c.videoId, [...(orphanTextsByVideo.get(c.videoId) ?? []), c.text]);
    }
  }
  for (const [vid, texts] of orphanTextsByVideo) {
    const l = detectLang(texts) ?? (texts.some(t => HAS_KANA.test(t)) ? 'ja' : null);
    if (l) videoLangById.set(vid, l);
  }

  // 1. Index cards first (review cards & bookmarks carry priority + survive video deletion with clips).
  for (const c of cards) {
    if (!c.text.trim()) continue;
    if (c.videoId && generatedIds.has(c.videoId)) continue;
    const rec = c.videoId ? videoById.get(c.videoId) : undefined;
    const cand: CrossAppearance = {
      videoId: c.videoId,
      videoName: rec?.displayName || c.videoName || '',
      text: c.text.trim(),
      start: c.start,
      end: c.end,
      hasCard: true,
      ...(c.clip ? { clip: c.clip } : {}),
      ...(rec?.videoPath || c.videoPath ? { videoPath: rec?.videoPath ?? c.videoPath } : {}),
    };
    const lang = (c.videoId ? videoLangById.get(c.videoId) : undefined)
      ?? detectLang([c.text, c.word ?? ''])
      ?? (HAS_KANA.test(c.text) || (c.word && HAS_KANA.test(c.word)) ? 'ja' : null);
    if (!lang) {
      unresolvedLatinCards.push({ cand, word: c.word });
      continue;
    }
    const lemmas = new Set<string>(lemmatizeTokens(c.text, lang, { unique: true }));
    if (c.word) { const wl = lemmatize(c.word, lang); if (wl) lemmas.add(wl); }
    for (const lemma of lemmas) addCandidate(buckets, `${lang}\0${lemma}`, cand);
  }

  // 2. Index subtitle lines from local videos / podcasts / articles (excluding AI-generated materials).
  for (const v of videos) {
    if (v.importJob || v.generated || !v.subtitleText) continue;
    const lang = videoLangById.get(v.id);
    if (!lang) continue;
    let lines;
    try { lines = parseSRT(v.subtitleText); } catch { continue; }
    for (const line of lines) {
      if (!line.text.trim()) continue;
      const lemmas = lemmatizeTokens(line.text, lang, { unique: true });
      if (lemmas.length === 0) continue;
      const cand: CrossAppearance = {
        videoId: v.id,
        videoName: v.displayName,
        text: line.text.trim(),
        start: line.startTime,
        end: line.endTime,
        hasCard: false,
        ...(v.videoPath ? { videoPath: v.videoPath } : {}),
      };
      for (const lemma of lemmas) addCandidate(buckets, `${lang}\0${lemma}`, cand);
    }
  }

  const byKey = new Map<string, CrossAppearance[]>();
  for (const [key, byVideo] of buckets) {
    const sorted = Array.from(byVideo.values()).sort(
      (a, b) => scoreOf(b) - scoreOf(a) || (a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0),
    );
    byKey.set(key, sorted);
  }
  return { byKey, unresolvedLatinCards };
}

export interface CrossAppearExcludeLine {
  text: string;
  start?: number;
}

/** Query up to `limit` (default 5) distinct-source real sentences for `(lang, word)`. */
export function queryCrossAppearIndex(
  index: CrossAppearIndex,
  lang: DictLang,
  word: string,
  excludeVideoId?: string,
  limit = DEFAULT_LIMIT,
  excludeLine?: CrossAppearExcludeLine,
): CrossAppearance[] {
  const lemma = lemmatize(word, lang);
  if (!lemma) return [];
  const candidates: CrossAppearance[] = [...(index.byKey.get(`${lang}\0${lemma}`) ?? [])];
  if (lang !== 'ja') {
    for (const item of index.unresolvedLatinCards) {
      const hitWord = item.word && lemmatize(item.word, lang) === lemma;
      if (hitWord || lemmatizeTokens(item.cand.text, lang, { unique: true }).includes(lemma)) {
        candidates.push(item.cand);
      }
    }
  }
  const exText = excludeLine?.text.trim() ?? '';
  const inferredExcludeIds = new Set<string>(excludeVideoId ? [excludeVideoId] : []);
  if (!excludeVideoId && exText) {
    for (const r of candidates) {
      if (r.videoId && r.text === exText && (excludeLine?.start === undefined || Math.abs(r.start - excludeLine.start) < 0.1)) {
        inferredExcludeIds.add(r.videoId);
      }
    }
  }
  const merged = new Map<string, CrossAppearance>();
  for (const r of candidates) {
    if (r.videoId && inferredExcludeIds.has(r.videoId)) continue;
    if (!r.videoId && exText && r.text === exText) continue;
    const src = r.videoId || `orphan:${r.videoName}:${r.text.slice(0, 32)}`;
    const prev = merged.get(src);
    if (!prev || scoreOf(r) > scoreOf(prev)) merged.set(src, r);
  }
  return Array.from(merged.values())
    .sort((a, b) => scoreOf(b) - scoreOf(a) || (a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0))
    .slice(0, limit);
}

/** Direct pure query over provided `videos` & `cards` (used in unit tests). */
export function findCrossAppearancesInData(
  lang: DictLang,
  word: string,
  videos: VideoRecord[],
  cards: ReviewCard[],
  excludeVideoId?: string,
  limit = DEFAULT_LIMIT,
  excludeLine?: CrossAppearExcludeLine,
): CrossAppearance[] {
  return queryCrossAppearIndex(buildCrossAppearIndex(videos, cards), lang, word, excludeVideoId, limit, excludeLine);
}

// --- Lazy cached index over local IndexedDB ---

let cachedIndex: CrossAppearIndex | null = null;
let cachedJaReady: boolean | null = null;
let cachedVideos: VideoRecord[] = [];
let cachedCards: ReviewCard[] = [];
let cachedVideosSig = '';
let cachedCardsSig = '';
let videosDirty = true;
let cardsDirty = true;
let buildCount = 0;
let building: Promise<CrossAppearIndex> | null = null;

const videosSignature = (videos: VideoRecord[]): string =>
  videos
    .filter(v => !v.importJob && !v.generated)
    .map(v => `${v.id}\0${v.displayName}\0${v.lang ?? ''}\0${v.videoPath ?? ''}\0${v.subsAt ?? 0}\0${v.subtitleText?.length ?? 0}`)
    .sort()
    .join('\n');

const cardsSignature = (cards: ReviewCard[]): string =>
  cards
    .map(c => `${c.id}\0${c.videoId}\0${c.text}\0${c.word ?? ''}\0${c.clip?.file ?? ''}\0${c.videoPath ?? ''}`)
    .sort()
    .join('\n');

export function getCrossAppearBuildCount(): number { return buildCount; }
export function invalidateCrossAppearIndex(): void {
  cachedIndex = null; cachedJaReady = null;
  cachedVideos = []; cachedCards = [];
  cachedVideosSig = ''; cachedCardsSig = '';
  videosDirty = true; cardsDirty = true;
}
ReviewMod.subscribeCards?.(() => { cardsDirty = true; });
subscribeVideos(() => { videosDirty = true; });
subscribeJa(invalidateCrossAppearIndex);

async function getLazyIndex(): Promise<CrossAppearIndex> {
  const jaNow = jaReady();
  if (cachedIndex && cachedJaReady === jaNow && !videosDirty && !cardsDirty) return cachedIndex;
  building ??= (async () => {
    const needFull = !cachedIndex || cachedJaReady !== jaNow;
    const readV = needFull || videosDirty;
    const readC = needFull || cardsDirty;
    videosDirty = false;
    cardsDirty = false;
    const [videos, cards] = await Promise.all([
      readV ? getAllVideosFromDB().catch(() => [] as VideoRecord[]) : Promise.resolve(cachedVideos),
      readC ? (ReviewMod.getAllCards ? ReviewMod.getAllCards() : Promise.resolve([] as ReviewCard[])).catch(() => [] as ReviewCard[]) : Promise.resolve(cachedCards),
    ]);
    const vList = videos as VideoRecord[];
    const vSig = readV ? videosSignature(vList) : cachedVideosSig;
    const cSig = readC ? cardsSignature(cards) : cachedCardsSig;
    cachedVideos = vList;
    cachedCards = cards;
    if (!needFull && cachedIndex && vSig === cachedVideosSig && cSig === cachedCardsSig) {
      return cachedIndex;
    }
    cachedVideosSig = vSig;
    cachedCardsSig = cSig;
    cachedIndex = buildCrossAppearIndex(vList, cards);
    cachedJaReady = jaReady();
    buildCount++;
    return cachedIndex;
  })().finally(() => { building = null; });
  return building;
}

/** Lazily query up to 5 distinct-source cross-appearances from local library & cards. */
export async function findCrossAppearances(
  lang: DictLang | null,
  word: string,
  excludeVideoId?: string,
  limit = DEFAULT_LIMIT,
  excludeLine?: CrossAppearExcludeLine,
): Promise<CrossAppearance[]> {
  if (!getCrossAppear() || !word.trim()) return [];
  const idx = await getLazyIndex();
  if (lang) return queryCrossAppearIndex(idx, lang, word, excludeVideoId, limit, excludeLine);
  if (HAS_KANA.test(word)) return queryCrossAppearIndex(idx, 'ja', word, excludeVideoId, limit, excludeLine);
  const merged = new Map<string, CrossAppearance>();
  for (const l of LATIN_LANGS) {
    for (const r of queryCrossAppearIndex(idx, l, word, excludeVideoId, limit, excludeLine)) {
      const src = r.videoId || `orphan:${r.videoName}:${r.text.slice(0, 32)}`;
      const prev = merged.get(src);
      if (!prev || scoreOf(r) > scoreOf(prev)) merged.set(src, r);
    }
  }
  return Array.from(merged.values())
    .sort((a, b) => scoreOf(b) - scoreOf(a) || (a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0))
    .slice(0, limit);
}
