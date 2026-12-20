// 「我的表达」唯一的存储口（docs/sentence-mining.md「C 的数据」）：linguaclip_review.meta 的三行 speaking_expr / _log / _seen。
// 每个变更 = 一个 readwrite('meta') 事务里读最新值再写（两个窗口并发不丢写）；外层拿恢复共享锁、恢复期间拒写；
// 行读坏 / 版本更新 = 不当空集合、绝不覆写；空集合删行；按 id 改、id 不在就什么都不做（迟到回调不复活已删的）。
// 内存缓存只给界面读；写入失败抛 ExprStoreError，界面 fire-and-forget + 可重试提示，不挡练习。不依赖 Tauri，手机端也能加载。
import { withSharedRestoreLock } from '../picture/localLocks';
import { parseSRT } from '../srtParser';
import { srtHash } from '../syncClock';
import { addExpr, deleteExpr, findExpr, moveVideo, purgeVideos, reviseVideo, setFlag, setLevel, undoAdd, type AddUndo, type ExprInput, type LevelGuard } from './exprEdit';
import { applyReport, type AttemptReport } from './exprSchedule';
import { addSeen, capMaterials, type SeenId } from './exprSeen';
import {
  EXPR_DATA_V, EXPR_LOG_ROW, EXPR_ROW, EXPR_ROWS, EXPR_SEEN_ROW, exprRowProblem, newUuid,
  type Expr, type ExprMap, type ExprRowId, type LogMap, type SeenKind, type SeenMap,
} from './exprModel';
import type { Span } from '../exposure';

const DB_NAME = 'linguaclip_review';
const META = 'meta';

export class ExprStoreError extends Error {
  constructor(readonly code: 'bad' | 'newer' | 'restore' | 'idb', why: string) { super(why); }
}

type Maps = { [EXPR_ROW]: ExprMap; [EXPR_LOG_ROW]: LogMap; [EXPR_SEEN_ROW]: SeenMap };
export type ExprState = {
  status: 'idle' | 'loading' | 'ok' | 'error'; // error: the store could not be read at all
  bad: ExprRowId[]; // rows that are broken / newer: shown as unreadable, never written
  exprs: ExprMap; logs: LogMap; seen: SeenMap;
};

let dbp: Promise<IDBDatabase> | null = null;
const openDb = () => dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => {
    for (const name of ['cards', META]) if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: 'id' });
  };
  req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); dbp = null; }; resolve(db); };
  req.onerror = () => { dbp = null; reject(req.error ?? new Error('Failed to open review database')); };
});

let state: ExprState = { status: 'idle', bad: [], exprs: {}, logs: {}, seen: {} };
const listeners = new Set<() => void>();
export const exprState = () => state;
export const subscribeExpr = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const set = (next: ExprState) => { state = next; listeners.forEach(fn => fn()); };
const KEY_OF: Record<ExprRowId, 'exprs' | 'logs' | 'seen'> = { [EXPR_ROW]: 'exprs', [EXPR_LOG_ROW]: 'logs', [EXPR_SEEN_ROW]: 'seen' };

// One read of all three rows. A broken / newer row stays out (listed in `bad`), never taken for empty.
let loading: Promise<ExprState> | null = null;
export function loadExpr(): Promise<ExprState> {
  return loading ??= (async () => {
    if (state.status === 'idle') set({ ...state, status: 'loading' });
    try {
      const db = await openDb();
      const tx = db.transaction(META, 'readonly');
      const st = tx.objectStore(META);
      const reqs = EXPR_ROWS.map(id => st.get(id));
      await done(tx);
      const next: ExprState = { status: 'ok', bad: [], exprs: {}, logs: {}, seen: {} };
      EXPR_ROWS.forEach((id, i) => {
        const row = reqs[i].result;
        if (exprRowProblem(row, id)) next.bad.push(id);
        else if (row) (next as unknown as Record<string, unknown>)[KEY_OF[id]] = { ...row.items };
      });
      set(next);
    } catch (e) {
      console.error('[myExpr] read failed:', e);
      set({ status: 'error', bad: [], exprs: {}, logs: {}, seen: {} });
    } finally { loading = null; }
    return state;
  })();
}

const done = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('aborted'));
});

// One change: one readwrite transaction that reads the rows it needs as they are NOW and writes them back.
// `edit` runs synchronously inside the transaction; returning null writes nothing.
type Edit<R> = (cur: Maps) => { next: Partial<Maps>; result: R } | null;
function mutate<R>(rows: ExprRowId[], edit: Edit<R>): Promise<R | null> {
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new ExprStoreError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    let out: { next: Partial<Maps>; result: R } | null = null;
    let fail: ExprStoreError | null = null;
    const got: Partial<Record<ExprRowId, unknown>> = {};
    let left = rows.length;
    rows.forEach(id => {
      const r = st.get(id);
      r.onsuccess = () => {
        got[id] = r.result;
        if (--left) return;
        try {
          for (const rid of rows) {
            const p = exprRowProblem(got[rid], rid);
            if (p) throw new ExprStoreError(p === 'newer' ? 'newer' : 'bad', p === 'newer' ? `${rid} newer` : p);
          }
          const cur = { [EXPR_ROW]: {}, [EXPR_LOG_ROW]: {}, [EXPR_SEEN_ROW]: {} } as Maps;
          for (const rid of rows) {
            const row = got[rid] as { items?: object } | undefined;
            (cur as Record<string, object>)[rid] = row?.items ? { ...row.items } : {};
          }
          out = edit(cur);
          if (!out) return;
          for (const [rid, items] of Object.entries(out.next) as [ExprRowId, object][]) {
            if (!rows.includes(rid)) throw new Error(`row ${rid} not read`);
            if (Object.keys(items).length) st.put({ id: rid, v: EXPR_DATA_V, items });
            else st.delete(rid); // an empty collection leaves no row
          }
        } catch (e) {
          fail = e instanceof ExprStoreError ? e : new ExprStoreError('idb', String(e));
          out = null;
          try { tx.abort(); } catch { /* already finishing */ }
        }
      };
    });
    try { await done(tx); } catch (e) { throw fail ?? new ExprStoreError('idb', String(e)); }
    if (fail) throw fail;
    const res = out as { next: Partial<Maps>; result: R } | null;
    if (!res) return null;
    if (state.status === 'ok') {
      const next = { ...state };
      for (const [rid, items] of Object.entries(res.next) as [ExprRowId, object][]) (next as unknown as Record<string, object>)[KEY_OF[rid]] = items;
      set(next);
    }
    return res.result;
  }, () => { throw new ExprStoreError('restore', 'restore pending'); });
}

// --- Changes (each one transaction) ---

// Adds (or adds a source to) an expression; with a report, the attempt just finished lands in the same transaction.
export function saveExpr(inp: ExprInput, report?: AttemptReport, now = Date.now()) {
  return mutate([EXPR_ROW, EXPR_LOG_ROW], cur => {
    const r = addExpr(cur[EXPR_ROW], inp, now, newUuid);
    let items = r.items, logs = cur[EXPR_LOG_ROW], undo = r.undo;
    if (report && items[r.id]) {
      const before = items[r.id], beforeLog = logs[r.id] ?? null;
      const a = applyReport(before, logs[r.id], report, now);
      if (a) {
        items = { ...items, [r.id]: a.expr }; logs = { ...logs, [r.id]: a.log };
        // undo takes this attempt away with it (one moved back in: schedule and history as they were)
        if (undo) undo = { ...undo, seeded: report.roundId, ...(undo.created ? {} : { prevSched: before.sched, prevLog: beforeLog }) };
      }
    }
    if (items === cur[EXPR_ROW] && logs === cur[EXPR_LOG_ROW]) return { next: {}, result: { id: r.id, undo: null as AddUndo | null } };
    return { next: { [EXPR_ROW]: items, [EXPR_LOG_ROW]: logs }, result: { id: r.id, undo } };
  });
}

export function undoSaveExpr(u: AddUndo) {
  return mutate([EXPR_ROW, EXPR_LOG_ROW], cur => {
    const r = undoAdd(cur[EXPR_ROW], cur[EXPR_LOG_ROW], u);
    return r ? { next: { [EXPR_ROW]: r.items, [EXPR_LOG_ROW]: r.logs }, result: true } : null;
  });
}

export function setExprFlag(id: string, flag: 'out' | 'mute', on: boolean, now = Date.now()) {
  return mutate([EXPR_ROW], cur => {
    const items = setFlag(cur[EXPR_ROW], id, flag, on, now);
    return items ? { next: { [EXPR_ROW]: items }, result: true } : null;
  });
}

// Absolute challenge step (0..3, idempotent, guarded against stale rounds); never touches schedule or history.
export function setExprLevel(id: string, level: number, guard?: LevelGuard) {
  return mutate([EXPR_ROW], cur => {
    const items = setLevel(cur[EXPR_ROW], id, level, guard);
    return items ? { next: { [EXPR_ROW]: items }, result: true } : null;
  });
}

export function deleteExprForGood(id: string) {
  return mutate([EXPR_ROW, EXPR_LOG_ROW], cur => {
    const r = deleteExpr(cur[EXPR_ROW], cur[EXPR_LOG_ROW], id);
    return r ? { next: { [EXPR_ROW]: r.items, [EXPR_LOG_ROW]: r.logs }, result: true } : null;
  });
}

// An attempt on an expression already in the list (id checked inside the transaction: a deleted one stays deleted).
export function reportExprAttempt(id: string, rep: AttemptReport, now = Date.now()) {
  return mutate([EXPR_ROW, EXPR_LOG_ROW], cur => {
    const e = cur[EXPR_ROW][id];
    const r = e ? applyReport(e, cur[EXPR_LOG_ROW][id], rep, now) : null;
    return r ? { next: { [EXPR_ROW]: { ...cur[EXPR_ROW], [id]: r.expr }, [EXPR_LOG_ROW]: { ...cur[EXPR_LOG_ROW], [id]: r.log } }, result: true } : null;
  });
}

// The same, found by what it is (language + base + meaning) in the rows as they are NOW, inside the transaction:
// added in another window a moment ago → recorded; not in the list / moved out → nothing written.
export function reportExprAttemptFor(which: Pick<Expr, 'lang' | 'base' | 'meaning'>, rep: AttemptReport, now = Date.now()) {
  return mutate([EXPR_ROW, EXPR_LOG_ROW], cur => {
    const e = findExpr(cur[EXPR_ROW], which);
    const r = e && !e.out ? applyReport(e, cur[EXPR_LOG_ROW][e.id], rep, now) : null;
    return r && e ? { next: { [EXPR_ROW]: { ...cur[EXPR_ROW], [e.id]: r.expr }, [EXPR_LOG_ROW]: { ...cur[EXPR_LOG_ROW], [e.id]: r.log } }, result: e.id } : null;
  });
}

const ALL: ExprRowId[] = [EXPR_ROW, EXPR_LOG_ROW, EXPR_SEEN_ROW];
const allOf = (cur: Maps) => ({ items: cur[EXPR_ROW], logs: cur[EXPR_LOG_ROW], seen: cur[EXPR_SEEN_ROW] });
const allNext = (r: { items: ExprMap; logs: LogMap; seen: SeenMap }): Partial<Maps> => ({ [EXPR_ROW]: r.items, [EXPR_LOG_ROW]: r.logs, [EXPR_SEEN_ROW]: r.seen });

// Materials deleted (this device's delete, or a sync tombstone).
export function purgeExprVideos(ids: readonly string[]) {
  if (!ids.length) return Promise.resolve(null);
  return mutate(ALL, cur => { const r = purgeVideos(allOf(cur), ids); return r.changed ? { next: allNext(r), result: true } : null; });
}

// A podcast id re-keyed by sync: `same` = the material and its subtitles are the same.
export function moveExprVideo(from: string, to: string, same: boolean) {
  return mutate(ALL, cur => { const r = moveVideo(allOf(cur), from, to, same); return r.changed ? { next: allNext(r), result: true } : null; });
}

// Subtitles revised / re-transcribed (after the change was really committed).
export function reviseExprVideo(videoId: string, subtitleText: string) {
  const lines = parseSRT(subtitleText).map(l => ({ text: l.text, start: l.startTime, end: l.endTime }));
  const cur = { srt: srtHash(subtitleText), lines };
  return mutate(ALL, m => { const r = reviseVideo(allOf(m), videoId, cur); return r.changed ? { next: allNext(r), result: true } : null; });
}

export type SeenAdd = { videoId: string; id: SeenId; kinds: SeenKind[]; span: Span };
// A batch of exposure (merged in memory first by the recorder): one transaction.
export function writeSeen(adds: readonly SeenAdd[], now = Date.now()) {
  if (!adds.length) return Promise.resolve(null);
  return mutate([EXPR_SEEN_ROW], cur => {
    const seen = { ...cur[EXPR_SEEN_ROW] };
    for (const a of adds) seen[a.videoId] = addSeen(seen[a.videoId], a.id, a.kinds, a.span, now);
    return { next: { [EXPR_SEEN_ROW]: capMaterials(seen) }, result: true };
  });
}

export function resetExprStoreForTest(): void {
  dbp = null;
  loading = null;
  state = { status: 'idle', bad: [], exprs: {}, logs: {}, seen: {} };
}
