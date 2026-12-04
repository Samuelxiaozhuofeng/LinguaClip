// Pure logic & localStorage prefs for phone review batching, language filtering,
// and listen-only self-assessment (docs/android.md「碎片复习与长音频定位」).
// No React imports so mobile/test-review-phone.mjs bundles it directly.
import { DECK_LANGS, type DeckLang } from '../../utils/deckLang';
import { dueQueue, type ReviewCard } from '../../utils/review';
import { deferredAt, readDeferred, type Deferred } from '../../utils/reviewDefer';
import type { LangFilter, LangPill } from './cardFilter';

export const REVIEW_LANG_KEY = 'linguaclip_phone_review_lang';
export const REVIEW_BATCH_KEY = 'linguaclip_phone_review_batch';
export const REVIEW_LISTEN_ONLY_KEY = 'linguaclip_phone_review_listen_only';

export type ReviewBatchPref = '10' | '20' | 'all';
export const REVIEW_BATCH_OPTIONS: ReviewBatchPref[] = ['10', '20', 'all'];

const VALID_LANGS = new Set<string>(['all', ...DECK_LANGS]);

export function getReviewLangPref(): LangFilter {
  try {
    const raw = localStorage.getItem(REVIEW_LANG_KEY);
    if (raw && VALID_LANGS.has(raw)) return raw as LangFilter;
  } catch { /* storage unavailable */ }
  return 'all';
}

export function setReviewLangPref(lang: LangFilter): void {
  try { localStorage.setItem(REVIEW_LANG_KEY, lang); } catch { /* ignore */ }
}

export function getReviewBatchPref(): ReviewBatchPref {
  try {
    const raw = localStorage.getItem(REVIEW_BATCH_KEY);
    if (raw === '10' || raw === '20' || raw === 'all') return raw;
  } catch { /* storage unavailable */ }
  return '10';
}

export function setReviewBatchPref(pref: ReviewBatchPref): void {
  try { localStorage.setItem(REVIEW_BATCH_KEY, pref); } catch { /* ignore */ }
}

export function getReviewListenOnlyPref(): boolean {
  try { return localStorage.getItem(REVIEW_LISTEN_ONLY_KEY) === '1'; } catch { return false; }
}

export function setReviewListenOnlyPref(on: boolean): void {
  try { localStorage.setItem(REVIEW_LISTEN_ONLY_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

export function batchLimitOf(pref: ReviewBatchPref): number {
  if (pref === '20') return 20;
  if (pref === 'all') return Infinity;
  return 10;
}

// One dueQueue over both decks (lines before words, skipped cards after every other due card),
// untruncated so language filtering & batch slicing see the whole queue.
export function allDueOrdered(
  cards: ReviewCard[],
  now = Date.now(),
  deferred?: Deferred,
): ReviewCard[] {
  return dueQueue(cards, 'all', now, Infinity, deferred);
}

// Language pills across all currently due cards: "all" + languages with >=1 due card in DECK_LANGS order.
export function buildDueLangPills(dueCards: ReviewCard[], langs: Map<string, DeckLang>): LangPill[] {
  const pills: LangPill[] = [{ lang: 'all', count: dueCards.length }];
  if (dueCards.length === 0) return pills;
  for (const l of DECK_LANGS) {
    let count = 0;
    for (const c of dueCards) if (langs.get(c.id) === l) count++;
    if (count > 0) pills.push({ lang: l, count });
  }
  return pills;
}

// Spec: only show the language filter bar when at least 2 distinct languages have due cards.
export function shouldShowLangChips(pills: LangPill[]): boolean {
  return pills.length >= 3;
}

// Falls back to 'all' if the saved/picked language currently has no due cards.
export function resolveReviewLang(picked: LangFilter, pills: LangPill[]): LangFilter {
  if (picked === 'all') return 'all';
  return pills.some(p => p.lang === picked && p.count > 0) ? picked : 'all';
}

export function filterDueByLang(
  dueCards: ReviewCard[],
  lang: LangFilter,
  langs: Map<string, DeckLang>,
): ReviewCard[] {
  if (lang === 'all') return dueCards;
  return dueCards.filter(c => langs.get(c.id) === lang);
}

// A capped round keeps the old order (sentences, then words; skipped cards behind the rest) but gives
// word cards about a third of the slots, so a pile of sentence cards can't starve them; whichever deck
// runs short leaves its slots to the other. "all" keeps the full queue.
export function sliceReviewBatch(
  cards: ReviewCard[],
  pref: ReviewBatchPref,
  deferred: Deferred = readDeferred(),
): { batch: ReviewCard[]; remaining: number } {
  const limit = batchLimitOf(pref);
  if (!Number.isFinite(limit)) return { batch: cards, remaining: 0 };
  const at = (c: ReviewCard) => deferredAt(deferred, c.id, c.fsrs.last_review);
  const fresh = cards.filter(c => at(c) === undefined);
  const later = cards.filter(c => at(c) !== undefined).sort((a, b) => at(a)! - at(b)!);
  const ordered = [...fresh, ...later];
  const lines = ordered.filter(c => c.deck === 'line');
  const words = ordered.filter(c => c.deck !== 'line');
  const nWords = Math.min(words.length, Math.max(limit - lines.length, Math.floor(limit / 3)));
  const nLines = Math.min(lines.length, limit - nWords);
  const picked = new Set([...lines.slice(0, nLines), ...words.slice(0, limit - nLines)]);
  const batch = ordered.filter(c => picked.has(c)).sort((a, b) => {
    const da = at(a) !== undefined, db = at(b) !== undefined;
    if (da !== db) return da ? 1 : -1;
    return a.deck === b.deck ? 0 : a.deck === 'line' ? -1 : 1;
  });
  return { batch, remaining: Math.max(0, cards.length - batch.length) };
}

export interface ReviewQueuePlan {
  allDue: ReviewCard[];
  pills: LangPill[];
  showLangChips: boolean;
  lang: LangFilter;
  filtered: ReviewCard[];
  batch: ReviewCard[];
  remaining: number;
}

export function planReviewQueue(
  allCards: ReviewCard[],
  langs: Map<string, DeckLang>,
  pickedLang: LangFilter,
  batchPref: ReviewBatchPref,
  now = Date.now(),
  deferred?: Deferred,
): ReviewQueuePlan {
  const allDue = allDueOrdered(allCards, now, deferred);
  const pills = buildDueLangPills(allDue, langs);
  const lang = resolveReviewLang(pickedLang, pills);
  const filtered = filterDueByLang(allDue, lang, langs);
  const { batch, remaining } = sliceReviewBatch(filtered, batchPref, deferred);
  return {
    allDue,
    pills,
    showLangChips: shouldShowLangChips(pills),
    lang,
    filtered,
    batch,
    remaining,
  };
}

export interface NextBatchPlan {
  nextLang: LangFilter;
  nextBatch: ReviewCard[];
  totalRemaining: number;
  switchedToAll: boolean;
  pills: LangPill[];
  showLangChips: boolean;
}

// Recomputes the next round after the current batch finishes: stays in the active language
// while it still has due cards, else falls back to remaining due cards in other languages.
export function planNextBatch(
  allCards: ReviewCard[],
  langs: Map<string, DeckLang>,
  activeLang: LangFilter,
  batchPref: ReviewBatchPref,
  now = Date.now(),
  deferred?: Deferred,
): NextBatchPlan {
  const allDue = allDueOrdered(allCards, now, deferred);
  const pills = buildDueLangPills(allDue, langs);
  const showLangChips = shouldShowLangChips(pills);
  const inLang = filterDueByLang(allDue, activeLang, langs);
  if (inLang.length > 0) {
    const { batch } = sliceReviewBatch(inLang, batchPref, deferred);
    return {
      nextLang: activeLang,
      nextBatch: batch,
      totalRemaining: inLang.length,
      switchedToAll: false,
      pills,
      showLangChips,
    };
  }
  if (allDue.length > 0) {
    const { batch } = sliceReviewBatch(allDue, batchPref, deferred);
    return {
      nextLang: 'all',
      nextBatch: batch,
      totalRemaining: allDue.length,
      switchedToAll: activeLang !== 'all',
      pills,
      showLangChips,
    };
  }
  return {
    nextLang: activeLang,
    nextBatch: [],
    totalRemaining: 0,
    switchedToAll: false,
    pills,
    showLangChips: false,
  };
}
