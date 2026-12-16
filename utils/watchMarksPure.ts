// 看剧标记（docs/relisten.md「数据」）的纯逻辑：类型定义、骨架与单条校验、冲突键保护写入、切换与撤销、按会话分组与未回听计数。
export const MARK_PREFIX = 'watch_marks:';
export const MARK_DATA_V = 1; // 行内版本号，绝不改动 IndexedDB / 备份 / 同步版本号
export const MAX_MARKS_PER_VIDEO = 500;
export const BAD_MARK_PREFIX = 'bad:';
export const LOST_MARK_PREFIX = 'lost:';

export type MarkUnderstood = 'blind' | 'faded' | 'text';

export interface WatchMark {
  id: string;            // = start.toFixed(2)，同一视频同一句只有一条
  start: number;
  end: number;
  text: string;
  session: number;       // 进入看剧页的时刻（毫秒）= 会话 id
  createdAt: number;
  updatedAt: number;
  visitedAt?: number;
  helped?: boolean;
  understood?: MarkUnderstood;
  understoodAt?: number;
  lost?: boolean;
}

export interface WatchMarkRow {
  id: string;
  v: number;
  srt: string;
  items: Record<string, unknown>;
}

export interface MarkLine {
  start: number;
  end: number;
  text: string;
}

export interface MarkRemapPair {
  fromStart: number;
  toStart: number;
  toEnd: number;
  toText?: string;
}

export type MarkUndo =
  | { kind: 'delete'; id: string; createdAt: number }
  | { kind: 'restore'; id: string; prev: WatchMark; expectedUpdatedAt?: number };

export type MarkStatusPatch = {
  visitedAt?: number;
  helped?: boolean;
  understood?: MarkUnderstood | null;
  understoodAt?: number | null;
};

export const markRowId = (videoId: string) => `${MARK_PREFIX}${videoId}`;
export const videoIdFromMarkRowId = (id: string) => (id.startsWith(MARK_PREFIX) ? id.slice(MARK_PREFIX.length) : null);
export const markIdOf = (start: number) => start.toFixed(2);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const optNum = (v: unknown) => v === undefined || num(v);
const optBool = (v: unknown) => v === undefined || typeof v === 'boolean';
const optUnderstood = (v: unknown) => v === undefined || v === 'blind' || v === 'faded' || v === 'text';

// 只查行骨架（v 是数、items 是对象；v > 1 放行），单条坏不连坐整行（docs/relisten.md 不变量 3 & 备份校验）。
export function markRowProblem(row: unknown, expectedId?: string): null | 'newer' | string {
  if (row === undefined || row === null) return null;
  if (!isObj(row)) return 'row';
  if (!str(row.id) || !row.id.startsWith(MARK_PREFIX) || row.id.length <= MARK_PREFIX.length || (expectedId !== undefined && row.id !== expectedId)) {
    return 'id';
  }
  if (!num(row.v) || row.v < 1) return 'v';
  if (row.v > MARK_DATA_V) return 'newer';
  if (!isObj(row.items)) return 'items';
  return null;
}

// 单条校验：缺 start / end / text 或基础字段无效则视为坏条目（不显示，写回原样保留）。
export function isValidMark(v: unknown): v is WatchMark {
  return isObj(v)
    && str(v.id) && v.id !== ''
    && num(v.start) && num(v.end) && str(v.text)
    && num(v.session) && num(v.createdAt) && num(v.updatedAt)
    && optNum(v.visitedAt) && optBool(v.helped) && optUnderstood(v.understood)
    && optNum(v.understoodAt) && optBool(v.lost);
}

export function validMarksOf(items: Record<string, unknown>): WatchMark[] {
  const out: WatchMark[] = [];
  for (const v of Object.values(items)) {
    if (isValidMark(v)) out.push(v);
  }
  return out.sort((a, b) => (a.start - b.start) || (a.createdAt - b.createdAt));
}

export const isMarkUnvisited = (m: Pick<WatchMark, 'visitedAt' | 'understood'>) => !m.visitedAt && !m.understood;

export function countUnvisited(items: Record<string, unknown>): number {
  let n = 0;
  for (const v of Object.values(items)) {
    if (isValidMark(v) && isMarkUnvisited(v)) n++;
  }
  return n;
}

export function countValidMarks(items: Record<string, unknown>): number {
  let n = 0;
  for (const v of Object.values(items)) {
    if (isValidMark(v)) n++;
  }
  return n;
}

const hasOwn = (obj: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(obj, key);

// 为冲突条目分配不撞键的稳定键：优先 `<prefix><原键>`（同前缀不套娃），再撞加 `#2`、`#3`…
export function allocConflictKey(
  items: Record<string, unknown>,
  prefix: typeof BAD_MARK_PREFIX | typeof LOST_MARK_PREFIX,
  origKey: string,
): string {
  const base = origKey.startsWith(prefix) ? origKey.replace(/#\d+$/, '') : `${prefix}${origKey}`;
  if (!hasOwn(items, base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}#${i}`;
    if (!hasOwn(items, candidate)) return candidate;
  }
}

// 坏条目原样（同一个对象，不改任何字段）安放到冲突键 `bad:<原键>`（再撞加序号）。
export function stashBrokenInPlace(
  items: Record<string, unknown>,
  origKey: string,
  broken: unknown,
): string {
  const k = allocConflictKey(items, BAD_MARK_PREFIX, origKey);
  items[k] = broken;
  return k;
}

// lost 标记挪到独立稳定键 `lost:<原id>`（再撞加序号），保留原时间、原文与全部状态。
export function stashLostInPlace(
  items: Record<string, unknown>,
  mark: WatchMark,
): WatchMark {
  const k = allocConflictKey(items, LOST_MARK_PREFIX, mark.id);
  const relocated: WatchMark = { ...mark, id: k };
  items[k] = relocated;
  return relocated;
}

// 全路径共用写入守卫：往 items[key] 写有效标记前，若该键上是坏条目则原样挪到 bad:；若写入有效（非 lost）标记而该键上是 lost，则把 lost 挪到 lost:。
export function writeValidMarkInPlace(
  items: Record<string, unknown>,
  key: string,
  mark: WatchMark,
): boolean {
  let displaced = false;
  if (hasOwn(items, key)) {
    const cur = items[key];
    if (!isValidMark(cur)) {
      stashBrokenInPlace(items, key, cur);
      displaced = true;
    } else if (cur.lost && !mark.lost) {
      stashLostInPlace(items, cur);
      displaced = true;
    }
  }
  items[key] = mark.id === key ? mark : { ...mark, id: key };
  return displaced;
}

export function writeValidMark(
  items: Record<string, unknown>,
  key: string,
  mark: WatchMark,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...items };
  writeValidMarkInPlace(next, key, mark);
  return next;
}

const makeFreshMark = (line: MarkLine, session: number, now: number): WatchMark => ({
  id: markIdOf(line.start),
  start: line.start,
  end: line.end,
  text: line.text,
  session,
  createdAt: now,
  updatedAt: now,
});

const requeueMark = (existing: WatchMark, line: MarkLine, session: number, now: number): WatchMark => ({
  id: existing.id,
  start: line.start,
  end: line.end,
  text: line.text,
  session,
  createdAt: existing.createdAt,
  updatedAt: Math.max(existing.updatedAt + 1, now),
});

export type ToggleMarkOutcome =
  | { error: 'cap' }
  | { action: 'added' | 'removed' | 'requeued'; mark: WatchMark; items: Record<string, unknown>; undo: MarkUndo };

// S / 底栏 ⚑：本次会话标过 → 取消；以前会话标过 → 重置为没回听并归入本次；未标过 → 新增。
export function applyToggleMark(
  items: Record<string, unknown>,
  args: { line: MarkLine; session: number; now: number },
): ToggleMarkOutcome {
  const { line, session, now } = args;
  const id = markIdOf(line.start);
  const existing = items[id];
  if (isValidMark(existing) && !existing.lost) {
    if (existing.session === session) {
      const next = { ...items };
      delete next[id];
      return { action: 'removed', mark: existing, items: next, undo: { kind: 'restore', id, prev: existing } };
    }
    const nextMark = requeueMark(existing, line, session, now);
    return {
      action: 'requeued',
      mark: nextMark,
      items: writeValidMark(items, id, nextMark),
      undo: { kind: 'restore', id, prev: existing, expectedUpdatedAt: nextMark.updatedAt },
    };
  }
  if (countValidMarks(items) >= MAX_MARKS_PER_VIDEO) return { error: 'cap' };
  const mark = makeFreshMark(line, session, now);
  return {
    action: 'added',
    mark,
    items: writeValidMark(items, id, mark),
    undo: { kind: 'delete', id, createdAt: mark.createdAt },
  };
}

export type AddMarkOutcome =
  | { error: 'cap' }
  | { action: 'added' | 'requeued' | 'already'; mark: WatchMark; items: Record<string, unknown>; undo: MarkUndo | null };

// A（无提示条时）：直接标上一句；已在本次会话标过则不动；以前会话标过则归入本次待回听。
export function applyAddMark(
  items: Record<string, unknown>,
  args: { line: MarkLine; session: number; now: number },
): AddMarkOutcome {
  const { line, session, now } = args;
  const id = markIdOf(line.start);
  const existing = items[id];
  if (isValidMark(existing) && !existing.lost) {
    if (existing.session === session) return { action: 'already', mark: existing, items, undo: null };
    const nextMark = requeueMark(existing, line, session, now);
    return {
      action: 'requeued',
      mark: nextMark,
      items: writeValidMark(items, id, nextMark),
      undo: { kind: 'restore', id, prev: existing, expectedUpdatedAt: nextMark.updatedAt },
    };
  }
  if (countValidMarks(items) >= MAX_MARKS_PER_VIDEO) return { error: 'cap' };
  const mark = makeFreshMark(line, session, now);
  return {
    action: 'added',
    mark,
    items: writeValidMark(items, id, mark),
    undo: { kind: 'delete', id, createdAt: mark.createdAt },
  };
}

export type ShiftMarkOutcome =
  | { error: 'cap' }
  | { action: 'shifted' | 'already'; mark: WatchMark; items: Record<string, unknown>; undo: MarkUndo | null };

// 提示条在时按 A / 点「改成上一句」：先撤掉刚做的那条；上一句本来就标过则只撤掉误标，否则标上上一句。
export function applyShiftMark(
  items: Record<string, unknown>,
  args: { fromUndo: MarkUndo; toLine: MarkLine; session: number; now: number },
): ShiftMarkOutcome {
  const { fromUndo, toLine, session, now } = args;
  const afterUndo = applyUndoMark(items, fromUndo, now)?.items ?? items;
  const toId = markIdOf(toLine.start);
  const existing = afterUndo[toId];
  if (isValidMark(existing) && !existing.lost) {
    return { action: 'already', mark: existing, items: afterUndo, undo: null };
  }
  if (countValidMarks(afterUndo) >= MAX_MARKS_PER_VIDEO) return { error: 'cap' };
  const mark = makeFreshMark(toLine, session, now);
  return {
    action: 'shifted',
    mark,
    items: writeValidMark(afterUndo, toId, mark),
    undo: { kind: 'delete', id: toId, createdAt: mark.createdAt },
  };
}

export function applyRemoveMark(
  items: Record<string, unknown>,
  id: string,
): { removed: WatchMark; items: Record<string, unknown>; undo: MarkUndo } | null {
  const cur = items[id];
  if (!isValidMark(cur)) return null;
  const next = { ...items };
  delete next[id];
  return { removed: cur, items: next, undo: { kind: 'restore', id, prev: cur } };
}

export type ReplaceMarkOutcome =
  | { action: 'replaced'; mark: WatchMark; items: Record<string, unknown> }
  | { action: 'already'; mark: WatchMark; items: Record<string, unknown> };

// 回听里点邻句「标记改成这句」：把 fromId 挪到 toLine，保留原 session 与创建时间，重置回听状态；目标句已有有效标记则不动。
export function applyReplaceMark(
  items: Record<string, unknown>,
  args: { fromId: string; toLine: MarkLine; now: number },
): ReplaceMarkOutcome | null {
  const { fromId, toLine, now } = args;
  const cur = items[fromId];
  if (!isValidMark(cur)) return null;
  const toId = markIdOf(toLine.start);
  if (toId === fromId) return null;
  const existing = items[toId];
  if (isValidMark(existing) && !existing.lost) {
    return { action: 'already', mark: existing, items };
  }
  const next = { ...items };
  delete next[fromId];
  const moved: WatchMark = {
    id: toId,
    start: toLine.start,
    end: toLine.end,
    text: toLine.text,
    session: cur.session,
    createdAt: cur.createdAt,
    updatedAt: Math.max(cur.updatedAt + 1, now),
  };
  writeValidMarkInPlace(next, toId, moved);
  return { action: 'replaced', mark: moved, items: next };
}

export function applyUndoMark(
  items: Record<string, unknown>,
  undo: MarkUndo,
  now: number,
): { items: Record<string, unknown> } | null {
  if (undo.kind === 'delete') {
    const cur = items[undo.id];
    if (!isValidMark(cur) || cur.createdAt !== undo.createdAt) return null;
    const next = { ...items };
    delete next[undo.id];
    return { items: next };
  }
  if (undo.expectedUpdatedAt !== undefined) {
    const cur = items[undo.id];
    if (!isValidMark(cur) || cur.updatedAt !== undo.expectedUpdatedAt) return null;
    return { items: writeValidMark(items, undo.id, { ...undo.prev, updatedAt: Math.max(cur.updatedAt + 1, now) }) };
  }
  const cur = items[undo.id];
  if (isValidMark(cur) && (!cur.lost || undo.prev.lost)) return null; // 期间已被重新标上，不覆盖
  if (countValidMarks(items) >= MAX_MARKS_PER_VIDEO) return null;
  return { items: writeValidMark(items, undo.id, { ...undo.prev, updatedAt: Math.max(undo.prev.updatedAt + 1, now) }) };
}

// 按 id 改状态；id 已不在则什么都不做（迟到回调不复活已删的）。
export function applyPatchStatus(
  items: Record<string, unknown>,
  id: string,
  patch: MarkStatusPatch,
  now: number,
): { mark: WatchMark; items: Record<string, unknown> } | null {
  const cur = items[id];
  if (!isValidMark(cur)) return null;
  const next: WatchMark = { ...cur, updatedAt: Math.max(cur.updatedAt + 1, now) };
  if (patch.visitedAt !== undefined && next.visitedAt === undefined) next.visitedAt = patch.visitedAt;
  if (patch.helped !== undefined) {
    if (patch.helped) next.helped = true;
    else delete next.helped;
  }
  if (patch.understood !== undefined) {
    if (patch.understood === null) {
      delete next.understood;
      delete next.understoodAt;
    } else {
      next.understood = patch.understood;
      next.understoodAt = patch.understoodAt ?? now;
    }
  } else if (patch.understoodAt !== undefined) {
    if (patch.understoodAt === null) delete next.understoodAt;
    else next.understoodAt = patch.understoodAt;
  }
  return { mark: next, items: { ...items, [id]: next } };
}

export type SessionGroupKind = 'current' | 'today' | 'yesterday' | 'date';

export interface MarkSessionGroup {
  session: number;
  kind: SessionGroupKind;
  month: number; // 1-12
  day: number;   // 1-31
  marks: WatchMark[];
  unvisitedCount: number;
}

const dayStart = (ts: number) => {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

export function groupMarksBySession(
  marks: readonly WatchMark[],
  currentSession: number,
  now = Date.now(),
): { groups: MarkSessionGroup[]; allUnvisited: WatchMark[] } {
  const bySession = new Map<number, WatchMark[]>();
  for (const m of marks) {
    const arr = bySession.get(m.session);
    if (arr) arr.push(m);
    else bySession.set(m.session, [m]);
  }
  const todayStart = dayStart(now);
  const yesterdayStart = dayStart(todayStart - 12 * 3600 * 1000);

  const sessions = [...bySession.keys()].sort((a, b) => {
    if (a === currentSession) return -1;
    if (b === currentSession) return 1;
    return b - a;
  });

  const groups: MarkSessionGroup[] = sessions.map(session => {
    const list = bySession.get(session)!.slice().sort((a, b) => (a.start - b.start) || (a.createdAt - b.createdAt));
    const d = new Date(session);
    const ds = dayStart(session);
    let kind: SessionGroupKind;
    if (session === currentSession) kind = 'current';
    else if (ds === todayStart) kind = 'today';
    else if (ds === yesterdayStart) kind = 'yesterday';
    else kind = 'date';
    return {
      session,
      kind,
      month: d.getMonth() + 1,
      day: d.getDate(),
      marks: list,
      unvisitedCount: list.filter(isMarkUnvisited).length,
    };
  });

  const allUnvisited = groups.flatMap(g => g.marks.filter(isMarkUnvisited));
  return { groups, allUnvisited };
}

export function truncateMarkText(text: string, max = 24): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  const chars = Array.from(clean);
  return chars.length <= max ? clean : `${chars.slice(0, max).join('')}…`;
}
