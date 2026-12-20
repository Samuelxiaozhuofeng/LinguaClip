// 「轮到你说」本轮反馈（docs/sentence-mining.md「作答」）：每次作答一条记录，只在内存、轮结束即丢；
// 不写排期、账本、卡片或 localStorage。类型导出给阶段 C 复用。另含纯函数：录音里有没有人声、识别里有没有目标说法。
import { createSilenceState, shouldSilenceStop } from '../shadowing';
import type { ReplyTurn, TurnTarget } from './turnPlan';
import { newUuid } from './exprModel';

export type AnswerWay = 'spoken' | 'typed' | 'silent' | 'skipped';
export type TargetUse = 'used' | 'alternative' | 'unknown';
export type UseEvidence = 'user' | 'asr' | 'ai' | null; // the user said so / speech recognition heard it / the AI teacher judged a written answer
export type SelfRate = 'used' | 'alternative' | 'again';
export type TurnAttempt = {
  roundId: string; occurrenceId: string; attemptId: string;
  way: AnswerWay;
  hintLevel: number; // 0 none; 1 first word, 2 the expression, 3 its frame
  sawTranslation: boolean;
  sawExample: boolean; // a reference was shown: the target's original line (check screen), silent / skipped
  sawTarget: boolean; // the prompt itself showed the expression's full text (no meaning to show instead)
  targetUse: TargetUse; evidence: UseEvidence;
  again: boolean; // "want to practise it again"
};

// Random UUIDs (「我的表达」keeps them in its log: never guessable, never colliding across windows).
export const newRoundId = () => newUuid();

// A fresh attempt; a retry carries over what was already seen (a hint seen stays seen).
export function startAttempt(roundId: string, occurrenceId: string, prev?: TurnAttempt | null): TurnAttempt {
  return {
    roundId, occurrenceId, attemptId: newUuid(), way: 'skipped',
    hintLevel: prev?.hintLevel ?? 0, sawTranslation: prev?.sawTranslation ?? false, sawExample: prev?.sawExample ?? false,
    sawTarget: prev?.sawTarget ?? false, targetUse: 'unknown', evidence: null, again: false,
  };
}

// Opening an item: what its prompt reveals counts from the start (no meaning → the expression itself is on screen).
export function attemptFor(roundId: string, it: Pick<ReplyTurn, 'occurrenceId' | 'target'>, prev?: TurnAttempt | null): TurnAttempt {
  const a = startAttempt(roundId, it.occurrenceId, prev);
  return it.target && !it.target.meaning.trim() ? { ...a, sawTarget: true } : a;
}

// Again after the check screen: everything shown there is carried over — the target's original line
// (shown after speaking / typing too), or the reference after silent / skipped. Independence is only
// ever judged by what was seen before the first answer.
export function retryAttempt(prev: TurnAttempt, it: Pick<ReplyTurn, 'occurrenceId' | 'target' | 'original'>): TurnAttempt {
  const shownOriginal = !!it.target && it.original != null;
  return attemptFor(prev.roundId, it, { ...prev, sawExample: prev.sawExample || shownOriginal || prev.way === 'silent' || prev.way === 'skipped' });
}

// The user's own word beats the recogniser; "again" is kept apart from how it was used.
export function rateAttempt(a: TurnAttempt, rate: SelfRate): TurnAttempt {
  if (rate === 'again') return { ...a, again: !a.again };
  return { ...a, targetUse: rate, evidence: 'user' };
}

const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Recognition as evidence only: the expression's words heard in order → "used (heard)". Never a
// "wrong": nothing heard leaves it unknown, and the user's own choice always wins.
export function asrEvidence(a: TurnAttempt, heard: string, target: TurnTarget | null): TurnAttempt {
  if (!target || a.evidence === 'user' || !heard.trim()) return a;
  const h = ` ${norm(heard)} `;
  const hit = [target.text, target.base].some(x => { const n = norm(x); return !!n && h.includes(` ${n} `); });
  return hit ? { ...a, targetUse: 'used', evidence: 'asr' } : a;
}

export { spokeAlone } from './turnAlone'; // one definition, shared with 「我的表达」

// The round's last attempt per item (retries replace).
export function latestAttempts(all: readonly TurnAttempt[]): TurnAttempt[] {
  const by = new Map<string, TurnAttempt>();
  all.forEach(a => by.set(a.occurrenceId, a));
  return [...by.values()];
}

export function roundTally(all: readonly TurnAttempt[]) {
  const last = latestAttempts(all);
  return {
    answered: last.filter(a => a.way !== 'skipped').length,
    spoken: last.filter(a => a.way === 'spoken').length,
    again: last.filter(a => a.again).length,
  };
}

// Any speech in a recording: the same detector as the live meter (utils/shadowing.ts) run over
// it in 20 ms frames. A take of only silence / noise = "nothing recorded".
export function heardSpeech(samples: Float32Array, rate = 16000): boolean {
  const n = Math.max(1, Math.round(rate * 0.02));
  let state = createSilenceState();
  for (let i = 0; i < samples.length; i += n) {
    let sum = 0;
    const end = Math.min(samples.length, i + n);
    for (let k = i; k < end; k++) sum += samples[k] * samples[k];
    state = shouldSilenceStop(state, Math.sqrt(sum / Math.max(1, end - i)), 20, { maxDurationMs: Infinity }).next;
    if (state.speechDetected) return true;
  }
  return false;
}
