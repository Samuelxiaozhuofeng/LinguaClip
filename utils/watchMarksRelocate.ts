// 看剧标记的合并与改字幕重定位纯逻辑（docs/relisten.md「数据」）：仅同句有效标记合并；lost 撞键退让到 lost: 稳定键，坏条目撞键原样挪到 bad:。
import {
  isValidMark, markIdOf, stashBrokenInPlace, stashLostInPlace, writeValidMarkInPlace,
  type MarkLine, type MarkRemapPair, type WatchMark,
} from './watchMarksPure';

const hasOwn = (obj: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(obj, key);

const NEAR_SAME_SEC = 10;

const progressRank = (m: WatchMark): number => {
  if (m.understood === 'blind') return 5;
  if (m.understood === 'faded') return 4;
  if (m.understood === 'text') return 3;
  if (m.visitedAt !== undefined) return 2;
  return 1;
};

// 只有两条都成功定位到同一句（均非 lost）时才合并，保留较好的状态。
export function mergeTwoMarks(a: WatchMark, b: WatchMark, now?: number): WatchMark {
  if (a.lost || b.lost) throw new Error('mergeTwoMarks requires non-lost marks');
  const ra = progressRank(a), rb = progressRank(b);
  const better = rb > ra || (rb === ra && (b.understoodAt ?? b.updatedAt) > (a.understoodAt ?? a.updatedAt)) ? b : a;
  const geom = b.updatedAt >= a.updatedAt ? b : a;
  const visitedAt = a.visitedAt !== undefined && b.visitedAt !== undefined
    ? Math.min(a.visitedAt, b.visitedAt)
    : (a.visitedAt ?? b.visitedAt);
  const out: WatchMark = {
    id: geom.id,
    start: geom.start,
    end: geom.end,
    text: geom.text,
    session: Math.max(a.session, b.session),
    createdAt: Math.min(a.createdAt, b.createdAt),
    updatedAt: Math.max(a.updatedAt, b.updatedAt, now ?? 0),
  };
  if (visitedAt !== undefined) out.visitedAt = visitedAt;
  if (better.understood) {
    out.understood = better.understood;
    if (better.understoodAt !== undefined) out.understoodAt = better.understoodAt;
    if (better.helped) out.helped = true;
  } else if (a.helped || b.helped) {
    out.helped = true;
  }
  return out;
}

// 单条有效标记（含 lost）落入 out：仅双非 lost 同键合并；lost 撞键退让到 lost:；坏条目撞键原样挪到 bad:。
function mergeOneMarkInPlace(
  out: Record<string, unknown>,
  key: string,
  mark: WatchMark,
  now: number,
): boolean {
  if (!hasOwn(out, key)) {
    writeValidMarkInPlace(out, key, mark);
    return false;
  }
  const cur = out[key];
  if (!isValidMark(cur)) {
    writeValidMarkInPlace(out, key, mark);
    return true;
  }
  if (!cur.lost && !mark.lost) {
    out[key] = mergeTwoMarks(cur, mark, now);
    return true;
  }
  if (cur.lost && !mark.lost) {
    writeValidMarkInPlace(out, key, mark);
    return true;
  }
  stashLostInPlace(out, mark);
  return true;
}

export function mergeMarkItems(into: Record<string, unknown>, from: Record<string, unknown>, now: number): Record<string, unknown> {
  const out: Record<string, unknown> = { ...into };
  for (const [k, raw] of Object.entries(from)) {
    if (isValidMark(raw)) {
      mergeOneMarkInPlace(out, k, raw, now);
    } else if (!hasOwn(out, k)) {
      out[k] = raw;
    } else {
      stashBrokenInPlace(out, k, raw);
    }
  }
  return out;
}

// 改字幕 / 重转录重定位：优先用 reviewRemap 的 pairs；否则同原文 + 开始时间相差 ≤10 秒且唯一；
// 找不到或不唯一标 lost 保留原时间与原文；仅两条有效标记落到同一句才合并；lost / 坏条目撞键各退让到独立稳定键。
export function relocateMarks(
  items: Record<string, unknown>,
  newLines: readonly MarkLine[],
  pairs?: readonly MarkRemapPair[],
  now = Date.now(),
): { items: Record<string, unknown>; changed: boolean } {
  const pairByFrom = new Map<string, MarkRemapPair>();
  if (pairs) {
    for (const p of pairs) pairByFrom.set(markIdOf(p.fromStart), p);
  }
  const lineByStart = new Map<string, MarkLine>();
  for (const l of newLines) lineByStart.set(markIdOf(l.start), l);

  const out: Record<string, unknown> = {};
  const activeNext: WatchMark[] = [];
  const lostNext: WatchMark[] = [];
  let changed = false;

  for (const [k, raw] of Object.entries(items)) {
    if (!isValidMark(raw)) {
      out[k] = raw;
      continue;
    }
    const pair = raw.lost ? undefined : pairByFrom.get(raw.id);
    let target: MarkLine | null = null;
    if (pair) {
      const nextKey = markIdOf(pair.toStart);
      target = {
        start: pair.toStart,
        end: pair.toEnd,
        text: pair.toText ?? lineByStart.get(nextKey)?.text ?? raw.text,
      };
    } else {
      const hits = newLines.filter(l => l.text === raw.text && Math.abs(l.start - raw.start) <= NEAR_SAME_SEC);
      if (hits.length === 1) target = hits[0];
    }

    if (target) {
      const nextId = markIdOf(target.start);
      const diff = raw.id !== nextId || raw.start !== target.start || raw.end !== target.end || raw.text !== target.text || !!raw.lost;
      if (diff) changed = true;
      const next: WatchMark = {
        ...raw,
        id: nextId,
        start: target.start,
        end: target.end,
        text: target.text,
        updatedAt: diff ? Math.max(raw.updatedAt, now) : raw.updatedAt,
      };
      delete next.lost;
      activeNext.push(next);
    } else {
      if (!raw.lost) changed = true;
      lostNext.push({
        ...raw,
        lost: true,
        updatedAt: raw.lost ? raw.updatedAt : Math.max(raw.updatedAt, now),
      });
    }
  }

  for (const m of activeNext) {
    if (mergeOneMarkInPlace(out, m.id, m, now)) changed = true;
  }
  const collidingLost: WatchMark[] = [];
  for (const m of lostNext) {
    if (!hasOwn(out, m.id)) {
      writeValidMarkInPlace(out, m.id, m);
    } else {
      collidingLost.push(m);
    }
  }
  for (const m of collidingLost) {
    if (mergeOneMarkInPlace(out, m.id, m, now)) changed = true;
  }

  return { items: out, changed };
}

export function markAllLost(items: Record<string, unknown>, now: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, raw] of Object.entries(items)) {
    if (!isValidMark(raw)) {
      out[k] = raw;
    } else if (raw.lost) {
      out[k] = raw;
    } else {
      out[k] = { ...raw, lost: true, updatedAt: Math.max(raw.updatedAt, now) };
    }
  }
  return out;
}
