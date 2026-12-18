// 手机回传标记操作的合并规则（docs/keep-audio.md §8，纯逻辑，电脑应用与手机乐观显示共用，test-keep-audio-sync*.mjs 守着）：
// 同一条标记按协议版本 (at, devId) 后写胜——电脑上持久化每条标记最后一次被手机改动的版本（keep_ver，含删除墓碑），
// 和本机 updatedAt 分开比；本机之后又手动改过（updatedAt 变了）才按 (updatedAt, 本机 id) 比。取消只认显式 remove；
// 新增要在覆盖行内、且按 (at, devId) 晚于墓碑与电脑删它的版本；改状态只改还在的标记（不复活）；标记那句已不在覆盖行里 = mismatch（暂存）。
// 电脑本机新建 / 删除标记时让这条的旧协议版本失效（localVerTouch，watchMarks 本机写入同事务调用）。
import { isValidMark, MAX_MARKS_PER_VIDEO, type WatchMark } from './watchMarksPure';
import type { KeepGone, KeepOp, KeepSyncItem } from './keepSyncCodec';
import type { KeepMarkVer, KeepVers } from './keepSyncTypes';

export type KeepOpOutcome = 'applied' | 'stale' | 'noop' | 'rejected' | 'mismatch';

export interface KeepOpCtx {
  covered: (start: number, text: string) => boolean; // 这句在电脑清单覆盖内（新增的前提；改动已有标记时标记那句也得在）
  gone?: { at: number; dev: string }; // 电脑清单上这条标记的删除版本（没有 = 没删过 / 不知道）
  localDev: string;  // 本地写入方的 devId（平局时比较用）
  ver?: KeepMarkVer; // 电脑持久化的这条标记的协议版本（手机乐观显示没有）
}

const norm = (t: string) => t.normalize('NFC').replace(/\s+/g, ' ').trim();
type V = { at: number; dev: string };
/** (at, dev) 字典序比较。 */
export const cmpVer = (a: V, b: V) => (a.at !== b.at ? a.at - b.at : a.dev < b.dev ? -1 : a.dev > b.dev ? 1 : 0);
const maxVer = (a: V | null, b: V | null) => (!a ? b : !b ? a : cmpVer(a, b) >= 0 ? a : b);
/** 一条活标记现在的版本：手机写入后本机没再改（updatedAt 仍是写入时的）→ 只认协议版本；否则取两者较新。 */
function liveVer(live: WatchMark, ver: KeepMarkVer | undefined, localDev: string): V {
  if (ver && !ver.del && ver.u === live.updatedAt) return ver;
  return maxVer({ at: live.updatedAt, dev: localDev }, ver && !ver.del ? ver : null)!;
}
const verOf = (op: KeepOp, u?: number, del?: true): KeepMarkVer => ({ at: op.at, dev: op.devId, ...(u !== undefined ? { u } : {}), ...(del ? { del } : {}) });

export interface KeepOpResult { items: Record<string, unknown>; outcome: KeepOpOutcome; ver?: KeepMarkVer }

/** 把一条操作应用到某集的标记表（items 不改，返回新表）；ver = 要写回版本表的新版本（没有 = 不变）。 */
export function applyKeepOp(items: Record<string, unknown>, op: KeepOp, ctx: KeepOpCtx): KeepOpResult {
  const cur = items[op.markId];
  const live = isValidMark(cur) && !cur.lost ? cur : null;
  const tomb = ctx.ver?.del ? ctx.ver : null;
  const opV: V = { at: op.at, dev: op.devId };
  if (live && op.kind !== 'add' && !ctx.covered(live.start, live.text)) return { items, outcome: 'mismatch' };
  if (op.kind === 'add') {
    if (live) {
      // 已在：不重建，但更新版本（防止之后收到的更早的删除把它删掉 → 结果与接收顺序无关）
      const newer = cmpVer(opV, liveVer(live, ctx.ver, ctx.localDev)) > 0;
      return { items, outcome: 'noop', ...(newer ? { ver: verOf(op, live.updatedAt) } : {}) };
    }
    if (ctx.gone && cmpVer(opV, ctx.gone) <= 0) return { items, outcome: 'stale' };
    if (tomb && cmpVer(opV, tomb) <= 0) return { items, outcome: 'stale' };
    const { start, end, text } = op.fields as { start: number; end: number; text: string };
    if (!ctx.covered(start, text)) return { items, outcome: 'rejected' };
    if (Object.values(items).filter(v => isValidMark(v) && !v.lost).length >= MAX_MARKS_PER_VIDEO) return { items, outcome: 'rejected' };
    const mark: WatchMark = { id: op.markId, start, end, text, session: op.at, createdAt: op.at, updatedAt: op.at };
    return { items: { ...items, [op.markId]: mark }, outcome: 'applied', ver: verOf(op, op.at) };
  }
  if (op.kind === 'remove') {
    if (!live) {
      // 本来就不在：记墓碑（比已有的新才记），之后到的更早的「新增」不复活
      if (tomb && cmpVer(opV, tomb) <= 0) return { items, outcome: 'noop' };
      if (ctx.ver && !ctx.ver.del && cmpVer(opV, ctx.ver) <= 0) return { items, outcome: 'noop' };
      return { items, outcome: 'noop', ver: verOf(op, undefined, true) };
    }
    const lv = liveVer(live, ctx.ver, ctx.localDev);
    const byProtocol = !!ctx.ver && !ctx.ver.del && ctx.ver.u === live.updatedAt;
    if (byProtocol ? cmpVer(opV, lv) <= 0 : !(op.at > lv.at)) return { items, outcome: 'stale' }; // 对本机改动只认严格更晚
    const next = { ...items };
    delete next[op.markId];
    return { items: next, outcome: 'applied', ver: verOf(op, undefined, true) };
  }
  if (!live) return { items, outcome: 'noop' }; // 已不在：不复活
  if (op.kind === 'visit') {
    if (live.visitedAt !== undefined) return { items, outcome: 'noop' };
    const mark = { ...live, visitedAt: op.fields.visitedAt!, updatedAt: Math.max(live.updatedAt + 1, op.at) };
    // 版本不变，只跟上 updatedAt（否则下一条会误以为本机手动改过）
    const ver = ctx.ver && ctx.ver.u === live.updatedAt ? { ...ctx.ver, u: mark.updatedAt } : undefined;
    return { items: { ...items, [op.markId]: mark }, outcome: 'applied', ...(ver ? { ver } : {}) };
  }
  const lv = liveVer(live, ctx.ver, ctx.localDev);
  if (cmpVer(opV, lv) <= 0) return { items, outcome: 'stale' };
  // 已经是这个状态：标记不写，但版本前进（三台以上手机同时改时结果与接收顺序无关）
  if (op.kind === 'understood' ? live.understood === op.fields.understood && live.understoodAt === op.fields.understoodAt : live.understood === undefined) {
    return { items, outcome: 'noop', ver: verOf(op, live.updatedAt) };
  }
  const mark: WatchMark = { ...live, updatedAt: Math.max(live.updatedAt + 1, op.at) };
  if (op.kind === 'understood') {
    mark.understood = op.fields.understood!;
    mark.understoodAt = op.fields.understoodAt!;
  } else {
    delete mark.understood;
    delete mark.understoodAt;
  }
  return { items: { ...items, [op.markId]: mark }, outcome: 'applied', ver: verOf(op, mark.updatedAt) };
}

/** 覆盖判断：按起点 ±0.02 s 且文字一致找清单里没丢的覆盖行。 */
export const coveredBy = (lines: readonly { start: number; text: string; lost?: true }[]) =>
  (start: number, text: string) => lines.some(l => !l.lost && Math.abs(l.start - start) <= 0.02 && norm(l.text) === norm(text));

const goneKey = (videoId: string, markId: string) => `${videoId}|${markId}`;
/** 排在所有 devId 之后：旧电脑写的墓碑没有 dev，同 at 时算删除赢（与旧规则「>= 即判旧」一致）；本机写入的版本也用它（同 at 本机赢）。 */
export const LAST_DEV = '\uffff';
export const goneVer = (g: KeepGone): V => ({ at: g.at, dev: g.dev ?? LAST_DEV });
export const goneMap = (gone: readonly KeepGone[]) => {
  const m = new Map<string, V>();
  for (const g of gone) m.set(goneKey(g.v, g.m), maxVer(m.get(goneKey(g.v, g.m)) ?? null, goneVer(g))!);
  return (videoId: string, markId: string) => m.get(goneKey(videoId, markId));
};

/**
 * 电脑本机写标记（不是手机回传）时，同一事务里调整这集的协议版本表：本机新建（之前不在）→ 删掉这条的旧版本（旧手机墓碑失效，
 * 之后按本机 updatedAt 比）；本机删除（之前在）→ 写本机墓碑 (now, LAST_DEV)，之后到的更早的手机「新增」不复活。没变 = null。
 */
export function localVerTouch(before: Record<string, unknown>, after: Record<string, unknown>, vers: Readonly<KeepVers>, now: number): KeepVers | null {
  const alive = (x: unknown) => isValidMark(x) && !x.lost;
  const next: KeepVers = { ...vers };
  let changed = false;
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = alive(before[id]), is = alive(after[id]);
    if (!was && is && next[id]) { delete next[id]; changed = true; }
    if (was && !is) { next[id] = { at: now, dev: LAST_DEV, del: true }; changed = true; }
  }
  return changed ? next : null;
}

/**
 * 手机上看到的标记 = 清单里的标记 + 还没被电脑确认的本机操作（按 at 顺序乐观应用）。
 * 清单 srt 已变（电脑重建了）的旧操作不显示效果（电脑那边会暂存）。
 */
export function phoneMarks(item: KeepSyncItem, ops: readonly KeepOp[], from: string, gone: readonly KeepGone[]): WatchMark[] {
  const goneAt = goneMap(gone);
  let items: Record<string, unknown> = Object.fromEntries(item.marks.map(m => [m.id, m]));
  const covered = coveredBy(item.lines);
  for (const op of [...ops].sort((a, b) => a.at - b.at)) {
    if (op.to !== from || op.videoId !== item.videoId || op.srt !== item.srt) continue;
    items = applyKeepOp(items, op, { covered, gone: goneAt(op.videoId, op.markId), localDev: from }).items;
  }
  return Object.values(items).filter((m): m is WatchMark => isValidMark(m) && !m.lost).sort((a, b) => a.start - b.start);
}

/** 两版清单标记之差：上一版有、这一版没有的 → 电脑删了它（版本 = 发现时刻 + 电脑 devId，偏向「删」，防复活）。 */
export function diffGone(prev: Record<string, string[]>, cur: Record<string, string[]>, at: number, dev: string): KeepGone[] {
  const out: KeepGone[] = [];
  for (const [v, ids] of Object.entries(prev)) {
    const now = new Set(cur[v] ?? []);
    for (const m of ids) if (!now.has(m)) out.push({ v, m, at, dev });
  }
  return out;
}

export const GONE_KEEP_MS = 60 * 24 * 3600_000;
/** 合并墓碑：同一条按 (at, dev) 取最新，超过 60 天的丢掉，重新标上的（cur 里还在）去掉。 */
export function mergeGone(old: readonly KeepGone[], add: readonly KeepGone[], cur: Record<string, string[]>, now: number): KeepGone[] {
  const m = new Map<string, KeepGone>();
  for (const g of [...old, ...add]) {
    if (g.at < now - GONE_KEEP_MS || (cur[g.v] ?? []).includes(g.m)) continue;
    const k = goneKey(g.v, g.m);
    if (!m.has(k) || cmpVer(goneVer(m.get(k)!), goneVer(g)) < 0) m.set(k, g);
  }
  return [...m.values()].sort((a, b) => (a.v === b.v ? (a.m < b.m ? -1 : 1) : a.v < b.v ? -1 : 1));
}
