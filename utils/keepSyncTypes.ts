// 保留原声发到手机（docs/keep-audio.md §8）的依赖注入口：网盘读写、本机清单 / 标记 / 文件。
// 运行时由 utils/syncKeepAudio.ts 拼真实实现；test-keep-audio-sync.mjs 用两台内存设备 + 内存 WebDAV 拼假实现。
import type { KeepAudioRow } from './keepAudioPure';
import type { WatchMark } from './watchMarksPure';
import type { KeepManifest, KeepOp, KeepSyncItem } from './keepSyncCodec';

export interface KeepRemoteEntry { name: string; etag?: string | null; size?: number | null }

export const KEEP_MAX_FILES_PER_ROUND = 30;
export const KEEP_MAX_BYTES_PER_ROUND = 60 * 1024 * 1024;
export const KEEP_MAX_DELETES_PER_ROUND = 30;
export const KEEP_BACKOFF_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
export const KEEP_PHONE_ACTIVE_MS = 30 * 24 * 3600_000; // 这么久没同步的手机不再挡远端清理
export const backoffMs = (fails: number) => KEEP_BACKOFF_MS[Math.min(Math.max(fails, 1) - 1, KEEP_BACKOFF_MS.length - 1)];

export interface KeepDav {
  list(sub: string): Promise<KeepRemoteEntry[]>;           // 'keep' 或 'keep/<devId>'；目录还没有 = 抛 sync:notfound
  getGz(rel: string): Promise<string>;
  putGz(rel: string, text: string): Promise<unknown>;
  del(rel: string): Promise<void>;
  upload(rel: string, name: string): Promise<void>;         // 电脑：本机 kept-audio/<name> → rel
  // 手机：rel → kept-audio/<name>（.part → 哈希 + 解码校验（实际时长 ≥ minDur 秒）→ 安全发布）
  download(rel: string, name: string, sha256: string, minDur: number): Promise<void>;
  netOk(): Promise<boolean>;                                // 遵守「仅 Wi-Fi 传片段」
}

export interface KeepRoundArgs {
  devId: string;
  targetKey: string;
  peers: readonly { devId: string; platform: string; exportedAt: number; lastMergedAt: number }[];
  deviceIds: ReadonlySet<string>; // devices/ 里所有设备 id（读不出的也算在）
  peersIncomplete: boolean;       // 有对端快照读不出 → 不删远端
  keepEntries: KeepRemoteEntry[] | null; // 本轮已列出的 keep/（null = 还没列）
  now: number;
  manual?: boolean;
  isStale: () => boolean;
  isAuthErr: (msg: string) => boolean;
}

// --- 电脑 ---

export interface KeepRecordInfo { id: string; displayName: string; lang?: string; subtitleText?: string }
/** 一条标记最后一次被手机操作改动的协议版本（keep_ver:<videoId>，utils/keepMarkVers.ts）；del = 墓碑；u = 写入时标记的 updatedAt。 */
export interface KeepMarkVer { at: number; dev: string; u?: number; del?: true }
export type KeepVers = Record<string, KeepMarkVer>;
export interface KeepDesktopDeps {
  dav: KeepDav;
  readRows(): Promise<{ rows: KeepAudioRow[]; unknown: string[] }>;
  readMarks(videoId: string): Promise<{ status: string; marks: WatchMark[] }>;
  records(): Promise<KeepRecordInfo[]>;
  // 单事务读改写一集的标记表 + 标记版本表（rowSrt = 标记行记的字幕指纹，'' = 没有）；edit 返回 null = 不写。
  editMarks(videoId: string, edit: (items: Record<string, unknown>, vers: KeepVers, rowSrt: string) => { items: Record<string, unknown>; vers: KeepVers } | null): Promise<void>;
  redirects(): Promise<Record<string, string>>;
  localHas(name: string): Promise<boolean>;
  loadState(targetKey: string): KeepDesktopState | null;   // null = 读坏（未知）：本轮什么都不做
  saveState(targetKey: string, st: KeepDesktopState): boolean; // false = 没存上（不许据此确认任何操作）
  exclude(): string[] | null;                                // null = 发送名单读坏：不上传、不发布、不删远端
}

export interface KeepFail { fails: number; next: number; err: string }
export interface KeepPhoneSeen { got: number; have: string[]; at: number; etag?: string; readFailed?: boolean; miss?: string[] }
export interface KeepDesktopState {
  uploaded: string[];
  failed: Record<string, KeepFail>;
  want: string[];                 // 上一轮想发的片段（清理保护 + 设置页「等待上传」）
  publishedHash: string;
  lastAt: number;
  lastMarks: Record<string, string[]>;
  gone: KeepManifest['gone'];
  pendingDeletes: { name: string; since: number }[];
  opsApplied: Record<string, number>;
  seen: string[];
  staged: KeepOp[];
  phones: Record<string, KeepPhoneSeen>;
  items: Record<string, { segs: number; bytes: number; ready: boolean; files: string[] }>; // 设置页状态用
  fp?: string;                    // 上一轮本机清单 / 标记的指纹（早退探测用）
  pub?: Record<string, KeepSyncItem>; // 上次发布成功的每集条目：新版片段没传齐时继续发它（docs/keep-audio.md §8）
  verifiedAt?: number;            // 上次列远端片段目录核对的时刻
  missFp?: string;                // 上次核对时手机报「网盘上找不到」的片段指纹（同一份报告只核对一次）
  stagedFull?: boolean;           // 暂存操作满 500：水位停在放得下的那条，设置页提示
  stagedAt?: number;              // 上次重试暂存的时刻（早退探测：每天至少重试 / 清过期一次）
  manifestEtag?: string;          // 内容核对过（devId + at = 上次发布的那版）的远端清单 etag；变了 / 缺 = 要重读
  // `${videoId}|${markId}` → 手机 remove 的协议版本 { at, dev }（旧进度只存 at 数字）；发布时版本表里仍是它才用，否则用发现时刻
  phoneGone?: Record<string, number | { at: number; dev: string }>;
  deleteMore?: boolean;           // 上轮有可删的远端片段没删完（每轮上限 / 删失败 / 删前核对没过）
}

export const emptyDesktopState = (): KeepDesktopState => ({
  uploaded: [], failed: {}, want: [], publishedHash: '', lastAt: 0, lastMarks: {}, gone: [], pendingDeletes: [],
  opsApplied: {}, seen: [], staged: [], phones: {}, items: {},
});

// --- 手机 ---

export interface KeepCopy {
  from: string;
  target: string;
  etag?: string;
  at: number;                // 已用的清单 at
  readFailed?: string;       // 最近一次读 / 解析失败的原因（旧副本照用）
  manifest: KeepManifest | null;
  // 还在用的旧版条目（按 videoId）：old = 新版片段还没收齐、旧版本机齐全，先播旧版（每集一个槽）。
  // why: 'card' 是旧库写法（每集只一个槽），读时并进 cardHeld，新写入不再产生。
  held?: Record<string, { item: KeepSyncItem; why: 'old' | 'card' }>;
  // 为本机复习卡留的条目（按 videoId，跨版本累积，每份只剩卡要用的行，允许只有部分文件在）：卡确认不在了、或新版已在本机覆盖同一行才放掉。
  cardHeld?: Record<string, KeepSyncItem[]>;
  retired?: true;            // 电脑已从这个目标消失，只为复习卡留着 held 里的条目
}
export interface KeepPhoneFiles {
  ok: Record<string, { sha256: string; at: number }>;  // 本机已校验（sha256 + 可解码）的片段
  failed: Record<string, KeepFail>;
  skip: string[];            // 用户在手机上删掉本地下载的素材（videoId），不再自动下载
}
export interface KeepPhoneOps { ops: KeepOp[]; lastAt: number; publishedHash: string }
// 副本、待回传操作、回传水位都按同步目标分开（换目标不碰另一目标的）；files 是本机物理文件，所有目标共用。
export interface KeepPhoneStore {
  copies(): Promise<KeepCopy[]>;              // 所有目标的
  putCopy(c: KeepCopy): Promise<void>;
  removeCopy(target: string, from: string): Promise<void>;
  files(): Promise<KeepPhoneFiles>;
  putFiles(f: KeepPhoneFiles): Promise<void>;
  ops(target: string): Promise<KeepPhoneOps>;
  putOps(target: string, o: KeepPhoneOps): Promise<void>;
  mutateOps(target: string, fn: (o: KeepPhoneOps) => KeepPhoneOps): Promise<KeepPhoneOps>; // 单事务读改写（界面记操作与同步修剪不互相覆盖）
}
export interface KeepCardRef { videoId: string; start: number; end: number; text: string }
export interface KeepPhoneDeps {
  dav: KeepDav;
  store: KeepPhoneStore;
  localFiles(): Promise<string[]>;            // kept-audio/ 里现有的 .m4a
  removeFiles(names: string[]): Promise<void>;
  otherHeld(): Promise<string[] | null>;      // 本机原声清单（备份恢复来的）引用的片段：同步清理绝不删；读不出 / 有坏行 / 正在恢复 = null → 不删
  cards(): Promise<KeepCardRef[] | null>;     // 本机复习卡（只要定位字段）；读不出 = null → 不删
}
