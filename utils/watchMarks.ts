// 看剧标记唯一的存储口（docs/relisten.md「数据」）：linguaclip_review.meta 每视频一行 watch_marks:<videoId>，单事务读改写并守恢复锁。
import { withSharedRestoreLock } from './picture/localLocks';
import { parseSRT } from './srtParser';
import { srtHash } from './syncClock';
import {
  MARK_DATA_V, MARK_PREFIX, applyAddMark, applyPatchStatus, applyRemoveMark, applyReplaceMark, applyShiftMark, applyToggleMark,
  applyUndoMark, countUnvisited, isValidMark, markRowId, markRowProblem, validMarksOf, videoIdFromMarkRowId,
  type MarkLine, type MarkRemapPair, type MarkStatusPatch, type MarkUndo, type WatchMark, type WatchMarkRow,
} from './watchMarksPure';
import { markAllLost, mergeMarkItems, relocateMarks } from './watchMarksRelocate';
import { localVerTouch } from './keepSyncMerge';

export * from './watchMarksPure';
export * from './watchMarksRelocate';

const DB_NAME = 'linguaclip_review';
const META = 'meta';

export class WatchMarksError extends Error {
  constructor(readonly code: 'bad' | 'newer' | 'restore' | 'cap' | 'idb', why: string) {
    super(why);
  }
}

let dbp: Promise<IDBDatabase> | null = null;
const openDb = () => dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => {
    for (const name of ['cards', META]) {
      if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: 'id' });
    }
  };
  req.onsuccess = () => {
    const db = req.result;
    db.onversionchange = () => { db.close(); dbp = null; };
    resolve(db);
  };
  req.onerror = () => { dbp = null; reject(req.error ?? new Error('Failed to open review database')); };
});

const done = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('aborted'));
});

const listeners = new Set<(videoId?: string) => void>();
export const subscribeWatchMarks = (fn: (videoId?: string) => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
const notify = (videoId?: string) => {
  listeners.forEach(fn => { try { fn(videoId); } catch { /* isolate */ } });
};

const toMarkLines = (subtitleText: string): MarkLine[] =>
  parseSRT(subtitleText).map(l => ({ start: l.startTime, end: l.endTime, text: l.text }));

export interface LoadedWatchMarks {
  status: 'ok' | 'bad' | 'newer' | 'error';
  marks: WatchMark[];
  srt: string;
}

export async function loadWatchMarks(videoId: string): Promise<LoadedWatchMarks> {
  if (!videoId) return { status: 'ok', marks: [], srt: '' };
  try {
    const db = await openDb();
    const tx = db.transaction(META, 'readonly');
    const req = tx.objectStore(META).get(markRowId(videoId));
    await done(tx);
    const raw = req.result;
    if (raw === undefined || raw === null) return { status: 'ok', marks: [], srt: '' };
    const prob = markRowProblem(raw, markRowId(videoId));
    if (prob === 'newer') return { status: 'newer', marks: [], srt: '' };
    if (prob) return { status: 'bad', marks: [], srt: '' };
    const row = raw as WatchMarkRow;
    return { status: 'ok', marks: validMarksOf(row.items), srt: typeof row.srt === 'string' ? row.srt : '' };
  } catch (e) {
    console.error('[watchMarks] load failed:', e);
    return { status: 'error', marks: [], srt: '' };
  }
}

// 一次按前缀读所有视频的未回听数（坏行 / 新版本行跳过，不影响其他视频）。
export const readAllUnvisitedMarkCounts = () => readAllMarkCounts(countUnvisited);
// 每个视频的标记总数（学习页「回听全部 N 句」「我的标记」，听过的也算）。
export const readAllMarkTotals = () => readAllMarkCounts(items => Object.values(items).filter(isValidMark).length);

async function readAllMarkCounts(count: (items: WatchMarkRow['items']) => number): Promise<Record<string, number>> {
  const db = await openDb();
  const tx = db.transaction(META, 'readonly');
  const st = tx.objectStore(META);
  const range = typeof IDBKeyRange !== 'undefined'
    ? IDBKeyRange.bound(MARK_PREFIX, 'watch_marks;', false, true)
    : undefined;
  const req = range ? st.getAll(range) : st.getAll();
  await done(tx);
  const rows = (req.result as unknown[]) ?? [];
  const out: Record<string, number> = {};
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = (raw as { id?: unknown }).id;
    if (typeof id !== 'string' || !id.startsWith(MARK_PREFIX)) continue;
    if (markRowProblem(raw, id)) continue;
    const vid = videoIdFromMarkRowId(id);
    if (!vid) continue;
    const n = count((raw as WatchMarkRow).items);
    if (n > 0) out[vid] = n;
  }
  return out;
}

type RowCtx = { srt?: string; lines?: readonly MarkLine[] };

// 单视频单事务读改写：若传入 srt + lines 且旧行 srt 不一致，先整行重定位再改；空则删行。
// 这集有协议版本表（keep_ver，手机回传过）时，同一事务里按本机新建 / 删除调整它（localVerTouch）；版本表坏 = 不碰它，标记照写。
function mutateRow<R>(
  videoId: string,
  ctx: RowCtx,
  now: number,
  edit: (items: Record<string, unknown>, srt: string) => { items: Record<string, unknown>; result: R; write?: boolean } | null,
): Promise<R | null> {
  const rowId = markRowId(videoId);
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new WatchMarksError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    let out: { items: Record<string, unknown>; result: R; write?: boolean } | null = null;
    let fail: WatchMarksError | null = null;
    let relocated = false;
    let touched: { before: Record<string, unknown>; after: Record<string, unknown> } | null = null;
    const req = st.get(rowId), vq = st.get(KEEP_VER_PREFIX + videoId);
    vq.onsuccess = () => {
      const vraw = vq.result;
      if (!touched || fail || vraw === undefined || !verRowOk(vraw)) return;
      const next = localVerTouch(touched.before, touched.after, vraw.marks as MarkVers, now);
      if (next) st.put({ id: KEEP_VER_PREFIX + videoId, v: 1, marks: next });
    };
    req.onsuccess = () => {
      try {
        const raw = req.result;
        const prob = markRowProblem(raw, rowId);
        if (prob) throw new WatchMarksError(prob === 'newer' ? 'newer' : 'bad', prob === 'newer' ? `${rowId} newer` : `${rowId}: ${prob}`);
        const row = raw as WatchMarkRow | undefined;
        let curItems: Record<string, unknown> = row ? { ...row.items } : {};
        let curSrt = row && typeof row.srt === 'string' ? row.srt : '';
        if (row && ctx.srt && ctx.lines && curSrt !== ctx.srt) {
          const rel = relocateMarks(curItems, ctx.lines, undefined, now);
          curItems = rel.items;
          curSrt = ctx.srt;
          relocated = true;
        }
        const nextSrt = ctx.srt || curSrt;
        const before = row ? { ...row.items } : {};
        out = edit(curItems, nextSrt);
        touched = { before, after: out ? out.items : curItems };
        if (!out) {
          if (relocated) {
            if (Object.keys(curItems).length) st.put({ id: rowId, v: MARK_DATA_V, srt: curSrt, items: curItems });
            else st.delete(rowId);
          }
          return;
        }
        if (out.write !== false || relocated) {
          if (Object.keys(out.items).length) st.put({ id: rowId, v: MARK_DATA_V, srt: nextSrt, items: out.items });
          else st.delete(rowId);
        }
      } catch (e) {
        fail = e instanceof WatchMarksError ? e : new WatchMarksError('idb', String(e));
        out = null;
        try { tx.abort(); } catch { /* already finishing */ }
      }
    };
    try { await done(tx); } catch (e) { throw fail ?? new WatchMarksError('idb', String(e)); }
    if (fail) throw fail;
    const res = out as { items: Record<string, unknown>; result: R; write?: boolean } | null;
    if (res || relocated) notify(videoId);
    return res ? res.result : null;
  }, () => { throw new WatchMarksError('restore', 'restore pending'); });
}

export async function toggleWatchMark(
  videoId: string,
  args: { line: MarkLine; session: number; srt: string; lines: readonly MarkLine[]; now?: number },
): Promise<{ action: 'added' | 'removed' | 'requeued'; mark: WatchMark; undo: MarkUndo; marks: WatchMark[] }> {
  const now = args.now ?? Date.now();
  const res = await mutateRow(videoId, { srt: args.srt, lines: args.lines }, now, items => {
    const r = applyToggleMark(items, { line: args.line, session: args.session, now });
    if ('error' in r) throw new WatchMarksError('cap', 'max marks reached');
    return { items: r.items, result: { action: r.action, mark: r.mark, undo: r.undo, marks: validMarksOf(r.items) } };
  });
  return res!;
}

export async function addWatchMark(
  videoId: string,
  args: { line: MarkLine; session: number; srt: string; lines: readonly MarkLine[]; now?: number },
): Promise<{ action: 'added' | 'requeued' | 'already'; mark: WatchMark; undo: MarkUndo | null; marks: WatchMark[] }> {
  const now = args.now ?? Date.now();
  const res = await mutateRow(videoId, { srt: args.srt, lines: args.lines }, now, items => {
    const r = applyAddMark(items, { line: args.line, session: args.session, now });
    if ('error' in r) throw new WatchMarksError('cap', 'max marks reached');
    return {
      items: r.items,
      write: r.action !== 'already',
      result: { action: r.action, mark: r.mark, undo: r.undo, marks: validMarksOf(r.items) },
    };
  });
  return res!;
}

export async function shiftWatchMark(
  videoId: string,
  args: { fromUndo: MarkUndo; toLine: MarkLine; session: number; srt: string; lines: readonly MarkLine[]; now?: number },
): Promise<{ action: 'shifted' | 'already'; mark: WatchMark; undo: MarkUndo | null; marks: WatchMark[] }> {
  const now = args.now ?? Date.now();
  const res = await mutateRow(videoId, { srt: args.srt, lines: args.lines }, now, items => {
    const r = applyShiftMark(items, { fromUndo: args.fromUndo, toLine: args.toLine, session: args.session, now });
    if ('error' in r) throw new WatchMarksError('cap', 'max marks reached');
    return { items: r.items, result: { action: r.action, mark: r.mark, undo: r.undo, marks: validMarksOf(r.items) } };
  });
  return res!;
}

export async function removeWatchMark(
  videoId: string,
  markId: string,
  ctx: RowCtx & { now?: number } = {},
): Promise<{ removed: WatchMark; undo: MarkUndo; marks: WatchMark[] } | null> {
  const now = ctx.now ?? Date.now();
  return mutateRow(videoId, ctx, now, items => {
    const r = applyRemoveMark(items, markId);
    return r ? { items: r.items, result: { removed: r.removed, undo: r.undo, marks: validMarksOf(r.items) } } : null;
  });
}

export async function undoWatchMark(
  videoId: string,
  undo: MarkUndo,
  ctx: RowCtx & { now?: number } = {},
): Promise<{ applied: boolean; marks: WatchMark[] }> {
  const now = ctx.now ?? Date.now();
  const res = await mutateRow(videoId, ctx, now, items => {
    const r = applyUndoMark(items, undo, now);
    return r ? { items: r.items, result: { applied: true, marks: validMarksOf(r.items) } } : null;
  });
  if (res) return res;
  const loaded = await loadWatchMarks(videoId);
  return { applied: false, marks: loaded.marks };
}

export async function updateWatchMarkStatus(
  videoId: string,
  markId: string,
  patch: MarkStatusPatch,
  now = Date.now(),
): Promise<WatchMark | null> {
  return mutateRow(videoId, {}, now, items => {
    const r = applyPatchStatus(items, markId, patch, now);
    return r ? { items: r.items, result: r.mark } : null;
  });
}

// 回听里「标记改成这句」：把旧标记挪到邻句；旧标记已被删则返回 null，目标句已标过则不覆写。
export async function replaceWatchMark(
  videoId: string,
  args: { fromId: string; toLine: MarkLine; srt: string; lines: readonly MarkLine[]; now?: number },
): Promise<{ action: 'replaced' | 'already'; mark: WatchMark; marks: WatchMark[] } | null> {
  const now = args.now ?? Date.now();
  return mutateRow(videoId, { srt: args.srt, lines: args.lines }, now, items => {
    const r = applyReplaceMark(items, { fromId: args.fromId, toLine: args.toLine, now });
    if (!r) return null;
    return {
      items: r.items,
      write: r.action === 'replaced',
      result: { action: r.action, mark: r.mark, marks: validMarksOf(r.items) },
    };
  });
}

// 手机回传的标记操作（utils/keepSyncDesktop.ts）：单事务读改写一集的标记表；edit 返回 null = 不写。不重定位。
export async function editWatchMarks(videoId: string, edit: (items: Record<string, unknown>) => Record<string, unknown> | null, now = Date.now()): Promise<void> {
  await mutateRow(videoId, {}, now, items => { const next = edit(items); return next ? { items: next, result: true } : null; });
}

// 手机回传的标记操作（docs/keep-audio.md §8）：同一事务里读改写 watch_marks:<id> 与它的协议版本表 keep_ver:<id>
// （{ id, v: 1, marks: { [markId]: { at, dev, u?, del? } } }，同库 meta，随备份走、不在电脑之间同步）。任一行坏 / 新版本 = 抛错不写。
export const KEEP_VER_PREFIX = 'keep_ver:';
export type MarkVers = Record<string, { at: number; dev: string; u?: number; del?: true }>;
const finite = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
/** 版本表逐条严格校验：at 有限数、dev 字符串、u 可缺或有限数、del 可缺或 true；任一条不对 = 整张表坏（整集不应用）。 */
const verEntryOk = (e: unknown) => {
  if (typeof e !== 'object' || e === null || Array.isArray(e)) return false;
  const r = e as Record<string, unknown>;
  return finite(r.at) && typeof r.dev === 'string' && (r.u === undefined || finite(r.u)) && (r.del === undefined || r.del === true);
};
function verRowOk(vraw: unknown): vraw is { v: 1; marks: MarkVers } {
  const r = vraw as { v?: unknown; marks?: unknown } | null;
  return typeof r === 'object' && r !== null && r.v === 1 && typeof r.marks === 'object' && r.marks !== null && !Array.isArray(r.marks) && Object.values(r.marks).every(verEntryOk);
}
export function editWatchMarksVersioned(
  videoId: string,
  edit: (items: Record<string, unknown>, vers: MarkVers, rowSrt: string) => { items: Record<string, unknown>; vers: MarkVers } | null,
): Promise<void> {
  const rowId = markRowId(videoId), verId = KEEP_VER_PREFIX + videoId;
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new WatchMarksError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    let fail: WatchMarksError | null = null, wrote = false;
    const rq = st.get(rowId), vq = st.get(verId);
    vq.onsuccess = () => {
      try {
        const raw = rq.result, vraw = vq.result as { v?: unknown; marks?: unknown } | undefined;
        const prob = markRowProblem(raw, rowId);
        if (prob) throw new WatchMarksError(prob === 'newer' ? 'newer' : 'bad', `${rowId}: ${prob}`);
        if (vraw !== undefined && !verRowOk(vraw)) {
          throw new WatchMarksError(vraw && typeof vraw === 'object' && typeof vraw.v === 'number' && vraw.v > 1 ? 'newer' : 'bad', `${verId} unreadable`);
        }
        const row = raw as WatchMarkRow | undefined;
        const srt = row && typeof row.srt === 'string' ? row.srt : '';
        const out = edit(row ? { ...row.items } : {}, { ...((vraw?.marks ?? {}) as MarkVers) }, srt);
        if (!out) return;
        if (Object.keys(out.items).length) st.put({ id: rowId, v: MARK_DATA_V, srt, items: out.items }); else if (row) st.delete(rowId);
        st.put({ id: verId, v: 1, marks: out.vers });
        wrote = true;
      } catch (e) {
        fail = e instanceof WatchMarksError ? e : new WatchMarksError('idb', String(e));
        try { tx.abort(); } catch { /* already finishing */ }
      }
    };
    try { await done(tx); } catch (e) { throw fail ?? new WatchMarksError('idb', String(e)); }
    if (fail) throw fail;
    if (wrote) notify(videoId);
  }, () => { throw new WatchMarksError('restore', 'restore pending'); });
}

// 删视频直接删行（坏行 / 新版本行一并删，不查骨架）。
export function purgeWatchMarks(ids: readonly string[]): Promise<boolean> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return Promise.resolve(false);
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new WatchMarksError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    for (const id of uniq) st.delete(markRowId(id));
    try { await done(tx); } catch (e) { throw new WatchMarksError('idb', String(e)); }
    uniq.forEach(id => notify(id));
    return true;
  }, () => { throw new WatchMarksError('restore', 'restore pending'); });
}

// 同步换 id：目标已有行则合并；same=false 按新字幕重定位（无新字幕则全标 lost）；任一行坏 / 新版本则不动。
export function moveWatchMarks(
  fromId: string,
  toId: string,
  same: boolean,
  newSubtitleText?: string,
  now = Date.now(),
): Promise<boolean> {
  if (!fromId || !toId || fromId === toId) return Promise.resolve(false);
  const fromRowId = markRowId(fromId);
  const toRowId = markRowId(toId);
  const newLines = newSubtitleText ? toMarkLines(newSubtitleText) : null;
  const newSrt = newSubtitleText ? srtHash(newSubtitleText) : '';
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new WatchMarksError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    let moved = false;
    let fail: WatchMarksError | null = null;
    let fromRaw: unknown, toRaw: unknown;
    let left = 2;
    const onBoth = () => {
      try {
        if (fromRaw === undefined || fromRaw === null) return;
        const fp = markRowProblem(fromRaw, fromRowId);
        if (fp) throw new WatchMarksError(fp === 'newer' ? 'newer' : 'bad', fp);
        const tp = markRowProblem(toRaw, toRowId);
        if (tp) throw new WatchMarksError(tp === 'newer' ? 'newer' : 'bad', tp);
        const fRow = fromRaw as WatchMarkRow;
        const tRow = toRaw as WatchMarkRow | undefined;
        let fromItems: Record<string, unknown> = { ...fRow.items };
        let targetSrt = tRow && typeof tRow.srt === 'string' && tRow.srt ? tRow.srt : (typeof fRow.srt === 'string' ? fRow.srt : '');
        if (!same) {
          if (newLines && newSrt) {
            fromItems = relocateMarks(fromItems, newLines, undefined, now).items;
            targetSrt = newSrt;
          } else {
            fromItems = markAllLost(fromItems, now);
          }
        }
        let toItems: Record<string, unknown> = tRow ? { ...tRow.items } : {};
        if (tRow && newLines && newSrt && tRow.srt !== newSrt) {
          toItems = relocateMarks(toItems, newLines, undefined, now).items;
          targetSrt = newSrt;
        }
        const merged = mergeMarkItems(toItems, fromItems, now);
        st.delete(fromRowId);
        if (Object.keys(merged).length) st.put({ id: toRowId, v: MARK_DATA_V, srt: targetSrt, items: merged });
        else st.delete(toRowId);
        moved = true;
      } catch (e) {
        fail = e instanceof WatchMarksError ? e : new WatchMarksError('idb', String(e));
        try { tx.abort(); } catch { /* already finishing */ }
      }
    };
    const rFrom = st.get(fromRowId);
    const rTo = st.get(toRowId);
    rFrom.onsuccess = () => { fromRaw = rFrom.result; if (--left === 0) onBoth(); };
    rTo.onsuccess = () => { toRaw = rTo.result; if (--left === 0) onBoth(); };
    try { await done(tx); } catch (e) { throw fail ?? new WatchMarksError('idb', String(e)); }
    if (fail) throw fail;
    if (moved) { notify(fromId); notify(toId); }
    return moved;
  }, () => { throw new WatchMarksError('restore', 'restore pending'); });
}

// 改字幕 / 重转录重定位：仅当行存在且 srt 不一致时重定位；行坏 / 新版本绝不覆写。
export function reviseWatchMarks(
  videoId: string,
  subtitleText: string,
  pairs?: readonly MarkRemapPair[],
  now = Date.now(),
): Promise<boolean> {
  if (!videoId || !subtitleText) return Promise.resolve(false);
  const rowId = markRowId(videoId);
  const newSrt = srtHash(subtitleText);
  const newLines = toMarkLines(subtitleText);
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new WatchMarksError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    let updated = false;
    let fail: WatchMarksError | null = null;
    const req = st.get(rowId);
    req.onsuccess = () => {
      try {
        const raw = req.result;
        if (raw === undefined || raw === null) return;
        const prob = markRowProblem(raw, rowId);
        if (prob) throw new WatchMarksError(prob === 'newer' ? 'newer' : 'bad', prob);
        const row = raw as WatchMarkRow;
        if (row.srt === newSrt) return;
        const { items } = relocateMarks(row.items, newLines, pairs, now);
        if (Object.keys(items).length) st.put({ id: rowId, v: MARK_DATA_V, srt: newSrt, items });
        else st.delete(rowId);
        updated = true;
      } catch (e) {
        fail = e instanceof WatchMarksError ? e : new WatchMarksError('idb', String(e));
        try { tx.abort(); } catch { /* already finishing */ }
      }
    };
    try { await done(tx); } catch (e) { throw fail ?? new WatchMarksError('idb', String(e)); }
    if (fail) throw fail;
    if (updated) notify(videoId);
    return updated;
  }, () => { throw new WatchMarksError('restore', 'restore pending'); });
}

// 同步落地后的一次串行收口：先删 gone，再按顺序搬 moved，最后重定位 revised，避免乱序。
export async function syncWatchMarksBatch(ops: {
  gone: readonly string[];
  moved: readonly { from: string; to: string; same: boolean; subtitleText?: string }[];
  revised: readonly { id: string; text: string }[];
}): Promise<void> {
  if (ops.gone.length) await purgeWatchMarks(ops.gone);
  for (const m of ops.moved) {
    await moveWatchMarks(m.from, m.to, m.same, m.subtitleText).catch(e => console.error('[watchMarks] move failed:', e));
  }
  for (const r of ops.revised) {
    await reviseWatchMarks(r.id, r.text).catch(e => console.error('[watchMarks] revise failed:', e));
  }
}

export function resetWatchMarksForTest(): void {
  dbp = null;
  listeners.clear();
}
