// 电脑收手机回传的标记操作（docs/keep-audio.md §8「标记回流」）：读各手机的回传文件 → 同轮所有手机的新操作合在一起按
// (at, devId, opId) 排好再应用（结果与接收顺序无关）→ 字幕指纹（操作 / 原声清单 / 当前字幕 / 标记行）任一对不上就暂存；
// 暂存满 500 条就停在这里，水位只推进到已处理的那条（其余下轮重收，不提前确认）。只改传进来的 st，由调用方先存住再发布。
import { srtHash } from './syncClock';
import { parseKeepOps, keepOpsPath, splitKeepEntries, type KeepOp } from './keepSyncCodec';
import { applyKeepOp, cmpVer, coveredBy, goneMap, LAST_DEV } from './keepSyncMerge';
import type { KeepGone } from './keepSyncCodec';
import type { KeepAudioRow } from './keepAudioPure';
import type { KeepDesktopDeps, KeepDesktopState, KeepRecordInfo, KeepRemoteEntry, KeepRoundArgs, KeepVers } from './keepSyncTypes';

const errStr = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const STAGED_CAP = 500;
const SEEN_CAP = 3000;
const STAGED_KEEP_MS = 30 * 24 * 3600_000;

export interface IngestCtx {
  rows: Map<string, KeepAudioRow>;
  red: Record<string, string>;
  curSrt: Map<string, string>; // 有原声清单的素材此刻字幕的 srtHash
}

/** 当前字幕指纹（只算有清单的集）。 */
export function currentSrts(recs: readonly KeepRecordInfo[], rows: Map<string, KeepAudioRow>): Map<string, string> {
  return new Map(recs.filter(r => rows.has(r.id)).map(r => [r.id, srtHash(r.subtitleText ?? '')]));
}

/** 跟着 redirects 走到最终 id（防环）。 */
export const resolveId = (id: string, red: Record<string, string>) => {
  let cur = id;
  for (let i = 0; i < 8 && red[cur] && red[cur] !== cur; i++) cur = red[cur];
  return cur;
};

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const opOrder = (a: KeepOp, b: KeepOp) => a.at - b.at || cmpStr(a.devId, b.devId) || cmpStr(a.opId, b.opId);

/** 这条操作现在能不能直接应用：清单在、清单字幕 = 操作看到的字幕 = 素材此刻的字幕。 */
const srtOk = (op: KeepOp, ctx: IngestCtx) => {
  const row = ctx.rows.get(op.videoId);
  return !!row && row.srt === op.srt && ctx.curSrt.get(op.videoId) === row.srt;
};

export interface PhoneOpsRead { phoneId: string; ops: KeepOp[]; etag?: string }

/** 读 etag 变了的手机回传文件，记下它们回报的收到版本 / 可离线片段 / 远端缺的片段；读不出、解析不了 = readFailed。 */
export async function readPhoneOps(st: KeepDesktopState, deps: KeepDesktopDeps, args: KeepRoundArgs, entries: readonly KeepRemoteEntry[]): Promise<PhoneOpsRead[] | null> {
  const out: PhoneOpsRead[] = [];
  for (const [phoneId, entry] of splitKeepEntries(entries).ops) {
    if (args.isStale()) return null;
    if (phoneId === args.devId) continue;
    const prev = st.phones[phoneId];
    if (prev && !prev.readFailed && entry.etag && prev.etag === entry.etag) continue;
    const failed = () => { st.phones[phoneId] = { ...(prev ?? { got: 0, have: [], at: 0 }), readFailed: true }; };
    let raw: string;
    try { raw = await deps.dav.getGz(keepOpsPath(phoneId)); } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      failed();
      continue;
    }
    const parsed = parseKeepOps(raw);
    if (!parsed || parsed.file.devId !== phoneId) { failed(); continue; }
    const f = parsed.file;
    st.phones[phoneId] = { got: f.got[args.devId] ?? 0, have: f.have, at: f.at, ...(f.miss?.length ? { miss: f.miss } : {}) };
    out.push({ phoneId, ops: f.ops, ...(entry.etag ? { etag: entry.etag } : {}) });
  }
  return out;
}

/** 一集的操作在一个事务里按顺序应用；返回 mismatch 的（要暂存）。抛错 = 事务失败。手机删掉的标记记进 st.phoneGone（墓碑用协议版本）。 */
async function applyVideo(deps: KeepDesktopDeps, args: KeepRoundArgs, st: KeepDesktopState, ctx: IngestCtx, vid: string, list: KeepOp[]): Promise<{ applied: number; mism: KeepOp[] }> {
  const covered = coveredBy(ctx.rows.get(vid)!.lines);
  const goneAt = goneMap(st.gone);
  let applied = 0;
  let mism: KeepOp[] = [];
  let removed: KeepOp[] = [];
  await deps.editMarks(vid, (items, vers, rowSrt) => {
    applied = 0; mism = []; removed = [];
    if (rowSrt && rowSrt !== ctx.curSrt.get(vid)) { mism = [...list]; return null; } // 标记行还挂在别的字幕上
    let cur = items, wrote = false;
    const v: KeepVers = { ...vers };
    for (const op of list) {
      const r = applyKeepOp(cur, op, { covered, gone: goneAt(vid, op.markId), localDev: args.devId, ver: v[op.markId] });
      if (r.outcome === 'mismatch') { mism.push(op); continue; }
      if (r.outcome === 'applied') { cur = r.items; applied++; wrote = true; if (op.kind === 'remove') removed.push(op); }
      if (r.ver) { v[op.markId] = r.ver; wrote = true; }
    }
    return wrote ? { items: cur, vers: v } : null;
  });
  if (removed.length) {
    const pg = { ...(st.phoneGone ?? {}) };
    for (const op of removed) {
      const k = `${vid}|${op.markId}`, had = pgVer(pg[k]);
      if (!had || cmpVer(had, { at: op.at, dev: op.devId }) < 0) pg[k] = { at: op.at, dev: op.devId };
    }
    st.phoneGone = pg;
  }
  return { applied, mism };
}

export interface IngestResult { applied: number; staged: number; ok: boolean; full: boolean }

/**
 * 应用同轮所有手机的新操作；全部成功才改 st（水位 / 已见 / 暂存），任何一集写失败 = 什么都不改（下轮整份重收，幂等）。
 * 暂存的两个入口（字幕先就对不上 / 事务里才发现对不上）都受 500 上限：放不下的不进已见；
 * 每台手机的水位 = 从上次水位起连续已处理（应用 / 暂存 / 判旧）的最后一条。full = 有没放下的（调用方别缓存回传文件 etag）。
 */
export async function ingestOps(st: KeepDesktopState, deps: KeepDesktopDeps, args: KeepRoundArgs, files: readonly PhoneOpsRead[], ctx: IngestCtx): Promise<IngestResult> {
  const seen = new Set(st.seen);
  const stream = files.flatMap(f => f.ops.filter(o => o.to === args.devId && o.at > (st.opsApplied[f.phoneId] ?? 0)).map(op => ({ op, phone: f.phoneId })));
  stream.sort((a, b) => opOrder(a.op, b.op));
  const staged = [...st.staged];
  const done = new Set<string>();
  const byVideo = new Map<string, KeepOp[]>();
  let full = false, nStaged = 0;
  const stage = (o: KeepOp) => {
    if (staged.length >= STAGED_CAP) { full = true; return false; }
    staged.push(o); nStaged++; done.add(o.opId);
    return true;
  };
  for (const { op } of stream) {
    if (seen.has(op.opId) || done.has(op.opId)) continue;
    const o = { ...op, videoId: resolveId(op.videoId, ctx.red) };
    if (!srtOk(o, ctx)) { if (!stage(o)) break; } // 放不下：这条和之后的都不确认
    else byVideo.set(o.videoId, [...(byVideo.get(o.videoId) ?? []), o]);
  }
  let applied = 0;
  const mism: KeepOp[] = [];
  for (const [vid, list] of byVideo) {
    try {
      const r = await applyVideo(deps, args, st, ctx, vid, list);
      applied += r.applied;
      const bad = new Set(r.mism.map(o => o.opId));
      list.forEach(o => { if (!bad.has(o.opId)) done.add(o.opId); });
      mism.push(...r.mism);
    } catch (e) {
      console.warn('sync: keep ops apply failed', vid, errStr(e));
      return { applied, staged: 0, ok: false, full: false };
    }
  }
  for (const o of mism.sort(opOrder)) stage(o); // 放不下的不进已见，下轮重收
  const water: Record<string, number> = { ...st.opsApplied };
  const stopped = new Set<string>(); // 遇到第一条没处理的，这台手机的水位就停在它前面
  for (const { op, phone } of stream) {
    if (stopped.has(phone)) continue;
    if (seen.has(op.opId) || done.has(op.opId)) water[phone] = Math.max(water[phone] ?? 0, op.at);
    else stopped.add(phone);
  }
  st.staged = staged;
  st.opsApplied = water;
  st.seen = [...st.seen, ...done].slice(-SEEN_CAP);
  st.stagedFull = full || staged.length > STAGED_CAP;
  return { applied, staged: nStaged, ok: true, full };
}

/** 暂存的操作：字幕又都对上了才应用（同一集一个事务）；30 天后丢掉（文档写明）。 */
export async function retryStaged(st: KeepDesktopState, deps: KeepDesktopDeps, args: KeepRoundArgs, ctx: IngestCtx): Promise<number> {
  const keep: KeepOp[] = [];
  const byVideo = new Map<string, KeepOp[]>();
  for (const op of [...st.staged].sort(opOrder)) {
    if (op.at < args.now - STAGED_KEEP_MS) continue;
    if (!srtOk(op, ctx)) { keep.push(op); continue; }
    byVideo.set(op.videoId, [...(byVideo.get(op.videoId) ?? []), op]);
  }
  let applied = 0;
  for (const [vid, list] of byVideo) {
    try {
      const r = await applyVideo(deps, args, st, ctx, vid, list);
      applied += r.applied;
      keep.push(...r.mism);
    } catch { keep.push(...list); }
  }
  st.staged = keep.sort(opOrder);
  st.stagedAt = args.now;
  return applied;
}

type PgVal = NonNullable<KeepDesktopState['phoneGone']>[string];
/** phoneGone 的一条（旧进度只存 at 数字，没有 dev）。 */
const pgVer = (x: PgVal | undefined) => (x === undefined ? null : typeof x === 'number' ? { at: x, dev: undefined } : x);

/**
 * 发布时新发现的墓碑里，手机 remove 删掉的那些改用那条操作的协议版本 (at, devId)——但只在电脑版本表里这条此刻仍是同一个手机墓碑时：
 * 电脑本机之后重新标记 / 删除过（localVerTouch 改了版本表）、或版本表读不出 → 用发现时刻（偏向删）。
 */
export async function phoneGoneVers(st: KeepDesktopState, deps: KeepDesktopDeps, added: KeepGone[]): Promise<KeepGone[]> {
  const pg = st.phoneGone ?? {};
  const vids = [...new Set(added.filter(g => pg[`${g.v}|${g.m}`] !== undefined).map(g => g.v))];
  const vers = new Map<string, KeepVers | null>();
  for (const vid of vids) {
    let got: KeepVers | null = null;
    try { await deps.editMarks(vid, (_items, v) => { got = { ...v }; return null; }); } catch (e) { console.warn('sync: keep vers read failed', vid, errStr(e)); got = null; }
    vers.set(vid, got);
  }
  return added.map(g => {
    const p = pgVer(pg[`${g.v}|${g.m}`]);
    const cur = p ? vers.get(g.v)?.[g.m] : undefined;
    if (!p || !cur?.del || cur.at !== p.at || (p.dev !== undefined && cur.dev !== p.dev) || cur.dev === LAST_DEV) return g;
    return { ...g, at: cur.at, dev: cur.dev };
  });
}
