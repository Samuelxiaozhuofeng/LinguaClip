// 原声清单 keep_audio:<videoId> 的唯一读写口（docs/keep-audio.md §2.1）：linguaclip_review.meta 每集一行，单事务读改写并守恢复锁；读坏 / 新版本 = 「未知」。
import { withSharedRestoreLock } from './picture/localLocks';
import { KEEP_PREFIX, keepRowId, keepRowProblem, uniqueBytes, videoIdFromKeepRowId, type KeepAudioRow } from './keepAudioPure';
import { movedKeepRow } from './keepAudioRefs';

export * from './keepAudioPure';

const DB_NAME = 'linguaclip_review';
const META = 'meta';

export class KeepAudioError extends Error {
  constructor(readonly code: 'bad' | 'unknown' | 'restore' | 'idb' | 'stale', why: string) {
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

export const resetKeepAudioForTest = () => { dbp = null; };

const done = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('aborted'));
});

const listeners = new Set<(videoId: string) => void>();
export const subscribeKeepAudio = (fn: (videoId: string) => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
const notify = (videoId: string) => listeners.forEach(fn => { try { fn(videoId); } catch { /* isolate */ } });

// none = 这集没有清单；unknown = 读不出 / 新版本 / 结构坏 → 停一切与该集有关的清理与释放，不当成「没有」。
export type KeepLoad =
  | { status: 'none' }
  | { status: 'ok'; row: KeepAudioRow }
  | { status: 'unknown'; why: string };

export async function loadKeepAudio(videoId: string): Promise<KeepLoad> {
  if (!videoId) return { status: 'unknown', why: 'videoId' };
  try {
    const db = await openDb();
    const tx = db.transaction(META, 'readonly');
    const req = tx.objectStore(META).get(keepRowId(videoId));
    await done(tx);
    const raw = req.result;
    if (raw === undefined || raw === null) return { status: 'none' };
    const prob = keepRowProblem(raw, keepRowId(videoId));
    return prob ? { status: 'unknown', why: prob } : { status: 'ok', row: raw as KeepAudioRow };
  } catch (e) {
    console.error('[keepAudio] load failed:', e);
    return { status: 'unknown', why: `idb: ${String(e)}` };
  }
}

// 单集单事务读改写：edit 拿到现有好行（没有 = null），返回新行写入、返回 null 不写。
// 现有行坏 / 新版本 → 拒绝（不覆盖未知数据）；新行不过校验 → 拒绝。删行只有显式的 deleteKeepAudio。
export function mutateKeepAudio(
  videoId: string,
  edit: (cur: KeepAudioRow | null) => KeepAudioRow | null,
): Promise<KeepAudioRow | null> {
  const rowId = keepRowId(videoId);
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new KeepAudioError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    let out: KeepAudioRow | null = null;
    let fail: KeepAudioError | null = null;
    const req = st.get(rowId);
    req.onsuccess = () => {
      try {
        const raw = req.result;
        const has = raw !== undefined && raw !== null;
        const prob = has ? keepRowProblem(raw, rowId) : null;
        if (prob) throw new KeepAudioError('unknown', `${rowId}: ${prob}`);
        const next = edit(has ? (raw as KeepAudioRow) : null);
        if (!next) return;
        const bad = keepRowProblem(next, rowId);
        if (bad) throw new KeepAudioError('bad', `${rowId}: ${bad}`);
        st.put(next);
        out = next;
      } catch (e) {
        fail = e instanceof KeepAudioError ? e : new KeepAudioError('idb', String(e));
        out = null;
        try { tx.abort(); } catch { /* already finishing */ }
      }
    };
    try { await done(tx); } catch (e) { throw fail ?? new KeepAudioError('idb', String(e)); }
    if (fail) throw fail;
    if (out) notify(videoId);
    return out;
  }, () => { throw new KeepAudioError('restore', 'restore pending'); });
}

// 构建完成后一次写入整行。expectUpdatedAt：构建开始时读到的旧行 updatedAt（没有 = null），期间被别人改过就拒绝。
export function writeKeepAudio(row: KeepAudioRow, expectUpdatedAt: number | null): Promise<KeepAudioRow> {
  return mutateKeepAudio(row.videoId, cur => {
    if ((cur?.updatedAt ?? null) !== expectUpdatedAt) throw new KeepAudioError('stale', `${row.id} changed while building`);
    return { ...row, createdAt: cur?.createdAt ?? row.createdAt };
  }).then(r => r!);
}

export interface KeepSummary { lines: number; bytes: number; released: boolean; orphan: boolean }

// 首页 / 素材库用：一次按前缀读全部清单。坏行与新版本行进 unknown（这些集的清理 / 释放都要停）。读库失败直接抛。
export async function readAllKeepAudio(): Promise<{ summary: Record<string, KeepSummary>; unknown: string[]; files: Set<string>; rows: KeepAudioRow[] }> {
  const db = await openDb();
  const tx = db.transaction(META, 'readonly');
  const st = tx.objectStore(META);
  const range = typeof IDBKeyRange !== 'undefined' ? IDBKeyRange.bound(KEEP_PREFIX, 'keep_audio;', false, true) : undefined;
  const req = range ? st.getAll(range) : st.getAll();
  await done(tx);
  const summary: Record<string, KeepSummary> = {};
  const unknown: string[] = [];
  const files = new Set<string>();
  const rows: KeepAudioRow[] = [];
  for (const raw of (req.result as unknown[]) ?? []) {
    const id = raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined;
    if (typeof id !== 'string') continue;
    const vid = videoIdFromKeepRowId(id);
    if (!vid) continue;
    if (keepRowProblem(raw, id)) { unknown.push(vid); continue; }
    const row = raw as KeepAudioRow;
    rows.push(row);
    row.segs.forEach(s => files.add(s.file));
    summary[vid] = {
      lines: row.lines.filter(l => !l.lost).length,
      bytes: uniqueBytes(row.segs),
      released: !!row.released,
      orphan: !!row.orphan,
    };
  }
  return { summary, unknown: unknown.sort(), files, rows };
}

// 记录已删但保留了复习卡（或同步删了这条素材）：清单改 orphan 留给卡片，片段一个不动。没有清单 = 不写。
export const orphanKeepAudio = (videoId: string, now = Date.now()) =>
  mutateKeepAudio(videoId, cur => (cur && !cur.orphan ? { ...cur, orphan: true, updatedAt: Math.max(now, cur.updatedAt + 1) } : null));

// 显式删一集的清单行（设置「已保存原声」/ 删除素材不留卡）。expectUpdatedAt = 读到时的 updatedAt：
// 期间被改过 → stale；行坏 / 新版本 → unknown（不删看不懂的数据）；没有行 → false。片段文件由调用方按持有者另删。
export function deleteKeepAudio(videoId: string, expectUpdatedAt: number): Promise<boolean> {
  const rowId = keepRowId(videoId);
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new KeepAudioError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    let gone = false;
    let fail: KeepAudioError | null = null;
    const req = st.get(rowId);
    req.onsuccess = () => {
      try {
        const raw = req.result;
        if (raw === undefined || raw === null) return;
        const prob = keepRowProblem(raw, rowId);
        if (prob) throw new KeepAudioError('unknown', `${rowId}: ${prob}`);
        if ((raw as KeepAudioRow).updatedAt !== expectUpdatedAt) throw new KeepAudioError('stale', `${rowId} changed`);
        st.delete(rowId);
        gone = true;
      } catch (e) {
        fail = e instanceof KeepAudioError ? e : new KeepAudioError('idb', String(e));
        try { tx.abort(); } catch { /* already finishing */ }
      }
    };
    try { await done(tx); } catch (e) { throw fail ?? new KeepAudioError('idb', String(e)); }
    if (fail) throw fail;
    if (gone) notify(videoId);
    return gone;
  }, () => { throw new KeepAudioError('restore', 'restore pending'); });
}

// 同步换 id（docs/keep-audio.md §7）：目标没有清单 → 整行搬到新 id（字幕不同按起点 + 文本重新对齐，对不上标 lost）；
// 目标已有 → 原行不搬、改 orphan 留着（片段仍被引用）。任一行坏 / 新版本 → 不动。返回做了什么。
export function moveKeepAudio(
  fromId: string, toId: string, same: boolean,
  newLines: readonly { start: number; text: string }[] | null, newSrt: string | null, now = Date.now(),
): Promise<'moved' | 'orphaned' | 'none'> {
  if (!fromId || !toId || fromId === toId) return Promise.resolve('none');
  const fromRowId = keepRowId(fromId), toRowId = keepRowId(toId);
  return withSharedRestoreLock(async () => {
    const db = await openDb().catch(e => { throw new KeepAudioError('idb', String(e)); });
    const tx = db.transaction(META, 'readwrite');
    const st = tx.objectStore(META);
    let result: 'moved' | 'orphaned' | 'none' = 'none';
    let fail: KeepAudioError | null = null;
    let fromRaw: unknown, toRaw: unknown, left = 2;
    const onBoth = () => {
      try {
        if (fromRaw === undefined || fromRaw === null) return;
        const fp = keepRowProblem(fromRaw, fromRowId);
        if (fp) throw new KeepAudioError('unknown', `${fromRowId}: ${fp}`);
        const from = fromRaw as KeepAudioRow;
        if (toRaw !== undefined && toRaw !== null) {
          const tp = keepRowProblem(toRaw, toRowId);
          if (tp) throw new KeepAudioError('unknown', `${toRowId}: ${tp}`);
          if (!from.orphan) { st.put({ ...from, orphan: true, updatedAt: Math.max(now, from.updatedAt + 1) }); result = 'orphaned'; }
          return;
        }
        const next = movedKeepRow(from, toId, same, newLines, newSrt, now);
        const bad = keepRowProblem(next, toRowId);
        if (bad) throw new KeepAudioError('bad', `${toRowId}: ${bad}`);
        st.delete(fromRowId);
        st.put(next);
        result = 'moved';
      } catch (e) {
        fail = e instanceof KeepAudioError ? e : new KeepAudioError('idb', String(e));
        result = 'none';
        try { tx.abort(); } catch { /* already finishing */ }
      }
    };
    const rf = st.get(fromRowId), rt = st.get(toRowId);
    rf.onsuccess = () => { fromRaw = rf.result; if (--left === 0) onBoth(); };
    rt.onsuccess = () => { toRaw = rt.result; if (--left === 0) onBoth(); };
    try { await done(tx); } catch (e) { throw fail ?? new KeepAudioError('idb', String(e)); }
    if (fail) throw fail;
    if (result !== 'none') { notify(fromId); notify(toId); }
    return result;
  }, () => { throw new KeepAudioError('restore', 'restore pending'); });
}
