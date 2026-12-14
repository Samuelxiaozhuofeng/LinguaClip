// 开口练首屏「我的表达」（docs/sentence-mining.md「我的表达（C）」）：独立组件，不接管原来的回车开练、不碰 SpeakDrill 状态机。
// 主动作「开始一轮」（自动推荐每轮最多 3，新加入的先、再到期的；没有就不欠账）；本地搜索原文 / 原形 / 语境义 / 意图；
// 点一行展开详情（回听、单练、不再推荐、移出、恢复、彻底删除）。读不出来时只说读不出来，不当成空、不写。
import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Play } from 'lucide-react';
import { Btn, Card, inputCls, useToast } from './ui';
import { MyExprDetail } from './MyExprDetail';
import { useExprRound } from '../hooks/useExprRound';
import { useT, type DictKey } from '../utils/i18n';
import { exprState, loadExpr, subscribeExpr } from '../utils/speakDrill/exprStore';
import { isFresh, pickAuto } from '../utils/speakDrill/exprSchedule';
import { DAY_MS } from '../utils/speakDrill/schedule';
import { EXPR_LOG_ROW, EXPR_ROW, type Expr, type ExprLog } from '../utils/speakDrill/exprModel';

const SHOW = 30;
const fold = (s: string) => s.normalize('NFC').toLocaleLowerCase();

export function statusOf(e: Expr, log: ExprLog | undefined, now: number): { key: DictKey; n?: number } {
  if (e.out) return { key: 'expr.out' };
  if (e.mute) return { key: 'expr.muted' };
  if (isFresh(log)) return { key: 'expr.fresh' };
  if (e.sched.dueAt <= now) return { key: 'expr.due' };
  return { key: 'expr.later', n: Math.max(1, Math.ceil((e.sched.dueAt - now) / DAY_MS)) };
}

const MyExprPanel: React.FC = () => {
  const t = useT();
  const st = useSyncExternalStore(subscribeExpr, exprState);
  const toast = useToast();
  const round = useExprRound(() => toast.say(t('expr.reportFail')));
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [showOut, setShowOut] = useState(false);
  useEffect(() => { void loadExpr(); }, []);
  useEffect(() => { if (!round.open) void loadExpr(); }, [round.open]); // another window may have written meanwhile

  const now = Date.now();
  const all = useMemo(() => Object.values(st.exprs).sort((a, b) => b.addedAt - a.addedAt), [st.exprs]);
  const auto = useMemo(() => {
    const first = pickAuto(all, st.logs, now, 1)[0];
    return first ? pickAuto(all.filter(e => e.lang === first.lang), st.logs, now) : []; // one learning language per round
  }, [all, st.logs]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = useMemo(() => {
    const k = fold(q.trim());
    const hit = (e: Expr) => !k || [e.text, e.base, e.meaning, e.note ?? '', e.intent ? t(`turn.short.${e.intent}` as DictKey) : '']
      .some(x => fold(x).includes(k));
    return all.filter(e => hit(e) && (!!k || showOut || !e.out));
  }, [all, q, showOut, t]);
  const outCount = all.filter(e => e.out).length;

  if (st.status === 'idle' || st.status === 'loading') return null; // a moment: no flicker of an empty block
  const unreadable = st.status === 'error' || st.bad.includes(EXPR_ROW) || st.bad.includes(EXPR_LOG_ROW);
  return (
    <Card className="relative mt-4 p-6 sm:p-7 flex flex-col gap-4" data-my-expr>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{t('expr.title')}{all.length > 0 && <span className="ml-2 text-sm font-normal text-mute tabular-nums">{t('expr.count', { n: all.length })}</span>}</h2>
        {!unreadable && auto.length > 0 && (
          <Btn disabled={round.busy} onClick={() => { void round.start(auto); }}><Play size={14} /> {t('expr.startN', { n: auto.length })}</Btn>
        )}
      </div>
      {unreadable ? <p className="text-sm text-mute">{t('expr.unreadable')}</p> : all.length === 0 ? (
        <p className="text-sm text-mute leading-relaxed">{t('expr.empty')}</p>
      ) : (
        <>
          {auto.length === 0 && <p className="text-xs text-mute">{t('expr.nothingDue')}</p>}
          <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder={t('expr.search')} className={inputCls} aria-label={t('expr.search')} />
          <div className="flex flex-col gap-1">
            {shown.slice(0, SHOW).map(e => {
              const s = statusOf(e, st.logs[e.id], now);
              return (
                <div key={e.id} className="rounded-xl border border-transparent hover:border-line">
                  <button type="button" aria-expanded={open === e.id} onClick={() => setOpen(open === e.id ? null : e.id)}
                    className="w-full text-left flex items-center gap-3 px-2.5 py-2 rounded-xl hover:bg-shade">
                    <span className="min-w-0 flex-1">
                      <span className="block font-serif text-[15px] font-semibold truncate">{e.base}</span>
                      <span className="block text-[11px] text-mute truncate">{e.meaning || e.text}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-mute">{t(s.key, { n: s.n ?? 0 })}{e.lost && ` · ${t('expr.lost')}`}</span>
                  </button>
                  {open === e.id && <MyExprDetail expr={e} log={st.logs[e.id]} busy={round.busy} onPractice={() => { void round.start([e]); }} onGone={() => setOpen(null)} />}
                </div>
              );
            })}
            {shown.length === 0 && <p className="text-xs text-mute px-2 py-2">{t('expr.searchEmpty')}</p>}
          </div>
          {outCount > 0 && !q.trim() && (
            <button type="button" onClick={() => setShowOut(v => !v)} className="self-start text-xs text-mute hover:text-ink underline underline-offset-2">
              {showOut ? t('expr.hideOut') : t('expr.showOut', { n: outCount })}
            </button>
          )}
        </>
      )}
      {round.view}
      {toast.view}
    </Card>
  );
};

export default MyExprPanel;
