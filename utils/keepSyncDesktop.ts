// 电脑这边一轮「把保留的原声发到手机」（docs/keep-audio.md §8）：收手机回传的标记操作（utils/keepSyncIngest.ts，存住才确认）→
// 核对远端片段（每天 / 手动 / 手机报缺）→ 传缺的片段（每轮 ≤30 个 / 60 MB，仅 Wi-Fi 设置、失败退避）→ 发布清单（片段没传齐的集
// 继续发上次发布的版本；远端清单不见了强制重发）→ 不再被引用的远端片段等所有活跃手机确认收到新清单后才删（本轮一切可读才进）。
// 依赖全部注入（utils/keepSyncTypes.ts），零 Tauri。
import { parseSRT } from './srtParser';
import { bumpTs } from './syncClock';
import { segOfLine, uniqueBytes, type KeepAudioRow } from './keepAudioPure';
import { keepManifestHash, keepManifestPath, keepSegPath, KEEP_SYNC_V, parseKeepManifest, splitKeepEntries, type KeepManifest, type KeepSyncItem } from './keepSyncCodec';
import { diffGone, mergeGone } from './keepSyncMerge';
import { currentSrts, ingestOps, phoneGoneVers, readPhoneOps, retryStaged } from './keepSyncIngest';
import { syncKeepSegs, verifyRemoteSegs } from './keepSyncUpload';
import { KEEP_MAX_DELETES_PER_ROUND, KEEP_PHONE_ACTIVE_MS, type KeepDesktopDeps, type KeepDesktopState, type KeepRecordInfo, type KeepRoundArgs } from './keepSyncTypes';

const errStr = (e: unknown) => (e instanceof Error ? e.message : String(e));
const norm = (t: string) => t.normalize('NFC').replace(/\s+/g, ' ').trim();

// clean = 网盘上的清单已是本机此刻该发的（发成功了或本来就没变，且远端确实有）。
export interface DesktopRoundResult {
  published: boolean; clean: boolean; uploaded: number; deleted: number; applied: number; staged: number;
  stagedFull?: boolean; // 暂存满：有手机操作没被确认（设置页提示）
  authBad?: boolean;    // 发送名单读不出：没上传、没发布、没删
  stateBad?: boolean;   // 发送进度读不出：本轮什么都没做
}

/** 一集的清单条目（字幕行序号能算就带上，手机据此只在真正相邻时显示前后句）。 */
export function buildKeepItem(row: KeepAudioRow, rec: KeepRecordInfo, marks: KeepSyncItem['marks']): KeepSyncItem | null {
  const lines = row.lines.filter(l => !l.lost);
  if (!lines.length) return null;
  const files = new Set(lines.map(l => l.file));
  const sorted = rec.subtitleText ? parseSRT(rec.subtitleText).map((l, i) => ({ l, i })).sort((a, b) => a.l.startTime - b.l.startTime || a.i - b.i) : [];
  const idxOf = (start: number, text: string) => {
    const k = sorted.findIndex(s => Math.abs(s.l.startTime - start) <= 0.02 && norm(s.l.text) === norm(text));
    return k >= 0 ? k : undefined;
  };
  return {
    videoId: row.videoId, title: rec.displayName || row.media.name, ...(rec.lang ? { lang: rec.lang } : {}), srt: row.srt, dur: row.media.dur,
    marks: [...marks].sort((a, b) => a.start - b.start),
    lines: [...lines].sort((a, b) => a.start - b.start).map(l => {
      const idx = idxOf(l.start, l.text);
      const seg = segOfLine(row.segs, l);
      return { start: l.start, end: l.end, text: l.text, file: l.file, ...(seg ? { seg: seg.cutKey } : {}), ...(idx !== undefined ? { idx } : {}) };
    }),
    segs: row.segs.filter(s => files.has(s.file)).map(s => ({ file: s.file, sha256: s.sha256, bytes: s.bytes, from: s.from, to: s.to, id: s.cutKey })),
  };
}

/**
 * 删远端片段的门：对端快照都读得出；要确认的手机 = 主快照 30 天内活跃的安卓 ∪ 回传文件 30 天内写过的手机；
 * 网盘上有回传文件却读不出 / 身份不明的手机 → 一律不删；每台要确认的都回报收到了 since 那版（或更新的）清单。
 */
export function deleteAllowed(st: KeepDesktopState, args: KeepRoundArgs, since: number, opsIds: ReadonlySet<string> = new Set()): boolean {
  if (args.peersIncomplete) return false;
  const cut = args.now - KEEP_PHONE_ACTIVE_MS;
  const must = new Set(args.peers.filter(p => p.platform === 'android' && Math.max(p.exportedAt || 0, p.lastMergedAt || 0) >= cut).map(p => p.devId));
  for (const id of opsIds) {
    if (id === args.devId) continue;
    const s = st.phones[id];
    if (!s || s.readFailed) return false;
    if (s.at >= cut) must.add(id);
  }
  return [...must].every(id => {
    const s = st.phones[id];
    return !!s && !s.readFailed && s.got >= since;
  });
}

/** 网盘上本机的清单：解析好的 / null（不在、解析不了、不是本机的）/ 'error'（读失败，未知）。 */
async function readOwnManifest(deps: KeepDesktopDeps, args: KeepRoundArgs): Promise<KeepManifest | null | 'error'> {
  let raw: string;
  try { raw = await deps.dav.getGz(keepManifestPath(args.devId)); } catch (e) {
    if (args.isAuthErr(errStr(e))) throw e;
    return errStr(e) === 'sync:notfound' ? null : 'error';
  }
  const m = parseKeepManifest(raw);
  return m && m.devId === args.devId ? m : null;
}

/** 发布用的条目：片段齐了发新版；没齐但上次发布过、那版片段还都在网盘上 → 继续发那版（标记用此刻的）。 */
function publishable(desired: readonly KeepSyncItem[], uploaded: ReadonlySet<string>, pub: KeepDesktopState['pub']): KeepSyncItem[] {
  const out: KeepSyncItem[] = [];
  for (const it of desired) {
    if (it.segs.every(s => uploaded.has(s.file))) { out.push(it); continue; }
    const prev = pub?.[it.videoId];
    if (prev && prev.segs.every(s => uploaded.has(s.file))) out.push({ ...prev, title: it.title, marks: it.marks });
  }
  return out;
}

export async function desktopKeepRound(args: KeepRoundArgs, deps: KeepDesktopDeps): Promise<DesktopRoundResult> {
  const res: DesktopRoundResult = { published: false, clean: false, uploaded: 0, deleted: 0, applied: 0, staged: 0 };
  const { dav } = deps;
  const st = deps.loadState(args.targetKey);
  if (!st) { res.stateBad = true; return res; } // 读坏不拿空进度重来（不覆盖，设置页可显式重置）
  const exclude = deps.exclude();
  if (!exclude) res.authBad = true;
  let rowsRes: { rows: KeepAudioRow[]; unknown: string[] };
  try { rowsRes = await deps.readRows(); } catch (e) { console.warn('sync: keep rows unreadable', errStr(e)); return res; }
  const rows = new Map(rowsRes.rows.map(r => [r.videoId, r]));
  const recList = await deps.records();
  const recs = new Map(recList.map(r => [r.id, r]));

  // 1) 手机回传：同轮全部手机的操作合起来按确定性顺序应用；存住了才发布（发布 = 确认）
  let entries = args.keepEntries;
  if (!entries) {
    try { entries = await dav.list('keep'); } catch (e) {
      if (args.isAuthErr(errStr(e))) throw e;
      if (errStr(e) !== 'sync:notfound') return res;
      entries = [];
    }
  }
  const opsIds = new Set(splitKeepEntries(entries).ops.keys());
  const ctx = { rows, red: await deps.redirects().catch(() => ({} as Record<string, string>)), curSrt: currentSrts(recList, rows) };
  const read = await readPhoneOps(st, deps, args, entries);
  if (!read) return res;
  const ing = await ingestOps(st, deps, args, read, ctx);
  res.applied += ing.applied; res.staged += ing.staged;
  // 暂存满（有操作没放下）= 不记这些回传文件的 etag：下轮照读，队列腾空后自然收剩下的
  if (ing.ok && !ing.full) for (const f of read) if (f.etag) st.phones[f.phoneId] = { ...st.phones[f.phoneId], etag: f.etag };
  res.applied += await retryStaged(st, deps, args, ctx);
  if (st.stagedFull) res.stagedFull = true;
  if (!deps.saveState(args.targetKey, st)) { console.warn('sync: keep state save failed; not confirming ops'); return res; }
  if (args.isStale() || !exclude) return res;

  // 2) 想发的素材（清单读不出的集不发；标记读不出就整份清单本轮不发，免得手机以为标记被删）
  const ex = new Set(exclude);
  const desired: KeepSyncItem[] = [];
  let marksOk = true;
  for (const row of rowsRes.rows) {
    const rec = recs.get(row.videoId);
    if (row.orphan || !rec || ex.has(row.videoId)) continue;
    const m = await deps.readMarks(row.videoId).catch(() => ({ status: 'error', marks: [] }));
    if (m.status !== 'ok') { marksOk = false; continue; }
    const item = buildKeepItem(row, rec, m.marks);
    if (item) desired.push(item);
  }
  const want = new Map<string, number>();
  desired.forEach(it => it.segs.forEach(s => want.set(s.file, s.bytes)));

  // 3) 核对远端片段 + 传缺的
  const uploaded = new Set(st.uploaded);
  if (!(await verifyRemoteSegs(st, deps, args, uploaded))) return res;
  // 排着要删、又被要回来的：远端还在，直接算已上传。
  st.pendingDeletes = st.pendingDeletes.filter(p => (want.has(p.name) ? (uploaded.add(p.name), false) : true));
  res.uploaded = await syncKeepSegs(st, deps, args, want, uploaded);
  if (res.uploaded < 0) return res; // 本轮过期
  st.uploaded = [...uploaded];
  st.want = [...want.keys()];
  st.items = Object.fromEntries(desired.map(it => {
    const files = [...new Set(it.segs.map(s => s.file))]; // 多段共用一个文件：按去重后的文件计数
    return [it.videoId, { segs: files.length, bytes: uniqueBytes(it.segs), ready: files.every(f => uploaded.has(f)), files }];
  }));
  deps.saveState(args.targetKey, st);
  if (args.isStale()) return res;

  // 4) 发布清单
  const allReadable = marksOk && rowsRes.unknown.length === 0;
  if (allReadable) {
    const items = publishable(desired, uploaded, st.pub);
    const curMarks = Object.fromEntries(items.map(it => [it.videoId, it.marks.map(m => m.id)]));
    const prevPresent = Object.fromEntries(Object.entries(st.lastMarks).filter(([v]) => v in curMarks));
    const at = bumpTs(st.lastAt, args.now);
    // 手机 remove 删掉的标记，墓碑用那条操作的协议版本（与到达顺序无关；本机之后改过就失效）；本机删的用发现时刻
    const added = await phoneGoneVers(st, deps, diffGone(prevPresent, curMarks, at, args.devId));
    const gone = mergeGone(st.gone, added, curMarks, args.now);
    const body = { opsApplied: { ...st.opsApplied }, gone, items };
    const hash = keepManifestHash(body);
    const remote = splitKeepEntries(entries).manifests.get(args.devId);
    // 内容没变也核对远端清单：etag 缺 / 与核对过的不同 → 重读；不是本机上次发布的那版（at 或内容哈希不同：回滚 / 改写 / 坏）→ 重新发布
    let force = !remote, unknown = false;
    if (remote && hash === st.publishedHash && (!remote.etag || remote.etag !== st.manifestEtag)) {
      const r = await readOwnManifest(deps, args);
      if (r === 'error') unknown = true;
      else if (r === null || r.at !== st.lastAt || keepManifestHash(r) !== st.publishedHash) force = true; // 同 at 不同内容也算被改写
      else if (remote.etag) st.manifestEtag = remote.etag;
    }
    if (!unknown && (hash !== st.publishedHash || force)) {
      const manifest: KeepManifest = { v: KEEP_SYNC_V, devId: args.devId, at, ...body };
      try {
        await dav.putGz(keepManifestPath(args.devId), JSON.stringify(manifest));
        Object.assign(st, { publishedHash: hash, lastAt: at, lastMarks: curMarks, gone, phoneGone: {}, manifestEtag: undefined });
        res.published = true;
      } catch (e) {
        if (args.isAuthErr(errStr(e))) throw e;
        console.warn('sync: keep manifest publish failed', errStr(e));
      }
    }
    res.clean = !unknown && hash === st.publishedHash && (res.published || !force);
    if (res.clean) {
      st.pub = Object.fromEntries(items.map(it => [it.videoId, { ...it, marks: [] }]));
      // 网盘上的清单已不引用、本机也不再想发的片段 → 排队删（since = 不含它的那版清单）。
      const referenced = new Set(items.flatMap(it => it.segs.map(s => s.file)));
      for (const n of [...uploaded]) {
        if (!want.has(n) && !referenced.has(n)) { uploaded.delete(n); st.pendingDeletes.push({ name: n, since: st.lastAt }); }
      }
      st.uploaded = [...uploaded];
    }
    deps.saveState(args.targetKey, st);
  }
  if (args.isStale()) return res;

  // 5) 远端清理：本轮清单 / 标记 / 名单都读得出、远端清单与本机一致，且全部要确认的手机都确认了才删；删失败下轮再来
  if (res.clean && allReadable) {
    const allowed = st.pendingDeletes.filter(p => deleteAllowed(st, args, p.since, opsIds));
    // 真删之前再读一次远端清单：必须是本机上次发布的那版、且不引用待删片段（不然这轮一个不删）
    const r = allowed.length ? await readOwnManifest(deps, args) : null;
    const refs = r && r !== 'error' && r.at === st.lastAt ? new Set(r.items.flatMap(it => it.segs.map(sg => sg.file))) : null;
    let left = allowed.length > 0 && !refs;
    for (const p of refs ? allowed : []) {
      if (args.isStale() || res.deleted >= KEEP_MAX_DELETES_PER_ROUND) { left = true; break; }
      if (refs!.has(p.name)) continue; // 本机这版还引用它（不该发生）：不删，也不当没删完
      try {
        await dav.del(keepSegPath(args.devId, p.name));
        st.pendingDeletes = st.pendingDeletes.filter(x => x.name !== p.name);
        res.deleted++;
      } catch (e) {
        if (args.isAuthErr(errStr(e))) throw e;
        left = true;
      }
    }
    st.deleteMore = left || undefined;
    deps.saveState(args.targetKey, st);
  }
  return res;
}
