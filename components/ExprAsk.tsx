// 写一句批改后的「问 AI」追问（docs/expr-write.md「反馈」）：浮卡、批注、「为什么？」都打开同一个面板，带入本题上下文多轮问 AI 老师。
// 对话只在本题内存：AskScope 跟着题目挂载（换题 / 撤销回来都是新的），同一片段收起再开保留；迟到回复在收起 / 换片段后丢弃。
// Esc 由面板自己在 document 捕获阶段处理（浮卡开着时让给浮卡），输入法组字（含 keyCode 229）中不响应，按住连发只吞不关。
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Loader2, MessageCircle, Send, X } from 'lucide-react';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { ASK_MAX_Q, askKey, askTeacher, type AskContext, type AskTopic, type AskTurn } from '../utils/exprWrite/ask';

type Ask = { open: (t: AskTopic) => void; close: () => void; topic: AskTopic | null };
const AskCtx = createContext<Ask | null>(null);
export const useAsk = () => useContext(AskCtx);

type Thread = { turns: AskTurn[]; busy?: string; failed?: string };

export function AskScope({ ctx, children }: { ctx: AskContext; children: React.ReactNode }) {
  const [topic, setTopic] = useState<AskTopic | null>(null);
  const [threads, setThreads] = useState<Record<string, Thread>>({});
  const ac = useRef<AbortController | null>(null);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  useEffect(() => () => ac.current?.abort(), []);
  const close = useCallback(() => { ac.current?.abort(); ac.current = null; setTopic(null); setThreads(th => clearBusy(th)); }, []);
  const open = useCallback((t: AskTopic) => {
    ac.current?.abort(); ac.current = null;
    setThreads(th => clearBusy(th));
    setTopic(t);
  }, []);

  const send = useCallback((t: AskTopic, q: string) => {
    const k = askKey(t), question = q.trim().slice(0, ASK_MAX_Q);
    if (!question) return;
    ac.current?.abort();
    const mine = new AbortController();
    ac.current = mine;
    const history = threadsRef.current[k]?.turns ?? [];
    setThreads(th => ({ ...th, [k]: { turns: th[k]?.turns ?? [], busy: question } }));
    askTeacher(ctxRef.current, t, history, question, { signal: mine.signal }).then(a => {
      if (mine.signal.aborted) return; // closed / another piece / item gone: a late reply lands nowhere
      setThreads(th => ({ ...th, [k]: { turns: [...(th[k]?.turns ?? []), { q: question, a }] } }));
    }, () => {
      if (mine.signal.aborted) return;
      setThreads(th => ({ ...th, [k]: { turns: th[k]?.turns ?? [], failed: question } }));
    });
  }, []);

  return (
    <AskCtx.Provider value={{ open, close, topic }}>
      <AskSend.Provider value={{ send, threads }}>{children}</AskSend.Provider>
    </AskCtx.Provider>
  );
}
const clearBusy = (th: Record<string, Thread>) =>
  Object.fromEntries(Object.entries(th).map(([k, v]) => [k, { turns: v.turns }]));
const AskSend = createContext<{ send: (t: AskTopic, q: string) => void; threads: Record<string, Thread> } | null>(null);

// A small 「问 AI」 link for a note or the 「为什么？」 line.
export const AskLink: React.FC<{ topic: AskTopic; label?: string; className?: string }> = ({ topic, label, className = '' }) => {
  const t = useT();
  const ask = useAsk();
  if (!ask) return null;
  return (
    <button type="button" data-ew-ask-open onClick={() => ask.open(topic)}
      className={`inline-flex items-center gap-1 text-xs text-mute hover:text-accent-ink underline-offset-2 hover:underline ${className}`}>
      <MessageCircle size={12} /> {label ?? t('ew.askAi')}
    </button>
  );
};

export const AskPanel: React.FC = () => {
  const t = useT();
  const ask = useAsk();
  const io = useContext(AskSend);
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const topic = ask?.topic ?? null;
  const th = topic && io ? io.threads[askKey(topic)] : undefined;
  useEffect(() => { setQ(''); if (topic) box.current?.scrollIntoView?.({ block: 'nearest' }); }, [topic]);
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [th?.turns.length, th?.busy]);
  useEffect(() => {
    if (!topic) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      if (document.querySelector('[data-ew-popover]')) return; // the pick card goes first
      e.preventDefault(); e.stopPropagation();
      if (e.repeat) return; // held down (e.g. still pressed from closing the pick card): swallowed, never past this layer
      ask?.close();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [topic, ask]);
  if (!ask || !io || !topic) return null;
  const busy = !!th?.busy;
  const quick = [topic.why || topic.fix ? t('ew.askWhy') : null, t('ew.askExample'), t('ew.askOther')].filter((x): x is string => !!x);
  const go = (s: string) => { if (!busy && s.trim()) { io.send(topic, s); setQ(''); } };
  return (
    <div ref={box} data-ew-ask role="region" aria-label={t('ew.askTitle', { t: topic.text })}
      className="rounded-xl border border-line bg-page px-3.5 py-3 text-left fade-in">
      <div className="flex items-center gap-2">
        <MessageCircle size={14} className="text-accent shrink-0" />
        <b className="text-sm text-ink min-w-0 truncate">{t('ew.askTitle', { t: topic.text })}</b>
        <Btn size="sm" flat square className="ml-auto" title={t('ew.askClose')} aria-label={t('ew.askClose')} onClick={ask.close}><X size={14} /></Btn>
      </div>
      <p className="text-[11px] text-mute">{t('ew.askCtx')}</p>
      <div ref={log} className="mt-2 max-h-56 overflow-y-auto flex flex-col gap-1.5" aria-live="polite">
        {(th?.turns ?? []).map((x, i) => (
          <React.Fragment key={i}>
            <p className="self-end max-w-[90%] rounded-xl bg-accent-soft text-accent-ink px-2.5 py-1.5 text-[13px] whitespace-pre-wrap">{x.q}</p>
            <p className="self-start max-w-[95%] rounded-xl bg-shade px-2.5 py-1.5 text-[13px] text-ink whitespace-pre-wrap leading-relaxed" data-ew-ask-answer>{x.a}</p>
          </React.Fragment>
        ))}
        {busy && <>
          <p className="self-end max-w-[90%] rounded-xl bg-accent-soft text-accent-ink px-2.5 py-1.5 text-[13px] whitespace-pre-wrap">{th!.busy}</p>
          <p className="self-start text-xs text-mute flex items-center gap-1.5" role="status"><Loader2 size={13} className="animate-spin" /> {t('ew.askBusy')}</p>
        </>}
        {th?.failed && !busy && (
          <p className="self-start text-xs text-mute" role="status">
            {t('ew.askFail')} <button type="button" className="underline underline-offset-2 hover:text-ink" onClick={() => go(th.failed!)}>{t('ew.askRetry')}</button>
          </p>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {quick.map(s => (
          <button key={s} type="button" disabled={busy} onClick={() => go(s)}
            className="rounded-full border border-line px-2.5 py-1 text-xs text-accent-ink hover:bg-accent-soft disabled:opacity-50">{s}</button>
        ))}
      </div>
      <form className="mt-2 flex gap-2" onSubmit={e => { e.preventDefault(); go(q); }}>
        <input value={q} onChange={e => setQ(e.target.value)} maxLength={ASK_MAX_Q} aria-label={t('ew.askPlaceholder')}
          placeholder={t('ew.askPlaceholder')} className="flat flex-1 min-w-0 px-2.5 py-1.5 text-sm text-ink placeholder:text-mute focus:border-accent" />
        <Btn size="sm" tone="accent" type="submit" disabled={busy || !q.trim()} aria-label={t('ew.askSend')}><Send size={13} /></Btn>
      </form>
    </div>
  );
};
