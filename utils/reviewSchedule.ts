// 复习卡片类型定义、FSRS 排期计算、到期队列排序、挖空定位与撤销判定（纯逻辑，不碰 IndexedDB）。
import { createEmptyCard, fsrs, Rating, State, type Card, type Grade } from 'ts-fsrs';
import { readDeferred, deferredAt, type Deferred } from './reviewDefer';
import { isPictureId } from './picture/ids';
import { pickSourceLang } from './exprWrite/source';
import type { CardSyncMeta } from './syncTypes';

export type Deck = 'line' | 'word';
// Files in <own dir>/clips; `from` = where the file starts in the source video, in seconds.
export interface Clip { kind: 'video' | 'audio'; file: string; image?: string; from: number }
export type Reason = 'wrong' | 'peek' | 'breakdown' | 'blur' | 'saved' | 'lookup' | 'missed'; // missed: marked hard while listening (pro/ListenPage.tsx)

// 听辨片段（docs/relisten.md「听辨片段复习（第三期）」）：句子卡上记下的「这一小段没听出来」。
// at = card.text 里的字符起止；from / to = 视频绝对秒（已含早一点 / 晚一点）；id 随机生成、永不复用。
export type FocusKind = 'exact' | 'estimate' | 'mismatch';
export interface Focus {
  id: string;
  at: [number, number];
  text: string;
  from: number;
  to: number;
  shift?: number;
  kind: FocusKind;
  lost?: true;
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
}

type Stored<T> = { [K in keyof T]: T[K] extends Date ? number : T[K] extends Date | undefined ? number | undefined : T[K] };

export interface ReviewCard {
  id: string;
  deck: Deck;
  videoId: string;       // '' for an old bookmark that matched no video
  videoName: string;
  videoPath?: string;    // snapshot; the video record's current path wins at review time
  text: string;          // the subtitle line
  start: number;         // seconds; -1 = no audio (unmatched old bookmark)
  end: number;
  word?: string;         // word deck only
  definition?: string;
  example?: string;
  ai?: string;           // the AI's word on this line (plain text): what it means here, the cultural meaning
  reasons: Reason[];
  saved: boolean;        // bookmarked by hand
  clip?: Clip;           // its own copy of the line (utils/clips.ts), so it plays after the video is deleted
  mastered?: number;     // marked "got it" in review (when): out of review until the line trips the learner up again (docs/review.md)
  ankiAt?: number;       // sent to Anki from the card library (when; docs/anki-export.md)
  focus?: Focus[];       // 听辨片段（只经 utils/reviewFocus.ts 写；空了删键）
  stopped?: number;      // 停止复习（何时）：历史 / 排期 / 片段都留，不进复习、不算记住了（只经 utils/reviewFocus.ts 写）
  fsrs: Stored<Card>;
  createdAt: number;
}

// How a dictation went. `helped` = peeked or replayed from a word.
export interface Outcome { correct: boolean; helped: boolean }

export const SESSION_SIZE = 15;

// Intervals in whole days: no minute-level steps, so finishing a round never
// leaves "due now" cards behind on the home screen.
const scheduler = fsrs({ enable_fuzz: true, enable_short_term: false });

export const gradeOf = (o: Outcome): Grade => (!o.correct ? Rating.Again : o.helped ? Rating.Hard : Rating.Good);

const toStored = (c: Card): Stored<Card> => ({ ...c, due: +c.due, last_review: c.last_review ? +c.last_review : undefined });
const fromStored = (c: Stored<Card>): Card => ({ ...c, due: new Date(c.due), last_review: c.last_review ? new Date(c.last_review) : undefined });

export const lineCardId = (videoId: string, start: number) => `${videoId}|${start.toFixed(2)}`;
export const wordCardId = (videoId: string, start: number, word: string) => `${lineCardId(videoId, start)}|w|${word.toLowerCase()}`;

// Sentinel slot for words saved from a picture card's example sentence (matches utils/picture/cards.ts without circular import).
const PICTURE_EXAMPLE_SLOT = -1;

export const hasAudio = (c: ReviewCard) =>
  !!c.videoId && (c.start >= 0 || (isPictureId(c.videoId) && c.start === PICTURE_EXAMPLE_SLOT));

// --- Pure scheduling (checked by test-review.mjs) ---

export const newCard = (base: Omit<ReviewCard, 'fsrs' | 'createdAt' | 'reasons' | 'saved'>, reason: Reason, now = Date.now()): ReviewCard => ({
  ...base,
  reasons: [reason],
  saved: reason === 'saved',
  fsrs: toStored(createEmptyCard(new Date(now))),
  createdAt: now,
});

// Without the "got it" mark (the key removed, not set to undefined).
export const unmastered = ({ mastered: _, ...card }: ReviewCard): ReviewCard => card;
export const STUCK: Reason[] = ['wrong', 'peek', 'breakdown', 'blur', 'missed'];

// Meeting a card again while practising only notes why; it never resets the schedule.
// Getting stuck on it again takes off "got it"; bookmarking doesn't.
export const withReason = (card: ReviewCard, reason: Reason): ReviewCard => ({
  ...(STUCK.includes(reason) ? unmastered(card) : card),
  reasons: card.reasons.includes(reason) ? card.reasons : [...card.reasons, reason],
  saved: card.saved || reason === 'saved',
});

const lastReviewOf = (f: Pick<ReviewCard['fsrs'], 'last_review'>) =>
  f.last_review !== undefined && Number.isFinite(f.last_review) ? f.last_review : undefined;
// Replaying an already-logged rating: never before `last_review`, so a backwards system clock
// never triggers FSRS `Invalid delta_t` (ties keep the logged time; merge order is fixed elsewhere).
export const clampReviewAt = (f: Pick<ReviewCard['fsrs'], 'last_review'>, now: number): number => {
  const last = lastReviewOf(f);
  return last !== undefined ? Math.max(now, last) : now;
};
// A new rating made here: strictly after `last_review`, so ratings made after the clock went
// back still sort after the earlier ones in the revlog (an id tie-break could flip them).
export const localReviewAt = (f: Pick<ReviewCard['fsrs'], 'last_review'>, now: number): number => {
  const last = lastReviewOf(f);
  return last !== undefined && now <= last ? last + 1 : now;
};
const step = (card: ReviewCard, g: Grade, at: number) => toStored(scheduler.next(fromStored(card.fsrs), new Date(at), g).card);

export const schedule = (card: ReviewCard, o: Outcome | Grade, now = Date.now()): ReviewCard => ({
  ...card,
  fsrs: step(card, typeof o === 'number' ? o : gradeOf(o), localReviewAt(card.fsrs, now)),
});
// Merge replay of a logged rating (utils/syncCardMerge.ts).
export const replaySchedule = (fsrs: ReviewCard['fsrs'], g: Grade, at: number): ReviewCard['fsrs'] =>
  toStored(scheduler.next(fromStored(fsrs), new Date(clampReviewAt(fsrs, at)), g).card);

// When each button would bring the card back. Fuzz is seeded from `now`, so the
// grade must be recorded with the same `now` for the days shown to be the days kept.
export const previewDue = (card: ReviewCard, now: number): Record<Grade, number> => {
  const r = scheduler.repeat(fromStored(card.fsrs), new Date(localReviewAt(card.fsrs, now)));
  return { [Rating.Again]: +r[Rating.Again].card.due, [Rating.Hard]: +r[Rating.Hard].card.due, [Rating.Good]: +r[Rating.Good].card.due, [Rating.Easy]: +r[Rating.Easy].card.due } as Record<Grade, number>;
};

// In the review rotation at all: has audio, not marked "got it" (docs/review.md), not stopped (docs/relisten.md).
export const inReview = (c: ReviewCard) => (hasAudio(c) || (c.deck === 'word' && !!pickSourceLang(c.videoId))) && !c.mastered && !c.stopped;
export const isDue = (c: ReviewCard, now = Date.now()) => inReview(c) && c.fsrs.due <= now;
// Would be in the rotation if it weren't stopped: card-library labels tell "no audio" apart from "stopped" with it.
export const inReviewIfResumed = (c: ReviewCard) => inReview({ ...c, stopped: undefined });

// 没打分就离开过的卡排在后面，按推后时间先后；其余照旧按 due（deck === 'all' 时先句子后单词，docs/review.md「没打分的卡排到后面」）。
export const dueQueue = (cards: ReviewCard[], deck: Deck | 'all', now = Date.now(), limit = SESSION_SIZE, deferred: Deferred = readDeferred()) =>
  cards.filter(c => (deck === 'all' || c.deck === deck) && isDue(c, now))
    .map(c => ({ c, d: deferredAt(deferred, c.id, c.fsrs.last_review) }))
    .sort((a, b) => {
      if (a.d !== undefined || b.d !== undefined) return a.d === undefined ? -1 : b.d === undefined ? 1 : a.d - b.d;
      if (deck === 'all' && a.c.deck !== b.c.deck) return a.c.deck === 'line' ? -1 : 1;
      return a.c.fsrs.due - b.c.fsrs.due;
    })
    .slice(0, limit).map(x => x.c);

export const isNew = (c: ReviewCard) => c.fsrs.state === State.New;

// 「确定从没复习过」的唯一判定（docs/relisten.md 不变量 4）：卡和同一事务里读到的 sync_cards 元数据一起看。任一即「有痕迹」（不删，只去原因）：
// 不是新卡、reps 不是 0 或缺、有 last_review、标过听懂了、有听辨片段、停止过；元数据里有复习记录、base 显示复习过、停止 / 恢复过、取消过听懂了。
// 证据冲突一律按「有痕迹」。所有删卡入口（移出复习、取消收藏、撤销加入、回听移出、手机取消难点）都只经它判。
const traceInFsrs = (f: Partial<ReviewCard['fsrs']> | undefined): boolean =>
  !f || f.state !== State.New || f.reps !== 0 || (f.last_review !== undefined && f.last_review !== null);
export const hasReviewTrace = (c: Pick<ReviewCard, 'fsrs' | 'mastered' | 'focus' | 'stopped'>, meta?: CardSyncMeta | null): boolean =>
  traceInFsrs(c.fsrs) || !!c.mastered || !!c.stopped || (Array.isArray(c.focus) && c.focus.length > 0) ||
  (!!meta && (
    (Array.isArray(meta.logs) && meta.logs.length > 0) || (!!meta.base && traceInFsrs(meta.base)) ||
    !!meta.stopAt || (meta.unmasteredAt ?? 0) > 0
  ));

// createdAt: the card's own birth stamp after that add, so a late undo can tell a card re-created since from the one it made.
// prevStopped: the explicit 「加入复习」 resumed a stopped card (when it had been stopped); undo puts it back (utils/reviewFocus.ts).
export interface AddLineResult { id: string; created: boolean; addedReason: boolean; prevMastered?: number; prevSaved?: boolean; prevStopped?: number; createdAt?: number; bornAt?: number }

// Pure decision for safely undoing an auto-added line card without losing clips, bookmarks, or reviews.
// Returns null to delete, a new ReviewCard (spreading cur to keep clip) to update, or undefined for no-op.
export const revertAddedLine = (cur: ReviewCard, res: AddLineResult, reason: Reason, meta?: CardSyncMeta | null): ReviewCard | null | undefined => {
  const savedBlocksDelete = reason === 'saved' ? !!res.prevSaved : cur.saved;
  // Deleted whole only while untouched: still new, never marked "got it", and still the very card that add made.
  // createdAt alone can't tell a card deleted and re-made in the same millisecond: bornAt (sync_cards, bumped past the
  // tombstone on re-creation) can.
  const sameCard = (res.createdAt === undefined || cur.createdAt === res.createdAt) && (res.bornAt === undefined || meta?.bornAt === res.bornAt);
  if (!sameCard) return undefined; // re-created since (deleted, then added again): the undo belongs to a card that is gone
  if (res.created && !hasReviewTrace(cur, meta) && !savedBlocksDelete && cur.reasons.length === 1 && cur.reasons[0] === reason) return null;
  let dirty = false;
  let next: ReviewCard = { ...cur };
  if (res.addedReason && next.reasons.includes(reason)) {
    next = { ...next, reasons: next.reasons.filter(r => r !== reason) };
    dirty = true;
  }
  if (reason === 'saved' && res.prevSaved === false && next.saved) {
    next = { ...next, saved: false };
    dirty = true;
  }
  if (res.prevMastered !== undefined && !next.mastered) {
    next = { ...next, mastered: res.prevMastered };
    dirty = true;
  }
  return dirty ? next : undefined;
};

// "Remembered" on the home screen: a line likely still recalled a week from now, or marked "got it".
export const REMEMBERED_DAYS = 7;
export const isRemembered = (c: ReviewCard) => c.deck === 'line' && hasAudio(c) && !c.stopped && (!!c.mastered || c.fsrs.stability >= REMEMBERED_DAYS);

// Which boxes to blank in a word card: the first token equal to the word,
// ignoring case and punctuation. A Japanese word kept under another split
// (天気 vs 天気ですね, or a whole line kept by an older version) blanks every box
// it overlaps in the line.
export const wordBoxes = (words: string[], word: string): number[] => {
  const norm = (w: string) => w.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}'’-]/gu, ''); // NFC: a decomposed accent is not dropped
  const i = words.findIndex(w => norm(w) === norm(word));
  if (i >= 0 || !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word + words.join(''))) return [Math.max(i, 0)];
  const at = words.join('').indexOf(word);
  if (at < 0) return [0];
  let start = 0;
  return words.flatMap((w, k) => {
    const hit = start < at + word.length && start + w.length > at;
    start += w.length;
    return hit ? [k] : [];
  });
};

export const wordIndexIn = (words: string[], word: string): number => wordBoxes(words, word)[0];

export const deckCounts = (cards: ReviewCard[], now = Date.now()) => {
  const count = (deck: Deck) => ({
    due: cards.filter(c => c.deck === deck && isDue(c, now)).length,
    total: cards.filter(c => c.deck === deck).length,
    remembered: cards.filter(c => c.deck === deck && isRemembered(c)).length,
  });
  return { line: count('line'), word: count('word') };
};
