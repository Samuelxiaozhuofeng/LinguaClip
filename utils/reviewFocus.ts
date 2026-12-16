// 听辨片段与停止复习的唯一写入口（docs/relisten.md「听辨片段复习（第三期）」不变量 1）：每个操作一个 readwrite([cards, meta]) 事务，
// 读最新卡再写、{...old} 保留 clip，同事务更新 sync_cards；恢复期间（withSharedRestoreLock 的 pending）拒写；失败只记日志、返回 null，绝不抛到练习路径。
import { getVideoFromDB } from './fileSystemAccess';
import { withSharedRestoreLock } from './picture/localLocks';
import {
  lineCardId, migrateSavedLines, newCard, notifyReviewChanged, openReviewDb, REVIEW_META, REVIEW_STORE, txFinished, withReason,
  type AddLineResult, type LineRef, type Removed, type ReviewCard,
} from './review';
import { forget } from './reviewLegacy';
import { neverReviewed } from './reviewSafeDelete';
import { revertAddedLine, unmastered, type Focus } from './reviewSchedule';
import {
  addFocusTo, focusFloor, focusItemProblem, nextStopAt, readFocus, selectionWant, withoutFocus, type AddFocusVerdict, type FocusInput,
} from './reviewFocusPure';
import { bumpTs } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import * as SM from './syncMeta';
import type { CardSyncMeta, SyncTombstones } from './syncTypes';

export { readFocus, MAX_LOCAL_FOCUS, focusFits, type FocusInput, type AddFocusVerdict } from './reviewFocusPure';

const newFocusId = (): string => {
  const b = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  return `f${Array.from(b, x => x.toString(16).padStart(2, '0')).join('')}`;
};

type Ctx = { cards: Record<string, CardSyncMeta>; tomb: SyncTombstones; listed: boolean; pending: boolean; now: number; by: string };
// card: undefined = 不写；null = 删卡（连同步墓碑、old-bookmark forget）。
type Decision<R> = { result: R; card?: ReviewCard | null };

// 本世新写入的时间：盖在 resetAt 与未消费墓碑之后（时钟回拨也不被自己的 resetAt 当成上一世）。
const stampOf = (ctx: Ctx, id: string): number => bumpTs(focusFloor(ctx.cards[id], ctx.tomb.cards[id]), ctx.now);

const metaOf = (ctx: Ctx, id: string, old: ReviewCard): CardSyncMeta => {
  const prev = ctx.cards[id];
  return prev ? { ...prev, bornAt: prev.bornAt || old.createdAt || ctx.now } : { bornAt: old.createdAt || ctx.now };
};

// 一个事务：读卡 + sync_cards，decide 决定写什么。恢复挂起 → null；任何失败 → null（记日志）。
async function writeOne<R>(id: string, decide: (old: ReviewCard | null, ctx: Ctx) => Decision<R>): Promise<R | null> {
  try {
    return await withSharedRestoreLock<R | null>(async () => {
      await migrateSavedLines().catch(console.error);
      const t = (await openReviewDb()).transaction([REVIEW_STORE, REVIEW_META], 'readwrite');
      const s = t.objectStore(REVIEW_STORE), m = t.objectStore(REVIEW_META);
      let out: R | null = null, wrote = false;
      const g = m.get('deleted'), mv = m.get('migrated'), r = s.get(id);
      r.onsuccess = () => {
        const old = (r.result as ReviewCard | undefined) ?? null;
        SM.touchCardMetaInTx(m, (cards, tomb) => {
          const ctx: Ctx = { cards, tomb, listed: !!g.result?.ids?.includes(id), pending: !mv.result, now: Date.now(), by: getSyncDeviceId() };
          const d = decide(old, ctx);
          out = d.result;
          if (d.card === undefined) return false; // bad / exists / full / noop: sync_cards and tombstones untouched
          wrote = true;
          if (d.card === null) {
            s.delete(id);
            forget(t, [id], REVIEW_META);
          } else s.put(d.card);
        });
      };
      await txFinished(t);
      if (wrote) { notifyReviewChanged(); SM.notifySyncDirty(); }
      return out;
    }, () => null);
  } catch (e) {
    console.error('[reviewFocus] write failed:', e);
    return null;
  }
}

// 恢复复习（写在 decide 里）：去 stopped，stopAt = -bump。
function resumed(card: ReviewCard, ctx: Ctx, id: string): ReviewCard {
  const meta = metaOf(ctx, id, card);
  if (!card.stopped && !((meta.stopAt ?? 0) > 0)) return card;
  ctx.cards[id] = { ...meta, stopAt: nextStopAt(card, meta, false, ctx.now, ctx.tomb.cards[id]) };
  const { stopped: _s, ...rest } = card;
  return rest;
}

// 撤销凭据：写的时候事务里那张卡的身份（createdAt / bornAt）+ 本次写下后的 stopAt（带符号）+ 写之前的停止 / 听懂了时刻。
// 撤销在同一个读写事务里核对：身份对不上（删了又同 id 新建）或状态已被别处改过（stopAt / unmasteredAt 变了、又标了听懂了、
// 之后又打过分）→ 什么都不写，旧撤销不盖过后来的操作。
export type StateTicket = { id: string; createdAt: number; bornAt?: number; stopAt: number; unmasteredAt?: number; reps?: number; lastReview?: number; wasStopped?: number; wasMastered?: number };

const ticketOf = (ctx: Ctx, id: string, old: ReviewCard): StateTicket => ({
  id, createdAt: old.createdAt, bornAt: ctx.cards[id]?.bornAt, stopAt: ctx.cards[id]?.stopAt ?? 0,
  unmasteredAt: ctx.cards[id]?.unmasteredAt ?? 0, reps: old.fsrs.reps, lastReview: +(old.fsrs.last_review ?? 0),
  ...(old.stopped ? { wasStopped: old.stopped } : {}), ...(old.mastered ? { wasMastered: old.mastered } : {}),
});
const sameCard = (t: StateTicket, cur: ReviewCard | null, ctx: Ctx): cur is ReviewCard =>
  !!cur && cur.createdAt === t.createdAt && (t.bornAt === undefined || ctx.cards[t.id]?.bornAt === t.bornAt)
  && (ctx.cards[t.id]?.stopAt ?? 0) === t.stopAt
  && (t.unmasteredAt === undefined || (ctx.cards[t.id]?.unmasteredAt ?? 0) === t.unmasteredAt)
  && (t.reps === undefined || (cur.fsrs.reps === t.reps && +(cur.fsrs.last_review ?? 0) === t.lastReview));

// 回到复习（恢复 + 去掉听懂了，FSRS 不动），写在 decide 里；返回这次的撤销凭据。
function backToReview(card: ReviewCard, ctx: Ctx, id: string): { card: ReviewCard; ticket: StateTicket } {
  let next = card;
  if (card.mastered) { SM.metaOnUnmastered(ctx.cards, id, card, ctx.now); next = unmastered(next); }
  next = resumed(next, ctx, id);
  return { card: next, ticket: ticketOf(ctx, id, card) };
}

// ticket：这次顺带解除了停止 / 听懂了（原来就有的卡）时给，撤销用 undoResume 按原样还回去。
export interface AddFocusResult { verdict: AddFocusVerdict; cardId: string; created: boolean; focus?: Focus; ticket?: StateTicket }

// 「把这段加入听辨复习」：这句进句子复习（没有卡就建，有就加 saved 原因；停止的恢复、标过听懂了的回到复习）并记下这个片段，同一事务。
// 已记过同一范围 = exists、本机已满 5 个 = full、范围对不上原文 = bad：这三种什么都不写。null = 拒写（AI 生成素材、恢复中、写失败）。
// 选区按 ref.text（查词卡上的原文）取出用户选的那段，事务里在最新卡原文里核对 / 唯一重找：库里卡原文和查词卡不一样又找不到 → bad。
export async function addFocusLine(ref: LineRef, input: FocusInput): Promise<AddFocusResult | null> {
  if (!ref.videoId) return null;
  const rec = await getVideoFromDB(ref.videoId).catch(() => null);
  if (rec?.generated === true) return null;
  const full = ref.videoPath ? ref : { ...ref, videoPath: rec?.videoPath };
  const id = lineCardId(ref.videoId, ref.start), fid = newFocusId();
  const want = selectionWant(ref.text, input?.at) ?? ''; // bad shape / out of range: '' = bad
  return writeOne<AddFocusResult>(id, (old, ctx) => {
    const base = old ? withReason({ ...old, videoPath: full.videoPath ?? old.videoPath }, 'saved') : newCard({ id, deck: 'line', ...full }, 'saved', ctx.now);
    const added = addFocusTo(base, input, { now: stampOf(ctx, id), by: ctx.by, id: fid }, want);
    if (added.verdict !== 'added') return { result: { verdict: added.verdict, cardId: id, created: false, focus: added.focus } };
    SM.metaOnAddLine(ctx.cards, ctx.tomb, id, old, added.card, 'saved', ctx.now);
    if (!old) return { result: { verdict: 'added', cardId: id, created: true, focus: added.focus }, card: added.card };
    const back = backToReview(added.card, ctx, id);
    const ticket = old.stopped || old.mastered ? { ...back.ticket, wasStopped: old.stopped, wasMastered: old.mastered } : undefined;
    return { result: { verdict: 'added', cardId: id, created: false, focus: added.focus, ticket }, card: back.card };
  });
}

export type ResumeResult = { kind: 'resumed'; ticket: StateTicket } | { kind: 'noop' | 'gone' | 'bad' };

// 查词卡「恢复并加入听辨复习」：选区（同 addFocusLine 的校验与文字唯一重定位）确实是这句已记的片段，才恢复 + 去掉听懂了，同一事务。
// 对不上 = bad，什么都不写。
export async function resumeFocusLine(ref: LineRef, input: FocusInput): Promise<ResumeResult | null> {
  if (!ref.videoId) return null;
  const id = lineCardId(ref.videoId, ref.start), want = selectionWant(ref.text, input?.at) ?? '';
  return writeOne<ResumeResult>(id, (old, ctx) => {
    if (!old) return { result: { kind: 'gone' } };
    if (addFocusTo(old, input, { now: ctx.now, by: ctx.by, id: 'probe' }, want).verdict !== 'exists') return { result: { kind: 'bad' } };
    if (!old.stopped && !old.mastered) return { result: { kind: 'noop' } };
    const back = backToReview(old, ctx, id);
    return { result: { kind: 'resumed', ticket: back.ticket }, card: back.card };
  });
}

// 卡片库「恢复」：停止的卡回到复习 = 去掉停止，标过听懂了的也一并去掉（否则恢复了仍不进复习）；FSRS 不动。撤销 = undoResume。
export const resumeFromLibrary = (id: string): Promise<ResumeResult | null> => writeOne<ResumeResult>(id, (old, ctx) => {
  if (!old) return { result: { kind: 'gone' } };
  if (!old.stopped) return { result: { kind: 'noop' } };
  const back = backToReview(old, ctx, id);
  return { result: { kind: 'resumed', ticket: back.ticket }, card: back.card };
});

// 撤销「回到复习」（卡片库恢复、查词卡恢复、加片段顺带解除的停止 / 听懂了）：同一事务里核对是不是那张卡、状态没被别处改过，
// 再把停止与听懂了一次还回去（各自新盖时间，压过刚才的恢复）。不走 setMastered（它对停止卡拒写，分两步会丢听懂了）。
export const undoResume = (t: StateTicket): Promise<'restored' | 'noop' | null> => writeOne<'restored' | 'noop'>(t.id, (cur, ctx) => {
  if (!sameCard(t, cur, ctx) || cur.stopped || cur.mastered) return { result: 'noop' };
  if (!t.wasStopped && !t.wasMastered) return { result: 'noop' };
  let card: ReviewCard = cur;
  if (t.wasMastered) card = { ...card, mastered: Math.max(t.wasMastered, (ctx.cards[t.id]?.unmasteredAt ?? 0) + 1, ctx.now) };
  if (t.wasStopped) {
    const meta = metaOf(ctx, t.id, cur), at = nextStopAt(cur, meta, true, ctx.now, ctx.tomb.cards[t.id]);
    ctx.cards[t.id] = { ...meta, stopAt: at };
    card = { ...card, stopped: at };
  }
  return { result: 'restored', card };
});

// 撤销「移出复习」里的停止：只认那次停止（身份 + stopAt 都对得上、卡仍停着），只去掉停止——听懂了等移出前的状态原样不动。
export const undoStop = (t: StateTicket): Promise<'resumed' | 'noop' | null> => writeOne<'resumed' | 'noop'>(t.id, (cur, ctx) => {
  if (!sameCard(t, cur, ctx) || cur.stopped !== t.stopAt) return { result: 'noop' };
  return { result: 'resumed', card: resumed(cur, ctx, t.id) };
});

// 去掉一个片段（卡留着，去掉最后一个也不删卡）；focusDel 记下删除时刻，跨端删除永远赢。返回去掉的那个 + 事务里那张卡的
// createdAt / bornAt，给「撤销」核对用。
export type RemovedFocus = { focus: Focus; createdAt: number; bornAt?: number };
export async function removeFocus(cardId: string, focusId: string): Promise<RemovedFocus | null> {
  return writeOne<RemovedFocus | null>(cardId, (old, ctx) => {
    if (!old) return { result: null };
    const { card, removed } = withoutFocus(old, focusId);
    if (!removed) return { result: null };
    const meta = metaOf(ctx, cardId, old);
    ctx.cards[cardId] = { ...meta, focusDel: { ...(meta.focusDel ?? {}), [focusId]: bumpTs(meta.focusDel?.[focusId] ?? 0, ctx.now) } };
    return { result: { focus: removed, createdAt: old.createdAt, bornAt: ctx.cards[cardId].bornAt }, card };
  });
}

// 撤销去片段：原 id 已进 focusDel（永不复用），按原样换个新 id 加回（不受 5 个上限）。卡没了 / 已删了又同 id 新建
// （createdAt 或 bornAt 对不上，同 undoAddLineToReview）/ 同一范围已在 → 不写。
export async function undoRemoveFocus(cardId: string, removed: RemovedFocus): Promise<Focus | null> {
  const fid = newFocusId(), f = removed.focus;
  return writeOne<Focus | null>(cardId, (old, ctx) => {
    if (!old || old.createdAt !== removed.createdAt
      || (removed.bornAt !== undefined && ctx.cards[cardId]?.bornAt !== removed.bornAt)) return { result: null }; // not that card
    if (readFocus(old).some(x => !x.lost && x.at[0] === f.at[0] && x.at[1] === f.at[1])) return { result: null };
    const at = stampOf(ctx, cardId);
    const back: Focus = { ...f, id: fid, createdAt: at, updatedAt: at, updatedBy: ctx.by };
    return { result: back, card: { ...old, focus: [...(Array.isArray(old.focus) ? old.focus : []), back] } };
  });
}

export type StopResult = 'stopped' | 'resumed' | 'noop' | 'gone';

// 停止复习：历史、排期、片段都留，只是不进复习、不算记住了。
export const stopReview = (id: string): Promise<StopResult | null> => writeOne<StopResult>(id, (old, ctx) => {
  if (!old) return { result: 'gone' };
  if (old.stopped) return { result: 'noop' };
  const meta = metaOf(ctx, id, old), at = nextStopAt(old, meta, true, ctx.now, ctx.tomb.cards[id]);
  ctx.cards[id] = { ...meta, stopAt: at };
  return { result: 'stopped', card: { ...old, stopped: at } };
});

// 恢复复习：只由明确的「恢复」「加入复习 / 加入听辨复习」按钮调；普通收藏、看剧标记、听写错句、难点都不恢复。
export const resumeReview = (id: string): Promise<StopResult | null> => writeOne<StopResult>(id, (old, ctx) => {
  if (!old) return { result: 'gone' };
  const card = resumed(old, ctx, id);
  return card === old ? { result: 'noop' } : { result: 'resumed', card };
});

export type TakeOut =
  | { kind: 'removed'; removed: Removed }  // 确定从没复习过：删了，交给 restoreCard 撤销
  | { kind: 'stopped'; card: ReviewCard; ticket?: StateTicket }  // 其余一律停止；ticket 只在这次真停了时给（已经停止的原样交回、没有凭据）
  | { kind: 'gone' };

// 「移出复习」：判定与删 / 停在同一事务里；「确定从没复习过」只认 neverReviewed（卡 + 同一事务读到的元数据），证据冲突一律按「停止」。
export const takeOutOfReview = (id: string): Promise<TakeOut | null> => writeOne<TakeOut>(id, (old, ctx) => {
  if (!old) return { result: { kind: 'gone' } };
  if (neverReviewed(old, ctx.cards[id])) {
    const removed: Removed = { card: old, listed: ctx.listed, pending: ctx.pending, ...(ctx.cards[id] ? { meta: { ...ctx.cards[id] } } : {}) };
    SM.metaOnDeleteCards(ctx.cards, ctx.tomb, [old], ctx.now);
    return { result: { kind: 'removed', removed }, card: null };
  }
  if (old.stopped) return { result: { kind: 'stopped', card: old } };
  const meta = metaOf(ctx, id, old), at = nextStopAt(old, meta, true, ctx.now, ctx.tomb.cards[id]);
  ctx.cards[id] = { ...meta, stopAt: at };
  const card = { ...old, stopped: at };
  return { result: { kind: 'stopped', card, ticket: ticketOf(ctx, id, old) }, card };
});

export type FocusTimes = Record<string, { from: number; to: number; kind: Focus['kind'] }>;

// 重转录后异步重算的时间写回（utils/reviewFocusTimes.ts）：写前复核卡还在、text 没变、片段还在且位置对得上（读取时按原文重找到的也算，
// 位置一并写下），否则那项不动；骨架坏的项原样保留、不影响别的项。
export const writeFocusTimes = (cardId: string, text: string, times: FocusTimes): Promise<number | null> => writeOne<number>(cardId, (old, ctx) => {
  if (!old || old.text !== text || !Array.isArray(old.focus)) return { result: 0 };
  let n = 0;
  const visible = new Map(readFocus(old).filter(f => !f.lost).map(f => [f.id, f] as const));
  const focus = old.focus.map(f => {
    if (focusItemProblem(f)) return f;
    const v = visible.get(f.id), t = v ? times[f.id] : undefined;
    if (!v || !t || !(Number.isFinite(t.from) && Number.isFinite(t.to) && t.from >= 0 && t.from < t.to)) return f;
    if (t.from === f.from && t.to === f.to && t.kind === f.kind && v.at === f.at) return f;
    n++;
    return { ...f, at: v.at, from: t.from, to: t.to, kind: t.kind, updatedAt: bumpTs(f.updatedAt, ctx.now), updatedBy: ctx.by };
  });
  return n ? { result: n, card: { ...old, focus } } : { result: 0 };
});

// --- 回听「加入复习」（显式加入）：一个事务里加 saved 原因 + 恢复停止（停止且听懂了的一并去掉听懂了），交回撤销所需的前状态 ---

export type ExplicitAdd = { kind: 'added'; res: AddLineResult } | { kind: 'mastered' };

// 卡在、标过听懂了且没停止 → mastered（不动它）；停止的（含停止且听懂了）→ 恢复复习、去掉听懂了。null = 拒写（AI 生成素材、恢复中、写失败）。
export async function addLineToReview(ref: LineRef): Promise<ExplicitAdd | null> {
  if (!ref.videoId) return null;
  const rec = await getVideoFromDB(ref.videoId).catch(() => null);
  if (rec?.generated === true) return null;
  const full = ref.videoPath ? ref : { ...ref, videoPath: rec?.videoPath };
  const id = lineCardId(ref.videoId, ref.start);
  return writeOne<ExplicitAdd>(id, (old, ctx) => {
    if (old?.mastered && !old.stopped) return { result: { kind: 'mastered' } };
    const made = old ? withReason({ ...old, videoPath: full.videoPath ?? old.videoPath }, 'saved') : newCard({ id, deck: 'line', ...full }, 'saved', ctx.now);
    const res: AddLineResult = { id, created: !old, addedReason: !old || !old.reasons.includes('saved'), prevSaved: !!old?.saved, createdAt: made.createdAt };
    SM.metaOnAddLine(ctx.cards, ctx.tomb, id, old, made, 'saved', ctx.now);
    res.bornAt = ctx.cards[id]?.bornAt; // the undo checks it: same id deleted and re-made in the same ms is not ours
    let card = made;
    if (old?.stopped) {
      if (old.mastered) { res.prevMastered = old.mastered; SM.metaOnUnmastered(ctx.cards, id, old, ctx.now); card = unmastered(card); }
      res.prevStopped = old.stopped;
      card = resumed(card, ctx, id);
    }
    return { result: { kind: 'added', res }, card };
  });
}

export type UndoExplicit = 'deleted' | 'updated' | 'noop';

// 撤销显式加入：照 revertAddedLine 去掉这次加的原因 / saved（刚建且没痕迹的整卡删），并把停止状态、听懂了按原样还回去。
export const undoAddLineToReview = (res: AddLineResult): Promise<UndoExplicit | null> => writeOne<UndoExplicit>(res.id, (cur, ctx) => {
  if (!cur || (res.createdAt !== undefined && cur.createdAt !== res.createdAt)
    || (res.bornAt !== undefined && ctx.cards[res.id]?.bornAt !== res.bornAt)) return { result: 'noop' }; // re-created since: not ours
  const next = revertAddedLine(cur, res, 'saved', ctx.cards[res.id]);
  if (next === null) {
    SM.metaOnDeleteCards(ctx.cards, ctx.tomb, [cur], ctx.now);
    return { result: 'deleted', card: null };
  }
  const restop = !!res.prevStopped && !cur.stopped;
  if (next === undefined && !restop) return { result: 'noop' };
  let card = next ?? cur;
  if (card.mastered !== undefined && !cur.mastered) {
    const unm = ctx.cards[res.id]?.unmasteredAt ?? 0;
    card = { ...card, mastered: Math.max(card.mastered, unm + 1, ctx.now) };
  }
  if (restop) {
    const meta = metaOf(ctx, res.id, cur), at = nextStopAt(cur, meta, true, ctx.now, ctx.tomb.cards[res.id]);
    ctx.cards[res.id] = { ...meta, stopAt: at };
    card = { ...card, stopped: at };
  }
  if (cur.saved && !card.saved) SM.metaOnUnsaveLine(ctx.cards, ctx.tomb, res.id, cur, false);
  return { result: 'updated', card };
});
