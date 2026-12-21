// 复习页「写一句」独立单练浮层（docs/expr-write.md）：一轮最多 5 个表达，与桌面「今天复习」混排共用同一套题目、
// 批改反馈、追问、再练、加难度勾选（「下一题」时才写并后台预出新情境）与撤销。键盘走完全程（keys.ts），Esc 分层，最后才关。
// 读不出表达库就只说读不出；没有表达给怎么加的说明。
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Loader2, Sparkles, X } from 'lucide-react';
import { Btn, Card, useToast } from './ui';
import { ExprStepUndoBar, ExprWriteBody, ExprWriteFooter } from './ExprWriteParts';
import { canRetry, useExprWrite, writeQueue } from '../hooks/useExprWrite';
import { exprKeyAction } from '../utils/exprWrite/keys';
import { exprState, loadExpr, subscribeExpr } from '../utils/speakDrill/exprStore';
import { EXPR_LOG_ROW, EXPR_ROW } from '../utils/speakDrill/exprModel';
import { cueMeaning } from '../utils/exprWrite/scene';
import { useT } from '../utils/i18n';

const ExprWriteSession: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const t = useT();
  const st = useSyncExternalStore(subscribeExpr, exprState);
  const toast = useToast();
  const w = useExprWrite(() => toast.say(t('expr.reportFail')));
  const [anyway, setAnyway] = useState(false);
  useEffect(() => { void loadExpr(); }, []);

  const unreadable = st.status === 'error' || st.bad.includes(EXPR_ROW) || st.bad.includes(EXPR_LOG_ROW);
  const all = useMemo(() => Object.values(st.exprs), [st.exprs]);
  const started = w.queue !== null;
  useEffect(() => {
    if (started || st.status !== 'ok' || unreadable) return;
    const q = writeQueue(all, st.logs, Date.now(), anyway);
    if (q.length) w.start(q);
  }, [started, st.status, unreadable, all, st.logs, anyway, w]);

  const e = w.cur, it = w.item;
  const finished = started && !e;
  const orig = e?.sources.find(x => !x.off);
  const cue = e ? cueMeaning(e.meaning, { base: e.base, text: e.text, line: orig?.text }) : '';

  // Keys at window capture while the overlay is open (focus may be anywhere, e.g. on <body> after a box went away).
  // The pick card and the follow-up box close themselves on Esc (document capture), so they go first.
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && document.querySelector('[data-ew-popover],[data-ew-ask]')) return;
    const act = exprKeyAction(ev, {
      phase: it?.phase ?? (ev.key === 'Escape' ? 'write' : null), retry: it?.phase === 'graded' ? it.retry?.phase ?? null : null,
      canRetry: canRetry(it), askOpen: false,
    });
    if (!act || act === 'closeAsk') return;
    ev.preventDefault(); ev.stopPropagation();
    if (act === 'hold') return; // Esc held down: swallowed
    if (act === 'quit') onClose();
    else if (act === 'next') w.next();
    else if (act === 'submit') w.submit();
    else if (act === 'submitRetry') w.submitRetry();
    else if (act === 'retry') w.startRetry();
    else if (act === 'leaveRetry') w.leaveRetry();
  };
  const keyRef = useRef(onKey);
  keyRef.current = onKey;
  useEffect(() => {
    const f = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener('keydown', f, true);
    return () => window.removeEventListener('keydown', f, true);
  }, []);

  let body: React.ReactNode;
  if (unreadable) body = <p className="text-sm text-mute">{t('ew.unreadable')}</p>;
  else if (st.status !== 'ok') body = <p className="text-sm text-mute flex items-center gap-2"><Loader2 size={15} className="animate-spin" /> {t('ew.loading')}</p>;
  else if (!started) {
    const active = all.some(x => !x.out);
    body = active ? (
      <div className="flex flex-col items-start gap-3">
        <p className="text-sm text-mute">{t('ew.noneDue')}</p>
        <Btn tone="accent" onClick={() => setAnyway(true)}>{t('ew.practiseAll')}</Btn>
      </div>
    ) : <p className="text-sm text-mute leading-relaxed">{t('ew.empty')}</p>;
  } else if (finished) {
    body = (
      <div className="flex flex-col items-start gap-3">
        {w.undo && <ExprStepUndoBar undo={w.undo} onUndo={w.undoStep} />}
        <p className="text-sm text-ink">{t('ew.finished', { n: w.wrote })}</p>
        <Btn tone="accent" autoFocus onClick={onClose}>{t('ew.done')}</Btn>
      </div>
    );
  } else if (e && it) {
    body = (
      <div className="flex flex-col gap-3">
        {w.undo && <ExprStepUndoBar undo={w.undo} onUndo={w.undoStep} />}
        <ExprWriteBody it={it} cue={cue} onAnswer={w.setAnswer} onHint={w.showHint} onFlip={w.flip} onRetry={w.startRetry} onRetryAnswer={w.setRetryAnswer} />
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-[60] bg-black/45 flex items-center justify-center p-4 fade-in" onClick={onClose}>
      <Card className="w-full max-w-xl max-h-[86vh] flex flex-col shadow-lift" role="dialog" aria-modal="true" aria-label={t('ew.title')}
        onClick={ev => ev.stopPropagation()}>
        <div className="shrink-0 flex items-center gap-2 px-4 pt-3.5 pb-2">
          <Sparkles size={15} className="text-accent" />
          <h3 className="text-base font-semibold">{t('ew.title')}</h3>
          {started && !finished && <span className="text-xs text-mute tabular-nums">{t('ew.progress', { i: w.i + 1, n: w.queue!.length })}</span>}
          <Btn square size="sm" flat onClick={onClose} title={t('common.close')} className="ml-auto"><X size={15} /></Btn>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-3">{body}</div>
        {e && it && !finished && (
          <div className="shrink-0 border-t border-line px-4 py-2.5">
            <ExprWriteFooter
              it={it}
              onText={s => w.setAnswer(it.answer.trim() ? `${it.answer.trim()} ${s}` : s)}
              onSkip={w.skip} onSubmit={w.submit} onNext={w.next} onToggleLevel={w.toggleLevel}
              onRetry={w.startRetry} onLeaveRetry={w.leaveRetry} onSubmitRetry={w.submitRetry}
              onRetryText={s => w.setRetryAnswer(it.retry?.answer.trim() ? `${it.retry.answer.trim()} ${s}` : s)}
            />
          </div>
        )}
      </Card>
      {toast.view}
    </div>
  );
};

export default ExprWriteSession;
