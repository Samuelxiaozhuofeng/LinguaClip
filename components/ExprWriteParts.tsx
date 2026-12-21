// 「写一句」的共用界面块（docs/expr-write.md）：语音输入（复用开口练录音与识别）、题目主体（情境 / 作答 / 批改反馈 A 版 / 再练）、
// 底栏（排期提示 + 下次加难度勾选 + 弱推荐时的再练 + 唯一主按钮「下一题」）、进阶撤销条。
// 独立「写一句」浮层（ExprWriteSession）和桌面「今天复习」混排（ReviewSession）共用同一套组件。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Loader2, Mic, RotateCcw, Square } from 'lucide-react';
import { Btn } from './ui';
import { PickScope, PickText } from './ExprWritePicks';
import { AskScope } from './ExprAsk';
import { ExprFeedback } from './ExprFeedback';
import { useDrillRecorder } from '../hooks/useDrillRecorder';
import { speakAsr } from '../utils/speakAsr';
import { heardSpeech } from '../utils/speakDrill/turnSession';
import { EXPR_MAX_LEVEL } from '../utils/speakDrill/exprModel';
import { cueMeaning } from '../utils/exprWrite/scene';
import { getLang, useT } from '../utils/i18n';
import { retryStrength, type Grade } from '../utils/exprWrite/grade';
import type { SceneCore } from '../utils/exprWrite/scene';
import { canRetry, levelQualified, type StepUndo, type WriteItemState, type WritePhase } from '../hooks/useExprWrite';

// Voice input for ONE answer box: callers key it per item / per retry, so a recording or a transcription never outlives its
// box (unmount = cancel the recording + abort the transcription); disabled (submitted / checking) cancels the same way.
export const WriteMic: React.FC<{ lang: string; disabled?: boolean; onText: (text: string) => void }> = ({ lang, disabled, onText }) => {
  const t = useT();
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState(false);
  const ac = useRef<AbortController | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  useEffect(() => {
    let live = true;
    speakAsr.getDrillAsrState().then(s => { if (live) setReady(s.engine !== 'none'); }).catch(() => { /* no recognition: typing only */ });
    return () => { live = false; ac.current?.abort(); };
  }, []);
  const rec = useDrillRecorder({
    onBeforeOpenMic: () => undefined,
    onBeforePlayMine: () => undefined,
    onComplete: res => {
      rec.reset();
      if (!heardSpeech(res.samples16k)) { setFail(true); return; }
      const c = new AbortController();
      ac.current?.abort();
      ac.current = c;
      setBusy(true);
      speakAsr.drillTranscribe(res.wav, lang, c.signal)
        .then(text => { if (!c.signal.aborted) { if (text.trim()) onTextRef.current(text.trim()); else setFail(true); } })
        .catch(() => { if (!c.signal.aborted) setFail(true); })
        .finally(() => { if (!c.signal.aborted) setBusy(false); });
    },
    onTooShort: () => setFail(true),
  });
  const cancelRef = useRef(rec.cancel);
  cancelRef.current = rec.cancel;
  const drop = useCallback(() => {
    ac.current?.abort(); ac.current = null;
    setBusy(false);
    void cancelRef.current();
  }, []);
  useEffect(() => () => drop(), [drop]);
  useEffect(() => { if (disabled) drop(); }, [disabled, drop]);
  const toggle = useCallback(() => {
    setFail(false);
    if (rec.recording) void rec.stop(); else void rec.start();
  }, [rec]);
  if (!ready) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <Btn size="sm" flat disabled={disabled || busy || rec.starting} onClick={toggle} title={t('ew.mic')} aria-label={t('ew.mic')}>
        {rec.recording ? <><Square size={13} className="text-accent" /> {t('ew.micStop')}</> : <Mic size={14} />}
      </Btn>
      {busy && <span className="text-xs text-mute" role="status">{t('ew.micBusy')}</span>}
      {(fail || (rec.micError && rec.micError !== 'empty')) && !busy && <span className="text-xs text-mute" role="status">{t('ew.micFail')}</span>}
    </span>
  );
};

export const ExprStepUndoBar: React.FC<{ undo: StepUndo; onUndo: () => void; className?: string }> = ({ undo, onUndo, className = '' }) => {
  const t = useT();
  return (
    <div role="status" data-ew-step-undo className={`flex items-center gap-2 text-xs text-mute ${className}`}>
      <span className="inline-flex items-center gap-1 text-accent-ink">
        <Check size={13} /> {undo.up ? t('ew.undoUp', { n: undo.nextLevel }) : t('ew.undoSame')}
      </span>
      <button type="button" onClick={e => { e.currentTarget.blur(); onUndo(); }} className="underline underline-offset-2 hover:text-ink">
        {t('review.undo')}
      </button>
    </div>
  );
};

// The prompt: situation → (the other person) → task → (challenge) → 「要用上：短义」 / 看提示.
const ScenePrompt: React.FC<{ sc: SceneCore; step: number; partnerPick?: boolean }> = ({ sc, step, partnerPick }) => {
  const t = useT();
  return (
    <>
      {step > 0 && (
        <span className="self-start text-[11px] font-medium px-2 py-0.5 rounded-full bg-shade text-mute" data-ew-step={step}>
          {t('ew.levelTag', { n: step })}
        </span>
      )}
      {sc.situation && <p className="text-[15px] text-ink leading-relaxed">{sc.situation}</p>}
      {sc.partner && (
        <p className="self-start rounded-2xl rounded-tl-md bg-shade px-3.5 py-2 text-[17px] font-serif text-ink">
          <span className="block text-[11px] font-sans text-mute mb-0.5">{t('ew.they')}</span>{partnerPick ? <PickText text={sc.partner} /> : sc.partner}
        </p>
      )}
      <p className="text-[15px] font-semibold text-ink leading-relaxed">{sc.task}</p>
      {step > 0 && sc.challenge && (
        <p className="text-xs text-accent-ink bg-accent-soft/70 rounded-lg px-2.5 py-1.5" data-ew-challenge>{t('ew.challenge', { c: sc.challenge })}</p>
      )}
    </>
  );
};

const Answer: React.FC<{ id: string; lang: string; value: string; busy: boolean; ready: boolean; onChange: (s: string) => void; phase: WritePhase }> = ({ id, lang, value, busy, ready, onChange, phase }) => {
  const t = useT();
  return (
    <>
      <textarea
        key={id}
        autoFocus value={value} disabled={busy || !ready} rows={3} lang={lang}
        onChange={ev => onChange(ev.target.value)} placeholder={t('ew.placeholder')} aria-label={t('ew.placeholder')}
        className="flat w-full px-3 py-2 text-[15px] text-ink placeholder:text-mute focus:border-accent resize-none font-serif" />
      {busy && <p className="text-sm text-mute flex items-center gap-2" role="status"><Loader2 size={15} className="animate-spin" /> {t('ew.checking')}</p>}
      {(phase === 'noAi' || phase === 'failed') && <p className="text-sm text-mute" role="status">{t(phase === 'noAi' ? 'ew.noAi' : 'ew.failed')}</p>}
    </>
  );
};

// Everything after grading lives in one scope per answer: picks (查词 / 收藏 / undo) and the follow-up conversation.
const Scoped: React.FC<{ it: WriteItemState; answer: string; grade: Grade; scene: SceneCore | null; children: React.ReactNode }> = ({ it, answer, grade, scene, children }) => {
  const e = it.expr;
  const fixed = grade.fixed || answer;
  return (
    <AskScope ctx={{ lang: e.lang, ui: getLang(), base: e.base, meaning: e.meaning, scene, answer, fixed }}>
      <PickScope lang={e.lang} answer={answer} fixed={fixed} picks={grade.picks}>{children}</PickScope>
    </AskScope>
  );
};

export const ExprWriteBody: React.FC<{
  it: WriteItemState;
  cue?: string; // pre-filtered cueMeaning from caller (keeps defense-in-depth)
  onAnswer: (s: string) => void;
  onHint: () => void;
  onFlip: () => void;
  onRetry: () => void;
  onRetryAnswer: (s: string) => void;
}> = ({ it, cue: cueProp, onAnswer, onHint, onFlip, onRetry, onRetryAnswer }) => {
  const t = useT();
  const e = it.expr;
  const sc = it.scene;
  const orig = e.sources.find(x => !x.off) ?? null;
  const cue = cueProp ?? cueMeaning(e.meaning, { base: e.base, text: e.text, line: orig?.text }); // never the target / line through the gloss
  const graded = it.phase === 'graded' && !!it.grade;
  const r = it.retry;
  if (graded && r) {
    return (
      <div className="flex flex-col gap-3 w-full text-left" data-ew-retry>
        <p className="text-xs font-semibold text-accent-ink flex items-center gap-1.5"><RotateCcw size={13} /> {t('ew.retryTitle')}</p>
        {r.phase === 'graded' && r.grade ? (
          <Scoped key={`retry-${r.n}`} it={it} answer={r.answer.trim()} grade={r.grade} scene={r.scene}>
            <div className="flex flex-col gap-2" data-ew-scene><ScenePrompt sc={r.scene} step={it.step} partnerPick /></div>
            <ExprFeedback grade={r.grade} answer={r.answer.trim()} target={e.base} step={it.step} challenge={r.scene.challenge}
              used={r.grade.used} byUser={false} retry />
          </Scoped>
        ) : (<>
          <div className="flex flex-col gap-2" data-ew-scene><ScenePrompt sc={r.scene} step={it.step} /></div>
          <Answer id={`retry-${e.id}-${r.n}`} lang={e.lang} value={r.answer} busy={r.phase === 'checking'} ready onChange={onRetryAnswer} phase={r.phase} />
        </>)}
      </div>
    );
  }
  const useLine = (
    <div className="flex flex-wrap items-center gap-2 text-sm text-mute">
      <span>{cue ? t('ew.use', { m: cue }) : t('ew.useNoMeaning')}</span>
      {it.hint ? <span className="font-serif text-ink bg-accent-soft rounded px-1.5" data-ew-hint>{e.base}</span>
        : it.phase !== 'graded' && <button type="button" onClick={onHint} className="text-xs underline underline-offset-2 hover:text-ink">{t('ew.hint')}</button>}
    </div>
  );
  // After grading the prompt sits inside the answer's pick scope, so the other person's line can be picked too.
  return (
    <div className="flex flex-col gap-3 w-full text-left">
      {!sc && <p className="text-sm text-mute flex items-center gap-2"><Loader2 size={15} className="animate-spin" /> {t('ew.preparing')}</p>}
      {sc && !graded && <div className="flex flex-col gap-2" data-ew-scene><ScenePrompt sc={sc} step={it.step} />{useLine}</div>}
      {graded ? (
        <Scoped key={it.attempt.attemptId} it={it} answer={it.answer.trim()} grade={it.grade!} scene={sc}>
          {sc && <div className="flex flex-col gap-2 mb-3" data-ew-scene><ScenePrompt sc={sc} step={it.step} partnerPick />{useLine}</div>}
          <ExprFeedback
            grade={it.grade!} answer={it.answer.trim()} target={e.base} step={it.step} challenge={sc?.challenge}
            used={it.attempt.targetUse === 'used'} byUser={it.attempt.evidence === 'user'} onFlip={onFlip}
            retryOffer={canRetry(it) ? { strong: retryStrength(it.grade!) === 'strong', onRetry } : null}
            source={orig}
          />
        </Scoped>
      ) : (
        <Answer id={`${e.id}-${it.attempt.attemptId}`} lang={e.lang} value={it.answer} busy={it.phase === 'checking'} ready={!!sc} onChange={onAnswer} phase={it.phase} />
      )}
    </div>
  );
};

// The schedule line for a graded first answer (「独立用上了 · 3 天后再练」 / 「明天再练」).
function scheduleText(t: ReturnType<typeof useT>, it: WriteItemState): string {
  const used = it.attempt.targetUse === 'used';
  const hinted = it.attempt.hintLevel > 0 || it.attempt.sawTarget || it.attempt.sawExample;
  if (!used) return t('ew.missTomorrow');
  if (it.firstAlone) return it.days > 1 ? t('ew.aloneDays', { n: it.days }) : t('ew.aloneTomorrow');
  return hinted ? t('ew.helpedTomorrow') : t('ew.aloneTomorrow');
}

export const ExprWriteFooter: React.FC<{
  it: WriteItemState;
  onText: (s: string) => void;
  onSkip: () => void;
  onSubmit: () => void;
  onNext: () => void;
  onToggleLevel: () => void;
  onRetry: () => void;
  onLeaveRetry: () => void;
  onRetryText: (s: string) => void;
  onSubmitRetry: () => void;
}> = ({ it, onText, onSkip, onSubmit, onNext, onToggleLevel, onRetry, onLeaveRetry, onRetryText, onSubmitRetry }) => {
  const t = useT();
  const graded = it.phase === 'graded';
  const busy = it.phase === 'checking';
  const r = graded ? it.retry : null;
  const next = <Btn size="sm" tone="accent" autoFocus onClick={onNext} data-ew-next>{t('ew.nextItem')} <ArrowRight size={13} /></Btn>;
  if (r) {
    const rBusy = r.phase === 'checking';
    return (
      <div className="flex flex-wrap items-center gap-2 w-full">
        {r.phase !== 'graded' && <WriteMic key={`retry-${it.attempt.attemptId}-${r.n}`} lang={it.expr.lang} disabled={rBusy} onText={onRetryText} />}
        <span className="text-xs text-mute">{t('ew.retryNote')}</span>
        <span className="flex-1" />
        <Btn size="sm" flat onClick={onLeaveRetry} data-ew-retry-back>{t('ew.retryBack')}</Btn>
        {r.phase === 'graded' ? next : (r.phase === 'noAi' || r.phase === 'failed')
          ? <Btn size="sm" tone="accent" onClick={onSubmitRetry}>{t('ew.retry')}</Btn>
          : <Btn size="sm" tone="accent" disabled={rBusy || !r.answer.trim()} onClick={onSubmitRetry}>{t('ew.send')}</Btn>}
      </div>
    );
  }
  if (graded) {
    const can = levelQualified(it);
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 w-full">
        <span className="text-xs text-mute inline-flex items-center gap-1" data-ew-sched>
          {it.attempt.targetUse === 'used' ? <Check size={13} className="text-accent" /> : null}{scheduleText(t, it)}
        </span>
        {it.step < EXPR_MAX_LEVEL && (
          <label className={`inline-flex items-center gap-1.5 text-xs ${can ? 'text-ink cursor-pointer' : 'text-faint cursor-not-allowed'}`}
            title={can ? undefined : t('ew.levelPickOff')} data-ew-level>
            <input type="checkbox" className="accent-accent" checked={it.levelPick} disabled={!can} onChange={onToggleLevel} />
            {t('ew.levelPick')}
          </label>
        )}
        <span className="flex-1" />
        {/* the strong offer sits under its note in the feedback; only a weak one lives here */}
        {canRetry(it) && it.grade && retryStrength(it.grade!) === 'weak' && <Btn size="sm" flat onClick={onRetry} data-ew-retry-btn title="R"><RotateCcw size={13} /> {t('ew.retryWeak')}</Btn>}
        {next}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 w-full">
      <WriteMic key={`first-${it.attempt.attemptId}`} lang={it.expr.lang} disabled={busy || !it.scene} onText={onText} />
      <span className="flex-1" />
      {/* also while it is being checked: the request is dropped and the item counts as not done */}
      <Btn size="sm" flat onClick={onSkip} data-ew-skip>{t('ew.skip')}</Btn>
      {(it.phase === 'noAi' || it.phase === 'failed')
        ? <Btn size="sm" tone="accent" onClick={onSubmit}>{t('ew.retry')}</Btn>
        : <Btn size="sm" tone="accent" disabled={busy || !it.scene || !it.answer.trim()} onClick={onSubmit}>{t('ew.send')}</Btn>}
    </div>
  );
};
