// 「我的表达」从开口练首屏开一轮（docs/sentence-mining.md「我的表达（C）」）：复用「轮到你说」的浮层与零件，
// 每题带自己的素材（字幕、媒体、曝光），一轮可跨多个素材；开题前先把还在内存里的曝光写下去，再按此刻的长期曝光出题。
// 每次作答写进该表达的经历与排期（同一轮以 roundId 为准，重录改评替换不叠加）；写不进去只提示一句，不挡练习。
import React, { lazy, Suspense, useCallback, useRef, useState } from 'react';
import { exprRoundItems, type CtxTurn } from '../utils/speakDrill/exprRound';
import { exprState, reportExprAttempt } from '../utils/speakDrill/exprStore';
import { aheadAt } from '../utils/speakDrill/exprSchedule';
import { flushSeen } from '../utils/speakDrill/exprSeenRec';
import { loadMaterials, seenNow } from '../utils/speakDrill/exprMaterials';
import type { Expr } from '../utils/speakDrill/exprModel';
import type { ReplyTurn } from '../utils/speakDrill/turnPlan';
import type { TurnAttempt } from '../utils/speakDrill/turnSession';

const TurnDrill = lazy(() => import('../components/TurnDrill'));
const NONE = () => [];

export function useExprRound(onReportFail: () => void) {
  const [round, setRound] = useState<{ items: CtxTurn[]; lang: string; id: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const ahead = useRef(new Map<string, boolean>()); // 提前练 per expression, judged when this round began (docs/expr-write.md「排期」)
  const failRef = useRef(onReportFail);
  failRef.current = onReportFail;

  // exprs in the order they should come (named first / the automatic pick); one learning language per round.
  const start = useCallback(async (exprs: Expr[]) => {
    if (!exprs.length || busy) return false;
    setBusy(true);
    try {
      await flushSeen();
      const lang = exprs[0].lang;
      const list = exprs.filter(e => e.lang === lang);
      const mats = await loadMaterials([...new Set(list.flatMap(e => e.sources.map(s => s.videoId)))], true);
      const logs = exprState().logs;
      const now = Date.now(); // a new round: its base is the stored schedule, and none of its lines exist yet
      ahead.current = new Map(list.map(e => [e.id, aheadAt(logs[e.id], '', e.sched.dueAt, now)]));
      setRound({ items: exprRoundItems(list, mats, seenNow, e => logs[e.id]?.entries.length ?? 0), lang, id: ++seq.current });
      return true;
    } catch (e) {
      console.error('[myExpr] round failed to start:', e);
      return false;
    } finally { setBusy(false); }
  }, [busy]);

  const onAttempt = useCallback((it: ReplyTurn, a: TurnAttempt) => {
    const c = it as CtxTurn;
    if (!c.exprId) return;
    const topic = c.question && c.ctx?.key ? { videoId: c.ctx.key, line: c.question[0] } : null;
    reportExprAttempt(c.exprId, { roundId: a.roundId, attempt: a, topic, ahead: ahead.current.get(c.exprId) }).catch(e => { console.error('[myExpr] report failed:', e); failRef.current(); });
  }, []);

  const view = round ? (
    <Suspense fallback={null}>
      <TurnDrill key={round.id} items={round.items} lines={[]} lang={round.lang} src={null} picture={false} exposure={NONE}
        backLabel="turn.backText" onClose={() => setRound(null)} onAttempt={onAttempt} />
    </Suspense>
  ) : null;
  return { start, busy, view, open: !!round };
}
