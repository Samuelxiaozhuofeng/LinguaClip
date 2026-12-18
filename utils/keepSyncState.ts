// 电脑「把保留的原声发到手机」的本机状态（都是 LOCAL_ONLY：不进备份、不同步，docs/keep-audio.md §2.3）：
// - 发送名单 `linguaclip_keep_send_exclude`：不发的素材 videoId[]（用户的选择）。没有这个键时照认旧版放在进度里的 `exclude`。
//   读坏（含空串）= 未知 → 调用方停止上传 / 发布 / 远端删除并提示；用户重新选时先把读坏的原样另存到 `<键>.bad` 再写。
//   重置进度时迁不出旧名单 → 写暂停标记 `{"paused":"reset"}`（同样按未知处理），等用户明确重选，绝不隐含全选。
// - 收发进度 `linguaclip_keep_sync`：{ t: { [网盘目标]: KeepDesktopState } }（缓存，可重建）。读坏 = 未知：本轮什么都不做、
//   绝不覆盖；清理保护返回 null（一个文件都不删）；设置页「重置发送进度」把原样挪到 `<键>.bad` 后从空进度重来。
import { emptyDesktopState, type KeepDesktopState } from './keepSyncTypes';

export const KEEP_SYNC_KEY = 'linguaclip_keep_sync';
export const KEEP_EXCLUDE_KEY = 'linguaclip_keep_send_exclude';

interface Stored { exclude?: unknown; t?: Record<string, unknown> }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ls = () => (typeof localStorage !== 'undefined' ? localStorage : null);
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');

/** 读整份进度；没有 = 空；JSON / 外层结构坏 = 抛错（调用方按「未知」处理）。 */
function readStored(): Stored {
  const raw = ls()?.getItem(KEEP_SYNC_KEY) ?? null;
  if (raw === null) return {}; // 空串不是「初次使用」：JSON.parse 抛错 = 坏
  const v = JSON.parse(raw) as unknown;
  if (!isObj(v) || (v.t !== undefined && !isObj(v.t))) throw new Error('keep_sync:bad');
  return v as Stored;
}
function writeRaw(key: string, value: string): boolean {
  try { ls()?.setItem(key, value); return true; } catch (e) { console.warn('sync: keep state save failed', e); return false; }
}

/** 一个目标的进度行：字段类型不对 = null（未知），不悄悄换成空值。 */
function parseRow(row: unknown): KeepDesktopState | null {
  if (row === undefined) return emptyDesktopState();
  if (!isObj(row)) return null;
  const base = emptyDesktopState();
  for (const k of ['uploaded', 'want', 'seen'] as const) if (row[k] !== undefined && !strArr(row[k])) return null;
  for (const k of ['failed', 'lastMarks', 'opsApplied', 'phones', 'items', 'phoneGone'] as const) if (row[k] !== undefined && !isObj(row[k])) return null;
  for (const k of ['gone', 'staged', 'pendingDeletes'] as const) if (row[k] !== undefined && !Array.isArray(row[k])) return null;
  if (row.pub !== undefined && !isObj(row.pub)) return null;
  const pend = (row.pendingDeletes ?? []) as unknown[];
  if (pend.some(p => !isObj(p) || typeof p.name !== 'string' || typeof p.since !== 'number')) return null;
  return {
    ...base,
    ...row,
    publishedHash: typeof row.publishedHash === 'string' ? row.publishedHash : '',
    lastAt: typeof row.lastAt === 'number' ? row.lastAt : 0,
  } as KeepDesktopState;
}

/** 这个目标的进度；null = 读坏（未知）。 */
export function loadKeepSyncState(targetKey: string): KeepDesktopState | null {
  try { return parseRow(readStored().t?.[targetKey]); } catch { return null; }
}

/** 存这个目标的进度；整份或别的目标读坏时不写（返回 false），免得覆盖掉待恢复的数据。 */
export function saveKeepSyncState(targetKey: string, st: KeepDesktopState): boolean {
  let s: Stored;
  try { s = readStored(); } catch { return false; }
  return writeRaw(KEEP_SYNC_KEY, JSON.stringify({ ...s, t: { ...(s.t ?? {}), [targetKey]: st } }));
}

const PAUSED = JSON.stringify({ paused: 'reset' });

/** 旧进度里能确定的发送名单：字符串数组 = 它；整份能解析但没有 exclude = []（旧版没排除过）；其余 = null（无从知道）。 */
function legacyExclude(raw: string): string[] | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isObj(v)) return null;
  if (v.exclude === undefined) return [];
  return strArr(v.exclude) ? v.exclude : null;
}

/**
 * 进度读不出时设置页的「重置发送进度」：原样另存到 `<键>.bad`，再清掉（下一轮从空进度重来）。
 * 发送名单还在旧进度里的先迁出来；迁不出 → 写暂停标记（发送暂停、等用户重选），绝不因为重置变成全选。
 */
export function resetKeepSyncState(): boolean {
  const raw = ls()?.getItem(KEEP_SYNC_KEY) ?? null;
  if (raw !== null && !writeRaw(`${KEEP_SYNC_KEY}.bad`, raw)) return false;
  if (raw !== null && (ls()?.getItem(KEEP_EXCLUDE_KEY) ?? null) === null) {
    const old = legacyExclude(raw);
    if (!writeRaw(KEEP_EXCLUDE_KEY, old ? JSON.stringify(old) : PAUSED)) return false;
  }
  try { ls()?.removeItem(KEEP_SYNC_KEY); return true; } catch { return false; }
}

/** 进度这一份能不能读（设置页提示用）。 */
export const keepSyncStateOk = () => { try { readStored(); return true; } catch { return false; } };

/** 发送名单；null = 读坏（不当成「全选」）。 */
export function getKeepExclude(): string[] | null {
  const raw = ls()?.getItem(KEEP_EXCLUDE_KEY) ?? null;
  if (raw !== null) {
    try { const v = JSON.parse(raw) as unknown; return strArr(v) ? v : null; } catch { return null; }
  }
  let s: Stored;
  try { s = readStored(); } catch { return null; } // 旧版名单在进度里，进度坏了就不知道用户排除过什么
  if (s.exclude === undefined) return [];
  return strArr(s.exclude) ? s.exclude : null;
}

/** 发送名单状态（设置页文案）：ok / bad（读坏）/ paused（重置进度后迁不出旧名单，等用户重选）。 */
export function keepExcludeStatus(): 'ok' | 'bad' | 'paused' {
  if (getKeepExclude()) return 'ok';
  return ls()?.getItem(KEEP_EXCLUDE_KEY) === PAUSED ? 'paused' : 'bad';
}

/** 改发送名单（用户在设置页的显式选择）：原来那份读坏时先原样另存到 `<键>.bad`。 */
export function setKeepExclude(ids: string[]): boolean {
  const raw = ls()?.getItem(KEEP_EXCLUDE_KEY) ?? null;
  if (raw !== null) {
    let ok = false;
    try { ok = strArr(JSON.parse(raw)); } catch { /* bad */ }
    if (!ok && raw !== PAUSED && !writeRaw(`${KEEP_EXCLUDE_KEY}.bad`, raw)) return false;
  }
  return writeRaw(KEEP_EXCLUDE_KEY, JSON.stringify([...new Set(ids)]));
}

/** 清理保护（utils/keepAudioManage.ts 的 registerKeptAudioHolder）：各网盘目标等待上传 / 已上传 / 待确认删除 / 上次发布的片段；读坏或结构错 = null。 */
export function keepSyncHeld(): string[] | null {
  let s: Stored;
  try { s = readStored(); } catch { return null; }
  const out = new Set<string>();
  for (const row of Object.values(s.t ?? {})) {
    const st = parseRow(row);
    if (!st) return null;
    st.want.forEach(n => out.add(n));
    st.uploaded.forEach(n => out.add(n));
    st.pendingDeletes.forEach(p => out.add(p.name));
    for (const it of Object.values(st.pub ?? {})) {
      if (!isObj(it) || !Array.isArray(it.segs)) return null;
      for (const sg of it.segs as unknown[]) if (isObj(sg) && typeof sg.file === 'string') out.add(sg.file);
    }
  }
  return [...out];
}
