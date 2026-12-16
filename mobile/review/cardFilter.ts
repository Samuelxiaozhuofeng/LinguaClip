// Pure logic for phone review & card library (docs/android-roadmap.md M2.5, docs/review.md):
// language deck pills, search/filter/sort, queue deletion, defer checks, AnkiDroid state & summary.
import type { VideoRecord } from '../../types';
import { DECK_LANGS, type DeckLang } from '../../utils/deckLang';
import { type MediaRecordLike } from '../../utils/mediaKind';
import { isCardListPlayable } from '../../utils/picture/crossModule';
import { inReviewIfResumed, isDue, type Deck, type ReviewCard } from '../../utils/review';
import type { ExportResult } from '../../utils/ankiExport';
import { blobId } from '../backup';
import type { AnkiDroidStatus } from '../platform/ankiDroid';

export type LangFilter = DeckLang | 'all';

export interface LangPill {
  lang: LangFilter;
  count: number;
}

export interface LibraryFilter {
  deck: Deck;
  lang: LangFilter;
  langs: Map<string, DeckLang> | null;
  query: string;
  recordById?: ReadonlyMap<string, Partial<MediaRecordLike>> | null;
}

export type AnkiSetupState = 'loading' | 'not_installed' | 'no_permission' | 'not_initialized' | 'ready';

// What the phone card library shows at all: stopped cards are left out (no 「已停止」 tab on the phone this phase,
// docs/relisten.md「手机端」). Counts, language pills and the list all start from this one set.
export const listableCards = (cards: ReviewCard[]): ReviewCard[] => cards.filter(c => !c.stopped);

// Language pills for the active deck: "All" + present languages in DECK_LANGS order (including 'other').
export function buildLangPills(
  cards: ReviewCard[],
  langs: Map<string, DeckLang> | null,
  deck: Deck,
): LangPill[] {
  const inDeck = listableCards(cards).filter(c => c.deck === deck);
  const pills: LangPill[] = [{ lang: 'all', count: inDeck.length }];
  if (!langs || inDeck.length === 0) return pills;
  for (const l of DECK_LANGS) {
    const count = inDeck.filter(c => langs.get(c.id) === l).length;
    if (count > 0) pills.push({ lang: l, count });
  }
  return pills;
}

// Effective language filter: falls back to 'all' if the picked language has no cards in the current deck.
export function resolveLangFilter(picked: LangFilter, pills: LangPill[]): LangFilter {
  if (picked === 'all') return 'all';
  return pills.some(p => p.lang === picked && p.count > 0) ? picked : 'all';
}

// Filter and sort cards for the phone card library.
export function filterLibraryCards(cards: ReviewCard[], filter: LibraryFilter): ReviewCard[] {
  const q = filter.query.trim().toLowerCase();
  const audioOf = (c: ReviewCard) => (
    filter.recordById
      ? isCardListPlayable(c, filter.recordById.get(c.videoId) ?? null)
      : (!!c.clip || inReviewIfResumed(c) || !!c.mastered)
  );
  return listableCards(cards)
    .filter(c => c.deck === filter.deck)
    .filter(c => filter.lang === 'all' || !filter.langs || filter.langs.get(c.id) === filter.lang)
    .filter(c => !q || [c.text, c.word, c.videoName].some(s => s?.toLowerCase().includes(q)))
    .sort((a, b) => Number(audioOf(b)) - Number(audioOf(a)) || a.fsrs.due - b.fsrs.due);
}

export function unsentAnkiCount(cards: ReviewCard[]): number {
  return cards.filter(c => !c.ankiAt).length;
}

// Removes later in-round "Again" repeats of the deleted card while preserving indices <= idx.
export function removeCardFromQueue(queue: ReviewCard[], idx: number, cardId: string): ReviewCard[] {
  return queue.filter((c, i) => i <= idx || c.id !== cardId);
}

// Whether leaving the current card without grading should defer it to the back of the next queue.
export function shouldDeferCard(card: ReviewCard | undefined, done: boolean, repeats: ReadonlySet<string>): boolean {
  return !!card && !done && !repeats.has(card.id);
}

// Count unique cards finished this round, excluding deleted cards (docs/review.md).
export function finishedCardCount(queue: ReviewCard[], removedIds: ReadonlySet<string>): number {
  return new Set(queue.map(c => c.id).filter(id => !removedIds.has(id))).size;
}

export interface RoundSummaryCounts {
  completed: number;
  unfinished: number;
}

// Accurate end-of-round summary (docs/android.md「手机学习闭环」):
// only cards truly graded or marked "Got it" (and not deleted) count as completed;
// skipped or deleted cards count as unfinished.
export function roundSummaryCounts(
  queue: ReviewCard[],
  completedIds: ReadonlySet<string>,
  removedIds: ReadonlySet<string>,
): RoundSummaryCounts {
  const unique = new Set(queue.map(c => c.id));
  let completed = 0;
  for (const id of unique) {
    if (completedIds.has(id) && !removedIds.has(id)) completed++;
  }
  return { completed, unfinished: Math.max(0, unique.size - completed) };
}

function hasPlayableContinueAudio(
  r: VideoRecord,
  opts?: { haveBlobs?: ReadonlySet<string> | null; android?: boolean; missingAndroid?: ReadonlySet<string> },
): boolean {
  if (r.importJob || !r.videoPath) return false;
  const p = r.videoPath;
  const bId = blobId(p);
  if (opts?.android) {
    if (bId) return false;
    return !opts.missingAndroid?.has(r.id);
  }
  if (bId) return !opts?.haveBlobs || opts.haveBlobs.has(bId);
  return /^https?:\/\//i.test(p) || p.startsWith('data:') || p.startsWith('/starter/');
}

// Picks the most recently practiced record for the review-done "Continue" button
// (same rule as Home.tsx's `last`: playable audio first, else subtitle-only record).
export function pickContinueRecord(
  records: VideoRecord[],
  opts?: { haveBlobs?: ReadonlySet<string> | null; android?: boolean; missingAndroid?: ReadonlySet<string> },
): VideoRecord | null {
  const sorted = [...records].sort((a, b) => (b.lastPracticed || 0) - (a.lastPracticed || 0));
  for (const r of sorted) {
    if (hasPlayableContinueAudio(r, opts)) return r;
  }
  for (const r of sorted) {
    if (!r.importJob && !!r.subtitleText?.trim()) return r;
  }
  return null;
}

export function classifyAnkiStatus(status: AnkiDroidStatus | null): AnkiSetupState {
  if (!status) return 'loading';
  if (!status.installed) return 'not_installed';
  if (!status.permitted) return 'no_permission';
  if (!status.apiAvailable) return 'not_initialized';
  return 'ready';
}

export interface ExportSummaryLines {
  headlineKey: 'm.ankiSentSummary' | 'm.ankiSentNone';
  sentCount: number;
  notes: { key: 'm.ankiNoteSkipped' | 'm.ankiNoteSilent' | 'm.ankiNoteRefused' | 'm.ankiNoteUnmarked'; n: number }[];
  stopped?: { key: 'm.ankiStoppedAnki' | 'm.ankiStoppedTool' | 'm.ankiStoppedRead'; err?: string };
}

export function buildExportSummary(r: ExportResult): ExportSummaryLines {
  const notes: ExportSummaryLines['notes'] = [];
  if (r.skipped > 0) notes.push({ key: 'm.ankiNoteSkipped', n: r.skipped });
  if (r.silent > 0) notes.push({ key: 'm.ankiNoteSilent', n: r.silent });
  if (r.refused > 0) notes.push({ key: 'm.ankiNoteRefused', n: r.refused });
  if (r.unmarked > 0) notes.push({ key: 'm.ankiNoteUnmarked', n: r.unmarked });
  let stopped: ExportSummaryLines['stopped'];
  if (r.stopped) {
    if (r.stopped.why === 'anki') stopped = { key: 'm.ankiStoppedAnki' };
    else if (r.stopped.why === 'read') stopped = { key: 'm.ankiStoppedRead' };
    else stopped = { key: 'm.ankiStoppedTool', err: r.stopped.error };
  }
  return {
    headlineKey: r.sent.length > 0 ? 'm.ankiSentSummary' : 'm.ankiSentNone',
    sentCount: r.sent.length,
    notes,
    stopped,
  };
}

const DAY_MS = 86_400_000;
const startOfDay = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);

export type ScheduleLabel =
  | { kind: 'noAudio' }
  | { kind: 'mastered' }
  | { kind: 'dueNow' }
  | { kind: 'laterToday' }
  | { kind: 'tomorrow' }
  | { kind: 'inDays'; days: number; dueMs: number };

export function cardScheduleLabel(c: ReviewCard, now = Date.now()): ScheduleLabel {
  if (!inReviewIfResumed(c) && !c.mastered) return { kind: 'noAudio' };
  if (c.mastered) return { kind: 'mastered' };
  if (isDue(c, now)) return { kind: 'dueNow' };
  const days = Math.round((startOfDay(c.fsrs.due) - startOfDay(now)) / DAY_MS);
  if (days <= 0) return { kind: 'laterToday' };
  if (days === 1) return { kind: 'tomorrow' };
  return { kind: 'inDays', days, dueMs: c.fsrs.due };
}

export function stripHtmlPlain(html?: string): string {
  if (!html) return '';
  if (typeof DOMParser !== 'undefined') {
    return new DOMParser().parseFromString(html, 'text/html').body.textContent?.trim() ?? '';
  }
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
