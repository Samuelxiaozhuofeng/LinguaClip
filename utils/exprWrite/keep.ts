// 写一句反馈选词的收藏与原子撤销：表达无来源复用 exprStore，词卡存独立文本来源 expr-write-${lang}（无假媒体、无全文），
// 建卡即补 keptOrphans 兼容旧端；可撤销期内暂挂不发布、撤销不写新全局墓碑并保留既有墓碑，关题或超期放行发布。
import { t } from '../i18n';
import { withSharedRestoreLock } from '../picture/localLocks';
import {
  getCard, migrateSavedLines, newCard, notifyReviewChanged, openReviewDb, REVIEW_META, REVIEW_STORE, txFinished, wordCardId,
  type ReviewCard,
} from '../review';
import { forget, hasKeptOrphan, keepOrphans, unkeepOrphan } from '../reviewLegacy';
import { EXPR_ROW } from '../speakDrill/exprModel';
import { findExpr } from '../speakDrill/exprEdit';
import { loadExpr, saveExpr, undoSaveExpr } from '../speakDrill/exprStore';
import {
  META_SYNC_CARDS, META_SYNC_TOMBSTONES, metaOnAddWord, notifySyncDirty, readSyncMetaFromReviewMeta,
} from '../syncMeta';
import type { PickItem } from './mining';
import { isPickHoldActive, META_PICK_HOLDS, PICK_HOLD_TTL_MS, readPickHoldsRow, type PickHold } from './pickHold';
import { pickSourceId, pickSourceLang } from './source';

type PickKind = 'expr' | 'word';
type UndoFn = () => Promise<void>;

const releasers = new WeakMap<UndoFn, () => Promise<void>>();

const makeToken = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const putMetaSync = (m: IDBObjectStore, cards: ReturnType<typeof readSyncMetaFromReviewMeta>['cardMeta'], tomb: ReturnType<typeof readSyncMetaFromReviewMeta>['tombstones']) => {
  m.put({ id: META_SYNC_CARDS, map: cards });
  m.put({ id: META_SYNC_TOMBSTONES, videos: tomb.videos, cards: tomb.cards, ...(tomb.gcFloorAt !== undefined ? { gcFloorAt: tomb.gcFloorAt } : {}) });
};

const putHolds = (m: IDBObjectStore, holds: Record<string, PickHold>) => {
  if (Object.keys(holds).length > 0) m.put({ id: META_PICK_HOLDS, map: holds });
  else m.delete(META_PICK_HOLDS);
};

function readPickTx(
  s: IDBObjectStore,
  m: IDBObjectStore,
  id: string,
  run: (cur: ReviewCard | undefined, cards: ReturnType<typeof readSyncMetaFromReviewMeta>['cardMeta'], tomb: ReturnType<typeof readSyncMetaFromReviewMeta>['tombstones'], holds: Record<string, PickHold>) => void,
) {
  const rCard = s.get(id);
  const rMeta = m.get(META_SYNC_CARDS);
  const rTomb = m.get(META_SYNC_TOMBSTONES);
  const rHold = m.get(META_PICK_HOLDS);
  let left = 4;
  const done = () => {
    if (--left) return;
    const rows = [rMeta.result, rTomb.result].filter(Boolean) as Record<string, unknown>[];
    const { cardMeta, tombstones } = readSyncMetaFromReviewMeta(rows);
    run(rCard.result as ReviewCard | undefined, cardMeta, tombstones, readPickHoldsRow(rHold.result));
  };
  rCard.onsuccess = rMeta.onsuccess = rTomb.onsuccess = rHold.onsuccess = done;
}

function normalize(lang: string, item: PickItem) {
  const srcLang = lang.trim().toLowerCase();
  const base = item.base.trim();
  const text = item.text.trim();
  const meaning = item.meaning.trim();
  return { srcLang, base, text, meaning };
}

function validPick(srcLang: string, base: string, text: string, meaning: string): boolean {
  return !!srcLang && !!base && !!text && !!meaning && !!pickSourceLang(pickSourceId(srcLang));
}

export async function hasPick(kind: PickKind, lang: string, item: PickItem): Promise<boolean> {
  const { srcLang, base, text, meaning } = normalize(lang, item);
  if (!validPick(srcLang, base, text, meaning)) return false;
  if (kind === 'expr') {
    const st = await loadExpr();
    if (st.status !== 'ok' || st.bad.includes(EXPR_ROW)) return false;
    const found = findExpr(st.exprs, { lang: srcLang, base, meaning });
    return !!found && !found.out;
  }
  const id = wordCardId(pickSourceId(srcLang), -1, base);
  return !!(await getCard(id));
}

export async function keepPick(kind: PickKind, lang: string, item: PickItem): Promise<null | UndoFn> {
  const { srcLang, base, text, meaning } = normalize(lang, item);
  if (!validPick(srcLang, base, text, meaning)) throw new Error('Invalid pick');

  if (kind === 'expr') {
    const res = await saveExpr({ lang: srcLang, base, text, meaning });
    const undo = res?.undo;
    if (!undo) return null;
    return async () => { await undoSaveExpr(undo); };
  }

  const videoId = pickSourceId(srcLang);
  const id = wordCardId(videoId, -1, base);
  await migrateSavedLines().catch(console.error);
  const hadKept = hasKeptOrphan(id);
  const token = await withSharedRestoreLock(async () => {
    const db = await openReviewDb();
    const tx = db.transaction([REVIEW_STORE, REVIEW_META], 'readwrite');
    const s = tx.objectStore(REVIEW_STORE);
    const m = tx.objectStore(REVIEW_META);
    let createdToken: string | null = null;
    readPickTx(s, m, id, (cur, cards, tomb, holds) => {
      if (cur) return;
      const now = Date.now();
      const prevTomb = tomb.cards[id] ?? 0;
      const card = newCard({
        id, deck: 'word', videoId, videoName: t('ew.title'),
        text, word: base, definition: meaning, example: '', start: -1, end: -1,
      }, 'lookup', now);
      s.put(card);
      metaOnAddWord(cards, tomb, id, null, card, now);
      const bornAt = cards[id]?.bornAt ?? 0;
      const noteAt = cards[id]?.noteAt ?? 0;
      const noteBy = cards[id]?.noteBy ?? '';
      createdToken = makeToken();
      holds[id] = {
        token: createdToken, createdAt: now, bornAt, noteAt, noteBy,
        text: card.text, word: card.word ?? base, definition: card.definition ?? meaning,
        prevTomb, hadKept, expiresAt: now + PICK_HOLD_TTL_MS,
      };
      putMetaSync(m, cards, tomb);
      putHolds(m, holds);
    });
    await txFinished(tx);
    return createdToken;
  }, () => { throw new Error('restore pending'); });

  // Self-heal keptOrphans for both newly created and pre-existing cards so older clients never flag them as orphans.
  keepOrphans([id]);
  if (!token) return null;
  notifyReviewChanged();
  const undo: UndoFn = () => undoCreatedWord(id, token);
  releasers.set(undo, () => releaseCreatedWord(id, token));
  return undo;
}

/** End the local undo window without deleting the card so sync can publish it immediately. */
export async function releasePick(undo: UndoFn | null | undefined): Promise<void> {
  const fn = undo ? releasers.get(undo) : undefined;
  if (fn) await fn();
}

async function releaseCreatedWord(id: string, token: string): Promise<void> {
  await migrateSavedLines().catch(console.error);
  const shouldSync = await withSharedRestoreLock(async () => {
    const db = await openReviewDb();
    const tx = db.transaction([REVIEW_STORE, REVIEW_META], 'readwrite');
    const s = tx.objectStore(REVIEW_STORE);
    const m = tx.objectStore(REVIEW_META);
    let dirty = false;
    readPickTx(s, m, id, (cur, cards, tomb, holds) => {
      const hold = holds[id];
      if (!hold || hold.token !== token) return;
      delete holds[id];
      putHolds(m, holds);
      if (!cur) return;
      dirty = true;
      const curBorn = cards[id]?.bornAt ?? 0;
      const tAt = tomb.cards[id];
      if (curBorn === hold.bornAt && tAt !== undefined && tAt <= hold.prevTomb && tAt < hold.bornAt) {
        delete tomb.cards[id];
        putMetaSync(m, cards, tomb);
      }
    });
    await txFinished(tx);
    return dirty;
  }, () => { throw new Error('restore pending'); });

  if (shouldSync) notifySyncDirty();
}

async function undoCreatedWord(id: string, token: string): Promise<void> {
  await migrateSavedLines().catch(console.error);
  const out = await withSharedRestoreLock(async () => {
    const db = await openReviewDb();
    const tx = db.transaction([REVIEW_STORE, REVIEW_META], 'readwrite');
    const s = tx.objectStore(REVIEW_STORE);
    const m = tx.objectStore(REVIEW_META);
    let deleted = false;
    let removeKept = false;
    let publishStale = false;
    readPickTx(s, m, id, (cur, cards, tomb, holds) => {
      const hold = holds[id];
      if (!hold || hold.token !== token) return;
      const now = Date.now();
      if (!cur || !isPickHoldActive(cur, cards[id], hold, now)) {
        delete holds[id];
        putHolds(m, holds);
        if (cur) publishStale = true;
        return;
      }
      deleted = true;
      removeKept = !hold.hadKept;
      s.delete(id);
      delete cards[id];
      delete holds[id];
      // Never write a new global tombstone; only keep any tombstone that already existed before this pick.
      if (hold.prevTomb > 0 && (tomb.cards[id] ?? 0) < hold.prevTomb) tomb.cards[id] = hold.prevTomb;
      putMetaSync(m, cards, tomb);
      putHolds(m, holds);
      forget(tx, [id], REVIEW_META);
    });
    await txFinished(tx);
    return { deleted, removeKept, publishStale };
  }, () => { throw new Error('restore pending'); });

  if (out.deleted) {
    if (out.removeKept) unkeepOrphan(id);
    notifyReviewChanged();
  } else if (out.publishStale) {
    notifySyncDirty();
  }
}
