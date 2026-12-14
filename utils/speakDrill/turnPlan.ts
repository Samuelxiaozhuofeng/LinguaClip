// 「轮到你说」选题与配题（docs/sentence-mining.md「选题」）：纯函数 planRound，零 AI 请求。
// 资格过滤（未曝光、排除、字幕已换）→ 定向保持用户顺序 / 自动按「点过 > 查过 > 常用 > 其余」→ 每题配真实问句、情境或自由接话。
import { covers, type Span } from '../exposure';
import type { Intent, Reuse, Turn } from '../phraseParse';

// One subtitle line in parse order (the index phrases.json / turns use).
export type PlanLine = { text: string; start: number; end: number };
export type TurnTarget = {
  id: string; // occurrence id: `${line}|${at}`
  line: number; at: number; text: string; // where the user saw it, as written there
  base: string; meaning: string; note: string;
  intent?: Intent; pattern?: string; reuse?: Reuse;
  source: 'phrase' | 'drag';
};
export type TurnMode = 'reply' | 'situation' | 'free';
export type TurnClip = { start: number; stop: number };
// One item of a round: what to say (target), what is asked (question), the original reply and
// the user's own answer are kept apart; the question is never "the right answer".
export type ReplyTurn = {
  occurrenceId: string;
  mode: TurnMode;
  reason: 'chosen' | 'picked' | 'looked' | 'broad' | 'discovery' | 'question';
  target: TurnTarget | null; // null: a free reply ("answer this")
  question: number[] | null; // line numbers asked
  clip: TurnClip | null; // the question's own sound, stopped before the reply: null = text only
  answer: number[] | null; // the original reply: only when turns gave it and all of it was seen
  original: number | null; // the target's own line (a text reference after answering, even when named but unseen)
  originalSeen: boolean; // its sound / picture may be played: all of it was really seen (checked again before playing)
  intent: Intent | null;
};
export type SkipReason = 'unseen' | 'excluded' | 'duplicate' | 'moved';
export type PlanInput = {
  origin: 'pause' | 'phrase' | 'drag' | 'summary';
  chosen?: TurnTarget[]; // directed: in the user's order; none = automatic
  lines: PlanLine[];
  exposure: Span[];
  candidates: TurnTarget[];
  turns?: Turn[]; // undefined: never asked (old cache / no AI) → local questions only
  recent?: { picked?: string[]; looked?: string[] }; // occurrence ids touched this session
  excluded?: string[]; // occurrence ids or sense keys: given already this round / excluded
  at?: number; // where the player is (free questions closest before it first)
  limit?: number;
  slack?: number; // covers() end slack: B's sampling slack by default; 「我的表达」 passes 0 (strictly inside)
};
export type PlanResult = { items: ReplyTurn[]; skipped: { id: string; reason: SkipReason }[]; remaining: TurnTarget[] };

export const ROUND_LIMIT = 3;
const STOP_BEFORE_REPLY = 0.12;
const NEAR_LINES = 4; // a local question this close before the target's line can host it

export const senseKey = (t: Pick<TurnTarget, 'base' | 'meaning'>) => `${t.base.trim().toLowerCase()}\0${t.meaning.trim().toLowerCase()}`;
const cjk = /[぀-ヿ㐀-鿿가-힯]/;
const ends = /[.!?。！？…:;]["'”’»)\]」』]*$/;

// A line that is a whole question on its own: ends with ? / ？ (¿ only opens one), more than a
// word, and the line before it finished its sentence (or there was a pause): not the tail of one.
export function isLocalQuestion(lines: readonly PlanLine[], i: number): boolean {
  const s = lines[i]?.text.trim().replace(/["'”’»)\]」』]+$/, '') ?? '';
  if (!/[?？]$/.test(s)) return false;
  const body = s.replace(/[¿?？¡!]/g, '').trim();
  if (cjk.test(body) ? body.length < 3 : body.split(/\s+/).filter(Boolean).length < 2) return false;
  const prev = lines[i - 1];
  return !prev || ends.test(prev.text.trim()) || lines[i].start - prev.end >= 1;
}

// Seen = the stretch as a whole lies in one exposed span AND every line of it is covered on its own:
// the whole stretch's slack (sized by its length) must never swallow a short line nobody played.
// Used by planning and again right before playing (clipFor): one rule.
const seen = (lines: readonly PlanLine[], exp: Span[], from: number, to: number, slack?: number) => {
  if (!lines[from] || !lines[to] || !covers(exp, lines[from].start, lines[to].end, slack)) return false;
  for (let i = from; i <= to; i++) if (!covers(exp, lines[i].start, lines[i].end, slack)) return false;
  return true;
};
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k);

// The question's sound: from its start to whichever comes first, its end or 0.12 s before any other
// line starting at / after the question's start (a reply may start there, the same start included).
// A line from before running into it is what came before (heard with the question), not a reply.
// Stop ≤ start or too little left = unreliable → text only.
export function questionClip(lines: readonly PlanLine[], q: number[], answer?: number[] | null): TurnClip | null {
  const first = lines[q[0]], last = lines[q[q.length - 1]];
  if (!first || !last) return null;
  let next = Infinity;
  lines.forEach((l, i) => { if (!q.includes(i) && l.start >= first.start && l.start < next) next = l.start; }); // earlier lines are what came before (seen with it)
  if (answer?.length && lines[answer[0]]) next = Math.min(next, lines[answer[0]].start);
  const stop = Math.min(last.end, next - STOP_BEFORE_REPLY);
  if (stop <= first.start) return null; // the reply starts with / before the question: can't be cut
  const whole = last.end - first.start;
  return stop - first.start >= Math.max(0.4, whole * 0.6) ? { start: first.start, stop } : null;
}

// A target still where it was seen (same text at the same offset of the same line).
const inPlace = (lines: readonly PlanLine[], t: TurnTarget) =>
  !!lines[t.line] && lines[t.line].text.slice(t.at, t.at + t.text.length).toLowerCase() === t.text.toLowerCase();

// a: the reply when all of it was seen (may be shown); bound: the reply's lines even unseen (the question stops before it)
type Question = { q: number[]; a: number[] | null; bound: number[] | null; accepts: Intent[] | null };

// Questions seen: the AI's (when it was asked), else whole local questions. Never a guessed reply.
function seenQuestions(inp: PlanInput): Question[] {
  const { lines, exposure, slack } = inp;
  if (inp.turns) {
    return inp.turns.filter(t => seen(lines, exposure, t.q[0], t.q[1], slack)).map(t => ({
      q: range(t.q[0], t.q[1]),
      a: t.a && seen(lines, exposure, t.a[0], t.a[1], slack) ? range(t.a[0], t.a[1]) : null,
      bound: t.a ? range(t.a[0], t.a[1]) : null,
      accepts: t.accepts,
    }));
  }
  return lines.map((_, i) => i).filter(i => isLocalQuestion(lines, i) && seen(lines, exposure, i, i, slack)).map(i => ({ q: [i], a: null, bound: null, accepts: null }));
}

// Each target's question: with turns, one whose accepts take the target's intent (nearest before
// its line first); without, a whole local question shortly before it. One question per round.
function hostFor(t: TurnTarget, qs: Question[], used: Set<number>, withTurns: boolean): Question | null {
  const ok = qs.filter(q => !used.has(q.q[0]) && !q.q.includes(t.line)
    && (withTurns ? !!t.intent && !!q.accepts?.includes(t.intent) : q.q[0] < t.line && t.line - q.q[q.q.length - 1] <= NEAR_LINES));
  const dist = (q: Question) => (q.q[q.q.length - 1] < t.line ? t.line - q.q[q.q.length - 1] : 1000 + q.q[0] - t.line);
  return ok.sort((a, b) => dist(a) - dist(b))[0] ?? null;
}

function itemFor(t: TurnTarget, reason: ReplyTurn['reason'], inp: PlanInput, qs: Question[], used: Set<number>): ReplyTurn {
  const host = hostFor(t, qs, used, !!inp.turns);
  if (host) used.add(host.q[0]);
  return {
    occurrenceId: t.id, mode: host ? 'reply' : 'situation', reason, target: t,
    question: host?.q ?? null, clip: host ? questionClip(inp.lines, host.q, host.bound) : null,
    answer: host?.a ?? null, original: t.line, originalSeen: seen(inp.lines, inp.exposure, t.line, t.line, inp.slack), intent: t.intent ?? null,
  };
}

export function planRound(inp: PlanInput): PlanResult {
  const limit = inp.limit ?? ROUND_LIMIT;
  const skipped: PlanResult['skipped'] = [];
  const qs = seenQuestions(inp);
  const used = new Set<number>();
  const senses = new Set<string>();
  const items: ReplyTurn[] = [];
  const remaining: TurnTarget[] = [];

  // Directed: exactly what was picked, in order; never swapped for another expression.
  if (inp.chosen?.length) {
    for (const t of inp.chosen) {
      if (!inPlace(inp.lines, t)) { skipped.push({ id: t.id, reason: 'moved' }); continue; }
      if (senses.has(senseKey(t))) { skipped.push({ id: t.id, reason: 'duplicate' }); continue; }
      senses.add(senseKey(t));
      if (items.length < limit) items.push(itemFor(t, 'chosen', inp, qs, used)); else remaining.push(t);
    }
    return { items, skipped, remaining };
  }

  const excluded = new Set(inp.excluded ?? []);
  const picked = new Set(inp.recent?.picked ?? []);
  const looked = new Set(inp.recent?.looked ?? []);
  const tier = (t: TurnTarget) => (picked.has(t.id) ? 0 : looked.has(t.id) ? 1 : t.reuse === 'broad' ? 2 : 3);
  const reasons: ReplyTurn['reason'][] = ['picked', 'looked', 'broad', 'discovery'];
  const eligible: TurnTarget[] = [];
  let seenAny = false; // a seen expression exists (maybe excluded): "all done", not free questions
  for (const t of inp.candidates) {
    const isSeen = inPlace(inp.lines, t) && seen(inp.lines, inp.exposure, t.line, t.line, inp.slack);
    seenAny ||= isSeen;
    if (!inPlace(inp.lines, t)) skipped.push({ id: t.id, reason: 'moved' });
    else if (excluded.has(t.id) || excluded.has(senseKey(t))) skipped.push({ id: t.id, reason: 'excluded' });
    else if (!isSeen) skipped.push({ id: t.id, reason: 'unseen' });
    else eligible.push(t);
  }
  // Same tier: one with a natural seen question first, then by position (stable id).
  const hasHost = (t: TurnTarget) => (hostFor(t, qs, new Set(), !!inp.turns) ? 0 : 1);
  eligible.sort((a, b) => tier(a) - tier(b) || hasHost(a) - hasHost(b) || a.line - b.line || a.at - b.at);
  for (const t of eligible) {
    if (senses.has(senseKey(t))) { skipped.push({ id: t.id, reason: 'duplicate' }); continue; }
    senses.add(senseKey(t));
    if (items.length < limit) items.push(itemFor(t, reasons[tier(t)], inp, qs, used)); else remaining.push(t);
  }
  if (seenAny) return { items, skipped, remaining };

  // No expression to aim at: free replies to questions already seen (closest before the player first).
  const at = inp.at ?? Infinity;
  const free = qs.filter(q => !excluded.has(`q:${q.q[0]}`)).sort((a, b) => {
    const da = inp.lines[a.q[0]].start <= at ? at - inp.lines[a.q[0]].start : Infinity;
    const db = inp.lines[b.q[0]].start <= at ? at - inp.lines[b.q[0]].start : Infinity;
    return da - db || a.q[0] - b.q[0];
  });
  for (const q of free.slice(0, limit)) {
    items.push({
      occurrenceId: `q:${q.q[0]}`, mode: 'free', reason: 'question', target: null, question: q.q,
      clip: questionClip(inp.lines, q.q, q.bound), answer: q.a, original: null, originalSeen: false, intent: q.accepts?.[0] ?? null,
    });
  }
  return { items, skipped, remaining };
}

// The reply / original line's own sound (seen already): start to end of those lines.
export function linesClip(lines: readonly PlanLine[], idx: number[] | null): TurnClip | null {
  if (!idx?.length || !lines[idx[0]] || !lines[idx[idx.length - 1]]) return null;
  return { start: lines[idx[0]].start, stop: lines[idx[idx.length - 1]].end };
}

// What "换一组" leaves out next: every item given so far (its place) and every automatic one's sense.
// A named target's sense stays open (it is never lost to an automatic group).
export function givenExclusions(items: readonly ReplyTurn[]): string[] {
  return items.flatMap(it => [it.occurrenceId, ...(it.target && it.reason !== 'chosen' ? [senseKey(it.target)] : [])]);
}

// An item's own sound right now: the question / reply / target line only while all of it is in the
// exposure handed in (asked again right before playing). null = nothing to play. slack: as in planRound.
export function clipFor(it: ReplyTurn, what: 'question' | 'answer' | 'original', lines: readonly PlanLine[], exposure: Span[], slack?: number): TurnClip | null {
  const idx = what === 'question' ? it.question : what === 'answer' ? it.answer : it.original != null ? [it.original] : null;
  if (!idx?.length || !seen(lines, exposure, idx[0], idx[idx.length - 1], slack)) return null;
  if (what === 'original' && !it.originalSeen) return null;
  return what === 'question' ? it.clip : linesClip(lines, idx);
}

// "Give me a start": first word → the expression → its frame (pattern), each a step further.
export function hintSteps(t: TurnTarget | null): string[] {
  if (!t) return [];
  const first = cjk.test(t.text) ? t.text.slice(0, Math.min(2, t.text.length)) : t.text.split(/\s+/)[0];
  const out = [first && first !== t.text ? `${first}…` : '', t.text, t.pattern ?? ''].filter(Boolean);
  return out.filter((s, i) => out.indexOf(s) === i);
}
