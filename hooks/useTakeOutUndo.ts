// 「移出复习」「恢复」「听懂了」与顶部 6 秒撤销（docs/relisten.md 第三期 3b、docs/review.md）：复习会话和卡片库共用。
// 移出复习 = takeOutOfReview：确定从没复习过的删掉（撤销 = restoreCard，提示条在时 holdClips 按住片段文件），其余停止（撤销 = undoStop）。
// 恢复（卡片库）= resumeFromLibrary：去掉停止与听懂了（撤销 = undoResume）。撤销都凭写入时的凭据核对是不是那张卡、状态没被别处改过。
// 不弹确认框；写入 fire-and-forget，失败只记日志。同一张卡上一次还没写完时再点忽略；没真写（gone / noop）的结果不顶掉已有的提示。
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { restoreCard, setMastered, type Removed } from '../utils/review';
import { resumeFromLibrary, takeOutOfReview, undoResume, undoStop, type StateTicket } from '../utils/reviewFocus';
import { fillClips, holdClips } from '../utils/clips';
import { createInFlight } from '../utils/listenFocusUi';

type Held = Removed & { release: () => void };
type Gone = { kind: 'removed'; held: Held } | { kind: 'stopped'; ticket: StateTicket } | { kind: 'resumed'; ticket: StateTicket };
export type UndoShown = 'mastered' | 'removed' | 'stopped' | 'resumed';
type Undo = { id: string; n: number; gone?: Gone; shown: UndoShown };

const UNDO_MS = 6000;

// writes: the caller's list of writes still landing (review waits on them before "one more round").
// afterUndo: an undo was pressed (review re-counts the round; `back` = the card is in review again).
export function useTakeOutUndo(writes: MutableRefObject<Promise<unknown>[]>, afterUndo?: (id: string, kind: UndoShown | undefined) => void) {
  const [undo, setUndo] = useState<Undo | null>(null);
  const undone = useRef(new Set<Gone>()); // offers taken: their own chain lets the files go
  const inFlight = useRef(createInFlight());
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const offer = (id: string, gone: Gone | undefined, shown: UndoShown) => setUndo(u => ({ id, n: (u?.n ?? 0) + 1, gone, shown }));
  // One write per card at a time; only a real write (a ticket / a removed card) becomes the undo offer.
  const once = (id: string, write: () => Promise<Gone | null>) => {
    if (!inFlight.current.begin(id)) return;
    const p = write().catch(e => { console.error(e); return null; }).finally(() => inFlight.current.end(id));
    writes.current.push(p);
    p.then(g => {
      if (!g) return;
      if (alive.current) offer(id, g, g.kind);
      else if (g.kind === 'removed') g.held.release();
    });
  };

  const master = (id: string) => { writes.current.push(setMastered(id, true).catch(console.error)); offer(id, undefined, 'mastered'); };
  // The card's clip files are held from the moment it is gone, so no sweep slips in between.
  const takeOut = (id: string) => once(id, () => takeOutOfReview(id).then((r): Gone | null => (
    r?.kind === 'removed' ? { kind: 'removed', held: { ...r.removed, release: holdClips(r.removed.card) } }
      : r?.kind === 'stopped' && r.ticket ? { kind: 'stopped', ticket: r.ticket } : null
  )));
  const resume = (id: string) => once(id, () => resumeFromLibrary(id).then((r): Gone | null => (r?.kind === 'resumed' ? { kind: 'resumed', ticket: r.ticket } : null)));

  const takeBack = () => {
    const u = undo;
    if (!u) return;
    const g = u.gone;
    if (g) {
      undone.current.add(g);
      const back: Promise<unknown> = g.kind === 'stopped' ? undoStop(g.ticket)
        : g.kind === 'resumed' ? undoResume(g.ticket)
          // Files held until the card is back and a whole sweep has seen it.
          : restoreCard(g.held).then(() => { fillClips().catch(console.error).finally(g.held.release); }, e => { g.held.release(); throw e; });
      writes.current.push(back.catch(console.error));
    } else writes.current.push(setMastered(u.id, false).catch(console.error));
    afterUndo?.(u.id, u.shown);
    setUndo(null);
  };

  // Keyed on the offer itself: an offer over (timed out or replaced) without undo lets a deleted card's files go.
  const gone = undo?.gone;
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), UNDO_MS);
    return () => { window.clearTimeout(timer); if (gone?.kind === 'removed' && !undone.current.has(gone)) gone.held.release(); };
  }, [undo?.n, gone]); // eslint-disable-line react-hooks/exhaustive-deps

  return { undo, master, takeOut, resume, takeBack };
}
