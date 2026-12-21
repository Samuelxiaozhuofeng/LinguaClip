// 桌面「今天复习」上层混排（docs/expr-write.md）：把新加入/到期的「我的表达」与到期句子卡、单词卡穿插进同一轮，
// 不把表达写进 cards 表。仅在 exprWrite + exprWriteMix 都开且已配 AI 老师时生效；跳过表达复用 linguaclip_review_deferred（expr: 前缀）。
import { aiRouter } from '../aiConfig';
import type { DeckLang } from '../deckLang';
import { deferredAt, readDeferred, type Deferred } from '../reviewDefer';
import type { ReviewCard } from '../reviewSchedule';
import { EXPR_LOG_ROW, EXPR_ROW, type Expr, type ExprLog, type ExprRowId } from '../speakDrill/exprModel';
import { isFresh } from '../speakDrill/exprSchedule';
import { exprWriteMixOn } from '../storage';

export const WRITE_LIMIT = 5;
export const exprDeferKey = (id: string) => `expr:${id}`;

export type MixedItem =
  | { kind: 'card'; id: string; card: ReviewCard }
  | { kind: 'expr'; id: string; expr: Expr };

// Only active on desktop when both switches are on AND an AI teacher model is configured (no uncompletable due items).
export const exprMixActive = () => exprWriteMixOn() && !!aiRouter('teacher');

export const exprStoreReadable = (st: { status: string; bad: readonly ExprRowId[] }) =>
  st.status === 'ok' && !st.bad.includes(EXPR_ROW) && !st.bad.includes(EXPR_LOG_ROW);

const KNOWN_LANGS = new Set(['ja', 'es', 'en', 'fr', 'de', 'no']);
export const exprLangOf = (e: Pick<Expr, 'lang'>): DeckLang => {
  const l = e.lang?.trim().toLowerCase() ?? '';
  return KNOWN_LANGS.has(l) ? (l as DeckLang) : 'other';
};

// Every active (not out, not muted) expression that is fresh or due in the selected language,
// non-deferred first (fresh newest-added first, then earliest dueAt), then deferred in skip order.
export function exprDueAll(
  exprs: readonly Expr[],
  logs: Record<string, ExprLog | undefined>,
  now = Date.now(),
  lang: DeckLang | 'all' = 'all',
  deferred: Deferred = readDeferred(),
): Expr[] {
  return exprs
    .filter(e => !e.out && !e.mute && (lang === 'all' || exprLangOf(e) === lang) && (isFresh(logs[e.id]) || e.sched.dueAt <= now))
    .map(e => ({ e, d: deferredAt(deferred, exprDeferKey(e.id), e.sched.lastAt), fresh: isFresh(logs[e.id]) }))
    .sort((a, b) => {
      if (a.d !== undefined || b.d !== undefined) return a.d === undefined ? -1 : b.d === undefined ? 1 : a.d - b.d;
      if (a.fresh !== b.fresh) return Number(!a.fresh) - Number(!b.fresh);
      return (a.fresh ? b.e.addedAt - a.e.addedAt : a.e.sched.dueAt - b.e.sched.dueAt) || (a.e.id < b.e.id ? -1 : 1);
    })
    .map(x => x.e);
}

// One round's expressions (at most WRITE_LIMIT = 5).
export function exprDueQueue(
  exprs: readonly Expr[],
  logs: Record<string, ExprLog | undefined>,
  now = Date.now(),
  opts: { lang?: DeckLang | 'all'; limit?: number; deferred?: Deferred } = {},
): Expr[] {
  return exprDueAll(exprs, logs, now, opts.lang ?? 'all', opts.deferred ?? readDeferred()).slice(0, opts.limit ?? WRITE_LIMIT);
}

// Smooth deterministic interleaving across non-empty buckets [lines, words, exprs].
// Gives a balanced rhythm (e.g. line → word → expr → line → …) without clumping any type.
function weave(lines: ReviewCard[], words: ReviewCard[], exprs: Expr[]): MixedItem[] {
  const buckets: { items: MixedItem[]; weight: number; cur: number }[] = [
    { items: lines.map(card => ({ kind: 'card' as const, id: card.id, card })), weight: lines.length, cur: 0 },
    { items: words.map(card => ({ kind: 'card' as const, id: card.id, card })), weight: words.length, cur: 0 },
    { items: exprs.map(expr => ({ kind: 'expr' as const, id: exprDeferKey(expr.id), expr })), weight: exprs.length, cur: 0 },
  ].filter(b => b.items.length > 0);
  const pos = buckets.map(() => 0);
  const total = buckets.reduce((s, b) => s + b.items.length, 0);
  const out: MixedItem[] = [];
  for (let step = 0; step < total; step++) {
    let pick = -1;
    let best = -Infinity;
    for (let i = 0; i < buckets.length; i++) {
      if (pos[i] >= buckets[i].items.length) continue;
      buckets[i].cur += buckets[i].weight;
      if (buckets[i].cur > best) { best = buckets[i].cur; pick = i; }
    }
    if (pick < 0) break;
    buckets[pick].cur -= total;
    out.push(buckets[pick].items[pos[pick]++]);
  }
  return out;
}

// Combines cards (from dueQueue) and expressions (from exprDueQueue) into one round.
// Zero expressions → cards stay in their exact original order. Deferred items stay after non-deferred ones.
export function interleaveReview(cards: readonly ReviewCard[], exprs: readonly Expr[], deferred: Deferred = readDeferred()): MixedItem[] {
  if (!exprs.length) return cards.map(card => ({ kind: 'card', id: card.id, card }));
  if (!cards.length) return exprs.map(expr => ({ kind: 'expr', id: exprDeferKey(expr.id), expr }));
  const defCard = (c: ReviewCard) => deferredAt(deferred, c.id, c.fsrs.last_review) !== undefined;
  const defExpr = (e: Expr) => deferredAt(deferred, exprDeferKey(e.id), e.sched.lastAt) !== undefined;
  const lines0 = cards.filter(c => c.deck === 'line' && !defCard(c));
  const words0 = cards.filter(c => c.deck === 'word' && !defCard(c));
  const exprs0 = exprs.filter(e => !defExpr(e));
  const lines1 = cards.filter(c => c.deck === 'line' && defCard(c));
  const words1 = cards.filter(c => c.deck === 'word' && defCard(c));
  const exprs1 = exprs.filter(defExpr);
  return [...weave(lines0, words0, exprs0), ...weave(lines1, words1, exprs1)];
}

// The round-over count: taken out (deleted / stopped) and skipped expressions (推后, still due → in 「再来一轮」) are not done.
export const doneCountOf = (queue: readonly Pick<MixedItem, 'id'>[], removed: ReadonlySet<string>, skipped: ReadonlySet<string>) =>
  new Set(queue.map(it => it.id).filter(id => !removed.has(id) && !skipped.has(id))).size;
