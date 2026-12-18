// 看剧小结里点了「保留原声，释放空间」：先在内存里记下是哪一集，退出播放器回到学习页后再开对话框（docs/keep-audio.md §6）。
// 不落盘：重启就忘，不会在别的时候突然弹出来。
let pending: string | null = null;

export const askKeepRelease = (videoId: string) => { pending = videoId; };
/** 取走请求（只取一次）。 */
export const takeKeepReleaseAsk = (): string | null => { const p = pending; pending = null; return p; };
