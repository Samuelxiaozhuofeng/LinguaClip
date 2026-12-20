// 「我的表达」的纯编辑（docs/sentence-mining.md「三层」「删除与修订」）：加入（同一表达只增来源、保留 id / 排期 / 历史）、
// 撤销只撤本次新增、移出 / 不再推荐 / 恢复、彻底删除、删素材清来源与引用（表达保留、标原声不可用）、
// 播客 id 重映射（字幕相同才转移来源）、改字幕后按原文 + 偏移 + 邻近时码找唯一匹配（有歧义就禁用该来源）。存储只在 exprStore.ts。
import type { PlanLine } from './turnPlan';
import { newSched } from './exprSchedule';
import {
  EXPR_MAX_LEVEL, MAX_SOURCES, exprKey, exprLevel, sourceKey, sourcePhrase,
  type Expr, type ExprLog, type ExprMap, type ExprSched, type ExprSource, type LogMap, type SeenMap,
} from './exprModel';

export type ExprInput = Pick<Expr, 'lang' | 'base' | 'text' | 'meaning'> & Partial<Pick<Expr, 'note' | 'intent' | 'pattern'>> & { source?: ExprSource };
// What one "add" did, so undo takes back exactly that and nothing else.
// seeded: the round whose attempt was saved together with this add (「加入我的表达」on the check screen);
// prevSched / prevLog: an expression already there (one moved out) — its schedule and history before that attempt.
export type AddUndo = { id: string; created: boolean; source?: string; dropped?: ExprSource; wasOut?: number; wasLost?: boolean; seeded?: string;
  prevSched?: ExprSched; prevLog?: ExprLog | null };

const sameSource = (a: ExprSource, b: ExprSource) => sourceKey(a) === sourceKey(b) && a.text === b.text;

export function findExpr(items: ExprMap, inp: Pick<Expr, 'lang' | 'base' | 'meaning'>): Expr | null {
  const key = exprKey(inp.lang, inp.base, inp.meaning);
  return Object.values(items).find(e => e.key === key) ?? null;
}

// Which expression at which place an add button is for (its state never outlives a change of either).
export const keepId = (inp: ExprInput) => `${exprKey(inp.lang, inp.base, inp.meaning)}\u0001${inp.source ? sourceKey(inp.source) : ''}`;

export function addExpr(items: ExprMap, inp: ExprInput, now: number, newId: () => string): { items: ExprMap; id: string; undo: AddUndo | null } {
  const src = inp.source ? { ...inp.source, addedAt: inp.source.addedAt ?? now } : undefined;
  const old = findExpr(items, inp);
  if (!old) {
    const id = newId();
    const e: Expr = {
      id, key: exprKey(inp.lang, inp.base, inp.meaning), lang: inp.lang, base: inp.base.trim(), text: inp.text.trim(), meaning: inp.meaning.trim(),
      ...(inp.note?.trim() ? { note: inp.note.trim() } : {}), ...(inp.intent ? { intent: inp.intent } : {}), ...(inp.pattern?.trim() ? { pattern: inp.pattern.trim() } : {}),
      sources: src ? [src] : [], addedAt: now, sched: newSched(now),
    };
    return { items: { ...items, [id]: e }, id, undo: { id, created: true, ...(src ? { source: sourceKey(src) } : {}) } };
  }
  const has = !src || old.sources.some(s => sameSource(s, src));
  if (has && !old.out) return { items, id: old.id, undo: null }; // already there: nothing to add or undo
  let sources = old.sources;
  let dropped: ExprSource | undefined;
  if (!has) {
    sources = [...sources, src!];
    if (sources.length > MAX_SOURCES) {
      const oldest = sources.reduce((m, s) => ((s.addedAt ?? 0) < (m.addedAt ?? 0) ? s : m), sources[0]);
      dropped = oldest;
      sources = sources.filter(s => s !== oldest);
    }
  }
  const e: Expr = { ...old, sources };
  delete e.out;
  if (!has) delete e.lost;
  const undo: AddUndo = { id: old.id, created: false, ...(!has ? { source: sourceKey(src!) } : {}), ...(dropped ? { dropped } : {}),
    ...(old.out ? { wasOut: old.out } : {}), ...(!has && old.lost ? { wasLost: true } : {}) };
  return { items: { ...items, [old.id]: e }, id: old.id, undo };
}

// Takes back one add. A new expression goes whole (with its log) while it has no history but the attempt saved
// with it (same round) and no source but this add's (another window may have added one meanwhile); otherwise only
// this add's source goes. An expression that was there before gets its schedule and history back as they were,
// unless it has been practised in another round since.
export function undoAdd(items: ExprMap, logs: LogMap, u: AddUndo): { items: ExprMap; logs: LogMap } | null {
  const e = items[u.id];
  if (!e) return null; // deleted meanwhile: nothing to bring back
  const entries = logs[u.id]?.entries ?? [];
  if (u.created && entries.every(x => !!u.seeded && x.r === u.seeded) && e.sources.every(s => !!u.source && sourceKey(s) === u.source)) {
    const { [u.id]: _gone, ...rest } = items;
    const { [u.id]: _log, ...restLogs } = logs;
    return { items: rest, logs: restLogs };
  }
  let sources = u.source ? e.sources.filter(s => sourceKey(s) !== u.source) : e.sources;
  if (u.dropped && !sources.some(s => sameSource(s, u.dropped!)) && sources.length < MAX_SOURCES) sources = [...sources, u.dropped];
  const next: Expr = { ...e, sources, ...(u.wasOut ? { out: u.wasOut } : {}), ...(u.wasLost && !sources.length ? { lost: true } : {}) };
  const untouched = !u.created && u.seeded && u.prevSched
    && entries.filter(x => x.r !== u.seeded).length <= (u.prevLog?.entries.length ?? 0); // no other round since
  if (!untouched) return { items: { ...items, [u.id]: next }, logs };
  next.sched = u.prevSched!;
  const { [u.id]: _log, ...restLogs } = logs;
  return { items: { ...items, [u.id]: next }, logs: u.prevLog ? { ...logs, [u.id]: u.prevLog } : restLogs };
}

export function setFlag(items: ExprMap, id: string, flag: 'out' | 'mute', on: boolean, now: number): ExprMap | null {
  const e = items[id];
  if (!e || !!e[flag] === on) return null;
  const next = { ...e };
  if (on) next[flag] = now; else delete next[flag];
  return { ...items, [id]: next };
}

export type LevelGuard = { roundId?: string; prevRoundId?: string | null };
// Sets the absolute challenge step (0..3, idempotent). Guarded by roundId / prevRoundId so a late click
// or undo from an older round never overwrites a newer round's choice; moved-out rows stay untouched.
export function setLevel(items: ExprMap, id: string, level: number, guard?: LevelGuard): ExprMap | null {
  const e = items[id];
  if (!e || e.out) return null;
  if (guard?.roundId !== undefined) {
    const curRound = e.sched.round?.id ?? null;
    if (curRound !== guard.roundId && curRound !== (guard.prevRoundId ?? null)) return null;
  }
  const want = Number.isFinite(level) ? Math.max(0, Math.min(EXPR_MAX_LEVEL, Math.floor(level))) : 0;
  if (exprLevel(e) === want && (want > 0 ? e.level === want : e.level === undefined || e.level === 0)) return null;
  const next = { ...e };
  if (want === 0) delete next.level; else next.level = want;
  return { ...items, [id]: next };
}

// Deleting an expression for good: it and its log go in the same transaction.
export function deleteExpr(items: ExprMap, logs: LogMap, id: string): { items: ExprMap; logs: LogMap } | null {
  if (!items[id] && !logs[id]) return null;
  const { [id]: _e, ...rest } = items;
  const { [id]: _l, ...restLogs } = logs;
  return { items: rest, logs: restLogs };
}

type All = { items: ExprMap; logs: LogMap; seen: SeenMap };

// Materials deleted (here or by a sync tombstone): their sources, exposure and log references go;
// the expressions stay (no source left = 原声不可用, still practisable as text).
export function purgeVideos(all: All, ids: readonly string[]): All & { changed: boolean } {
  const dead = new Set(ids);
  let changed = false;
  const items: ExprMap = {};
  for (const [k, e] of Object.entries(all.items)) {
    const sources = e.sources.filter(s => !dead.has(s.videoId));
    if (sources.length === e.sources.length) { items[k] = e; continue; }
    changed = true;
    items[k] = { ...e, sources, ...(sources.length ? {} : { lost: true }) };
  }
  const logs = dropTopics(all.logs, s => dead.has(s));
  if (logs !== all.logs) changed = true;
  const seen = { ...all.seen };
  for (const id of ids) if (seen[id]) { delete seen[id]; changed = true; }
  return { items, logs, seen, changed };
}

function dropTopics(logs: LogMap, hit: (videoId: string) => boolean, to?: string): LogMap {
  let changed = false;
  const out: LogMap = {};
  for (const [k, l] of Object.entries(logs)) {
    if (!l.entries.some(e => e.topic && hit(e.topic.videoId))) { out[k] = l; continue; }
    changed = true;
    out[k] = { ...l, entries: l.entries.map(e => {
      if (!e.topic || !hit(e.topic.videoId)) return e;
      if (to) return { ...e, topic: { ...e.topic, videoId: to } };
      const { topic: _t, ...rest } = e;
      return rest;
    }) };
  }
  return changed ? out : logs;
}

// A podcast episode re-keyed by sync: its sources move only when the material and its subtitles are the same;
// otherwise it counts as deleted. Exposure never moves (the media identity is new).
export function moveVideo(all: All, from: string, to: string, same: boolean): All & { changed: boolean } {
  if (!same) return purgeVideos(all, [from]);
  let changed = false;
  const items: ExprMap = {};
  for (const [k, e] of Object.entries(all.items)) {
    if (!e.sources.some(s => s.videoId === from)) { items[k] = e; continue; }
    changed = true;
    const moved = e.sources.map(s => (s.videoId === from ? { ...s, videoId: to } : s));
    items[k] = { ...e, sources: moved.filter((s, i) => moved.findIndex(x => sameSource(x, s)) === i) };
  }
  const logs = dropTopics(all.logs, v => v === from, to);
  const seen = { ...all.seen };
  if (seen[from]) { delete seen[from]; changed = true; }
  return { items, logs, seen, changed: changed || logs !== all.logs };
}

const NEAR_SAME = 10; // seconds: the same line text this close is the same line
const NEAR_EDIT = 3; // seconds: an edited line with the expression at the same offset this close

// Where a source is in the subtitles as they are now: the same version → still in place; another →
// its own line text nearby (or, if that line was edited, the expression at the same offset very nearby),
// found exactly once. Anything else (gone, or more than one) = not found: never a guess.
export function resolveSource(s: ExprSource, cur: { srt: string; lines: readonly PlanLine[] }): { line: number; at: number } | null {
  if (s.off) return null;
  const phrase = sourcePhrase(s);
  const fits = (i: number) => cur.lines[i]?.text.slice(s.at, s.at + s.len) === phrase;
  if (s.srt === cur.srt) return fits(s.line) ? { line: s.line, at: s.at } : null;
  const idx = cur.lines.map((_, i) => i);
  const same = idx.filter(i => cur.lines[i].text === s.text && Math.abs(cur.lines[i].start - s.start) <= NEAR_SAME);
  if (same.length === 1) return { line: same[0], at: s.at };
  if (same.length > 1) return null;
  const edited = idx.filter(i => fits(i) && Math.abs(cur.lines[i].start - s.start) <= NEAR_EDIT);
  return edited.length === 1 ? { line: edited[0], at: s.at } : null;
}

// Subtitles revised / re-transcribed: old exposure is void; each source is found again (unique match) or disabled.
export function reviseVideo(all: All, videoId: string, cur: { srt: string; lines: readonly PlanLine[] }): All & { changed: boolean } {
  let changed = false;
  const items: ExprMap = {};
  for (const [k, e] of Object.entries(all.items)) {
    if (!e.sources.some(s => s.videoId === videoId && s.srt !== cur.srt && !s.off)) { items[k] = e; continue; }
    changed = true;
    items[k] = { ...e, sources: e.sources.map(s => {
      if (s.videoId !== videoId || s.srt === cur.srt || s.off) return s;
      const r = resolveSource(s, cur);
      if (!r) return { ...s, off: true };
      const l = cur.lines[r.line];
      return { ...s, srt: cur.srt, line: r.line, at: r.at, start: l.start, end: l.end, text: l.text };
    }) };
  }
  const seen = { ...all.seen };
  if (seen[videoId] && seen[videoId].srt !== cur.srt) { delete seen[videoId]; changed = true; }
  // Line numbers in the history were of the old version — also for practice on this material with no live source here.
  const logs = dropTopics(all.logs, v => v === videoId);
  return { items, logs, seen, changed: changed || logs !== all.logs };
}
