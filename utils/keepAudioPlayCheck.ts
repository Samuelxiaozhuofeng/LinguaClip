// 强制只用片段的播放校验（docs/keep-audio.md §6）：清单写好后、发授权前，对每条覆盖行用片段 Source 解码它所在的片段文件，
// 检查句首、句尾各 50 ms 的窗口确实落在解码出的声音里（不读原片）。按物理文件逐个解码：解一个、校验完用它的行就放掉，
// 同时只握一份 PCM（长片段解出来很大）；纯判断 checkKeptLines 可单测。偏移按每行自己的逻辑段（共用文件的段各算各的）。
import { segOfLine, type KeepAudioRow, type KeepLine } from './keepAudioPure';
import type { PlayCheckBad } from './keepAudioRelease';

export const CHECK_WIN = 0.05;  // 句首 / 句尾各检查这么长
export const SHORT_OK = 0.06;   // 片段尾可以比请求短这么多（AAC 帧）

export interface Decoded { duration: number; sampleRate: number; length: number; data: Float32Array }

/** 每条没丢的覆盖行：所在片段解码成功，且 [句首, 句首+WIN] 与 [句尾-WIN, 句尾]（片段内秒）都在解码出的样本里、不是坏数。 */
export function checkKeptLines(row: Pick<KeepAudioRow, 'segs' | 'lines'>, decoded: ReadonlyMap<string, Decoded | Error>, only?: readonly KeepLine[]): PlayCheckBad[] {
  const bad: PlayCheckBad[] = [];
  for (const l of only ?? row.lines) {
    if (l.lost) continue;
    const seg = segOfLine(row.segs, l);
    const d = seg ? decoded.get(seg.file) : undefined;
    if (!seg || !d) { bad.push({ start: l.start, text: l.text, why: 'noSeg' }); continue; }
    if (d instanceof Error) { bad.push({ start: l.start, text: l.text, why: `decode: ${d.message}` }); continue; }
    const a = l.start - seg.from;
    const b = l.end - seg.from;
    if (a < -0.002 || b > d.duration + SHORT_OK) { bad.push({ start: l.start, text: l.text, why: 'range' }); continue; }
    const win = (t0: number) => {
      const i0 = Math.max(0, Math.floor(t0 * d.sampleRate));
      const i1 = Math.min(d.length, Math.ceil((t0 + CHECK_WIN) * d.sampleRate));
      if (i1 <= i0) return false;
      for (let i = i0; i < i1; i++) if (!Number.isFinite(d.data[i])) return false;
      return true;
    };
    const tail = Math.max(a, Math.min(b, d.duration) - CHECK_WIN);
    if (!win(Math.max(0, a)) || !win(tail)) bad.push({ start: l.start, text: l.text, why: 'window' });
  }
  return bad;
}

/**
 * 浏览器端：按物理文件分组，一个文件解码一次、校验完它的行立即放掉再解下一个。urlOf 给片段的可播放地址（convertFileSrc）。
 * released：每个文件校验完时调用（测试观测「同时只握一份」用）。
 */
export async function playCheckRow(
  row: KeepAudioRow, urlOf: (file: string) => Promise<string>, decode = decodeUrl, released?: (file: string) => void,
): Promise<PlayCheckBad[]> {
  const byFile = new Map<string, KeepLine[]>();
  const bad: PlayCheckBad[] = [];
  for (const l of row.lines) {
    if (l.lost) continue;
    const seg = segOfLine(row.segs, l);
    if (!seg) { bad.push({ start: l.start, text: l.text, why: 'noSeg' }); continue; }
    byFile.set(seg.file, [...(byFile.get(seg.file) ?? []), l]);
  }
  for (const [f, lines] of byFile) {
    let d: Decoded | Error;
    try { d = await decode(await urlOf(f)); } catch (e) { d = e instanceof Error ? e : new Error(String(e)); }
    bad.push(...checkKeptLines(row, new Map([[f, d]]), lines));
    released?.(f); // d 出了这一轮就没人引用，PCM 可回收
  }
  return bad.sort((a, b) => a.start - b.start);
}

export async function decodeUrl(url: string): Promise<Decoded> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`http ${res.status}`);
  const buf = await res.arrayBuffer();
  const ctx = new OfflineAudioContext(1, 1, 44100);
  const audio = await ctx.decodeAudioData(buf);
  return { duration: audio.duration, sampleRate: audio.sampleRate, length: audio.length, data: audio.getChannelData(0) };
}
