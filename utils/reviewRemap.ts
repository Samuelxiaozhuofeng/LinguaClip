// 字幕重排与有声升级时的跨库安全卡片重映射（两阶段可恢复，零 Tauri / backup / syncApply 依赖）。
import type { VideoRecord } from '../types';
import {
  lineCardId,
  migrateSavedLines,
  notifyReviewChanged,
  openReviewDb,
  REVIEW_META,
  REVIEW_STORE,
  txFinished,
  wordCardId,
  type ReviewCard,
} from './review';
import { clipCoversSpan } from './clipSpan';
import { focusFloor, relocateCardFocus } from './reviewFocusPure';
import { moveFocusState, shiftFocusTimes } from './reviewFocusMove';
import { parseSRT, serializeSRT } from './srtParser';
import { mergeCard } from './syncCardMerge';
import { bumpTs } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import {
  META_SYNC_CARDS,
  META_SYNC_TOMBSTONES,
  notifySyncDirty,
  readSyncMetaFromReviewMeta,
} from './syncMeta';
import type { CardSyncMeta } from './syncTypes';
import { getVideoRecord, updateVideoWith } from './videoStorage';

export const REMAP_PENDING_KEY = 'linguaclip_remap_pending';
const DONE_PREFIX = 'remap_done:';

export interface RemapPair {
  fromStart: number;
  toStart: number;
  toEnd: number;
  toText?: string;
}

export interface RemapLineEdit {
  index: number;
  fromStart: number;
  startTime: number;
  endTime: number;
  text: string;
}

export interface RemapArgs {
  videoId: string;
  remapId: string;
  newSubtitleText: string;
  newSubsAt: number;
  newSubsBy: string;
  pairs: RemapPair[];
  patch?: Partial<VideoRecord>;
  lineEdit?: RemapLineEdit;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function writePending(args: RemapArgs): void {
  if (typeof localStorage === 'undefined') {
    throw new Error('remap:storage_unavailable');
  }
  const payload: RemapArgs = {
    remapId: args.remapId,
    videoId: args.videoId,
    newSubtitleText: args.newSubtitleText,
    newSubsAt: args.newSubsAt,
    newSubsBy: args.newSubsBy,
    pairs: args.pairs,
    ...(args.patch ? { patch: args.patch } : {}),
    ...(args.lineEdit ? { lineEdit: args.lineEdit } : {}),
  };
  localStorage.setItem(REMAP_PENDING_KEY, JSON.stringify(payload));
}

function clearPending(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(REMAP_PENDING_KEY);
  } catch { /* ignore */ }
}

function parsePending(raw: string | null): RemapArgs | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isObj(parsed)) return null;
    if (
      typeof parsed.remapId !== 'string' || !parsed.remapId ||
      typeof parsed.videoId !== 'string' || !parsed.videoId ||
      typeof parsed.newSubtitleText !== 'string' ||
      typeof parsed.newSubsAt !== 'number' || !Number.isFinite(parsed.newSubsAt) ||
      typeof parsed.newSubsBy !== 'string' ||
      !Array.isArray(parsed.pairs)
    ) {
      return null;
    }
    const pairs: RemapPair[] = [];
    for (const p of parsed.pairs) {
      if (
        !isObj(p) ||
        typeof p.fromStart !== 'number' || !Number.isFinite(p.fromStart) ||
        typeof p.toStart !== 'number' || !Number.isFinite(p.toStart) ||
        typeof p.toEnd !== 'number' || !Number.isFinite(p.toEnd)
      ) {
        return null;
      }
      pairs.push({
        fromStart: p.fromStart,
        toStart: p.toStart,
        toEnd: p.toEnd,
        ...(typeof p.toText === 'string' ? { toText: p.toText } : {}),
      });
    }
    let lineEdit: RemapLineEdit | undefined;
    if (isObj(parsed.lineEdit)) {
      const le = parsed.lineEdit;
      if (
        typeof le.index === 'number' && Number.isInteger(le.index) && le.index >= 0 &&
        typeof le.fromStart === 'number' && Number.isFinite(le.fromStart) &&
        typeof le.startTime === 'number' && Number.isFinite(le.startTime) &&
        typeof le.endTime === 'number' && Number.isFinite(le.endTime) &&
        typeof le.text === 'string'
      ) {
        lineEdit = { index: le.index, fromStart: le.fromStart, startTime: le.startTime, endTime: le.endTime, text: le.text };
      }
    }
    return {
      remapId: parsed.remapId,
      videoId: parsed.videoId,
      newSubtitleText: parsed.newSubtitleText,
      newSubsAt: parsed.newSubsAt,
      newSubsBy: parsed.newSubsBy,
      pairs,
      ...(isObj(parsed.patch) ? { patch: parsed.patch as Partial<VideoRecord> } : {}),
      ...(lineEdit ? { lineEdit } : {}),
    };
  } catch {
    return null;
  }
}

function applySingleLineEdit(currentSubtitleText: string, edit: RemapLineEdit): { subtitleText: string; totalSubtitles: number } | null {
  const live = parseSRT(currentSubtitleText);
  if (live.length === 0) return null;
  let idx = edit.index < live.length && Math.abs(live[edit.index].startTime - edit.fromStart) < 0.01 ? edit.index : -1;
  if (idx < 0) idx = live.findIndex(l => Math.abs(l.startTime - edit.fromStart) < 0.01);
  if (idx < 0) idx = edit.index < live.length ? edit.index : -1;
  if (idx < 0) return null;
  const nextLines = live.map((l, i) =>
    i === idx ? { ...l, text: edit.text, startTime: edit.startTime, endTime: edit.endTime } : l,
  );
  return { subtitleText: serializeSRT(nextLines), totalSubtitles: nextLines.length };
}

export async function remapVideoCards(
  args: RemapArgs,
): Promise<{ remapped: number; tombstoned: number; subtitleText: string; subsAt: number }> {
  const { videoId, remapId, newSubtitleText, newSubsAt, newSubsBy, pairs, patch, lineEdit } = args;

  // Phase 1: persist pending record so a mid-flight crash can resume cleanly.
  // Abort before touching IDB if recovery log cannot be persisted.
  writePending(args);

  // Check whether audio source actually changed (B5: only drop stale clips when patch.videoPath differs).
  const existingRec = patch?.videoPath !== undefined
    ? await getVideoRecord(videoId).catch(() => null)
    : null;
  const dropClip = patch?.videoPath !== undefined && existingRec !== null && patch.videoPath !== existingRec.videoPath;

  // Phase 2: atomically remap matching cards + sync metadata inside one IDB transaction.
  await migrateSavedLines().catch(() => {});
  const db = await openReviewDb();
  const doneKey = `${DONE_PREFIX}${remapId}`;
  const devId = newSubsBy || getSyncDeviceId();
  const now = Date.now();
  let remapped = 0;
  let tombstoned = 0;

  {
    const tx = db.transaction([REVIEW_STORE, REVIEW_META], 'readwrite');
    const cStore = tx.objectStore(REVIEW_STORE);
    const mStore = tx.objectStore(REVIEW_META);
    const cAllReq = cStore.getAll();
    const mAllReq = mStore.getAll();
    let cardsReady = false;
    let metaReady = false;

    const run = () => {
      if (!cardsReady || !metaReady) return;
      const allCards = (cAllReq.result as ReviewCard[] | undefined) ?? [];
      const allMeta = (mAllReq.result as Record<string, unknown>[] | undefined) ?? [];

      // Crash-recovery idempotency: already remapped in a previous run before Phase 3 completed.
      if (allMeta.some(row => isObj(row) && row.id === doneKey)) return;

      const pairByFrom = new Map<string, RemapPair>();
      for (const pair of pairs) {
        pairByFrom.set(pair.fromStart.toFixed(2), pair);
      }

      const cardMap = new Map<string, ReviewCard>(allCards.map(c => [c.id, c]));
      const sourceCards = allCards.filter(
        c => c.videoId === videoId && c.start >= 0 && pairByFrom.has(c.start.toFixed(2)),
      );
      const sourceIdSet = new Set(sourceCards.map(c => c.id));

      const liveMeta = readSyncMetaFromReviewMeta(allMeta);
      const nextCardMeta: Record<string, CardSyncMeta> = { ...liveMeta.cardMeta };
      const nextTombs = {
        videos: { ...liveMeta.tombstones.videos },
        cards: { ...liveMeta.tombstones.cards },
        ...(liveMeta.tombstones.gcFloorAt !== undefined ? { gcFloorAt: liveMeta.tombstones.gcFloorAt } : {}),
      };

      const finalCards = new Map<string, ReviewCard>();
      const finalMeta = new Map<string, CardSyncMeta>();

      const stripClipIfNeeded = (
        card: ReviewCard,
        refSpan: { start: number; end: number },
        toStart: number,
        toEnd: number,
      ): ReviewCard => {
        if (!card.clip) return card;
        if (!dropClip && clipCoversSpan(card.clip, refSpan, toStart, toEnd)) return card;
        const { clip: _dropped, ...rest } = card;
        return rest;
      };

      for (const old of sourceCards) {
        const pair = pairByFrom.get(old.start.toFixed(2))!;
        const newId = old.deck === 'word' && old.word
          ? wordCardId(videoId, pair.toStart, old.word)
          : lineCardId(videoId, pair.toStart);

        // Focus spans follow the line: times shifted by the new start here; the text is re-found once, against the
        // final text, right before the put (docs/relisten.md「改字幕」).
        let nextCard: ReviewCard = stripClipIfNeeded({
          ...old,
          id: newId,
          start: pair.toStart,
          end: pair.toEnd,
          ...(pair.toText ? { text: pair.toText } : {}),
          ...(patch?.videoPath !== undefined ? { videoPath: patch.videoPath } : {}),
        }, old, pair.toStart, pair.toEnd);
        nextCard = shiftFocusTimes(nextCard, pair.toStart - old.start, { now, by: devId });

        const rawMeta = liveMeta.cardMeta[old.id];
        let baseMeta: CardSyncMeta = rawMeta ? { ...rawMeta } : { bornAt: old.createdAt || now };
        const existingTargetTomb = nextTombs.cards[newId] ?? 0;
        const targetBound = Math.max(existingTargetTomb, liveMeta.cardMeta[newId]?.resetAt ?? 0);
        if (newId !== old.id || existingTargetTomb > 0) {
          // Moving onto another id: the target id's own history boundary (its tombstone, consumed below, or its resetAt —
          // whether or not that card is itself moving in this remap) becomes this card's resetAt, and its live focus / stop
          // state is stamped anew past it, so neither an old offline copy of the target's previous life comes back nor the
          // moved state is taken for it. Which card the content merges with is decided separately below.
          ({ card: nextCard, meta: baseMeta } = moveFocusState(
            nextCard, baseMeta, focusFloor(rawMeta), targetBound, { now, by: devId },
          ));
        }
        if (newId !== old.id) {
          // Born strictly after the same target boundary: a device still holding the target's old tombstone (≤ that
          // boundary) must not delete this card even when the clock was set back.
          baseMeta.bornAt = bumpTs(Math.max(baseMeta.bornAt || 0, targetBound), now);
        } else if (existingTargetTomb >= (baseMeta.bornAt || 0)) {
          baseMeta.bornAt = bumpTs(existingTargetTomb, now);
        }
        if (pair.toText && pair.toText !== old.text) {
          baseMeta.textAt = bumpTs(baseMeta.textAt ?? 0, now);
          baseMeta.textBy = devId;
        }

        const prevTarget = finalCards.get(newId);
        if (prevTarget) {
          const merged = mergeCard(nextCard, baseMeta, devId, prevTarget, finalMeta.get(newId), devId);
          finalCards.set(newId, {
            ...merged.card,
            id: newId,
            start: pair.toStart,
            end: pair.toEnd,
            ...(pair.toText ? { text: pair.toText } : {}),
          });
          finalMeta.set(
            newId,
            pair.toText && pair.toText !== merged.card.text
              ? { ...merged.meta, textAt: bumpTs(merged.meta.textAt ?? 0, now), textBy: devId }
              : merged.meta,
          );
        } else if (!sourceIdSet.has(newId) && cardMap.has(newId)) {
          const existing = cardMap.get(newId)!;
          const merged = mergeCard(nextCard, baseMeta, devId, existing, liveMeta.cardMeta[newId], devId);
          const mergedCard: ReviewCard = {
            ...merged.card,
            id: newId,
            start: pair.toStart,
            end: pair.toEnd,
            ...(pair.toText ? { text: pair.toText } : {}),
          };
          finalCards.set(
            newId,
            nextCard.clip ? mergedCard : stripClipIfNeeded(mergedCard, existing, pair.toStart, pair.toEnd),
          );
          finalMeta.set(
            newId,
            pair.toText && pair.toText !== merged.card.text
              ? { ...merged.meta, textAt: bumpTs(merged.meta.textAt ?? 0, now), textBy: devId }
              : merged.meta,
          );
        } else {
          finalCards.set(newId, nextCard);
          finalMeta.set(newId, baseMeta);
        }
      }

      const finalTargetIds = new Set(finalCards.keys());
      // Anti-self-kill: tombstone ONLY `sourceIds − finalTargetIds` (set difference).
      const tombstoneIds = [...sourceIdSet].filter(id => !finalTargetIds.has(id));

      for (const oldId of tombstoneIds) {
        cStore.delete(oldId);
        const oldCard = cardMap.get(oldId);
        const born = liveMeta.cardMeta[oldId]?.bornAt ?? oldCard?.createdAt ?? 0;
        nextTombs.cards[oldId] = bumpTs(Math.max(born, nextTombs.cards[oldId] ?? 0), now);
        delete nextCardMeta[oldId];
      }

      for (const [id, card] of finalCards) {
        cStore.put(relocateCardFocus(card, { now, by: devId })); // checked against the final text
        nextCardMeta[id] = finalMeta.get(id)!;
        delete nextTombs.cards[id];
      }

      remapped = sourceCards.length;
      tombstoned = tombstoneIds.length;

      mStore.put({ id: META_SYNC_CARDS, map: nextCardMeta });
      mStore.put({
        id: META_SYNC_TOMBSTONES,
        videos: nextTombs.videos,
        cards: nextTombs.cards,
        ...(nextTombs.gcFloorAt !== undefined ? { gcFloorAt: nextTombs.gcFloorAt } : {}),
      });
      mStore.put({ id: doneKey, at: now });
    };

    cAllReq.onsuccess = () => { cardsReady = true; run(); };
    mAllReq.onsuccess = () => { metaReady = true; run(); };
    await txFinished(tx);
  }

  // Phase 3: update the video record directly via `updateVideoWith` (never swallow IDB errors).
  const parsedCount = parseSRT(newSubtitleText).length;
  let committedText = newSubtitleText;
  let committedSubsAt = newSubsAt;
  const written = await updateVideoWith(videoId, rec => {
    const mergedLine = lineEdit ? applySingleLineEdit(rec.subtitleText, lineEdit) : null;
    committedText = mergedLine ? mergedLine.subtitleText : newSubtitleText;
    const totalSubtitles = mergedLine ? mergedLine.totalSubtitles : (parsedCount || rec.totalSubtitles);
    committedSubsAt = lineEdit ? bumpTs(rec.subsAt ?? 0, newSubsAt) : newSubsAt;
    return {
      ...rec,
      ...(patch ?? {}),
      subtitleText: committedText,
      totalSubtitles,
      subsAt: committedSubsAt,
      subsBy: newSubsBy,
    };
  });
  if (written) {
    committedText = written.subtitleText;
    committedSubsAt = written.subsAt ?? committedSubsAt;
  }

  // 「我的表达」: the old version's exposure is void and its sources are found again (or disabled) — only once really committed.
  if (written) void import('./speakDrill/exprStore').then(m => m.reviseExprVideo(videoId, committedText)).catch(console.error);
  // 看剧标记：字幕修订提交后按 pairs（优先）或同原文 ±10 秒重定位，找不到标 lost。
  if (written) void import('./watchMarks').then(m => m.reviseWatchMarks(videoId, committedText, pairs)).catch(console.error);

  // Phase 4: only clear pending after both IDB writes have committed.
  clearPending();
  notifyReviewChanged();
  notifySyncDirty();
  return { remapped, tombstoned, subtitleText: committedText, subsAt: committedSubsAt };
}

export async function resumePendingRemap(): Promise<void> {
  if (typeof localStorage === 'undefined') return;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(REMAP_PENDING_KEY);
  } catch {
    return;
  }
  if (!raw) return;
  const pending = parsePending(raw);
  if (!pending) {
    clearPending();
    return;
  }
  await remapVideoCards(pending);
}
