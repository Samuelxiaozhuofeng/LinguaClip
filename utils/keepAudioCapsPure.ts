// 原片不在时「能做什么」的纯逻辑（docs/keep-audio.md §5，test-keep-audio-caps.mjs 守着）：三种模式、按行查覆盖、片段播放源、片段媒体换段。
// 只认清单 lines 里没丢的覆盖行；片段文件两头的余量不赋予邻行原声能力。
import type { KeepLoad } from './keepAudioStore';
import { segOfLine, type KeepAudioRow, type KeepLine, type KeepSeg } from './keepAudioPure';

export type MediaMode = 'full' | 'kept' | 'text';
// keep：这集清单的读取结果。unknown = 读不出 / 新版本 / 结构坏：界面要说清，不当成「没有」。
// swapped = 路径上有文件，但不是建清单时那个原片（keepAudioCaps.originalCheck）：按片段模式，界面提示重新关联。
export interface MediaCaps { mode: MediaMode; keep: 'ok' | 'none' | 'unknown'; row: KeepAudioRow | null; why?: string; swapped?: true }

const EPS = 0.02; // 与覆盖计算 KEEP_CONST.MATCH_EPS 一致

const usable = (row: KeepAudioRow) => row.lines.some(l => !l.lost);

/** 原片本机可用 → full；否则有能用的清单 → kept；否则 text（清单未知照实报 keep: 'unknown'）。 */
export function capsOf(videoHere: boolean, load: KeepLoad): MediaCaps {
  const keep = load.status;
  const row = load.status === 'ok' ? load.row : null;
  const why = load.status === 'unknown' ? load.why : undefined;
  if (videoHere) return { mode: 'full', keep, row, why };
  if (row && usable(row)) return { mode: 'kept', keep, row };
  return { mode: 'text', keep, row, why };
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/** 这句（按起点 ±0.02 s、句尾不超过覆盖行句尾 + 0.02 s，给了文字还要文字一致）是不是覆盖行。同起点延长了的句子不算。 */
export function coveredLine(row: KeepAudioRow | null, start: number, end: number, text?: string): KeepLine | null {
  if (!row || !(end >= start)) return null;
  return row.lines.find(l => !l.lost && Math.abs(l.start - start) <= EPS && end <= l.end + EPS && (text === undefined || sameText(l.text, text))) ?? null;
}

/**
 * [start, end] 的原声。给了文字（整句：查词卡、复习卡、读字幕）：起点 ±0.02 s、文字一致、句尾不超过覆盖行句尾 + 0.02 s，
 * 不退回纯时间匹配（字幕改过就不冒充）；没给文字：整段落在一条覆盖行里（句内一段）。
 * 返回片段名、偏移（片段内秒 = 原片秒 − offset）与这行逻辑段的区间 span（听辨选区只在 span 内可放）；不覆盖 = null。
 */
export function keptSpan(row: KeepAudioRow | null, start: number, end: number, text?: string): { file: string; offset: number; span: { from: number; to: number }; line: KeepLine } | null {
  if (!row || !(end >= start)) return null;
  const line = text !== undefined
    ? row.lines.find(l => !l.lost && Math.abs(l.start - start) <= EPS && end <= l.end + EPS && sameText(l.text, text))
    : row.lines.find(l => !l.lost && start >= l.start - EPS && end <= l.end + EPS);
  if (!line) return null;
  const seg = segOfLine(row.segs, line);
  return seg ? { file: seg.file, offset: seg.from, span: { from: seg.from, to: seg.to }, line } : null;
}

/**
 * 片段媒体跳到原片 t 秒时用哪个逻辑段：t 落在某条覆盖行的播放窗口里（句首前 lead 秒到句尾）就用那条行的段，
 * 句首在 t 之后的优先（跳到句首前一点 = 要放下一句）；都不是就取装得下 t、往后最长的段；都没有 = null（空档，不出声）。
 */
export function pickKeptSeg(row: KeepAudioRow, t: number, lead = 0.4): KeepSeg | null {
  const inWin = row.lines.filter(l => !l.lost && t >= l.start - lead && t <= l.end);
  const ahead = inWin.filter(l => l.start >= t - EPS).sort((a, b) => a.start - b.start)[0];
  const inside = inWin.filter(l => l.start < t - EPS).sort((a, b) => b.start - a.start)[0];
  const line = ahead ?? inside;
  const seg = line ? segOfLine(row.segs, line) : null;
  if (seg && t >= seg.from - EPS && t <= seg.to + EPS) return seg;
  const holders = row.segs.filter(s => t >= s.from - EPS && t < s.to).sort((a, b) => b.to - a.to);
  return holders[0] ?? null;
}

/** 标记能不能在片段模式回听：它那句（起点、句尾、文字）是覆盖行。 */
export const markCovered = (row: KeepAudioRow | null, m: { start: number; end: number; text: string }) => !!coveredLine(row, m.start, m.end, m.text);

/**
 * 路径上的文件是不是这份清单的原片（不缓存的现场判断，设置页删除确认等「说出口的承诺」前用）：
 * 探测成功且大小与首尾哈希都等于清单 media → ok；不等 → swapped；探测说文件不存在 → gone；其余（读错、不支持）→ unknown。
 */
export function originalVerdict(
  media: { bytes: number; head: string },
  probe: { ident: { size: number; head: string } } | { error: string },
): 'ok' | 'gone' | 'swapped' | 'unknown' {
  if ('error' in probe) return probe.error.startsWith('missing:video') ? 'gone' : 'unknown';
  return probe.ident.size === media.bytes && probe.ident.head === media.head ? 'ok' : 'swapped';
}
