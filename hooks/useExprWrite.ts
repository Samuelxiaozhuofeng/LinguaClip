// 「写一句」的共用状态（docs/expr-write.md）：供独立浮层「写一句」（useExprWrite）和桌面「今天复习」混排（ReviewSession）共用。
// 每题快照打开时的难度（level 0–3）、排期基线与上一轮 id → 取情境（签名含难度 + 上次排期轮次；已有题面或用户已打字时不换题）→
// 提交即批改（失败 / 缺字段 / 无模型保留句子可重试，不动排期与难度）→ 改判 / 重试（同轮以 roundId 替换不叠加）→
// 「下次加点难度」或「下一题」立刻推进，只为这一个表达后台出下次新情境（遵守额度），并支持撤销（绝对值写回）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { aiRouter } from '../utils/aiConfig';
import { getLang } from '../utils/i18n';
import { getUserLevel } from '../utils/storage';
import { reportExprAttempt, setExprLevel } from '../utils/speakDrill/exprStore';
import { pickAuto } from '../utils/speakDrill/exprSchedule';
import { wroteAlone } from '../utils/speakDrill/turnAlone';
import { newRoundId, type TurnAttempt } from '../utils/speakDrill/turnSession';
import { EXPR_MAX_LEVEL, exprLevel, type Expr, type ExprLog } from '../utils/speakDrill/exprModel';
import { avoidOf, cachedScene, ensureScene, localScene, type Scene, type SceneInput } from '../utils/exprWrite/scene';
import { gradeAnswer, judged, previewWriteOutcome, withHint, writeAttempt, type Grade } from '../utils/exprWrite/grade';

export { WRITE_LIMIT } from '../utils/exprWrite/mixQueue';

// Standalone 「写一句」 queue: new first, then due (at most 5); `all` = 随便练练 (every active one, soonest due first).
export function writeQueue(exprs: readonly Expr[], logs: Record<string, ExprLog | undefined>, now: number, all = false): Expr[] {
  if (!all) return pickAuto(exprs, logs, now, 5);
  return exprs.filter(e => !e.out).sort((a, b) => a.sched.dueAt - b.sched.dueAt || (a.id < b.id ? -1 : 1)).slice(0, 5);
}

export const sceneInputOf = (e: Expr, extra?: Partial<Pick<SceneInput, 'step' | 'round' | 'avoid'>>): SceneInput => ({
  id: e.id, lang: e.lang, base: e.base, text: e.text, meaning: e.meaning,
  line: e.sources.find(s => !s.off)?.text, level: getUserLevel(), ui: getLang(),
  step: extra?.step ?? exprLevel(e), round: extra?.round ?? (e.sched.round?.id ?? ''),
  ...(extra?.avoid ? { avoid: extra.avoid } : {}),
});

export type WritePhase = 'write' | 'checking' | 'graded' | 'noAi' | 'failed';
export type WriteItemState = {
  expr: Expr;
  roundId: string;
  prevRoundId: string | null;
  prevSched: { stage: number; dueAt: number };
  step: number; // opened challenge step 0..3
  scene: Scene | null;
  answer: string;
  hint: boolean;
  phase: WritePhase;
  grade: Grade | null;
  attempt: TurnAttempt;
  firstAttemptId: string;
  firstAlone: boolean | null; // null until the first attempt is graded
  days: number; // preview days for the current graded verdict (exact match to exprSchedule)
};

export type StepUndo = {
  expr: Expr;
  roundId: string;
  prevRoundId: string | null;
  prevLevel: number;
  nextLevel: number;
  up: boolean;
  snapshot: WriteItemState;
  ac: AbortController;
  idx: number;
};

type ItemOpts = {
  onReportFail: () => void;
  onWrite?: (p: Promise<unknown>) => void; // so ReviewDone waits for pending writes before counting 「再来一轮」
  onGraded?: (attemptId: string) => void;
};

export function useExprItem({ onReportFail, onWrite, onGraded }: ItemOpts) {
  const [item, setItem] = useState<WriteItemState | null>(null);
  const seq = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const committing = useRef(false);
  const live = useRef(true);
  const failRef = useRef(onReportFail);
  failRef.current = onReportFail;
  const writeRef = useRef(onWrite);
  writeRef.current = onWrite;
  const gradedRef = useRef(onGraded);
  gradedRef.current = onGraded;
  useEffect(() => { live.current = true; return () => { live.current = false; abort.current?.abort(); }; }, []);

  const track = useCallback((p: Promise<unknown>, quiet = false) => {
    const handled = p.catch(err => { if (!quiet) { console.error('[exprWrite] store failed:', err); failRef.current(); } });
    writeRef.current?.(handled);
  }, []);

  const open = useCallback((e: Expr | null, roundId: string, prev?: { state: WriteItemState }) => {
    abort.current?.abort();
    committing.current = false;
    const token = ++seq.current;
    if (!e) { setItem(null); return; }
    // Retry keeps the exact same prompt, round baseline, opened difficulty and first-attempt independence.
    if (prev) {
      const a = writeAttempt(roundId, e.id, prev.state.attempt);
      setItem({
        ...prev.state,
        answer: '',
        phase: 'write',
        grade: null,
        attempt: a,
        days: 1,
      });
      return;
    }
    const step = exprLevel(e);
    const prevRoundId = e.sched.round?.id ?? null;
    const prevSched = e.sched.round?.id === roundId
      ? { stage: e.sched.round.stage, dueAt: e.sched.round.dueAt }
      : { stage: e.sched.stage, dueAt: e.sched.dueAt };
    const inp = sceneInputOf(e, { step, round: prevRoundId ?? '' });
    const hit = cachedScene(inp);
    const a = writeAttempt(roundId, e.id, null);
    setItem({
      expr: e, roundId, prevRoundId, prevSched, step,
      scene: hit, answer: '', hint: false, phase: 'write', grade: null,
      attempt: a, firstAttemptId: a.attemptId, firstAlone: null, days: 1,
    });
    if (hit) return;
    if (!aiRouter('teacher')) {
      setItem(it => (it && !it.scene && it.answer.length === 0 ? { ...it, scene: localScene(inp) } : it));
      return;
    }
    // Foreground scenes are shared/cached by [id, sig] and survive StrictMode remounts;
    // late responses are ignored by the live/token guard below.
    ensureScene(inp).then(s => {
      if (!live.current || seq.current !== token) return;
      // Never swap a scene once one is already shown or the user has started typing.
      setItem(it => (it && !it.scene && it.answer.length === 0 ? { ...it, scene: s ?? localScene(inp) } : it));
    });
  }, []);

  const restore = useCallback((snapshot: WriteItemState) => {
    abort.current?.abort();
    committing.current = false;
    ++seq.current;
    setItem(snapshot);
  }, []);

  const report = useCallback((it: WriteItemState, a: TurnAttempt) => {
    track(reportExprAttempt(it.expr.id, { roundId: it.roundId, attempt: a, topic: null, write: true }));
  }, [track]);

  const setAnswer = useCallback((answer: string) => setItem(it => (it && it.phase !== 'checking' ? { ...it, answer } : it)), []);
  const showHint = useCallback(() => setItem(it => (it ? { ...it, hint: true, attempt: withHint(it.attempt) } : it)), []);

  const submit = useCallback(() => {
    if (!item || !item.scene || !item.answer.trim() || item.phase === 'checking' || item.phase === 'graded') return;
    if (!aiRouter('teacher')) { setItem({ ...item, phase: 'noAi' }); return; }
    const token = ++seq.current;
    const ac = new AbortController();
    abort.current?.abort();
    abort.current = ac;
    const snap = item;
    setItem({ ...snap, phase: 'checking' });
    gradeAnswer({
      lang: snap.expr.lang, base: snap.expr.base, text: snap.expr.text, meaning: snap.expr.meaning,
      scene: snap.scene!, answer: snap.answer.trim(), level: getUserLevel(), step: snap.step, ui: getLang(),
    }, { signal: ac.signal }).then(g => {
      if (!live.current || seq.current !== token) return;
      const done = judged(snap.attempt, g.used, 'ai');
      const isRetry = done.attemptId !== snap.firstAttemptId;
      const firstAlone = isRetry ? (snap.firstAlone ?? false) : wroteAlone(done);
      const pv = previewWriteOutcome(snap.prevSched, done, firstAlone);
      setItem(it => (it ? { ...it, phase: 'graded', grade: g, attempt: done, firstAlone, days: pv.days } : it));
      gradedRef.current?.(done.attemptId);
      report(snap, done);
    }, err => {
      if (!live.current || seq.current !== token) return;
      console.warn('[exprWrite] grade failed:', err);
      setItem(it => (it ? { ...it, phase: (err as { code?: string })?.code === 'no_config' ? 'noAi' : 'failed' } : it));
    });
  }, [item, report]);

  // 判错了: flips used / not used for this attempt (same attempt id → schedule recomputed from round base, never stacked).
  const flip = useCallback(() => {
    if (!item?.grade || item.phase !== 'graded') return;
    const used = item.attempt.targetUse !== 'used';
    const a = judged(item.attempt, used, 'user');
    const isRetry = a.attemptId !== item.firstAttemptId;
    const firstAlone = isRetry ? (item.firstAlone ?? false) : wroteAlone(a);
    const pv = previewWriteOutcome(item.prevSched, a, firstAlone);
    setItem({ ...item, attempt: a, firstAlone, days: pv.days });
    report(item, a);
  }, [item, report]);

  const again = useCallback(() => { if (item) open(item.expr, item.roundId, { state: item }); }, [item, open]);

  // Called when clicking 「下次加点难度」 (up = true) or 「下一题」 (up = false) after grading.
  // Never blocks on AI: saves absolute level idempotently and kicks off ONE background scene prep (respects daily cap).
  const commit = useCallback((wantUp: boolean, idx: number): StepUndo | null => {
    if (!item || item.phase !== 'graded' || committing.current) return null;
    committing.current = true;
    const used = item.attempt.targetUse === 'used';
    const up = wantUp && used && item.step < EXPR_MAX_LEVEL;
    const nextLevel = up ? Math.min(EXPR_MAX_LEVEL, item.step + 1) : item.step;
    if (up) {
      track(setExprLevel(item.expr.id, nextLevel, { roundId: item.roundId, prevRoundId: item.prevRoundId }));
    }
    const ac = new AbortController();
    if (aiRouter('teacher')) {
      const nextInp = sceneInputOf(item.expr, { step: nextLevel, round: item.roundId, avoid: avoidOf(item.scene) });
      void ensureScene(nextInp, { background: true, signal: ac.signal }).catch(() => {});
    }
    return {
      expr: item.expr, roundId: item.roundId, prevRoundId: item.prevRoundId,
      prevLevel: item.step, nextLevel, up, snapshot: item, ac, idx,
    };
  }, [item, track]);

  const undoCommit = useCallback((u: StepUndo) => {
    u.ac.abort();
    if (u.up) {
      track(setExprLevel(u.expr.id, u.prevLevel, { roundId: u.roundId, prevRoundId: u.prevRoundId }));
    }
    restore(u.snapshot);
  }, [track, restore]);

  return { item, open, restore, setAnswer, showHint, submit, flip, again, commit, undoCommit };
}

// Standalone 「写一句」 session wrapper (keeps existing API for ExprWriteSession & tests).
export function useExprWrite(onReportFail: () => void) {
  const [queue, setQueue] = useState<Expr[] | null>(null);
  const [i, setI] = useState(0);
  const [wrote, setWrote] = useState(0);
  const [undo, setUndo] = useState<StepUndo | null>(null);
  const roundId = useRef(newRoundId());
  const counted = useRef(new Set<string>());
  const core = useExprItem({
    onReportFail,
    onGraded: id => { if (!counted.current.has(id)) { counted.current.add(id); setWrote(n => n + 1); } },
  });
  const cur = queue?.[i] ?? null;
  const it = core.item;

  const start = useCallback((list: Expr[]) => {
    roundId.current = newRoundId();
    counted.current.clear();
    setQueue(list);
    setI(0);
    setWrote(0);
    setUndo(null);
    core.open(list[0] ?? null, roundId.current);
  }, [core.open]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = useCallback((n: number) => {
    setI(n);
    core.open(queue?.[n] ?? null, roundId.current);
  }, [queue, core.open]); // eslint-disable-line react-hooks/exhaustive-deps

  const advance = useCallback((wantUp: boolean) => {
    if (it?.phase === 'graded') setUndo(core.commit(wantUp, i));
    else setUndo(null);
    go(i + 1);
  }, [it, core.commit, i, go]); // eslint-disable-line react-hooks/exhaustive-deps

  const undoStep = useCallback(() => {
    if (!undo) return;
    setUndo(null);
    setI(undo.idx);
    core.undoCommit(undo);
  }, [undo, core.undoCommit]); // eslint-disable-line react-hooks/exhaustive-deps

  const setAnswer = useCallback((s: string) => { if (s) setUndo(null); core.setAnswer(s); }, [core.setAnswer]); // eslint-disable-line react-hooks/exhaustive-deps
  const clearUndo = useCallback(() => setUndo(null), []);
  const next = useCallback(() => advance(false), [advance]);
  const levelUp = useCallback(() => advance(true), [advance]);
  const skip = useCallback(() => { setUndo(null); go(i + 1); }, [go, i]);

  return {
    queue, i, cur, item: it, wrote, undo, clearUndo, undoStep,
    start, setAnswer, showHint: core.showHint, submit: core.submit,
    flip: core.flip, again: core.again, next, levelUp, skip,
  };
}
