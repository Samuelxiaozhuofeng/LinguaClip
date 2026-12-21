// 「把保留的原声发到手机」接进 WebDAV 同步（docs/keep-audio.md §8）：早退探测 + 每轮阶段，拼真实依赖（desktop.ts 命令、
// 原声清单库、看剧标记、手机副本库）。开关（cfg.keepAudioToPhone）关着时一个网络请求都不发。零 Tauri 直调、PWA 安全。
import * as desktop from './desktop';
import type { RemoteEntry } from './desktop';
import type { WebDavConfig } from './syncConfig';
import type { DeviceSnapshot, SyncPlatform } from './syncTypes';
import { getAllVideosFromDB } from './fileSystemAccess';
import { readAllKeepAudio } from './keepAudioStore';
import { editWatchMarksVersioned, loadWatchMarks } from './watchMarks';
import { openReviewDb, readAll, REVIEW_META } from './review';
import { PENDING_KEY } from './backup';
import { META_SYNC_REDIRECTS } from './syncMeta';
import { splitKeepEntries, stableHash } from './keepSyncCodec';
import { desktopKeepRound } from './keepSyncDesktop';
import { keepDesktopPending } from './keepSyncUpload';
import { phoneKeepRound } from './keepSyncPhone';
import { keepPhoneStore } from './keepPhoneStore';
import { phoneKeepHolders } from './keepPhoneView';
import { getKeepExclude, loadKeepSyncState, saveKeepSyncState } from './keepSyncState';
import type { KeepDav, KeepDesktopDeps, KeepPhoneDeps, KeepRemoteEntry, KeepRoundArgs } from './keepSyncTypes';
import { KEEP_AUDIO_TO_PHONE_READY } from './keepToPhoneGate';

const errStr = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isDesktop = (p: SyncPlatform) => p === 'mac' || p === 'windows';
// 总闸（keepToPhoneGate.ts）关着时，即使本机配置存过 true 也当作关：零请求、零上传 / 删除、不应用手机回传的标记操作。
export const keepSyncOn = (platform: SyncPlatform, cfg: WebDavConfig) =>
  KEEP_AUDIO_TO_PHONE_READY && !!cfg.keepAudioToPhone && (isDesktop(platform) || platform === 'android');

function realDav(cfg: WebDavConfig): KeepDav {
  return {
      list: sub => desktop.syncWebdavList(cfg, sub as desktop.SyncWebdavListSubpath),
      getGz: rel => desktop.syncWebdavGetGz(cfg, rel),
      putGz: (rel, text) => desktop.syncWebdavPutGz(cfg, rel, text),
      del: rel => desktop.syncWebdavDelete(cfg, rel),
      upload: (rel, name) => desktop.syncKeepUpload(cfg, rel, name),
      download: async (rel, name, sha, minDur) => { await desktop.syncKeepDownload(cfg, rel, name, sha, minDur); },
      netOk: () => desktop.syncClipNetworkOk(cfg.wifiOnlyClips),
  };
}

async function readRedirects(): Promise<Record<string, string>> {
  const db = await openReviewDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REVIEW_META, 'readonly');
    const req = tx.objectStore(REVIEW_META).get(META_SYNC_REDIRECTS);
    tx.oncomplete = () => {
      const map = (req.result as { map?: unknown } | undefined)?.map;
      resolve(map && typeof map === 'object' ? Object.fromEntries(Object.entries(map).filter(([, v]) => typeof v === 'string')) as Record<string, string> : {});
    };
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('redirects'));
  });
}

const desktopDeps = (cfg: WebDavConfig): KeepDesktopDeps => {
  // 本轮列一次 kept-audio/（普通文件），之后按名查；列失败 = 本轮当作都不在（记 missing、退避，不发不全的集）。
  let listed: Promise<Set<string>> | null = null;
  const localNames = () => (listed ??= desktop.keepAudioList().then(l => new Set(l.map(f => f.name))));
  return {
  dav: realDav(cfg),
  readRows: async () => { const all = await readAllKeepAudio(); return { rows: all.rows, unknown: all.unknown }; },
  readMarks: id => loadWatchMarks(id),
  records: async () => (await getAllVideosFromDB()).map(r => ({ id: r.id, displayName: r.displayName, lang: r.lang, subtitleText: r.subtitleText })),
  editMarks: (id, edit) => editWatchMarksVersioned(id, edit),
  redirects: readRedirects,
  localHas: async name => (await localNames()).has(name),
  loadState: loadKeepSyncState,
  saveState: saveKeepSyncState,
  exclude: getKeepExclude,
  };
};

/** 手机：本机原声清单（桌面备份恢复来的）引用的片段——同步清理绝不删；读不出 / 有坏行 / 正在恢复 = null。 */
export async function phoneOtherHeld(): Promise<string[] | null> {
  try { return phoneKeepHolders(await readAllKeepAudio(), localStorage.getItem(PENDING_KEY) !== null); } catch { return null; }
}
/** 手机：本机复习卡的定位字段（判断为卡留的同步片段还要不要）；读不出 = null。 */
export async function phoneCards() {
  try { return (await readAll()).cards.map(c => ({ videoId: c.videoId, start: c.start, end: c.end, text: c.text })); } catch { return null; }
}
const phoneDeps = (cfg: WebDavConfig): KeepPhoneDeps => ({
  dav: realDav(cfg),
  store: keepPhoneStore,
  localFiles: async () => (await desktop.keepAudioList()).map(f => f.name).filter(n => n.endsWith('.m4a')),
  removeFiles: async names => { await desktop.keepAudioRemove(names); },
  otherHeld: phoneOtherHeld,
  cards: phoneCards,
});

async function listKeep(cfg: WebDavConfig): Promise<KeepRemoteEntry[]> {
  try { return await desktop.syncWebdavList(cfg, 'keep'); } catch (e) {
    if (errStr(e) === 'sync:notfound') return [];
    throw e;
  }
}

async function desktopFingerprint(): Promise<string> {
  const all = await readAllKeepAudio();
  const parts: string[] = [getKeepExclude()?.join(',') ?? '\u0000bad', all.unknown.join(',')];
  for (const r of all.rows) {
    const m = await loadWatchMarks(r.videoId);
    parts.push(`${r.videoId}:${r.updatedAt}:${m.status}:${m.marks.map(x => `${x.id}@${x.updatedAt}`).join('|')}`);
  }
  return stableHash(parts.join('\n'));
}

export interface KeepCheck { pending: boolean; entries: RemoteEntry[] | null }

/** 早退探测：关着 = 零请求、不算待办；开着列一次 keep/，看对端文件、本机待传 / 待下载 / 待回传有没有变。 */
export async function checkPendingKeepWork(platform: SyncPlatform, cfg: WebDavConfig, targetKey: string, devId: string, deviceEntries: readonly RemoteEntry[], now: number): Promise<KeepCheck> {
  if (!keepSyncOn(platform, cfg)) return { pending: false, entries: null };
  let entries: RemoteEntry[];
  try { entries = await listKeep(cfg); } catch (e) {
    if (errStr(e) === 'sync:auth' || errStr(e).startsWith('sync:auth:')) throw e;
    return { pending: false, entries: null };
  }
  try {
    const split = splitKeepEntries(entries);
    if (isDesktop(platform)) {
      const st = loadKeepSyncState(targetKey);
      if (!st) return { pending: false, entries };
      if (keepDesktopPending(st, split, devId, now, getKeepExclude() !== null)) return { pending: true, entries };
      return { pending: (await desktopFingerprint()) !== st.fp || (!split.manifests.has(devId) && st.publishedHash !== ''), entries };
    }
    const ids = new Set(deviceEntries.filter(e => e.name.endsWith('.json.gz')).map(e => e.name.slice(0, -8)));
    const copies = (await keepPhoneStore.copies()).filter(c => c.target === targetKey);
    for (const c of copies) if (!c.retired && !ids.has(c.from)) return { pending: true, entries };
    for (const [from, e] of split.manifests) {
      if (from === devId || !ids.has(from)) continue;
      const c = copies.find(x => x.from === from);
      if (!c || c.retired || c.readFailed || !e.etag || c.etag !== e.etag) return { pending: true, entries };
    }
    const [files, ops] = await Promise.all([keepPhoneStore.files(), keepPhoneStore.ops(targetKey)]);
    if (ops.ops.length && stableHash(JSON.stringify(ops.ops)) !== ops.publishedHash) return { pending: true, entries };
    const skip = new Set(files.skip);
    const missing = copies.some(c => (c.manifest?.items ?? []).some(it => !skip.has(it.videoId) && it.segs.some(s => !files.ok[s.file] && !(files.failed[s.file]?.next > now))));
    return { pending: missing && await desktop.syncClipNetworkOk(cfg.wifiOnlyClips).catch(() => false), entries };
  } catch {
    return { pending: false, entries };
  }
}

export interface SyncKeepPhaseArgs {
  cfg: WebDavConfig;
  devId: string;
  platform: SyncPlatform;
  targetKey: string;
  peers: readonly DeviceSnapshot[];
  deviceEntries: readonly RemoteEntry[];
  peersIncomplete: boolean;
  keepEntries: RemoteEntry[] | null;
  now: number;
  manual?: boolean;
  isAuthErr: (msg: string) => boolean;
  isStale: () => boolean;
}

/** 每轮阶段：除登录失败外吞掉所有错误，卡片 / 标记同步不因它退避。关着直接返回（零请求）。 */
export async function syncKeepAudioPhase(a: SyncKeepPhaseArgs): Promise<void> {
  if (!keepSyncOn(a.platform, a.cfg)) return;
  const args: KeepRoundArgs = {
    devId: a.devId, targetKey: a.targetKey, peers: a.peers, peersIncomplete: a.peersIncomplete, keepEntries: a.keepEntries,
    deviceIds: new Set(a.deviceEntries.filter(e => e.name.endsWith('.json.gz')).map(e => e.name.slice(0, -8))),
    now: a.now, manual: a.manual, isStale: a.isStale, isAuthErr: a.isAuthErr,
  };
  try {
    if (isDesktop(a.platform)) {
      const r = await desktopKeepRound(args, desktopDeps(a.cfg));
      const st = loadKeepSyncState(a.targetKey);
      if (st) saveKeepSyncState(a.targetKey, { ...st, fp: r.clean ? await desktopFingerprint() : '' });
    } else {
      await phoneKeepRound(args, phoneDeps(a.cfg));
    }
  } catch (e) {
    if (a.isAuthErr(errStr(e))) throw e;
    console.warn('sync: keep audio phase error', errStr(e));
  }
}
