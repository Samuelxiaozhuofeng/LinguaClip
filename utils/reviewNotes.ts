// 卡片 AI 笔记安全写入（B1.3）：同事务更新 card.ai 与 sync_cards.noteAt/noteBy，保留 clip/mastered/ankiAt。
import {
  addLine,
  getCard,
  lineCardId,
  migrateSavedLines,
  notifyReviewChanged,
  openReviewDb,
  REVIEW_META,
  REVIEW_STORE,
  txFinished,
  wordCardId,
  type LineRef,
  type ReviewCard,
} from './review';
import { metaOnNote, notifySyncDirty, touchCardMetaInTx } from './syncMeta';

const MAX_CARD_NOTE_CHARS = 4000;

function trimToBudget(text: string): string {
  const clean = text.trim();
  if (clean.length <= MAX_CARD_NOTE_CHARS) return clean;
  return clean.slice(clean.length - MAX_CARD_NOTE_CHARS).trimStart();
}

/**
 * Update `card.ai` on an existing review card in one `[cards, meta]` IndexedDB transaction,
 * preserving all existing fields (`clip`, `mastered`, `ankiAt`, `fsrs`, `saved`, `reasons`, etc.)
 * and bumping `sync_cards[cardId].noteAt/noteBy` via `metaOnNote`.
 *
 * Returns the updated card, or `null` if the card does not exist or `note` is empty.
 * Double-click safe: appending text already contained in `old.ai` is an idempotent no-op.
 */
export async function setCardNote(
  cardId: string,
  note: string,
  mode: 'append' | 'replace' = 'append',
): Promise<ReviewCard | null> {
  const trimmed = note.trim();
  if (!cardId || !trimmed) return null;

  await migrateSavedLines().catch(console.error);
  const t = (await openReviewDb()).transaction([REVIEW_STORE, REVIEW_META], 'readwrite');
  const s = t.objectStore(REVIEW_STORE);
  const m = t.objectStore(REVIEW_META);

  let result: ReviewCard | null = null;
  let wrote = false;
  const req = s.get(cardId);
  req.onsuccess = () => {
    const old = (req.result as ReviewCard | undefined) ?? null;
    if (!old) return;

    const prev = (old.ai ?? '').trim();
    let nextAi: string;
    if (mode === 'replace') {
      nextAi = trimToBudget(trimmed);
      if (prev === nextAi) {
        result = old;
        return;
      }
    } else {
      if (prev && (prev === trimmed || prev.includes(trimmed))) {
        result = old;
        return;
      }
      nextAi = trimToBudget(prev ? `${prev}\n\n${trimmed}` : trimmed);
      if (prev === nextAi) {
        result = old;
        return;
      }
    }

    const updated: ReviewCard = { ...old, ai: nextAi };
    result = updated;
    wrote = true;
    s.put(updated);
    touchCardMetaInTx(m, (cards, tomb) => metaOnNote(cards, tomb, cardId, old));
  };

  await txFinished(t);
  if (wrote) {
    notifyReviewChanged();
    notifySyncDirty();
  }
  return result;
}

/**
 * Attach an AI tutor note to the best matching review card for this line/word:
 * 1) Existing word card (when `word` is provided),
 * 2) Existing sentence card for `(videoId, start)`,
 * 3) Otherwise creates the sentence card via `addLine(ref, 'saved')` (skipped for `generated` material)
 *    and appends the note in a safe transaction.
 */
export async function saveTutorNote(opts: {
  ref: LineRef;
  word?: string;
  note: string;
  generated?: boolean;
}): Promise<ReviewCard | null> {
  if (opts.generated) return null;
  const trimmed = opts.note.trim();
  if (!opts.ref.videoId || !trimmed) return null;

  if (opts.word) {
    const wid = wordCardId(opts.ref.videoId, opts.ref.start, opts.word);
    const existingWord = await getCard(wid);
    if (existingWord) return setCardNote(wid, trimmed, 'append');
  }

  const lid = lineCardId(opts.ref.videoId, opts.ref.start);
  const existingLine = await getCard(lid);
  if (existingLine) return setCardNote(lid, trimmed, 'append');

  const added = await addLine(opts.ref, 'saved');
  if (!added) return null;
  return setCardNote(added.id, trimmed, 'append');
}
