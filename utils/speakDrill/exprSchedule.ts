// 「我的表达」排期与推荐（docs/sentence-mining.md「排期与推荐」）纯函数：独立于原句排期（只复用 schedule.ts 的间隔常量）。
// 加入未练 → 当下可练、次日优先；想再练 / 看过提示或开头后用到 → 次日；独立开口用到 → 3 / 7 / 21 天逐级封顶；
// 其余（打字、默念、换说法、跳过、没自评）不升不降。同一轮同一表达以 roundId 为准：重录、改评替换这一轮的结果，不重复升档。
import { DAY_MS, LEITNER_DAYS } from './schedule';
import { spokeAlone, wroteAlone } from './turnAlone';
import type { TurnAttempt } from './turnSession';
import { MAX_LOG, type Expr, type ExprLog, type ExprLogEntry, type ExprSched } from './exprModel';

export const AUTO_LIMIT = 3;
const TOP = LEITNER_DAYS.length - 1;

export const newSched = (now: number): ExprSched => ({ stage: 0, dueAt: now + DAY_MS });

export type RoundOutcome = 'alone' | 'soon' | 'none';
// What one round did for an expression (its first attempt decides "on one's own": a retry never does).
export function outcomeOf(e: Pick<ExprLogEntry, 'alone' | 'again' | 'use' | 'hint' | 'saw'>): RoundOutcome {
  if (e.alone) return 'alone';
  if (e.again || (e.use === 'used' && (e.hint > 0 || e.saw))) return 'soon';
  return 'none';
}

// The schedule after a round, worked out from what it was before that round (so doing it again changes nothing).
export function schedAfter(base: { stage: number; dueAt: number }, outcome: RoundOutcome, now: number): { stage: number; dueAt: number } {
  const stage = Math.max(0, Math.min(TOP, Math.floor(base.stage)));
  if (outcome === 'alone') { const s = Math.min(TOP, stage + 1); return { stage: s, dueAt: now + LEITNER_DAYS[s] * DAY_MS }; }
  if (outcome === 'soon') return { stage, dueAt: now + DAY_MS };
  return { stage, dueAt: base.dueAt };
}

// write: an answer typed in 「写一句」(docs/expr-write.md) — independence judged by wroteAlone, not spokeAlone.
// ahead (memory only, never stored): 提前练 as judged when the round began (aheadAt); a re-rate of the round passes the same value.
// Left out (看剧 / 精听浮卡、对照页「加入我的表达」) = judged at the time of the report.
export type AttemptReport = { roundId: string; attempt: TurnAttempt; topic?: ExprLogEntry['topic']; write?: boolean; ahead?: boolean };

// Ahead of time (随便练练, or named in 开口练): practised before (this round's own lines aside) and not yet due at `at`.
export const aheadAt = (log: ExprLog | undefined, roundId: string, dueAt: number, at: number) =>
  dueAt > at && !isFresh({ entries: (log?.entries ?? []).filter(e => e.r !== roundId) });

// The schedule after a round; ahead of time it can keep or shorten (got it wrong → tomorrow) but never step up or push the due
// date later (docs/expr-write.md「排期」). Shared by applyReport and the 「N 天后再练」preview.
export function roundSched(base: { stage: number; dueAt: number }, outcome: RoundOutcome, now: number, ahead: boolean) {
  const s = schedAfter(base, outcome, now);
  return ahead ? { stage: Math.min(s.stage, base.stage), dueAt: Math.min(s.dueAt, base.dueAt) } : s;
}

// One attempt of a round reported for an expression already in the list. null = nothing to change.
// A late report of an older round only fixes that round's log line (never moves the schedule again).
export function applyReport(expr: Expr, log: ExprLog | undefined, rep: AttemptReport, now: number): { expr: Expr; log: ExprLog } | null {
  const a = rep.attempt;
  if (!rep.roundId || !a?.attemptId) return null;
  const entries = log?.entries ?? [];
  const prev = entries.find(e => e.r === rep.roundId);
  const retry = !!prev && prev.a !== a.attemptId;
  const alone = retry ? prev!.alone : (rep.write ? wroteAlone(a) : spokeAlone(a)); // the first attempt re-reported (re-rated) is judged again
  const entry: ExprLogEntry = {
    r: rep.roundId, a: prev?.a ?? a.attemptId, l: a.attemptId, at: now,
    way: a.way, hint: Math.max(a.hintLevel, retry ? prev!.hint : 0), saw: a.sawTarget || a.sawExample || (retry && prev!.saw),
    trans: a.sawTranslation || (retry && prev!.trans), use: a.targetUse, by: a.evidence, again: a.again, alone,
    ...(rep.topic !== undefined ? { topic: rep.topic } : prev?.topic !== undefined ? { topic: prev.topic } : {}),
  };
  if (prev && JSON.stringify({ ...prev, at: 0 }) === JSON.stringify({ ...entry, at: 0 })) return null; // the same report twice
  const list = prev ? entries.map(e => (e === prev ? entry : e)) : [...entries, entry];
  const was = prev?.alone ?? false;
  const nextLog: ExprLog = {
    entries: list.slice(-MAX_LOG),
    alone: Math.max(0, (log?.alone ?? 0) + (alone ? 1 : 0) - (was ? 1 : 0)),
    ...(alone && !log?.firstAlone ? { firstAlone: now } : log?.firstAlone ? { firstAlone: log.firstAlone } : {}),
    ...(alone && !was ? { lastAlone: now } : log?.lastAlone ? { lastAlone: log.lastAlone } : {}),
  };
  if (!nextLog.alone) delete nextLog.alone;
  // An older round (not the one the schedule is in): its log line only.
  const cur = expr.sched.round;
  const older = !!prev && cur?.id !== rep.roundId;
  if (older || expr.out) return { expr, log: nextLog };
  const base = cur?.id === rep.roundId ? cur : { id: rep.roundId, stage: expr.sched.stage, dueAt: expr.sched.dueAt };
  const s = roundSched(base, outcomeOf(entry), now, rep.ahead ?? aheadAt(log, rep.roundId, base.dueAt, now));
  return { expr: { ...expr, sched: { stage: s.stage, dueAt: s.dueAt, lastAt: now, round: base } }, log: nextLog };
}

// Never practised since it was added (a skip is not practice: 暂时不练 = this round only): ready now, and first in line.
export const isFresh = (log: ExprLog | undefined) => !log?.entries.some(e => e.way !== 'skipped');

// The automatic pick: only active ones (not out, not muted) that are fresh or due; fresh first (the latest added first), then the most
// overdue; at most AUTO_LIMIT. No debt is kept: what is not picked today simply waits.
export function pickAuto(exprs: readonly Expr[], logs: Record<string, ExprLog | undefined>, now: number, limit = AUTO_LIMIT, skip: ReadonlySet<string> = new Set()): Expr[] {
  return exprs
    .filter(e => !e.out && !e.mute && !skip.has(e.id) && (isFresh(logs[e.id]) || e.sched.dueAt <= now))
    .sort((a, b) => Number(!isFresh(logs[a.id])) - Number(!isFresh(logs[b.id]))
      || (isFresh(logs[a.id]) ? b.addedAt - a.addedAt : a.sched.dueAt - b.sched.dueAt) || (a.id < b.id ? -1 : 1))
    .slice(0, limit);
}

// Named ones first, in the order named (no limit); then the automatic pick fills up to the limit.
export function roundOrder(exprs: readonly Expr[], logs: Record<string, ExprLog | undefined>, now: number, named: readonly string[] = []): Expr[] {
  const byId = new Map(exprs.map(e => [e.id, e]));
  const chosen = named.map(id => byId.get(id)).filter((e): e is Expr => !!e);
  if (chosen.length) return chosen.filter((e, i) => chosen.indexOf(e) === i);
  return pickAuto(exprs, logs, now);
}
