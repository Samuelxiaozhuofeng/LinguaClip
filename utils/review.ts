/**
 * In-app review: the sentence deck and the word deck, scheduled with FSRS.
 *
 * Cards live in their own IndexedDB database (`linguaclip_review`) so the
 * practice records' database (and its DB_VERSION) is never touched. Each card
 * carries its own copy of the line, its times and the video path. Deleting a
 * video deletes its cards too (deleteVideoCards).
 *
 * The learner grades each card with FSRS's four buttons; a sentence card's
 * dictation only suggests one (gradeOf).
 */
import { Rating, type Grade } from 'ts-fsrs';
import { getVideoFromDB } from './fileSystemAccess';
import { cardHasAudio } from './mediaKind';
import * as SM from './syncMeta';
import { bumpTs } from './syncClock';
import { purgeSpeakDrillVideo } from './speakDrill/store';
import type { CardSyncMeta, RevGrade } from './syncTypes';
import {
  gradeOf, localReviewAt, hasAudio, hasReviewTrace, lineCardId, newCard, revertAddedLine, schedule, STUCK, unmastered, withReason, wordCardId,
  type AddLineResult, type Clip, type Outcome, type Reason, type ReviewCard,
} from './reviewSchedule';
import { createMigrateSavedLines, findOrphanCards, forget } from './reviewLegacy';
import { restampFocusState } from './reviewFocusPure';
import { getSyncDeviceId } from './syncConfig';

export {
  SESSION_SIZE, REMEMBERED_DAYS,
  gradeOf, lineCardId, wordCardId, hasAudio, newCard, withReason, schedule, previewDue,
  inReview, inReviewIfResumed, isDue, dueQueue, isNew, hasReviewTrace, revertAddedLine, isRemembered, wordBoxes, wordIndexIn, deckCounts,
} from './reviewSchedule';
export type { Deck, Clip, Reason, ReviewCard, Outcome, AddLineResult, Focus, FocusKind } from './reviewSchedule';
export { matchLegacy, keepOrphans } from './reviewLegacy';

// --- Storage ---

const DB_NAME = 'linguaclip_review';
const STORE = 'cards';
const META = 'meta'; // { id: 'migrated' } once the old bookmarks are in, written in the same transaction
let dbp: Promise<IDBDatabase> | null = null;

const db = () => dbp ??= new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => {
    for (const name of [STORE, META]) if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: 'id' });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => { dbp = null; reject(req.error ?? new Error('Failed to open review database')); };
});

const listeners = new Set<() => void>();
export const subscribeCards = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const changed = () => listeners.forEach(fn => fn());

export const migrateSavedLines = createMigrateSavedLines({ db, store: STORE, meta: META, onChanged: changed });

// Every read and write waits for the old-bookmark move, so a card written while
// it runs can't be overwritten by it (or overwrite it). A failed move doesn't block.
const tx = async <T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> => {
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction(STORE, mode);
  const req = run(t.objectStore(STORE));
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = t.onabort = () => reject(t.error ?? new Error('Review database write failed'));
  });
};

const finished = (t: IDBTransaction) => new Promise<void>((resolve, reject) => {
  t.oncomplete = () => resolve();
  t.onerror = t.onabort = () => reject(t.error ?? new Error('Review database write failed'));
});

export { STORE as REVIEW_STORE, META as REVIEW_META, db as openReviewDb, finished as txFinished, changed as notifyReviewChanged };

export interface ReviewVocabHooks {
  onWordCard?: (card: ReviewCard) => void;
  onMastered?: (card: ReviewCard) => void;
  onAnkiSent?: (card: ReviewCard, at: number) => void;
  onOutcome?: (card: ReviewCard, outcome: Outcome | Grade, grade: Grade, now: number) => void;
}
let vocabHooks: ReviewVocabHooks | null = null;
export const registerReviewVocabHooks = (hooks: ReviewVocabHooks | null) => { vocabHooks = hooks; };
const runVocabHook = (fn?: () => void) => {
  if (!fn) return;
  try { Promise.resolve(fn()).catch(console.error); } catch (e) { console.error(e); }
};

// Read, merge and write one card inside a single transaction, so two writes to
// the same card (stuck + bookmarked at once) queue up instead of the later one
// clobbering the earlier. `next` returns the new card, null to delete, undefined to leave it.
// `forgetIt` = the user took this card (or its bookmark) away; see forget(). `next` also gets the card's sync metadata
// as read in the same transaction (delete decisions look at its review log, hasReviewTrace).
const update = async (
  id: string,
  next: (old: ReviewCard | null, meta?: CardSyncMeta) => ReviewCard | null | undefined,
  forgetIt = false,
  metaEdit?: SM.CardMetaEdit,
): Promise<ReviewCard | null | undefined> => {
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction([STORE, META], 'readwrite');
  const s = t.objectStore(STORE);
  let wrote = false;
  let written: ReviewCard | null | undefined;
  const mr = t.objectStore(META).get(SM.META_SYNC_CARDS), r = s.get(id); // requests finish in order: mr is in when r is
  r.onsuccess = () => {
    const old = (r.result as ReviewCard | undefined) ?? null, card = next(old, mr.result?.map?.[id]);
    if (card === undefined) return;
    wrote = true;
    written = card;
    if (card === null) s.delete(id); else s.put(card);
    if (metaEdit) SM.touchCardMetaInTx(t.objectStore(META), (cards, tomb) => metaEdit(cards, tomb, old, card));
  };
  if (forgetIt) forget(t, [id], META);
  await finished(t);
  changed();
  if (wrote) SM.notifySyncDirty();
  return written;
};

export const getAllCards = async (): Promise<ReviewCard[]> => (await tx<ReviewCard[]>('readonly', s => s.getAll())) ?? [];
export const getCard = async (id: string): Promise<ReviewCard | null> => (await tx<ReviewCard>('readonly', s => s.get(id))) ?? null;
export const deleteCards = async (ids: string[]) => {
  const uniq = [...new Set(ids)];
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction([STORE, META], 'readwrite');
  let wrote = false;
  SM.deleteCardsInTx(t.objectStore(STORE), t.objectStore(META), uniq, () => { wrote = true; });
  forget(t, uniq, META);
  await finished(t);
  changed();
  if (wrote) SM.notifySyncDirty();
};

export interface LineRef { videoId: string; videoName: string; videoPath?: string; text: string; start: number; end: number }

// The card keeps its own copy of the video path, taken from the record when the caller has none.
const withPath = async (ref: LineRef): Promise<LineRef> =>
  ref.videoPath ? ref : { ...ref, videoPath: (await getVideoFromDB(ref.videoId).catch(() => null))?.videoPath };

// A line the learner got stuck on (or bookmarked). Creates the card or just adds the reason.
export const addLine = async (ref: LineRef, reason: Reason): Promise<AddLineResult | null> => {
  if (!ref.videoId) return null;
  if ((await getVideoFromDB(ref.videoId).catch(() => null))?.generated === true) return null;
  const id = lineCardId(ref.videoId, ref.start), full = await withPath(ref);
  let out: AddLineResult | null = null;
  await update(id, old => {
    const card = old ? withReason({ ...old, videoPath: full.videoPath ?? old.videoPath }, reason) : newCard({ id, deck: 'line', ...full }, reason);
    out = {
      id,
      created: !old,
      addedReason: !old || !old.reasons.includes(reason),
      ...(STUCK.includes(reason) && old?.mastered ? { prevMastered: old.mastered } : {}),
      ...(reason === 'saved' ? { prevSaved: !!old?.saved } : {}),
      createdAt: card.createdAt,
    };
    return card;
  }, false, (cards, tomb, old, card) => {
    if (!card) return;
    SM.metaOnAddLine(cards, tomb, id, old, card, reason);
    if (out) out.bornAt = cards[id]?.bornAt; // the undo checks it (same-ms delete + re-create is another card)
  });
  return out;
};

// Safely undo a recent addLine: deletes only a brand-new untouched card; otherwise keeps it (and its clip),
// stripping only the reason / mastered-clear added by that call. When restoring `mastered`, bumps it past
// `sync_cards[id].unmasteredAt` in the same transaction so cross-device sync never wipes it back out.
export type UndoAddResult = 'deleted' | 'updated' | 'noop';
export const undoAddLine = async (res: AddLineResult, reason: Reason): Promise<UndoAddResult> => {
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction([STORE, META], 'readwrite');
  const s = t.objectStore(STORE), m = t.objectStore(META);
  let outcome: UndoAddResult = 'noop';
  const mr = m.get(SM.META_SYNC_CARDS), r = s.get(res.id);
  r.onsuccess = () => {
    const cur = (r.result as ReviewCard | undefined) ?? null;
    if (!cur) return;
    const next = revertAddedLine(cur, res, reason, mr.result?.map?.[res.id]);
    if (next === undefined) return;
    if (next === null) {
      outcome = 'deleted';
      s.delete(res.id);
      SM.touchCardMetaInTx(m, (cards, tomb) => SM.metaOnDeleteCards(cards, tomb, [cur]));
      forget(t, [res.id], META);
    } else if (next.mastered !== undefined && !cur.mastered) {
      outcome = 'updated';
      SM.touchCardMetaInTx(m, cards => {
        const unm = cards[res.id]?.unmasteredAt ?? 0;
        const mastered = Math.max(next.mastered!, unm + 1, Date.now());
        s.put({ ...next, mastered });
      });
    } else {
      outcome = 'updated';
      s.put(next);
      if (cur.saved && !next.saved) {
        SM.touchCardMetaInTx(m, (cards, tomb) => SM.metaOnUnsaveLine(cards, tomb, res.id, cur, false));
      }
    }
  };
  await finished(t);
  if (outcome !== 'noop') {
    changed();
    SM.notifySyncDirty();
  }
  return outcome;
};

// Kept again without an AI note (none asked this time): the earlier note stays.
export const addWord = async (ref: LineRef, word: string, definition: string, example: string, ai = '', idWord?: string) => {
  if (!ref.videoId || !word) return;
  const id = wordCardId(ref.videoId, ref.start, idWord || word), full = await withPath(ref);
  const written = await update(id, old => old ? { ...old, definition, example, ...(ai ? { ai } : {}) } : newCard({ id, deck: 'word', ...full, word, definition, example, ...(ai ? { ai } : {}) }, 'lookup'),
    false, (cards, tomb, old, card) => { if (card) SM.metaOnAddWord(cards, tomb, id, old, card); });
  if (written) runVocabHook(() => vocabHooks?.onWordCard?.(written));
};

// Kept from a list that may be stale (this episode's keywords): a card that is already there,
// however it got there, is left exactly as it is.
export const addWordIfNew = async (ref: LineRef, word: string, definition: string) => {
  if (!ref.videoId || !word) return;
  const id = wordCardId(ref.videoId, ref.start, word), full = await withPath(ref);
  const written = await update(id, old => old ? undefined : newCard({ id, deck: 'word', ...full, word, definition, example: '' }, 'lookup'),
    false, (cards, tomb, old, card) => { if (card) SM.metaOnAddWord(cards, tomb, id, old, card); });
  if (written) runVocabHook(() => vocabHooks?.onWordCard?.(written));
};

// Un-bookmark: a card that is only a bookmark goes; a line you also got stuck on stays, and so does
// one with learning on it (reviewed, "got it", focus spans, stopped): only the bookmark comes off.
export const unsaveLine = (videoId: string, start: number) => {
  const id = lineCardId(videoId, start);
  return update(id, (old, meta) => {
    if (!old) return undefined;
    const reasons = old.reasons.filter(r => r !== 'saved');
    return reasons.length === 0 && !hasReviewTrace(old, meta) ? null : { ...old, reasons, saved: false };
  }, true, (cards, tomb, old, card) => { if (old) SM.metaOnUnsaveLine(cards, tomb, id, old, card === null); });
};

// Start times of this video's bookmarked lines, for the practice page's bookmark icons.
export const savedStarts = async (videoId: string): Promise<Set<string>> =>
  new Set((await getAllCards()).filter(c => c.deck === 'line' && c.saved && c.videoId === videoId).map(c => c.start.toFixed(2)));

// Schedules from the stored card (not the round's snapshot) and only touches the schedule
// and path; a card deleted meanwhile stays deleted.
// This video's sentence cards for these lines (with audio): what "dictate the ticked lines" opens.
export const lineCardsFor = async (videoId: string, lines: { startTime: number }[]) => {
  const starts = new Set(lines.map(s => s.startTime.toFixed(2)));
  const [all, rec] = await Promise.all([getAllCards(), getVideoFromDB(videoId).catch(() => null)]);
  return all.filter(c => c.deck === 'line' && !c.stopped && c.videoId === videoId && starts.has(c.start.toFixed(2)) && cardHasAudio(c, rec));
};

const nextMasteredTs = (old: ReviewCard, meta: CardSyncMeta | undefined, now: number): number => {
  let known = Math.max(old.mastered ?? 0, meta?.unmasteredAt ?? 0);
  if (Array.isArray(meta?.logs)) {
    for (const entry of meta.logs) {
      if (Array.isArray(entry) && (entry[1] === 1 || entry[1] === 2) && Number.isFinite(entry[2]) && entry[2] > known) {
        known = entry[2];
      }
    }
  }
  return bumpTs(known, now);
};

// Again / Hard: the line is a struggle again, so "got it" comes off.
// A card stopped meanwhile (another window, a late grade from an old round) gets no schedule / log.
export const recordOutcome = async (card: ReviewCard, o: Outcome | Grade, now = Date.now()) => {
  const g = typeof o === 'number' ? o : gradeOf(o);
  let effectiveAt = now;
  const written = await update(card.id, old => {
    if (!old || old.stopped) return undefined;
    effectiveAt = localReviewAt(old.fsrs, now);
    return { ...(g === Rating.Again || g === Rating.Hard ? unmastered(old) : old), videoPath: card.videoPath ?? old.videoPath, fsrs: schedule(old, g, effectiveAt).fsrs };
  }, false, (cards, _t, old) => { if (old) SM.metaOnRecordOutcome(cards, card.id, old, g as RevGrade, localReviewAt(old.fsrs, now)); });
  if (written) runVocabHook(() => vocabHooks?.onOutcome?.(written, o, g, effectiveAt));
};

// "Got it" on / off (off = undo, or "back to review" in the library); the schedule is untouched.
export const setMastered = async (id: string, on: boolean) => {
  if (!on) {
    await update(id, old => old ? unmastered(old) : undefined, false, (cards, _t, old) => { if (old) SM.metaOnUnmastered(cards, id, old); });
    return;
  }
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction([STORE, META], 'readwrite');
  const s = t.objectStore(STORE), m = t.objectStore(META);
  let written: ReviewCard | undefined;
  const rCard = s.get(id), rMeta = m.get(SM.META_SYNC_CARDS);
  let cardDone = false, metaDone = false;
  const commit = () => {
    if (!cardDone || !metaDone) return;
    const old = (rCard.result as ReviewCard | undefined) ?? null;
    if (!old || old.stopped) return; // stopped meanwhile: "got it" from an old round is not written
    const metaMap = (rMeta.result as { map?: Record<string, CardSyncMeta> } | undefined)?.map;
    written = { ...old, mastered: nextMasteredTs(old, metaMap?.[id], Date.now()) };
    s.put(written);
  };
  rCard.onsuccess = () => { cardDone = true; commit(); };
  rMeta.onsuccess = () => { metaDone = true; commit(); };
  await finished(t);
  if (written) {
    changed();
    SM.notifySyncDirty();
    runVocabHook(() => vocabHooks?.onMastered?.(written!));
  }
};

// Sent to Anki from the library: only this card, everything else kept; a card deleted meanwhile stays deleted.
export const markAnkiSent = async (id: string, at: number) => {
  const written = await update(id, old => old ? { ...old, ankiAt: at } : undefined);
  if (written) runVocabHook(() => vocabHooks?.onAnkiSent?.(written, at));
};

// The practice page got stuck on this line: back to review, whether or not it adds cards.
export const clearMastered = (videoId: string, start: number) => {
  const id = lineCardId(videoId, start);
  return update(id, old => old?.mastered ? unmastered(old) : undefined, false, (cards, _t, old) => { if (old) SM.metaOnUnmastered(cards, id, old); });
};

// Delete from inside a review round (docs/review.md「复习里删卡」): hands back the card as it was,
// so undo can put it back whole (clip included), plus whether the old-bookmark move had already
// been told to skip it. Undo never overwrites a card written since, and takes back only its own skip.
// pending: the move hadn't landed; meta: its sync metadata as it was, handed back on undo (not a re-birth).
export interface Removed { card: ReviewCard; listed: boolean; pending: boolean; meta?: CardSyncMeta }
export const removeCard = async (id: string): Promise<Removed | null> => {
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction([STORE, META], 'readwrite');
  const s = t.objectStore(STORE), m = t.objectStore(META);
  let out: Removed | null = null;
  const g = m.get('deleted'), mv = m.get('migrated'), r = s.get(id); // queued before forget() adds this id
  r.onsuccess = () => {
    if (!r.result) return;
    const removed: Removed = out = { card: r.result, listed: !!g.result?.ids?.includes(id), pending: !mv.result };
    s.delete(id);
    SM.touchCardMetaInTx(m, (cards, tomb) => {
      if (cards[id]) removed.meta = { ...cards[id] };
      SM.metaOnDeleteCards(cards, tomb, [r.result as ReviewCard]);
    });
  };
  forget(t, [id], META);
  await finished(t);
  changed();
  if (out) SM.notifySyncDirty();
  return out;
};
// Doesn't wait on the old-bookmark move: run first, it would skip this card while it is still on the list.
// Refused while a backup restore is pending (the restore lock; loaded late: localLocks → backup → reviewRemap → here).
export const restoreCard = async (removed: Removed) => {
  const { withSharedRestoreLock } = await import('./picture/localLocks');
  await withSharedRestoreLock(() => restoreCardNow(removed), () => undefined);
};
const restoreCardNow = async ({ card, listed, pending, meta }: Removed) => {
  const t = (await db()).transaction([STORE, META], 'readwrite');
  const s = t.objectStore(STORE), m = t.objectStore(META);
  // Not listed before this delete: take back our own skip, and if the move already ran and skipped
  // it because of this delete, give it the bookmark the move would have.
  const g = listed ? null : m.get('deleted'), k = listed || !pending ? null : m.get('skippedSaved'), r = s.get(card.id);
  let restored = false;
  r.onsuccess = () => {
    const missed = !!k?.result?.ids?.includes(card.id);
    if (!r.result) {
      restored = true;
      const back = missed ? withReason(card, 'saved') : card;
      SM.touchCardMetaInTx(m, (cards, tomb) => {
        const floor = tomb.cards[card.id] ?? 0, restoredMeta = SM.metaOnRestoreCard(cards, tomb, card, missed, Date.now(), meta);
        // Focus spans / stop state: stamped anew past the delete, so sync never takes them for the previous life (docs/relisten.md).
        const re = back.focus?.length || back.stopped || restoredMeta.stopAt ? restampFocusState(back, restoredMeta, floor, Date.now(), getSyncDeviceId()) : null;
        s.put(re ? re.card : back);
        if (re) cards[card.id] = re.meta;
      });
    }
    if (g?.result) m.put({ ...g.result, ids: g.result.ids.filter((x: string) => x !== card.id) });
    if (missed) m.put({ ...k!.result, ids: k!.result.ids.filter((x: string) => x !== card.id) });
  };
  await finished(t);
  changed();
  if (restored) SM.notifySyncDirty();
};

// Deleting a video takes its cards along. Read and delete in one transaction, so
// a card written meanwhile is either seen here or written after. `keep`: the cards
// stay (they have their own clips); returns their ids.
export const deleteVideoCards = async (videoId: string, keep = false): Promise<string[]> => {
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction([STORE, META], 'readwrite');
  const s = t.objectStore(STORE), m = t.objectStore(META), r = s.getAll();
  let kept: string[] = [];
  r.onsuccess = () => {
    const mine = (r.result as ReviewCard[]).filter(c => c.videoId === videoId), del = keep ? [] : mine;
    kept = keep ? mine.map(c => c.id) : [];
    del.forEach(c => s.delete(c.id));
    forget(t, del.map(c => c.id), META);
    SM.touchCardMetaInTx(m, (cards, tomb) => SM.metaOnDeleteVideo(cards, tomb, videoId, keep, del));
  };
  await finished(t);
  void purgeSpeakDrillVideo(videoId).catch(console.error);
  // 「我的表达」: this material's sources / exposure / log references go, the expressions stay (loaded late: no import cycle).
  void import('./speakDrill/exprStore').then(m => m.purgeExprVideos([videoId])).catch(console.error);
  // 看剧标记：视频删除直接清该视频的 watch_marks 行（懒 import 防循环）。
  void import('./watchMarks').then(m => m.purgeWatchMarks([videoId])).catch(console.error);
  changed();
  SM.notifySyncDirty();
  return kept;
};

// Give these cards their clip; a card deleted meanwhile stays deleted, one that got a clip
// meanwhile keeps it — unless `replace` (its file was gone and this is the new cut).
export const setClip = async (ids: string[], clip: Clip, replace = false) => {
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction(STORE, 'readwrite');
  const s = t.objectStore(STORE);
  let wrote = false;
  for (const id of ids) {
    const r = s.get(id);
    r.onsuccess = () => { const c = r.result as ReviewCard | undefined; if (c && (replace || !c.clip)) { wrote = true; s.put({ ...c, clip }); } };
  }
  await finished(t);
  changed();
  if (wrote) SM.notifySyncDirty();
};

export const orphanCards = () => findOrphanCards(getAllCards);

export const repointVideo = async (videoId: string, videoPath: string) => {
  await migrateSavedLines().catch(console.error);
  const t = (await db()).transaction(STORE, 'readwrite');
  const s = t.objectStore(STORE);
  const r = s.getAll();
  r.onsuccess = () => (r.result as ReviewCard[]).filter(c => c.videoId === videoId).forEach(c => s.put({ ...c, videoPath }));
  await finished(t);
  changed();
};

// --- Backup and restore (utils/backupData.ts, utils/restore.ts) ---

// Both stores as they are, in one read. Throws when unreadable (never an empty deck instead).
export const readAll = async (): Promise<{ cards: ReviewCard[]; meta: Record<string, unknown>[] }> => {
  const t = (await db()).transaction([STORE, META], 'readonly');
  const cards = t.objectStore(STORE).getAll();
  const meta = t.objectStore(META).getAll();
  await finished(t);
  return { cards: cards.result, meta: meta.result };
};

// Restore: both stores replaced in one transaction. Runs before the app starts, so it
// doesn't wait for the old-bookmark move (the backup's own `meta` says whether that is done).
export const replaceAll = async (cards: ReviewCard[], meta: Record<string, unknown>[]) => {
  const t = (await db()).transaction([STORE, META], 'readwrite');
  const s = t.objectStore(STORE), m = t.objectStore(META);
  s.clear();
  m.clear();
  cards.forEach(c => s.put(c));
  meta.forEach(x => m.put(x));
  await finished(t);
  changed();
};
