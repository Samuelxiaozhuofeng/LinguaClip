// 释放授权的「完整覆盖需求」核对（docs/keep-audio.md §6「授权」，纯逻辑，test-keep-audio-authorize.mjs 守着）：
// needKey = 规范化的所需行（起止 + 文字 + 要装下的原片区间，含听辨选区）+ 字幕哈希 + 原片首尾哈希 + 音轨 + 切片配方的指纹；
// rowKey = 清单整行内容的指纹；coverGaps = 计划里每个必要行是否被清单精确覆盖（同起止、同文字、自己的逻辑段装得下 need 区间）。
import { sha256Hex } from './syncClock';
import { KEEP_CUT_RECIPE } from './keepAudioArgs';
import { segOfLine, type KeepAudioRow } from './keepAudioPure';
import type { KeepPlanLine } from './keepAudioPlan';

const EPS = 0.002;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const ms = (x: number) => Math.round(x * 1000);

/** 覆盖需求指纹：计划里任何必要行、区间、字幕、原片、音轨、配方变了都会变。 */
export function needKeyOf(lines: readonly KeepPlanLine[], srt: string, head: string, track: number): string {
  const need = lines.map(l => [ms(l.start), ms(l.end), norm(l.text), ms(l.need[0]), ms(l.need[1])]);
  return sha256Hex(JSON.stringify([srt, head, track, KEEP_CUT_RECIPE, need]));
}

// 键排序后的 JSON：同一份数据不论属性顺序都得到同一个指纹。
const stable = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
};

/** 清单整行的指纹：签发时与构建结果比，确认时与令牌比；行被删、改、重建都会变。 */
export const rowKeyOf = (row: KeepAudioRow) => sha256Hex(stable(row));

/**
 * 计划里每个必要行都被清单精确覆盖吗：清单的字幕哈希 / 原片首尾哈希 / 音轨要与此刻一致；每行要在清单 lines 里（没 lost、起止 ±2 ms、
 * 文字一致），且它自己的逻辑段（segOfLine）装得下 need 区间。返回缺口（空 = 全覆盖）。
 */
export function coverGaps(lines: readonly KeepPlanLine[], row: KeepAudioRow, srt: string, head: string, track: number): string[] {
  const gaps: string[] = [];
  if (row.srt !== srt) gaps.push('srt');
  if (row.media.head !== head) gaps.push('media');
  if (row.media.track !== track) gaps.push('track');
  for (const l of lines) {
    const have = row.lines.find(x => !x.lost && Math.abs(x.start - l.start) <= EPS && Math.abs(x.end - l.end) <= EPS && norm(x.text) === norm(l.text));
    const seg = have ? segOfLine(row.segs, have) : null;
    if (!seg || seg.from > l.need[0] + EPS || seg.to < l.need[1] - EPS) gaps.push(`line@${l.start}`);
  }
  return gaps;
}

interface ReqMark { id: string; start: number; end: number; text: string; lost?: boolean }
interface ReqCard { id: string; videoId?: string; start: number; end: number; text: string; focus?: { from: number; to: number; lost?: boolean }[] }
/**
 * 规范化的引用请求（每条标记、这集每张卡各一条：起止、文字、lost、听辨选区，外加记录路径与字幕哈希）。构建开始时算一份随结果返回，
 * 签发与确认时用最新引用再算：出现构建开始时没有的请求（新增、改句尾、改听辨范围、改字幕 / 路径）= 清单没为它建过 → 作废；
 * 只少了请求（删标记 / 删卡）不要紧。
 */
export function requestsOf(videoId: string, path: string | null, srt: string, marks: readonly ReqMark[], cards: readonly ReqCard[]): string[] {
  const out = [JSON.stringify(['r', path, srt])];
  for (const m of marks) out.push(JSON.stringify(['m', m.id, ms(m.start), ms(m.end), norm(m.text), !!m.lost]));
  for (const c of cards) {
    if (c.videoId !== undefined && c.videoId !== videoId) continue;
    const focus = (c.focus ?? []).map(f => [ms(f.from), ms(f.to), !!f.lost]);
    out.push(JSON.stringify(['c', c.id, ms(c.start), ms(c.end), norm(c.text), focus]));
  }
  return [...new Set(out)].sort();
}

/** 最新请求里构建开始时没有的（空 = 最新引用都在这份清单的建造范围内）。 */
export const newRequests = (now: readonly string[], base: readonly string[]) => {
  const had = new Set(base);
  return now.filter(r => !had.has(r));
};
