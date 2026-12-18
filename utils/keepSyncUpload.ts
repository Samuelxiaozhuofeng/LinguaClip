// 电脑把原声片段传上网盘（docs/keep-audio.md §8 第 3 步）：先按需核对远端 keep/<devId>/ 里真有哪些（每天一次 / 手动同步 /
// 手机报了新的「网盘上找不到」），不在的从「已上传」里拿掉好重传；再传缺的（每轮 ≤30 个 / 60 MB，仅 Wi-Fi 设置、失败退避）。
import { keepSegPath, stableHash } from './keepSyncCodec';
import { backoffMs, KEEP_MAX_BYTES_PER_ROUND, KEEP_MAX_FILES_PER_ROUND, type KeepDesktopDeps, type KeepDesktopState, type KeepRemoteEntry, type KeepRoundArgs } from './keepSyncTypes';

const errStr = (e: unknown) => (e instanceof Error ? e.message : String(e));
const DAY = 24 * 3600_000;

/** 核对远端片段；返回 false = 本轮已过期。列目录失败（非「目录不存在」）= 这次不核对，什么都不改。 */
export async function verifyRemoteSegs(st: KeepDesktopState, deps: KeepDesktopDeps, args: KeepRoundArgs, uploaded: Set<string>): Promise<boolean> {
  if (!uploaded.size && !st.pendingDeletes.length) return true;
  const reported = [...new Set(Object.values(st.phones).flatMap(p => p.miss ?? []))].filter(n => uploaded.has(n)).sort();
  const missFp = reported.length ? stableHash(reported.join(',')) : '';
  const due = args.manual || args.now - (st.verifiedAt ?? 0) >= DAY || (missFp !== '' && missFp !== st.missFp);
  if (!due) return true;
  let names: Set<string>;
  try { names = new Set((await deps.dav.list(`keep/${args.devId}`)).map(e => e.name)); } catch (e) {
    if (args.isAuthErr(errStr(e))) throw e;
    if (errStr(e) !== 'sync:notfound') return !args.isStale();
    names = new Set();
  }
  for (const n of [...uploaded]) if (!names.has(n)) uploaded.delete(n);
  st.pendingDeletes = st.pendingDeletes.filter(p => names.has(p.name)); // 已经不在的不用再删
  st.verifiedAt = args.now;
  st.missFp = missFp;
  return !args.isStale();
}

/** 传缺的片段，返回传成功的个数；-1 = 本轮过期（调用方直接收手）。 */
export async function syncKeepSegs(st: KeepDesktopState, deps: KeepDesktopDeps, args: KeepRoundArgs, want: ReadonlyMap<string, number>, uploaded: Set<string>): Promise<number> {
  for (const k of Object.keys(st.failed)) if (!want.has(k) || uploaded.has(k)) delete st.failed[k];
  const missing = [...want.keys()].filter(n => !uploaded.has(n) && (args.manual || !(st.failed[n]?.next > args.now)));
  let done = 0;
  if (!missing.length || !(await deps.dav.netOk().catch(() => false))) return 0;
  let files = 0, bytes = 0;
  const fail = (name: string, err: string) => {
    const fails = (st.failed[name]?.fails ?? 0) + 1;
    st.failed[name] = { fails, next: args.now + backoffMs(fails), err };
  };
  for (const name of missing) {
    if (args.isStale()) return -1;
    const size = want.get(name)!;
    if (files >= KEEP_MAX_FILES_PER_ROUND || (files > 0 && bytes + size > KEEP_MAX_BYTES_PER_ROUND)) break;
    if (!(await deps.localHas(name).catch(() => false))) { fail(name, 'missing'); continue; }
    files++; bytes += size;
    try {
      await deps.dav.upload(keepSegPath(args.devId, name), name);
      uploaded.add(name); delete st.failed[name]; done++;
    } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      fail(name, errStr(e).slice(0, 120));
    }
  }
  return done;
}

/**
 * 早退探测（utils/syncKeepAudio.ts checkPendingKeepWork）的电脑侧纯判断：本机进度 + 列出的 keep/ 有没有要做的。
 * 除了新回传 / 待传片段，还有：远端清单 etag 不是核对过的、远端核对到期、上轮有可删的没删完、暂存满、暂存一天没重试。
 * sendOk = 发送名单读得出（读不出时那几步本来就不做，不拿它们当待办，免得永远不早退）。
 */
export function keepDesktopPending(
  st: KeepDesktopState, split: { ops: ReadonlyMap<string, KeepRemoteEntry>; manifests: ReadonlyMap<string, KeepRemoteEntry> },
  devId: string, now: number, sendOk = true,
): boolean {
  for (const [id, e] of split.ops) if (id !== devId && (!e.etag || st.phones[id]?.etag !== e.etag)) return true;
  if (st.stagedFull || (st.staged.length > 0 && now - (st.stagedAt ?? 0) >= DAY)) return true;
  if (!sendOk) return false;
  const up = new Set(st.uploaded);
  if (st.want.some(n => !up.has(n) && !(st.failed[n]?.next > now))) return true;
  const man = split.manifests.get(devId);
  if (man?.etag && st.publishedHash && man.etag !== st.manifestEtag) return true; // 网盘不给 etag：靠每日核对兜底
  if ((st.uploaded.length > 0 || st.pendingDeletes.length > 0) && now - (st.verifiedAt ?? 0) >= DAY) return true;
  return !!st.deleteMore;
}
