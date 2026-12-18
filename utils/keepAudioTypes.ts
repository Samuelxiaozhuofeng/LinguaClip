// 保留原声（docs/keep-audio.md §4）原生命令的入参 / 返回类型：桌面封装 utils/desktopKeep.ts、手机桩 mobile/platform/desktopKeep.ts、构建流水线共用，不含任何 Tauri 依赖。

// 原片身份：切之前、移走之前都要比一次。dev / ino 在 Windows 上为 null（exact=false：只靠大小、mtime、首尾哈希）。
export interface KeepIdent {
  size: number;
  mtimeMs: number;
  dev: string | null;
  ino: string | null;
  head: string; // 首尾各 4 MB + 大小的 sha256（≤ 8 MB 的文件整份）
}

export interface KeepAudioTrack {
  index: number; // 音轨里的第几条 = ffmpeg 的 0:a:N
  codec: string;
  rate: number | null;
  ch: number | null;
  lang: string | null;
  default: boolean;
}

/** keep_audio_ident：只读文件身份（不起 ffmpeg），判断「还是不是那个原片」用。 */
export type KeepIdentOnly = Pick<KeepProbe, 'isFile' | 'isSymlink' | 'nlink' | 'ident'>;

export interface KeepProbe {
  isFile: boolean;
  isSymlink: boolean;
  nlink: number | null;
  exact: boolean;
  ident: KeepIdent;
  dur: number | null;   // 容器时长（秒）
  start: number | null; // 容器起点（秒）
  tracks: KeepAudioTrack[];
  video?: boolean;      // 有真画面轨（不算音频文件的封面图）：可以连画面一起留（§4.1）
}

export interface KeepCut { part: string; bytes: number }
export interface KeepVerify { sha256: string; bytes: number; dur: number }
export interface KeepCommit { file: string; bytes: number; reused: boolean }

export const sameIdent = (a: KeepIdent, b: KeepIdent) =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.dev === b.dev && a.ino === b.ino && a.head === b.head;
export interface KeepFile { name: string; bytes: number; mtimeMs: number }

// keep_audio_where（src-tauri/src/keep_audio_trash.rs）：文件真正在哪、链接情况、在不在自有目录；读不到 canon = null。
export interface KeepWhere {
  path: string;
  canon: string | null;
  dev: string | null;
  ino: string | null;
  nlink: number | null;
  isFile: boolean;
  isSymlink: boolean;
  inOwn: boolean;
  size?: number | null;    // 此刻的大小 / 修改时间（读不出 = null；旧原生没有）：原片身份核对的会话缓存键用
  mtimeMs?: number | null;
}
export interface KeepWhereAll { items: KeepWhere[]; free: number | null }
