// 「写一句」的共用界面块（docs/expr-write.md）：语音输入（复用开口练录音与识别）、AI 老师反馈
//（结果提示 + 目标说法 / 进阶挑战 / 语法与自然度 / 原句对照，分开纯文本）、题目主体与底栏按钮、进阶撤销条。
// 独立「写一句」浮层（ExprWriteSession）和桌面「今天复习」混排（ReviewSession）共用同一套组件。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, ArrowUpRight, Check, Loader2, Mic, Square, X } from 'lucide-react';
import { Btn } from './ui';
import { PickScope, PickText, PickSuggestions } from './ExprWritePicks';
import { useDrillRecorder } from '../hooks/useDrillRecorder';
import { speakAsr } from '../utils/speakAsr';
import { heardSpeech } from '../utils/speakDrill/turnSession';
import { EXPR_MAX_LEVEL } from '../utils/speakDrill/exprModel';
import { cueMeaning } from '../utils/exprWrite/scene';
import { useT } from '../utils/i18n';
import type { Grade } from '../utils/exprWrite/grade';
import type { StepUndo, WriteItemState } from '../hooks/useExprWrite';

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

const Block: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="rounded-xl border border-line px-3.5 py-3 text-left">
    <h4 className="text-xs text-mute mb-1.5">{title}</h4>
    {children}
  </section>
);

// The original line with the expression marked (plain text: never markup from the subtitles).
const Original: React.FC<{ text: string; at: number; len: number }> = ({ text, at, len }) => (
  <p className="font-serif text-[16px] leading-snug text-ink">
    <PickText text={text} mark={at >= 0 && len > 0 ? { at, len } : undefined} />
  </p>
);

function nextTipText(t: ReturnType<typeof useT>, step: number, grade: Grade): string {
  if (grade.nextTip) return grade.nextTip;
  return t(step === 0 ? 'ew.nextChallenge0' : step === 1 ? 'ew.nextChallenge1' : 'ew.nextChallenge2');
}

export const WriteFeedback: React.FC<{
  grade: Grade; used: boolean; byUser: boolean; alone: boolean; hintUsed: boolean; isRetry: boolean; days: number;
  step: number; challenge?: string; answer: string; target: string;
  original: { text: string; at: number; len: number } | null; onFlip: () => void;
}> = ({ grade, used, byUser, alone, hintUsed, isRetry, days, step, challenge, answer, target, original, onFlip }) => {
  const t = useT();
  const headline = !used ? t('ew.missTomorrow')
    : alone ? (days > 1 ? t('ew.aloneDays', { n: days }) : t('ew.aloneTomorrow'))
      : isRetry ? t('ew.retryTomorrow')
        : hintUsed ? t('ew.helpedTomorrow') : t('ew.aloneTomorrow');
  return (
    <div className="flex flex-col gap-2.5 text-left" data-ew-feedback>
      <p className={`flex items-center gap-1.5 text-sm font-semibold ${used ? 'text-accent-ink' : 'text-ink'}`} data-ew-headline>
        {used ? <Check size={15} /> : <X size={15} />} {headline}
      </p>
      <Block title={t('ew.target')}>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`inline-flex items-center gap-1 text-sm font-semibold ${used ? 'text-accent-ink' : 'text-ink'}`} data-ew-used={used ? 'yes' : 'no'}>
            {used ? <Check size={15} /> : <X size={15} />} {t(used ? 'ew.used' : 'ew.notUsed')}
          </span>
          <span className="font-serif text-[15px] text-mute"><PickText text={target} /></span>
          <button type="button" onClick={onFlip} className="ml-auto text-xs text-mute hover:text-ink underline underline-offset-2">
            {t(used ? 'ew.flipToNot' : 'ew.flipToUsed')}
          </button>
        </div>
        {grade.usedNote && !byUser && <p className="mt-1 text-[13px] text-mute leading-relaxed">{grade.usedNote}</p>}
      </Block>
      {step > 0 && challenge && grade.challengeMet !== undefined && (
        <Block title={t('ew.challengeLabel')}>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-flex items-center gap-1 text-sm font-semibold ${grade.challengeMet ? 'text-accent-ink' : 'text-ink'}`} data-ew-challenge-met={grade.challengeMet ? 'yes' : 'no'}>
              {grade.challengeMet ? <Check size={14} /> : <X size={14} />} {t(grade.challengeMet ? 'ew.challengeMet' : 'ew.challengeMiss')}
            </span>
            <span className="text-xs text-mute">{challenge}</span>
          </div>
          {grade.challengeNote && <p className="mt-1 text-[13px] text-mute leading-relaxed">{grade.challengeNote}</p>}
        </Block>
      )}
      <Block title={t('ew.grammar')}>
        {!grade.ok && <p className="text-[15px] text-mute line-through decoration-faint">{answer}</p>}
        {grade.ok ? (
          <>
            <p className="text-sm text-ink">{t('ew.allGood')}</p>
            {answer && <p className="mt-1 font-serif text-[15px] text-ink" data-ew-answer><PickText text={answer} /></p>}
          </>
        ) : (
          <>
            {grade.fixed && <p className="mt-1 text-[15px] text-ink"><span className="text-xs text-mute mr-1.5">{t('ew.better')}</span><span className="font-serif" data-ew-fixed><PickText text={grade.fixed} /></span></p>}
            {grade.points.length > 0 && (
              <ul className="mt-1.5 space-y-1">
                {grade.points.map((p, k) => (
                  <li key={k} className="text-[13px] leading-relaxed">
                    {p.bad && <span className="font-serif text-mute line-through decoration-faint">{p.bad}</span>}
                    {p.bad && p.good && <span className="text-mute"> → </span>}
                    {p.good && <span className="font-serif text-ink"><PickText text={p.good} context={grade.fixed.includes(p.good) ? grade.fixed : p.good} /></span>}
                    {p.why && <span className="text-mute"> · {p.why}</span>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {grade.note && <p className="mt-1.5 text-[13px] text-mute leading-relaxed">{grade.note}</p>}
        <p className="mt-2 text-xs text-mute">{t('ew.pickHint')}</p>
        <PickSuggestions />
      </Block>
      {original && <Block title={t('ew.original')}><Original {...original} /></Block>}
      {used && step < EXPR_MAX_LEVEL && (
        <p className="text-xs text-mute leading-relaxed pt-0.5" data-ew-next-tip>{nextTipText(t, step, grade)}</p>
      )}
      {used && step >= EXPR_MAX_LEVEL && (
        <p className="text-xs text-mute pt-0.5">{t('ew.levelMax')}</p>
      )}
    </div>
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

export const ExprWriteBody: React.FC<{
  it: WriteItemState;
  cue?: string; // pre-filtered cueMeaning from caller (keeps defense-in-depth)
  onAnswer: (s: string) => void;
  onHint: () => void;
  onFlip: () => void;
}> = ({ it, cue: cueProp, onAnswer, onHint, onFlip }) => {
  const t = useT();
  const e = it.expr;
  const sc = it.scene;
  const busy = it.phase === 'checking';
  const orig = e.sources.find(x => !x.off);
  const original = orig ? { text: orig.text, at: orig.at, len: orig.len } : null;
  const cue = cueProp ?? cueMeaning(e.meaning, { base: e.base, text: e.text, line: original?.text }); // never the target / line through the gloss
  const isRetry = it.attempt.attemptId !== it.firstAttemptId;
  const body = (
    <div className="flex flex-col gap-3 w-full text-left">
      {!sc ? <p className="text-sm text-mute flex items-center gap-2"><Loader2 size={15} className="animate-spin" /> {t('ew.preparing')}</p> : (
        <div className="flex flex-col gap-2" data-ew-scene>
          {it.step > 0 && (
            <span className="self-start text-[11px] font-medium px-2 py-0.5 rounded-full bg-shade text-mute" data-ew-step={it.step}>
              {t('ew.levelTag', { n: it.step })}
            </span>
          )}
          {sc.situation && <p className="text-[15px] text-ink leading-relaxed">{sc.situation}</p>}
          {sc.partner && (
            <p className="self-start rounded-2xl rounded-tl-md bg-shade px-3.5 py-2 text-[17px] font-serif text-ink">
              <span className="block text-[11px] font-sans text-mute mb-0.5">{t('ew.they')}</span>{it.phase === 'graded' ? <PickText text={sc.partner} /> : sc.partner}
            </p>
          )}
          <p className="text-[15px] font-semibold text-ink leading-relaxed">{sc.task}</p>
          {it.step > 0 && sc.challenge && (
            <p className="text-xs text-accent-ink bg-accent-soft/70 rounded-lg px-2.5 py-1.5" data-ew-challenge>{t('ew.challenge', { c: sc.challenge })}</p>
          )}
          <div className="flex flex-wrap items-center gap-2 text-sm text-mute">
            <span>{cue ? t('ew.use', { m: cue }) : t('ew.useNoMeaning')}</span>
            {it.hint ? <span className="font-serif text-ink bg-accent-soft rounded px-1.5" data-ew-hint>{e.base}</span>
              : it.phase !== 'graded' && <button type="button" onClick={onHint} className="text-xs underline underline-offset-2 hover:text-ink">{t('ew.hint')}</button>}
          </div>
        </div>
      )}
      {it.phase === 'graded' && it.grade ? (
        <WriteFeedback
          grade={it.grade} used={it.attempt.targetUse === 'used'} byUser={it.attempt.evidence === 'user'}
          alone={!!it.firstAlone} hintUsed={it.attempt.hintLevel > 0 || it.attempt.sawTarget || it.attempt.sawExample}
          isRetry={isRetry} days={it.days} step={it.step} challenge={sc?.challenge}
          answer={it.answer.trim()} target={e.base} original={original} onFlip={onFlip}
        />
      ) : (
        <>
          <textarea
            key={`${e.id}-${it.attempt.attemptId}`}
            autoFocus value={it.answer} disabled={busy || !sc} rows={3} lang={e.lang}
            onChange={ev => onAnswer(ev.target.value)} placeholder={t('ew.placeholder')} aria-label={t('ew.placeholder')}
            className="flat w-full px-3 py-2 text-[15px] text-ink placeholder:text-mute focus:border-accent resize-none font-serif" />
          {busy && <p className="text-sm text-mute flex items-center gap-2" role="status"><Loader2 size={15} className="animate-spin" /> {t('ew.checking')}</p>}
          {(it.phase === 'noAi' || it.phase === 'failed') && (
            <p className="text-sm text-mute" role="status">{t(it.phase === 'noAi' ? 'ew.noAi' : 'ew.failed')}</p>
          )}
        </>
      )}
    </div>
  );
  return it.phase === 'graded' && it.grade ? (
    <PickScope key={it.attempt.attemptId} lang={e.lang} answer={it.answer} fixed={it.grade.ok ? it.answer : it.grade.fixed} picks={it.grade.picks}>
      {body}
    </PickScope>
  ) : body;
};

export const ExprWriteFooter: React.FC<{
  it: WriteItemState;
  onText: (s: string) => void;
  onSkip: () => void;
  onSubmit: () => void;
  onAgain: () => void;
  onNext: () => void;
  onLevelUp: () => void;
}> = ({ it, onText, onSkip, onSubmit, onAgain, onNext, onLevelUp }) => {
  const t = useT();
  const graded = it.phase === 'graded';
  const busy = it.phase === 'checking';
  const used = it.attempt.targetUse === 'used';
  const canUp = graded && used && it.step < EXPR_MAX_LEVEL;
  const preferUp = canUp && it.grade?.challengeMet !== false;
  return (
    <div className="flex flex-wrap items-center gap-2 w-full">
      {!graded && <WriteMic lang={it.expr.lang} disabled={busy || !it.scene} onText={onText} />}
      {graded && <Btn size="sm" flat onClick={onAgain}>{t('ew.again')}</Btn>}
      <span className="flex-1" />
      {graded ? (
        canUp ? (
          preferUp ? (
            <>
              <Btn size="sm" onClick={onNext}>{t('ew.nextItem')} <ArrowRight size={13} /></Btn>
              <Btn size="sm" tone="accent" autoFocus onClick={onLevelUp} data-ew-level-up><ArrowUpRight size={14} /> {t('ew.levelUp')}</Btn>
            </>
          ) : (
            <>
              <Btn size="sm" onClick={onLevelUp} data-ew-level-up><ArrowUpRight size={14} /> {t('ew.levelUp')}</Btn>
              <Btn size="sm" tone="accent" autoFocus onClick={onNext}>{t('ew.nextItem')} <ArrowRight size={13} /></Btn>
            </>
          )
        ) : (
          <Btn size="sm" tone="accent" autoFocus onClick={onNext}>{t('ew.nextItem')} <ArrowRight size={13} /></Btn>
        )
      ) : (
        <>
          <Btn size="sm" flat disabled={busy} onClick={onSkip}>{t('ew.skip')}</Btn>
          {(it.phase === 'noAi' || it.phase === 'failed')
            ? <Btn size="sm" tone="accent" onClick={onSubmit}>{t('ew.retry')}</Btn>
            : <Btn size="sm" tone="accent" disabled={busy || !it.scene || !it.answer.trim()} onClick={onSubmit}>{t('ew.send')}</Btn>}
        </>
      )}
    </div>
  );
};
