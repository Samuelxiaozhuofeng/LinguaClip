// 保留原声的 ffmpeg 切片配方（docs/keep-audio.md §4）：与 src-tauri/src/keep_audio.rs 的 cut_args 逐项一致（Rust 测试断言同一串参数），改一处必须改另一处并换 KEEP_CUT_RECIPE。

// 配方版本：进 cutKey，配方变了旧片段不再被复用。
export const KEEP_CUT_RECIPE = 'aac96k-st-async1';

const secs = (s: number) => s.toFixed(3);

// -ss 放在 -i 前：输入端定位，ffmpeg 对音频解码后丢弃到精确样本（实测边界误差 < 10 ms）；位置按播放器时间轴（ffmpeg 已加容器 start_time）。
// aresample=async=1:first_pts=0：音轨晚于容器起点开始（音轨起点偏移）时，用原片本来就有的空白补齐开头，
// 否则片段里的声音会整体提前（实测从 1 s 切一条 2 s 才开始的音轨，不补会提前 1 s）。AAC 编码器的 priming 由 mp4 的 edit list 抵消。
export function keepCutArgs(src: string, track: number, from: number, to: number, out: string): string[] {
  if (!Number.isInteger(track) || track < 0) throw new Error(`bad track: ${track}`);
  if (!(Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from)) throw new Error(`bad range: ${from}-${to}`);
  return [
    '-hide_banner', '-v', 'error', '-nostdin', '-y',
    '-ss', secs(from), '-i', src,
    '-t', secs(to - from),
    '-map', `0:a:${track}`, '-vn', '-sn', '-dn',
    '-af', 'aresample=async=1:first_pts=0',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
    '-movflags', '+faststart', '-f', 'mp4',
    out,
  ];
}
