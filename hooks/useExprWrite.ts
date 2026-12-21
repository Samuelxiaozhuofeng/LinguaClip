// 「写一句」的共用状态（docs/expr-write.md）：供独立浮层「写一句」（useExprWrite）和桌面「今天复习」混排（ReviewSession）共用。
// 每题快照打开时的难度（level 0–3）、排期基线与上一轮 id → 取情境（签名含难度 + 上次排期轮次；已有题面或用户已打字时不换题）→
// 提交即批改（失败 / 缺字段 / 无模型保留句子可重试，不动排期与难度）→ 只有首答定排期，改判用同一首答 id 重算不叠加 →
// 「再练」最多一次、换备用情境、纯内存只给反馈 →「下次加难度」只在合格首答可勾，点「下一题」才幂等写入，
// 只为这一个表达后台出下次新情境（遵守额度；同难度没用的备用直接复用），并支持撤销（绝对值写回、取消勾选、收回复用的备用）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { aiRouter } from '../utils/aiConfig';
import { getLang } from '../utils/i18n';
import { getUserLevel } from '../utils/storage';
import { exprState, reportExprAttempt, setExprLevel } from '../utils/speakDrill/exprStore';
import { aheadAt, pickAuto } from '../utils/speakDrill/exprSchedule';
import { wroteAlone } from '../utils/speakDrill/turnAlone';
import { newRoundId, type TurnAttempt } from '../utils/speakDrill/turnSession';
import { EXPR_MAX_LEVEL, exprLevel, type Expr, type ExprLog } from '../utils/speakDrill/exprModel';
import { avoidOf, cachedScene, ensureScene, forgetReused, localScene, reuseBackup, type Scene, type SceneCore, type SceneInput } from '../utils/exprWrite/scene';
import { gradeAnswer, judged, previewWriteOutcome, retryScene, withHint, writeAttempt, type Grade } from '../utils/exprWrite/grade';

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
// The one extra try (再练): its own setting, answer and feedback, in memory only — never reported, never scheduled.
export type RetryState = { scene: SceneCore; answer: string; phase: WritePhase; grade: Grade | null; n: number };
export type WriteItemState = {
  expr: Expr;
  roundId: string;
  prevRoundId: string | null;
  prevSched: { stage: number; dueAt: number };
  ahead: boolean; // 提前练, judged once when this item opened (first answer and every re-rate use it)
  step: number; // opened challenge step 0..3
  scene: Scene | null;
  answer: string;
  hint: boolean;
  phase: WritePhase; // the first answer's phase: 'graded' = done (the schedule is set), whatever the retry does
  grade: Grade | null;
  attempt: TurnAttempt;
  firstAttemptId: string;
  firstAlone: boolean | null; // null until the first attempt is graded
  days: number; // preview days for the current graded verdict (exact match to exprSchedule)
  levelPick: boolean; // 「下次加难度」ticked (written only on 下一题)
  retryScene: SceneCore | null; // null = no 再练 for this item
  retryUsed: boolean; // the one extra try has been opened
  retry: RetryState | null; // open right now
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
  reused?: { inp: SceneInput; at: number }; // the backup this 下一题 stored as the next prompt (dropped again on undo)
};

// The first answer is done (graded): leaving never defers it, whatever happens in the extra try.
export const firstDone = (it: WriteItemState | null | undefined) => it?.phase === 'graded';
// 「下次加难度」can be ticked only for a first answer whose target counted as used correctly, below the top step.
export const levelQualified = (it: WriteItemState | null | undefined) =>
  !!it && it.phase === 'graded' && it.attempt.targetUse === 'used' && it.step < EXPR_MAX_LEVEL;
export const canRetry = (it: WriteItemState | null | undefined) => !!it && it.phase === 'graded' && !!it.retryScene && !it.retryUsed;

// 跳过 on an expression item: false = its result has already come back (scheduled, even if the screen still shows 「批改中」) —
// the skip is ignored and the feedback shows; otherwise the request is dropped and `defer` (mixed review: 推后) runs.
export function skipItem(ctrl: { drop: () => boolean }, defer?: () => void): boolean {
  if (!ctrl.drop()) return false;
  defer?.();
  return true;
}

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
  const settledRef = useRef(false); // the first answer's result has come back (set before it is reported): 跳过 no longer applies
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

  const open = useCallback((e: Expr | null, roundId: string) => {
    abort.current?.abort();
    committing.current = false;
    settledRef.current = false;
    const token = ++seq.current;
    if (!e) { setItem(null); return; }
    const step = exprLevel(e);
    const prevRoundId = e.sched.round?.id ?? null;
    const prevSched = e.sched.round?.id === roundId
      ? { stage: e.sched.round.stage, dueAt: e.sched.round.dueAt }
      : { stage: e.sched.stage, dueAt: e.sched.dueAt };
    const ahead = aheadAt(exprState().logs[e.id], roundId, prevSched.dueAt, Date.now());
    const inp = sceneInputOf(e, { step, round: prevRoundId ?? '' });
    const hit = cachedScene(inp);
    const a = writeAttempt(roundId, e.id, null);
    setItem({
      expr: e, roundId, prevRoundId, prevSched, ahead, step,
      scene: hit, answer: '', hint: false, phase: 'write', grade: null,
      attempt: a, firstAttemptId: a.attemptId, firstAlone: null, days: 1,
      levelPick: false, retryScene: null, retryUsed: false, retry: null,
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

  // Leave this item now (跳过, even while it is being checked): the request is aborted and a late result is dropped (never reported).
  // false = too late, the result is already in (see skipItem).
  const drop = useCallback(() => {
    if (settledRef.current) return false;
    abort.current?.abort();
    ++seq.current;
    return true;
  }, []);
  const settled = useCallback(() => settledRef.current, []);

  // Back to a graded item (undo): the extra try and anything in flight are dropped.
  const restore = useCallback((snapshot: WriteItemState) => {
    abort.current?.abort();
    committing.current = false;
    settledRef.current = snapshot.phase === 'graded';
    ++seq.current;
    setItem({ ...snapshot, retry: null });
  }, []);

  const report = useCallback((it: WriteItemState, a: TurnAttempt) => {
    track(reportExprAttempt(it.expr.id, { roundId: it.roundId, attempt: a, topic: null, write: true, ahead: it.ahead }));
  }, [track]);

  const setAnswer = useCallback((answer: string) => setItem(it => (it && it.phase !== 'checking' && it.phase !== 'graded' ? { ...it, answer } : it)), []);
  const showHint = useCallback(() => setItem(it => (it && it.phase !== 'graded' ? { ...it, hint: true, attempt: withHint(it.attempt) } : it)), []);

  const request = (scene: SceneCore, answer: string, it: WriteItemState, retry: boolean, signal: AbortSignal) => gradeAnswer({
    lang: it.expr.lang, base: it.expr.base, text: it.expr.text, meaning: it.expr.meaning, line: it.expr.sources.find(x => !x.off)?.text,
    scene, answer, level: getUserLevel(), step: it.step, ui: getLang(), retry,
  }, { signal });

  const submit = useCallback(() => {
    if (!item || !item.scene || !item.answer.trim() || item.phase === 'checking' || item.phase === 'graded') return;
    if (!aiRouter('teacher')) { setItem({ ...item, phase: 'noAi' }); return; }
    const token = ++seq.current;
    const ac = new AbortController();
    abort.current?.abort();
    abort.current = ac;
    const snap = item;
    setItem({ ...snap, phase: 'checking' });
    request(snap.scene!, snap.answer.trim(), snap, false, ac.signal).then(g => {
      if (!live.current || seq.current !== token) return;
      settledRef.current = true; // before anything is written: a 跳过 from a screen not yet updated is refused from here on
      const done = judged(snap.attempt, g.used, 'ai');
      const firstAlone = wroteAlone(done);
      const pv = previewWriteOutcome(snap.prevSched, done, firstAlone, Date.now(), snap.ahead);
      const rs = retryScene(g, snap.scene, { base: snap.expr.base, text: snap.expr.text, line: snap.expr.sources.find(x => !x.off)?.text }, snap.step);
      setItem(it => (it ? { ...it, phase: 'graded', grade: g, attempt: done, firstAlone, days: pv.days, retryScene: rs } : it));
      gradedRef.current?.(done.attemptId);
      report(snap, done);
    }, err => {
      if (!live.current || seq.current !== token) return;
      console.warn('[exprWrite] grade failed:', err);
      setItem(it => (it ? { ...it, phase: (err as { code?: string })?.code === 'no_config' ? 'noAi' : 'failed' } : it));
    });
  }, [item, report]); // eslint-disable-line react-hooks/exhaustive-deps

  // 判错了 (the first answer only): flips counted / not counted (same attempt id → recomputed from round base, never stacked).
  // A tick on 「下次加难度」that no longer qualifies is cleared.
  const flip = useCallback(() => {
    if (!item?.grade || item.phase !== 'graded') return;
    const a = judged(item.attempt, item.attempt.targetUse !== 'used', 'user');
    const firstAlone = wroteAlone(a);
    const pv = previewWriteOutcome(item.prevSched, a, firstAlone, Date.now(), item.ahead);
    const next = { ...item, attempt: a, firstAlone, days: pv.days };
    setItem({ ...next, levelPick: next.levelPick && levelQualified(next) });
    report(item, a);
  }, [item, report]);

  const toggleLevel = useCallback(() => setItem(it => (it && levelQualified(it) ? { ...it, levelPick: !it.levelPick } : it)), []);

  // 再练: straight in (no waiting), at most once, memory only.
  const startRetry = useCallback(() => {
    if (!canRetry(item)) return;
    setItem({ ...item!, retryUsed: true, retry: { scene: item!.retryScene!, answer: '', phase: 'write', grade: null, n: 1 } });
  }, [item]);
  const leaveRetry = useCallback(() => {
    abort.current?.abort();
    ++seq.current;
    setItem(it => (it?.retry ? { ...it, retry: null } : it));
  }, []);
  const setRetryAnswer = useCallback((answer: string) =>
    setItem(it => (it?.retry && it.retry.phase !== 'checking' && it.retry.phase !== 'graded' ? { ...it, retry: { ...it.retry, answer } } : it)), []);
  const submitRetry = useCallback(() => {
    const r = item?.retry;
    if (!item || !r || !r.answer.trim() || r.phase === 'checking' || r.phase === 'graded') return;
    if (!aiRouter('teacher')) { setItem({ ...item, retry: { ...r, phase: 'noAi' } }); return; }
    const token = ++seq.current;
    const ac = new AbortController();
    abort.current?.abort();
    abort.current = ac;
    setItem({ ...item, retry: { ...r, phase: 'checking' } });
    request(r.scene, r.answer.trim(), item, true, ac.signal).then(g => {
      if (!live.current || seq.current !== token) return;
      setItem(it => (it?.retry ? { ...it, retry: { ...it.retry, phase: 'graded', grade: g } } : it));
    }, err => {
      if (!live.current || seq.current !== token) return;
      setItem(it => (it?.retry ? { ...it, retry: { ...it.retry, phase: (err as { code?: string })?.code === 'no_config' ? 'noAi' : 'failed' } } : it));
    });
  }, [item]); // eslint-disable-line react-hooks/exhaustive-deps

  // 「下一题」after grading. Never blocks on AI: a ticked level is saved as an absolute value (idempotent, round-guarded),
  // and ONE background scene prep starts (respects the daily cap) — or the unused backup becomes it, at the same step.
  const commit = useCallback((idx: number): StepUndo | null => {
    if (!item || item.phase !== 'graded' || committing.current) return null;
    committing.current = true;
    abort.current?.abort(); // an extra try still being checked: dropped
    const up = item.levelPick && levelQualified(item);
    const nextLevel = up ? Math.min(EXPR_MAX_LEVEL, item.step + 1) : item.step;
    if (up) track(setExprLevel(item.expr.id, nextLevel, { roundId: item.roundId, prevRoundId: item.prevRoundId }));
    const ac = new AbortController();
    const nextInp = sceneInputOf(item.expr, { step: nextLevel, round: item.roundId, avoid: avoidOf(item.scene) });
    const at = Date.now();
    const reused = !up && !item.retryUsed && reuseBackup(nextInp, item.scene, at);
    if (!reused && aiRouter('teacher')) void ensureScene(nextInp, { background: true, signal: ac.signal }).catch(() => {});
    return {
      expr: item.expr, roundId: item.roundId, prevRoundId: item.prevRoundId,
      prevLevel: item.step, nextLevel, up, snapshot: item, ac, idx,
      ...(reused ? { reused: { inp: nextInp, at } } : {}),
    };
  }, [item, track]);

  // Undo: back on the graded item with the tick off (下一题 again never raises the level twice), and the backup this
  // 下一题 stored as the next prompt dropped again (the item may now use it for 再练).
  const undoCommit = useCallback((u: StepUndo) => {
    u.ac.abort();
    if (u.up) {
      track(setExprLevel(u.expr.id, u.prevLevel, { roundId: u.roundId, prevRoundId: u.prevRoundId }));
    }
    if (u.reused) forgetReused(u.reused.inp, u.reused.at);
    restore({ ...u.snapshot, levelPick: false });
  }, [track, restore]);

  return {
    item, open, drop, settled, restore, setAnswer, showHint, submit, flip, toggleLevel, commit, undoCommit,
    startRetry, leaveRetry, setRetryAnswer, submitRetry,
  };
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

  const advance = useCallback(() => {
    if (it?.phase === 'graded') setUndo(core.commit(i));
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
  const skip = useCallback(() => { if (skipItem(core)) { setUndo(null); go(i + 1); } }, [go, i, core.drop]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    queue, i, cur, item: it, wrote, undo, clearUndo, undoStep,
    start, setAnswer, showHint: core.showHint, submit: core.submit,
    flip: core.flip, toggleLevel: core.toggleLevel, next: advance, skip,
    startRetry: core.startRetry, leaveRetry: core.leaveRetry, setRetryAnswer: core.setRetryAnswer, submitRetry: core.submitRetry,
  };
}
