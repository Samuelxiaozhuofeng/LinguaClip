// 回听字幕下那一行的「加入复习 / 复习中 ✓」按钮与旁边几秒的撤销 / 说明（docs/relisten.md「回听里的求助入口」）。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { useT, type DictKey } from '../utils/i18n';
import { fillClips, holdClips } from '../utils/clips';
import {
  getCard, lineCardId, restoreCard, subscribeCards,
  type AddLineResult, type ReviewCard,
} from '../utils/review';
import { removeIfNeverReviewed } from '../utils/reviewSafeDelete';
import { addLineToReview, undoAddLineToReview } from '../utils/reviewFocus';
import {
  addToReview, createOpGate, removeIfFresh, reviewBtnState, settleRemove, undoRemove,
  type Held, type MarkReviewDeps, type RemoveVerdict,
} from '../utils/markReviewToggle';
import type { WatchMark } from '../utils/watchMarksPure';

const undoAddLine = (res: AddLineResult) => undoAddLineToReview(res);
const DEPS: MarkReviewDeps = { getCard, addLineToReview, undoAddLine, removeIfNeverReviewed, restoreCard, holdClips, fillClips };
const UNDO_MS = 6000;
const NOTE_MS = 4000;

type Note =
  | { kind: 'added'; res: AddLineResult }
  | { kind: 'removed'; held: Held }
  | { kind: 'say'; key: DictKey; n?: number };

const keptKey = (v: Exclude<RemoveVerdict, { kind: 'fresh' }>): { key: DictKey; n?: number } => (
  v.kind === 'reviewed' ? { key: 'watch.replayReviewReviewed', n: v.reps }
    : v.kind === 'mastered' ? { key: 'watch.replayReviewMastered' }
      : { key: 'watch.replayReviewTouched' }
);

export const MarkReviewBtn: React.FC<{
  videoId: string;
  videoName: string;
  videoPath?: string;
  mark: WatchMark;
  busy: boolean;
  className: string;
}> = ({ videoId, videoName, videoPath, mark, busy, className }) => {
  const t = useT();
  const id = lineCardId(videoId, mark.start);
  const [card, setCard] = useState<ReviewCard | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [working, setWorking] = useState(false);
  const noteRef = useRef<Note | null>(null);
  noteRef.current = note;
  // Async results are bound to this card, this mount and this action; see createOpGate.
  const gate = useRef(createOpGate(id)).current;
  gate.setKey(id);
  useEffect(() => { gate.open(); return () => gate.close(); }, [gate]);

  // The card as it is now (live: review, the sidebar and other windows write it too).
  useEffect(() => {
    let alive = true;
    const read = () => { getCard(id).then(c => { if (alive) setCard(c); }).catch(console.error); };
    read();
    const unsub = subscribeCards(read);
    return () => { alive = false; unsub(); };
  }, [id]);

  // A removal's undo offer that ends unused lets the clip files go; a new line drops the offer.
  const dropNote = useCallback(() => {
    const cur = noteRef.current;
    if (cur?.kind === 'removed') cur.held.release();
    noteRef.current = null;
    setNote(null);
  }, []);
  useEffect(() => dropNote, [id, dropNote]);
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(dropNote, note.kind === 'say' ? NOTE_MS : UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [note, dropNote]);

  const show = (n: Note | null) => { dropNote(); noteRef.current = n; setNote(n); };
  const failed = (e: unknown) => { console.error(e); show({ kind: 'say', key: 'watch.replayReviewFailed' }); };

  // Writes never hold up the replay: fire and forget, a line to say when they fail.
  const run = (task: (fresh: () => boolean) => Promise<void>) => {
    if (working) return;
    setWorking(true);
    const fresh = gate.start();
    task(fresh).catch(e => { if (fresh()) failed(e); else console.error(e); }).finally(() => { if (fresh()) setWorking(false); });
  };

  const state = reviewBtnState(card);
  const add = () => run(async fresh => {
    const out = await addToReview(DEPS, id, { videoId, videoName, videoPath, text: mark.text, start: mark.start, end: mark.end });
    if (!fresh()) return;
    if (out.kind === 'mastered') show({ kind: 'say', key: 'watch.replayReviewMastered' });
    else if (out.kind === 'added' && out.undoable) show({ kind: 'added', res: out.res });
  });
  const undoAdd = (res: AddLineResult) => run(async () => { show(null); await undoAddLine(res); });
  const remove = () => {
    const cur = noteRef.current;
    // Still inside this button's own undo window: take back exactly what it added.
    if (cur?.kind === 'added' && cur.res.id === id) { undoAdd(cur.res); return; }
    run(async fresh => {
      const out = settleRemove(await removeIfFresh(DEPS, id), fresh());
      if (!out) return;
      if (out.kind === 'removed') show({ kind: 'removed', held: out.held });
      else if (out.kind === 'kept') show({ kind: 'say', ...keptKey(out.verdict) });
      else show(null);
    });
  };
  const undoRemoval = (held: Held) => run(async () => {
    noteRef.current = null; // handed to undoRemove: it releases the files itself
    setNote(null);
    await undoRemove(DEPS, held);
  });

  const inReview = state === 'in';
  return (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        data-replay-review
        data-native-keys
        disabled={busy || working}
        aria-pressed={inReview}
        onClick={e => { e.currentTarget.blur(); if (inReview) remove(); else add(); }}
        title={inReview ? t('watch.replayReviewRemoveTip') : undefined}
        className={`${className} inline-flex items-center gap-1 ${inReview ? 'bg-white/15' : ''}`}
      >
        {inReview && <Check size={12} />}
        <span>{inReview ? t('watch.replayReviewIn') : t('watch.replayReviewAdd')}</span>
      </button>
      {note?.kind === 'added' && (
        <button type="button" data-native-keys disabled={busy || working} onClick={e => { e.currentTarget.blur(); undoAdd(note.res); }} className={`${className} underline underline-offset-2`}>
          {t('studio.undo')}
        </button>
      )}
      {note?.kind === 'removed' && (
        <span className="inline-flex items-center gap-1 text-xs text-white/70 whitespace-nowrap">
          {t('watch.replayReviewRemoved')}
          <button type="button" data-native-keys disabled={busy || working} onClick={e => { e.currentTarget.blur(); undoRemoval(note.held); }} className={`${className} underline underline-offset-2`}>
            {t('studio.undo')}
          </button>
        </span>
      )}
      {note?.kind === 'say' && (
        <span data-replay-review-note className="text-xs text-white/70 px-1 whitespace-nowrap">{t(note.key, note.n !== undefined ? { n: note.n } : undefined)}</span>
      )}
    </span>
  );
};
