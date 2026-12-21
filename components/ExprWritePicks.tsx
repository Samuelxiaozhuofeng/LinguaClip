// 批改后的点词与拖选共用一张浮卡（短义 + 加入表达 / 词卡 + 问 AI）。选词、短义及撤销凭据只在这次作答内共享。
// 选区落在要改的片段（× / 偏题批注）里只给「问 AI」，不收藏错误示范；落在批注里时把那条的原因 / 改法一起带给「问 AI」（话题仍是用户选的那段）。
import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Loader2, MessageCircle, Plus, X } from 'lucide-react';
import { usePhraseDrag } from '../hooks/usePhraseDrag';
import { useLang, useT } from '../utils/i18n';
import { tokenizeText, TokenType } from '../utils/textTokenizer';
import { normBase } from '../utils/speakDrill/exprModel';
import { lookupPick, type PickItem } from '../utils/exprWrite/mining';
import { hasPick, keepPick, releasePick } from '../utils/exprWrite/keep';
import { Btn, Card } from './ui';
import { useAsk } from './ExprAsk';

type Kind = 'expr' | 'word';
type Saved = { busy?: boolean; done?: boolean; failed?: boolean; undo?: () => Promise<void> };
// note: the teacher's why / fix of the note the selection falls in — it goes with 问 AI (the selection itself stays the topic).
type Choice = { text: string; context: string; anchor: HTMLElement; item?: PickItem; askOnly?: boolean; note?: { why?: string; fix?: string } };
// A span marked on a line: its look, whether picks inside it are ask-only (a piece that must change), and its note's why / fix.
export type TextMark = { at: number; len: number; cls: string; askOnly?: boolean; kind?: string; why?: string; fix?: string };
type Picks = {
  open: (choice: Choice) => void;
  save: (kind: Kind, item: PickItem) => void;
  status: (kind: Kind, item: PickItem) => Saved | undefined;
  suggestions: PickItem[];
};
const PicksContext = createContext<Picks | null>(null);
const keyOf = (kind: Kind, item: PickItem) => JSON.stringify([kind, normBase(item.base), item.meaning]);

export function PickScope({ lang, answer, fixed, picks, children }: {
  lang: string; answer: string; fixed: string; picks?: PickItem[]; children: React.ReactNode;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [suggestions, setSuggestions] = useState<PickItem[]>([]);
  const [saved, setSaved] = useState<Record<string, Saved>>({});
  const cache = useRef(new Map<string, PickItem>());
  const holds = useRef(new Set<() => Promise<void>>());
  const live = useRef(true);
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const releaseAll = () => {
    const fns = [...holds.current];
    holds.current.clear();
    fns.forEach(fn => { void releasePick(fn).catch(() => {}); });
  };
  useEffect(() => {
    live.current = true;
    if (releaseTimer.current) { clearTimeout(releaseTimer.current); releaseTimer.current = null; }
    window.addEventListener('pagehide', releaseAll);
    return () => {
      live.current = false;
      window.removeEventListener('pagehide', releaseAll);
      if (holds.current.size) {
        releaseTimer.current = setTimeout(() => {
          releaseTimer.current = null;
          if (!live.current) releaseAll();
        }, 0);
      }
    };
  }, []);
  useEffect(() => {
    if (!picks?.length) return;
    let live = true;
    Promise.all(picks.map(p => hasPick('expr', lang, p))).then(have => {
      if (live) setSuggestions(picks.filter((_, i) => !have[i]));
    }).catch(() => { /* extra recommendations are optional */ });
    return () => { live = false; };
  }, [picks, lang]);

  const status = (kind: Kind, item: PickItem) => saved[keyOf(kind, item)];
  function save(kind: Kind, item: PickItem) {
    const old = status(kind, item);
    if (old?.busy || (old?.done && !old.undo)) return;
    const update = (next: Saved) => setSaved(prev => ({ ...prev, [keyOf(kind, item)]: next }));
    update({ ...old, busy: true, failed: false });
    let operation: Promise<Saved>;
    if (old?.undo) {
      const undoFn = old.undo;
      holds.current.delete(undoFn);
      operation = undoFn().then(
        () => (kind === 'word' ? hasPick('word', lang, item).then(exists => (exists ? { done: true } : {})) : {}),
        err => {
          if (live.current && kind === 'word') holds.current.add(undoFn);
          throw err;
        },
      );
    } else {
      operation = keepPick(kind, lang, item).then(undo => {
        if (undo && kind === 'word') {
          if (live.current) holds.current.add(undo);
          else { void releasePick(undo).catch(() => {}); return { done: true }; }
        }
        return { done: true, undo };
      });
    }
    operation.then(update, () => update({ ...old, failed: true }));
  }

  function open(c: Choice) {
    const item = c.item ?? (c.context === fixed ? picks?.find(p => p.text === c.text) : undefined)
      ?? cache.current.get(JSON.stringify([c.context, c.text]));
    setChoice({ ...c, item });
  }
  return (
    <PicksContext.Provider value={{ open, status, save, suggestions }}>
      {children}
      {choice && <PickPopover choice={choice} lang={lang} full={[normBase(answer), normBase(fixed)]}
        close={() => setChoice(null)} onLookup={item => cache.current.set(JSON.stringify([choice.context, choice.text]), item)} />}
    </PicksContext.Provider>
  );
}

export function PickText({ text, context, mark, marks }: { text: string; context?: string; mark?: { at: number; len: number }; marks?: TextMark[] }) {
  const picks = useContext(PicksContext);
  const row = useRef<HTMLSpanElement>(null);
  const tokens = tokenizeText(text);
  const words = tokens.filter(t => t.type === TokenType.WORD);
  const [cursor, setCursor] = useState(0);
  const [start, setStart] = useState<number | null>(null);

  const button = (i: number) => row.current?.querySelector<HTMLButtonElement>(`[data-phrase-i="${i}"]`);
  const spans: TextMark[] = [...(marks ?? []), ...(mark && mark.at >= 0 && mark.len > 0 ? [{ ...mark, cls: 'bg-ok-soft text-ok rounded-sm' }] : [])];
  const offsets: number[] = [];
  tokens.reduce((o, tk) => { offsets.push(o); return o + tk.value.length; }, 0);
  const markAt = (from: number, to: number) => spans.find(m => from < m.at + m.len && to > m.at);
  function select(a: number, b: number) {
    const anchor = button(b);
    if (!anchor) return;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const run = tokens.slice(lo, hi + 1).map(x => x.value).join('');
    const from = offsets[lo] ?? 0, to = from + run.length;
    const hit = spans.filter(m => from < m.at + m.len && to > m.at);
    const askOnly = hit.some(m => m.askOnly);
    const n = hit.find(m => m.askOnly && (m.why || m.fix)) ?? hit.find(m => m.why || m.fix);
    const note = n ? { ...(n.why ? { why: n.why } : {}), ...(n.fix ? { fix: n.fix } : {}) } : undefined;
    picks?.open({ text: run, context: context || text, anchor, askOnly, ...(note ? { note } : {}) });
    setStart(null);
  }
  const { bind, inSel } = usePhraseDrag(select);
  if (!picks) return <>{text}</>;
  let offset = 0;
  const active = words[cursor]?.index ?? -1;
  return (
    <span ref={row} className="select-none" onBlur={ev => { if (!row.current?.contains(ev.relatedTarget as Node)) setStart(null); }}>
      {tokens.map(({ index, value, type }) => {
        const from = offset;
        offset += value.length;
        const hl = markAt(from, offset)?.cls ?? '';
        if (type !== TokenType.WORD) return <span key={index} className={hl}>{value}</span>;
        const i = words.findIndex(w => w.index === index);
        const selected = inSel(index) || (start !== null && index >= Math.min(active, start) && index <= Math.max(active, start));
        return <button key={index} type="button" {...bind(index)} tabIndex={i === cursor ? 0 : -1}
          className={`rounded-sm cursor-pointer hover:bg-accent-soft hover:text-accent-ink ${selected ? 'bg-accent-soft text-accent-ink' : hl}`}
          onFocus={() => setCursor(i)}
          onClick={ev => select(ev.detail === 0 ? start ?? index : index, index)}
          onKeyDown={ev => {
            if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
            ev.preventDefault();
            const next = words[i + (ev.key === 'ArrowLeft' ? -1 : 1)];
            if (!next) return;
            setStart(ev.shiftKey ? start ?? index : null);
            button(next.index)?.focus();
          }}>{value}</button>;
      })}
    </span>
  );
}

function SavePick({ item, kind, existing = false, compact = false }: {
  item: PickItem; kind: Kind; existing?: boolean; compact?: boolean;
}) {
  const t = useT();
  const picks = useContext(PicksContext)!;
  const mine = picks.status(kind, item);
  const kept = mine ? mine.done : existing;
  const add = t(kind === 'expr' ? 'ew.want' : 'ew.wordCard');
  if (kept) return <span role="status" className="inline-flex gap-1 items-center text-xs text-accent-ink">
    <Check size={13} /> {t(kind === 'expr' ? 'ew.kept' : 'ew.wordKept')}
    {mine?.undo && <button type="button" className="underline underline-offset-2 text-mute hover:text-ink"
      disabled={mine.busy} data-ew-undo={kind} onClick={() => picks.save(kind, item)}>
      {t(mine.failed ? 'ew.undoRetry' : 'review.undo')}
    </button>}
  </span>;
  return <Btn size="sm" flat={compact} square={compact && !mine?.failed} disabled={mine?.busy}
    title={add} aria-label={mine?.failed ? t('expr.saveFail') : add} data-ew-save={kind} onClick={() => picks.save(kind, item)}>
    {mine?.busy ? <Loader2 className="animate-spin" size={14} /> : <Plus size={14} />}
    {mine?.failed ? t('expr.saveFail') : !compact && add}
  </Btn>;
}

export function PickSuggestions() {
  const t = useT();
  const picks = useContext(PicksContext);
  if (!picks?.suggestions.length) return null;
  return <div className="mt-3 border-t border-line pt-2">
    <h5 className="text-xs text-mute mb-1">{t('ew.alsoLearn')}</h5>
    {picks.suggestions.map(item => (
      <div key={item.text} className="flex items-center gap-2 flex-wrap">
        <button type="button" data-ew-pick={item.text} className="flex-1 text-left hover:text-accent-ink leading-snug py-1"
          onClick={ev => picks.open({ text: item.text, context: item.text, item, anchor: ev.currentTarget })}>
          <span className="font-serif text-[15px]">{item.text}</span>
          <span className="text-xs text-mute ml-2">{item.meaning}</span>
        </button>
        <SavePick item={item} kind="expr" compact />
      </div>
    ))}
  </div>;
}

function PickPopover({ choice, lang, full, close, onLookup }: {
  choice: Choice; lang: string; full: string[]; close: () => void; onLookup: (item: PickItem) => void;
}) {
  const t = useT(), ui = useLang();
  const ref = useRef<HTMLDivElement>(null);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ choice: Choice; item?: PickItem; expr?: boolean; word?: boolean }>();
  const { anchor, text, context } = choice;
  const ask = useAsk();
  const askOnly = !!choice.askOnly;
  const note = choice.note;
  const blocked = !askOnly && (text.length > 80 || full.includes(normBase(text)));
  const ready = result?.choice === choice ? result : null;
  useEffect(() => {
    if (blocked || askOnly) return;
    const ac = new AbortController();
    const job = choice.item ? Promise.resolve(choice.item) : lookupPick(lang, text, context, ui, ac.signal);
    job.then(async item => {
      if (ac.signal.aborted) return;
      if (Object.values(item).some(value => full.includes(normBase(value)))) throw new Error('Full answer');
      onLookup(item);
      const [expr, word] = await Promise.all([hasPick('expr', lang, item), hasPick('word', lang, item)]);
      if (!ac.signal.aborted) setResult({ choice, item, expr, word });
    }).catch(() => { if (!ac.signal.aborted) setResult({ choice }); });
    return () => ac.abort();
  }, [choice, lang, retry, ui]);

  const closeAndRestore = () => {
    close();
    if (anchor.isConnected) anchor.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    const box = ref.current!;
    function position() {
      const a = anchor.getBoundingClientRect();
      const below = innerHeight - a.bottom - 16, above = a.top - 16;
      const up = box.scrollHeight > below && above > below;
      box.style.maxHeight = Math.max(0, up ? above : below) + 'px';
      box.style.left = Math.max(8, Math.min(a.left, innerWidth - box.offsetWidth - 8)) + 'px';
      box.style.top = (up ? a.top - box.offsetHeight - 8 : a.bottom + 8) + 'px';
    }
    position();
    box.focus({ preventScroll: true });
    const resize = new ResizeObserver(position);
    resize.observe(box);
    function outside(e: Event) { if (!box.contains(e.target as Node)) close(); }
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return; // an input method is composing
      e.preventDefault(); e.stopPropagation();
      if (e.repeat) return; // held down: one press closes only the card
      closeAndRestore();
    }
    document.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', position);
    return () => {
      resize.disconnect();
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', position);
    };
  }, [choice]);

  return (
    <div ref={ref} role="dialog" aria-label={text} tabIndex={-1} data-ew-popover
      className="fixed z-[80] w-80 max-w-[calc(100vw-16px)] overflow-auto rounded-2xl shadow-lift text-left focus:outline-none"
      onKeyDown={ev => ev.stopPropagation()}>
      <Card className="p-3">
        <div className="flex gap-2 items-start">
          <div className="flex-1 min-w-0 break-words font-serif text-[17px]">{text}
            {ready?.item && ready.item.base !== text && <span className="ml-2 text-sm text-mute">{ready.item.base}</span>}
          </div>
          <Btn square flat size="sm" aria-label={t('common.close')} onClick={closeAndRestore}><X size={14} /></Btn>
        </div>
        <div role="status" className="text-sm text-mute break-words">
          {askOnly ? t('ew.pickAskOnly') : blocked ? t('ew.pickShorter') : !ready ? t('ew.looking') : ready.item ? ready.item.meaning :
            <button type="button" className="underline underline-offset-2" onClick={() => { setResult(undefined); setRetry(v => v + 1); }}>{t('ew.lookupRetry')}</button>}
        </div>
        <div className="mt-3 flex gap-2 flex-wrap items-center">
          {!askOnly && ready?.item && <>
            <SavePick kind="expr" item={ready.item} existing={ready.expr} />
            <SavePick kind="word" item={ready.item} existing={ready.word} />
          </>}
          {ask && text.length <= 120 && <Btn size="sm" flat data-ew-ask-open onClick={() => { close(); ask.open({ text, ...note }); }}>
            <MessageCircle size={13} /> {t('ew.askAi')}
          </Btn>}
        </div>
      </Card>
    </div>
  );
}
