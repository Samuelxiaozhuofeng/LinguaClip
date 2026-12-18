// 「已保存原声」的显式管理与清理（docs/keep-audio.md §7）：设置页列出每集占用、删一集（先删清单行，再只删没人持有的片段）、
// 「清理没人用的文件」（持有者任一读不出 = 整次不清）；删除素材时清单改 orphan 或随集删除。kept-audio/ 没有任何自动清扫。
import { backupKeptAudio, keepAudioList, keepAudioIdent, keepAudioRemove } from './desktop';
import { deleteKeepAudio, KeepAudioError, loadKeepAudio, orphanKeepAudio, readAllKeepAudio, type KeepAudioRow } from './keepAudioStore';
import { keepJobFiles } from './keepAudioJobs';
import { exclusiveFiles, keptHolders, orphanFiles } from './keepAudioRefs';
import { coveredLine, originalVerdict } from './keepAudioCapsPure';
import { originalCheck } from './keepAudioCaps';
import { getAllVideosFromDB } from './fileSystemAccess';
import { getAllCards } from './review';
import { loadWatchMarks } from './watchMarks';
import { rowFiles, visualOf } from './keepVisual';

// 同步待收发名单（第 5 阶段登记）：返回 null / 抛错 = 读不出 → 这次一个文件都不删。
type Holder = () => Promise<readonly string[] | null>;
const syncHolders = new Set<Holder>();
export const registerKeptAudioHolder = (fn: Holder): (() => void) => {
  syncHolders.add(fn);
  return () => { syncHolders.delete(fn); };
};

async function syncHeld(): Promise<string[] | null> {
  const out: string[] = [];
  for (const fn of syncHolders) {
    const list = await fn().catch(e => { console.error('[keepAudio] sync holder:', e); return null; });
    if (!list) return null;
    out.push(...list);
  }
  return out;
}

/** 此刻所有持有者（清单、备份 manifest、任务日志、同步名单）；任一读不出 → { unknown: 哪一项 }。 */
export async function readKeptHolders(): Promise<{ held: Set<string> } | { unknown: string }> {
  let all: Awaited<ReturnType<typeof readAllKeepAudio>>;
  try { all = await readAllKeepAudio(); } catch (e) { console.error('[keepAudio] holders:', e); return { unknown: 'rows' }; }
  const backups = await backupKeptAudio().catch(e => { console.error('[keepAudio] backup refs:', e); return null; });
  let jobs: string[] | null;
  try { jobs = keepJobFiles(); } catch (e) { console.error('[keepAudio] job log:', e); jobs = null; }
  return keptHolders({ rows: all.rows, unknownRows: all.unknown.length, backups, jobs, sync: await syncHeld() });
}

export interface KeptEpisode {
  videoId: string; title: string; lines: number; segs: number; bytes: number;
  path: string | null;
  orig: 'ok' | 'gone' | 'swapped'; // 原片此刻在且就是清单的原片 / 不在 / 路径上是别的文件（会话缓存的核对，列表展示用）
  gone: boolean;  // 素材记录已删（orphan 或记录不在）：留给复习卡
  row: KeepAudioRow;
}

/** 设置页列表：每集占用；清单读不出的集单列（不给删）。读清单库失败直接抛。 */
export async function listKeptEpisodes(): Promise<{ episodes: KeptEpisode[]; unknown: { videoId: string; title: string }[] }> {
  const all = await readAllKeepAudio();
  const videos = await getAllVideosFromDB().catch(() => []);
  const byId = new Map(videos.map(v => [v.id, v]));
  const episodes = await Promise.all(all.rows.map(async row => {
    const rec = byId.get(row.videoId);
    const files = new Map([...row.segs.map(s => [s.file, s.bytes] as const), ...(visualOf(row)?.items.map(i => [i.file, i.bytes] as const) ?? [])]);
    return {
      videoId: row.videoId, title: rec?.displayName || row.media.name, row,
      lines: row.lines.filter(l => !l.lost).length, segs: new Set(row.segs.map(s => s.file)).size, bytes: [...files.values()].reduce((a, b) => a + b, 0),
      path: rec?.videoPath ?? null,
      orig: rec?.videoPath ? await originalCheck(row.videoId, rec.videoPath) : 'gone' as const,
      gone: !!row.orphan || !rec,
    };
  }));
  episodes.sort((a, b) => b.bytes - a.bytes || a.title.localeCompare(b.title));
  return { episodes, unknown: all.unknown.map(id => ({ videoId: id, title: byId.get(id)?.displayName || id })) };
}

/**
 * 删除确认前「原片还能照常播放吗」的现场核对（不用会话缓存）：重新探测并比大小与首尾哈希。只有 ok 才能对用户说「原片还在、照常能播放」；
 * 换了文件 / 读不出 / 不支持都不承诺。
 */
export async function originalFresh(row: KeepAudioRow, path: string | null): Promise<'ok' | 'gone' | 'swapped' | 'unknown'> {
  if (!path) return 'gone';
  const probe = await keepAudioIdent(path).catch(e => ({ error: String(e instanceof Error ? e.message : e) }));
  return originalVerdict(row.media, probe);
}

/** 删掉这集原声会让多少条标记、多少张卡（自己没有片段的）在原片不在时没有声音；-1 = 读不出。 */
export async function keptImpact(row: KeepAudioRow): Promise<{ marks: number; cards: number }> {
  const marks = await loadWatchMarks(row.videoId).then(
    m => (m.status === 'ok' ? m.marks.filter(x => coveredLine(row, x.start, x.end, x.text)).length : -1), () => -1);
  const cards = await getAllCards().then(
    cs => cs.filter(c => c.videoId === row.videoId && !c.clip && coveredLine(row, c.start, c.end, c.text)).length, () => -1);
  return { marks, cards };
}

export type DropResult =
  | { status: 'ok'; removed: number; held: number; filesUnknown?: string }
  | { status: 'none' | 'stale' | 'unknown'; why?: string };

/**
 * 删一集的原声：先删清单行（读到后被改过 = stale，不删），再按持有者只删没人用的片段；
 * 持有者读不出 → 只删了清单行，文件全留着（之后「清理没人用的文件」会处理）。
 */
export async function dropKeptEpisode(videoId: string, expectUpdatedAt: number): Promise<DropResult> {
  const load = await loadKeepAudio(videoId);
  if (load.status === 'none') return { status: 'none' };
  if (load.status === 'unknown') return { status: 'unknown', why: load.why };
  if (load.row.updatedAt !== expectUpdatedAt) return { status: 'stale' };
  try {
    if (!await deleteKeepAudio(videoId, expectUpdatedAt)) return { status: 'none' };
  } catch (e) {
    if (e instanceof KeepAudioError && (e.code === 'stale' || e.code === 'unknown')) return { status: e.code, why: e.message };
    throw e;
  }
  const holders = await readKeptHolders();
  const files = new Set(rowFiles(load.row)).size;
  if ('unknown' in holders) return { status: 'ok', removed: 0, held: files, filesUnknown: holders.unknown };
  const { drop, keep } = exclusiveFiles(load.row, holders.held);
  const removed = drop.length ? await keepAudioRemove(drop) : 0;
  return { status: 'ok', removed, held: keep.length };
}

export type OrphanPlan = { status: 'unknown'; why: string } | { status: 'ok'; names: string[]; bytes: number };

/** 「清理没人用的文件」：同时满足没人持有、超过 24 小时的 .m4a；任何一项读不出 = unknown（一个都不删）。 */
export async function planOrphanClean(now = Date.now()): Promise<OrphanPlan> {
  const holders = await readKeptHolders();
  if ('unknown' in holders) return { status: 'unknown', why: holders.unknown };
  let files: Awaited<ReturnType<typeof keepAudioList>>;
  try { files = await keepAudioList(); } catch (e) { console.error('[keepAudio] list:', e); return { status: 'unknown', why: 'list' }; }
  const names = orphanFiles(files, holders.held, now);
  const size = new Map(files.map(f => [f.name, f.bytes]));
  return { status: 'ok', names, bytes: names.reduce((n, f) => n + (size.get(f) ?? 0), 0) };
}

/** 真删之前再算一遍（期间可能有新清单 / 新备份引用了它们），只删两次都没人要的。 */
export async function cleanOrphanFiles(confirmed: readonly string[]): Promise<{ status: 'unknown'; why: string } | { status: 'ok'; removed: number }> {
  const plan = await planOrphanClean();
  if (plan.status === 'unknown') return plan;
  const names = plan.names.filter(n => confirmed.includes(n));
  return { status: 'ok', removed: names.length ? await keepAudioRemove(names) : 0 };
}

// --- 删除素材（components/homeDelete.ts） ---

/** 删除前：这集有没有清单、清单覆盖了几张卡（这些卡在「保留复习卡」时仍有原声）。unknown = 读不出，不动它。 */
export async function keptBeforeDelete(videoId: string): Promise<{ status: 'none' | 'unknown' } | { status: 'ok'; row: KeepAudioRow; covered: number }> {
  const load = await loadKeepAudio(videoId);
  if (load.status !== 'ok') return { status: load.status };
  const covered = await getAllCards().then(cs => cs.filter(c => c.videoId === videoId && coveredLine(load.row, c.start, c.end, c.text)).length, () => 0);
  return { status: 'ok', row: load.row, covered };
}

/**
 * 删除之后：保留复习卡 → 清单改 orphan 留给卡片（片段不动）。不保留 → 只有删卡确实成功、并且重新确认这集已经一张卡都没有了，
 * 才删清单与它独占的片段；删卡失败、读不出卡、还有剩下的卡 → 一律改 orphan 留着（之后在设置「已保存原声」里显式删）。
 * cardsOf 只为测试注入。返回 orphan / dropped（调用方据此提示）。
 */
export async function keptAfterDelete(
  videoId: string, row: KeepAudioRow, keepCards: boolean, cardsDeleted: boolean, cardsOf: () => Promise<{ videoId: string }[]> = getAllCards,
): Promise<'orphan' | 'dropped'> {
  if (keepCards) { await orphanKeepAudio(videoId); return 'orphan'; }
  const left = cardsDeleted ? await cardsOf().then(cs => cs.filter(c => c.videoId === videoId).length, e => { console.error('[keepAudio] cards after delete:', e); return -1; }) : -1;
  if (left !== 0) { await orphanKeepAudio(videoId); return 'orphan'; }
  const r = await dropKeptEpisode(videoId, row.updatedAt);
  if (r.status !== 'ok') console.error('[keepAudio] delete with episode:', r);
  else if (r.filesUnknown) console.error('[keepAudio] files kept, holders unknown:', r.filesUnknown);
  return 'dropped';
}
