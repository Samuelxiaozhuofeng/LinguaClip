// 卡搬家时听辨片段 / 停止状态怎么跟过去（docs/relisten.md「改字幕 / 重转录 / 搬卡」）：改字幕换 id（reviewRemap）、播客 / 入门素材换视频 id
// （syncRekey）共用。纯函数，不碰 IndexedDB。
import type { ReviewCard } from './reviewSchedule';
import { focusItemProblem, stopStateOf } from './reviewFocusPure';
import { bumpTs } from './syncClock';
import type { CardSyncMeta } from './syncTypes';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num0 = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export interface MoveStamp { now: number; by: string }

// 只平移时间（换句起点 / 对齐到赢家视频）：不碰 at、不按原文重找。平移到 0 秒以前：主动改动（有 stamp）标 lost 留原时间，
// 合并路径（无 stamp，各端要算出一样的结果）原样不动。有 stamp 时推进 updatedAt。
export function shiftFocusTimes(card: ReviewCard, delta: number, stamp?: MoveStamp): ReviewCard {
  if (!delta || !Array.isArray(card.focus) || !card.focus.length) return card;
  let changed = false;
  const focus = card.focus.map(f => {
    if (focusItemProblem(f) || f.lost) return f;
    if (f.from + delta < 0 && !stamp) return f;
    changed = true;
    const s = stamp ? { updatedAt: bumpTs(f.updatedAt, stamp.now), updatedBy: stamp.by } : {};
    return f.from + delta < 0 ? { ...f, lost: true as const, ...s } : { ...f, from: f.from + delta, to: f.to + delta, ...s };
  });
  return changed ? { ...card, focus } : card;
}

// 源卡搬到目标 id：先按源卡自己这一世的边界（srcBound）去掉上一世 / 已删的片段与停止状态，再把留下的盖到目标边界（dstBound：
// 目标墓碑、目标现存 resetAt 取大）之后，元数据的 resetAt 换成目标边界。有 stamp = 本机主动搬（盖成 bumpTs(边界, now)）；
// 无 stamp = 同步里的纯函数搬（盖成 边界 + 1，各端算出一样的结果）。没被边界压住的状态原样不动。
export function moveFocusState(
  card: ReviewCard, meta: CardSyncMeta, srcBound: number, dstBound: number, stamp?: MoveStamp,
): { card: ReviewCard; meta: CardSyncMeta } {
  const del = isObj(meta.focusDel) ? meta.focusDel : {};
  const past = () => (stamp ? bumpTs(dstBound, stamp.now) : dstBound + 1);
  const focus = (Array.isArray(card.focus) ? card.focus : []).flatMap(f => {
    if (!isObj(f) || typeof f.id !== 'string' || !f.id) return [];
    if (Object.prototype.hasOwnProperty.call(del, f.id)) return [];
    const created = num0(f.createdAt);
    if (srcBound > 0 && created <= srcBound) return [];
    if (!(dstBound > 0 && created <= dstBound)) return [f];
    const c = past();
    return [{ ...f, createdAt: c, updatedAt: Math.max(num0(f.updatedAt), c), ...(stamp ? { updatedBy: stamp.by } : {}) }];
  });
  let stop = stopStateOf(card, meta);
  if (stop !== 0 && Math.abs(stop) <= srcBound) stop = 0;
  if (stop !== 0 && Math.abs(stop) <= dstBound) stop = Math.sign(stop) * past();
  const { focus: _f, stopped: _s, ...c } = card;
  const { stopAt: _a, resetAt: _r, ...m } = meta;
  return {
    card: { ...c, ...(focus.length ? { focus: focus as ReviewCard['focus'] } : {}), ...(stop > 0 ? { stopped: stop } : {}) },
    meta: { ...m, ...(stop !== 0 ? { stopAt: stop } : {}), ...(dstBound > 0 ? { resetAt: dstBound } : {}) },
  };
}
