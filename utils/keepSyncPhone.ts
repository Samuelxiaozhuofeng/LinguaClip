// 手机（安卓）这边一轮「接收电脑保留的原声」（docs/keep-audio.md §8）：只动当前同步目标的副本与操作（别的目标原样留着）→
// 电脑从 devices/ 消失就收起它的副本（复习卡还要用的条目留着）→ 比 ETag 严格读清单（坏 / 未知版本 / at 不新都不动旧副本；
// 换新版时旧版先挂着）→ 下载缺的片段（.part → sha256 + 解码时长校验 → 安全发布；失败留旧副本、记原因、退避重试）→
// 新版收齐才回收旧版（被替下的行里复习卡还要用的跨版本留着）→ 按所有目标的引用并集清掉同步下载、没人要的片段（备份恢复来的、复习卡要用的不碰）→
// 回传本机标记操作 + 收到的清单版本 + 已可离线的片段 + 网盘上找不到的片段。依赖全部注入。
import { bumpTs } from './syncClock';
import { KEEP_SYNC_V, keepManifestPath, keepOpsPath, keepSegPath, parseKeepManifest, splitKeepEntries, stableHash, type KeepOp } from './keepSyncCodec';
import { copiesHeld, holdOnReplace, pruneHeld, type HeldParts } from './keepPhoneView';
import {
  backoffMs, KEEP_MAX_BYTES_PER_ROUND, KEEP_MAX_FILES_PER_ROUND,
  type KeepCopy, type KeepPhoneDeps, type KeepPhoneFiles, type KeepRoundArgs,
} from './keepSyncTypes';

const errStr = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type KeepDlErr = 'notfound' | 'nospace' | 'corrupt' | 'decode' | 'network' | 'other';
/** 下载失败的原因归类（界面按它说人话）。 */
export function keepDlErr(e: unknown): KeepDlErr {
  const m = errStr(e);
  if (m === 'sync:notfound') return 'notfound';
  if (/no space|os error 28|enospc|disk full/i.test(m)) return 'nospace';
  if (m.startsWith('sync:corrupt') || m.startsWith('keep:hash')) return 'corrupt';
  if (m.startsWith('keep:decode')) return 'decode';
  if (m.startsWith('sync:network') || m === 'sync:ratelimit') return 'network';
  return 'other';
}

export interface PhoneRoundResult { read: number; downloaded: number; failed: number; removed: number; published: boolean; collapsed: number }

export interface KeepWant { from: string; sha256: string; bytes: number; dur: number }
/** 副本里每个片段（去重）要从哪台电脑拉、至少要解出多长（共用文件的逻辑段取最长）；用户删了本地下载的素材不算。 */
export function wantedSegs(copies: readonly KeepCopy[], skip: readonly string[]): Map<string, KeepWant> {
  const out = new Map<string, KeepWant>();
  const skipSet = new Set(skip);
  for (const c of copies) {
    if (c.retired) continue;
    for (const it of c.manifest?.items ?? []) {
      if (skipSet.has(it.videoId)) continue;
      for (const s of it.segs) {
        const had = out.get(s.file);
        if (!had) out.set(s.file, { from: c.from, sha256: s.sha256, bytes: s.bytes, dur: s.to - s.from });
        else had.dur = Math.max(had.dur, s.to - s.from);
      }
    }
  }
  return out;
}

/** 本机待回传操作里（只看这个同步目标的副本），电脑已收下的（opsApplied 水位）或目标电脑已收起的，可以丢了。 */
export function pruneOps(ops: readonly KeepOp[], copies: readonly KeepCopy[], me: string): KeepOp[] {
  const byFrom = new Map(copies.map(c => [c.from, c]));
  return ops.filter(op => {
    const c = byFrom.get(op.to);
    if (!c || c.retired) return false;
    const water = c.manifest?.opsApplied[me] ?? 0;
    return op.at > water;
  });
}

const sameHeld = (a: HeldParts, b: HeldParts) =>
  JSON.stringify([a.held ?? {}, a.cardHeld ?? {}]) === JSON.stringify([b.held ?? {}, b.cardHeld ?? {}]);
const hasHeld = (p: HeldParts) => !!(Object.keys(p.held ?? {}).length || Object.keys(p.cardHeld ?? {}).length);

export async function phoneKeepRound(args: KeepRoundArgs, deps: KeepPhoneDeps): Promise<PhoneRoundResult> {
  const res: PhoneRoundResult = { read: 0, downloaded: 0, failed: 0, removed: 0, published: false, collapsed: 0 };
  const { dav, store } = deps;
  const T = args.targetKey;
  let entries = args.keepEntries;
  if (!entries) {
    try { entries = await dav.list('keep'); } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      if (errStr(e) !== 'sync:notfound') return res;
      entries = [];
    }
  }
  const split = splitKeepEntries(entries);
  const mine = async () => (await store.copies()).filter(c => c.target === T);

  // 1) 这个目标里电脑的 devices/ 快照没了 → 收起它的副本（仿看图学词）；复习卡可能还要用的条目先留着（第 3 步再按卡筛）。
  for (const c of await mine()) {
    if (c.retired || args.deviceIds.has(c.from)) continue;
    const parts = holdOnReplace(c, [], await store.files());
    if (hasHeld(parts)) await store.putCopy({ from: c.from, target: T, at: c.at, manifest: null, ...parts, retired: true });
    else await store.removeCopy(T, c.from);
    res.collapsed++;
  }

  // 2) 读有变化的电脑清单（换新版时上一版挂到 held，等新版收齐）
  for (const [from, e] of split.manifests) {
    if (args.isStale()) return res;
    if (from === args.devId || !args.deviceIds.has(from)) continue;
    const cur = (await mine()).find(c => c.from === from) ?? null;
    if (cur && !cur.retired && !cur.readFailed && e.etag && cur.etag === e.etag) continue;
    const base: KeepCopy = cur ?? { from, target: T, at: 0, manifest: null };
    let raw: string;
    try { raw = await dav.getGz(keepManifestPath(from)); } catch (err) {
      if (args.isAuthErr(errStr(err))) throw err;
      await store.putCopy({ ...base, readFailed: keepDlErr(err) });
      continue;
    }
    const m = parseKeepManifest(raw);
    if (!m || m.devId !== from) { await store.putCopy({ ...base, readFailed: 'bad' }); continue; }
    if (cur && !cur.retired && m.at <= cur.at) {
      await store.putCopy({ ...cur, etag: e.etag ?? undefined, readFailed: undefined });
      continue;
    }
    await store.putCopy({ from, target: T, etag: e.etag ?? undefined, at: m.at, manifest: m, ...holdOnReplace(cur, m.items, await store.files()) });
    res.read++;
  }
  const copies = (await mine()).filter(c => !c.retired);

  // 3) 下载缺的片段（解码出来的时长要覆盖声明区间）
  const files: KeepPhoneFiles = await store.files();
  let local: Set<string> | null = null;
  try { local = new Set(await deps.localFiles()); } catch (e) { console.warn('sync: kept-audio list failed', errStr(e)); }
  if (local) for (const n of Object.keys(files.ok)) if (!local.has(n)) delete files.ok[n];
  const want = wantedSegs(copies, files.skip);
  for (const n of Object.keys(files.failed)) if (!want.has(n) || files.ok[n]) delete files.failed[n];
  const missing = [...want.entries()].filter(([n]) => !files.ok[n] && (args.manual || !(files.failed[n]?.next > args.now)));
  if (local && missing.length && await dav.netOk().catch(() => false)) {
    let count = 0, bytes = 0;
    for (const [name, w] of missing) {
      if (args.isStale()) break;
      if (count >= KEEP_MAX_FILES_PER_ROUND || (count > 0 && bytes + w.bytes > KEEP_MAX_BYTES_PER_ROUND)) break;
      count++; bytes += w.bytes;
      try {
        await dav.download(keepSegPath(w.from, name), name, w.sha256, w.dur);
        files.ok[name] = { sha256: w.sha256, at: args.now };
        delete files.failed[name];
        res.downloaded++;
      } catch (e) {
        if (args.isAuthErr(errStr(e))) throw e;
        const fails = (files.failed[name]?.fails ?? 0) + 1;
        files.failed[name] = { fails, next: args.now + backoffMs(fails), err: keepDlErr(e) };
        res.failed++;
        if (keepDlErr(e) === 'nospace' || keepDlErr(e) === 'network') break;
      }
    }
  }

  // 3.5) 整理挂着的旧版 / 为卡留的条目：新版收齐的丢旧版；为卡留的只留本机复习卡还要用的（读不出卡 = 全留）
  if (local) {
    const withHeld = (await mine()).filter(hasHeld);
    const cards = withHeld.length ? await deps.cards().catch(() => null) : null; // 读不出 = 挂着的、为卡留的全留
    for (const c of withHeld) {
      const parts = pruneHeld(c, files, cards);
      if (c.retired && !hasHeld(parts)) await store.removeCopy(T, c.from);
      else if (!sameHeld(parts, c)) await store.putCopy({ ...c, ...parts });
    }
  }

  // 4) 清掉同步下载、已没有任何副本（所有目标）要的片段；备份恢复来的 / 读不出持有者时一个不删
  const other = await deps.otherHeld().catch(() => null);
  if (other && local) {
    const held = copiesHeld(await store.copies());
    const otherSet = new Set(other);
    const drop = Object.keys(files.ok).filter(n => !held.has(n) && !otherSet.has(n));
    if (drop.length) {
      try { await deps.removeFiles(drop); drop.forEach(n => delete files.ok[n]); res.removed = drop.length; } catch (e) { console.warn('sync: kept-audio gc failed', errStr(e)); }
    }
  }
  files.skip = (await store.files()).skip; // 界面这期间可能刚「删掉下载」：以最新的为准
  await store.putFiles(files);
  if (args.isStale()) return res;

  // 5) 回传（这个目标）：本机操作（去掉已确认的）+ 收到的清单版本 + 可离线片段 + 网盘上找不到的片段
  const mineNow = await mine();
  const opsSt = await store.ops(T);
  const ops = pruneOps(opsSt.ops, mineNow, args.devId);
  const got = Object.fromEntries(copies.filter(c => c.manifest).map(c => [c.from, c.at]));
  const mineHeld = copiesHeld(copies);
  const have = Object.keys(files.ok).filter(n => mineHeld.has(n)).sort();
  const miss = [...want.keys()].filter(n => files.failed[n]?.err === 'notfound').sort();
  if (!copies.length && !ops.length && !split.ops.has(args.devId)) {
    if (opsSt.ops.length) await store.mutateOps(T, latest => ({ ...latest, ops: pruneOps(latest.ops, mineNow, args.devId) }));
    return res;
  }
  const hash = stableHash(JSON.stringify({ ops, got, have, ...(miss.length ? { miss } : {}) }));
  if (hash !== opsSt.publishedHash || !split.ops.has(args.devId)) {
    const at = bumpTs(opsSt.lastAt, args.now);
    try {
      await dav.putGz(keepOpsPath(args.devId), JSON.stringify({ v: KEEP_SYNC_V, devId: args.devId, at, ops, got, have, ...(miss.length ? { miss } : {}) }));
      // 发布期间界面可能又记了新操作：以最新的为准，只去掉已确认的。
      await store.mutateOps(T, latest => ({ ops: pruneOps(latest.ops, mineNow, args.devId), lastAt: at, publishedHash: hash }));
      res.published = true;
    } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      console.warn('sync: keep ops publish failed', errStr(e));
    }
  } else if (ops.length !== opsSt.ops.length) {
    await store.mutateOps(T, latest => ({ ...latest, ops: pruneOps(latest.ops, mineNow, args.devId) }));
  }
  return res;
}
