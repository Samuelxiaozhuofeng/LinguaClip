// 保留画面（docs/keep-audio.md §4.1）：设置档位、清单 visual 字段的校验、要生成哪些画面（每句截图 / 每段视频）、
// 体积预估、画面文件名。纯逻辑（除了读写设置的 localStorage），构建、预检、回听、清理共用。
import { sha256Hex } from './syncClock';
import type { KeepAudioRow } from './keepAudioPure';

export type KeepVisualMode = 'none' | 'shot' | 'low' | 'full';
export const KEEP_VISUAL_MODES: readonly KeepVisualMode[] = ['none', 'shot', 'low', 'full'];
// 设置「释放空间时保留画面」：只影响之后生成的片段，默认每句一张截图。只属电脑（backup.ts DEVICE_ONLY）。
export const KEEP_VISUAL_KEY = 'linguaclip_keep_visual';
// 改了画面参数就换这串：key 跟着变，旧配方做出的画面不再被复用。v2 = 只取非封面画面轨、截图按长边 ≤960、转 JPEG 能收的色彩。
export const KEEP_VISUAL_RECIPE = 'v2-V0-jpg960long-q4-x264vf-crf28-480-crf20';

export function getKeepVisualMode(): KeepVisualMode {
  try {
    const v = localStorage.getItem(KEEP_VISUAL_KEY);
    return KEEP_VISUAL_MODES.includes(v as KeepVisualMode) ? (v as KeepVisualMode) : 'shot';
  } catch { return 'shot'; }
}
export function setKeepVisualMode(m: KeepVisualMode): void {
  try { localStorage.setItem(KEEP_VISUAL_KEY, m); } catch (e) { console.error('[keepVisual] save:', e); }
}

export interface KeepVisualItem { key: string; at: number; to?: number; file: string; bytes: number }
export interface KeepVisual { mode: Exclude<KeepVisualMode, 'none'>; items: KeepVisualItem[] }

const KEY_RE = /^[0-9a-f]{64}$/;
export const VISUAL_FILE_RE = /^[0-9a-f]{32}\.(jpg|mp4)$/;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** 清单里的画面：读坏 / 不认识的档位 = 没有画面（不影响整行）。 */
export function visualOf(row: Pick<KeepAudioRow, 'visual'> | null | undefined): KeepVisual | null {
  const v = row?.visual as unknown;
  if (!v || typeof v !== 'object') return null;
  const { mode, items } = v as { mode?: unknown; items?: unknown };
  if ((mode !== 'shot' && mode !== 'low' && mode !== 'full') || !Array.isArray(items)) return null;
  const ext = mode === 'shot' ? '.jpg' : '.mp4';
  const ok = items.every(it => it && typeof it === 'object' && typeof it.key === 'string' && KEY_RE.test(it.key)
    && typeof it.file === 'string' && it.file === `${it.key.slice(0, 32)}${ext}` && num(it.at) && num(it.bytes)
    && (mode === 'shot' || (num(it.to) && it.to > it.at)));
  return ok ? { mode, items: items as KeepVisualItem[] } : null;
}

/** 清单引用的全部文件：原声片段 + 画面（持有者、删除、管理列表用）。 */
export const rowFiles = (row: KeepAudioRow): string[] => [...row.segs.map(s => s.file), ...(visualOf(row)?.items.map(i => i.file) ?? [])];

export const visualKey = (head: string, mode: KeepVisual['mode'], track: number, at: number, to: number) =>
  sha256Hex(`${head}|${mode}|${track}|${at.toFixed(3)}|${to.toFixed(3)}|${KEEP_VISUAL_RECIPE}`);

export interface VisualRequest { key: string; at: number; to: number }

/** 要生成的画面：截图 = 每条覆盖行的句中点；视频 = 每个片段区间。 */
export function visualRequests(
  mode: KeepVisual['mode'], head: string, track: number,
  segs: readonly { from: number; to: number }[], lines: readonly { start: number; end: number }[],
): VisualRequest[] {
  const out = new Map<string, VisualRequest>();
  if (mode === 'shot') {
    for (const l of lines) {
      const at = Math.round(((l.start + l.end) / 2) * 1000) / 1000;
      const key = visualKey(head, mode, track, at, at);
      out.set(key, { key, at, to: at });
    }
  } else {
    for (const s of segs) {
      const key = visualKey(head, mode, track, s.from, s.to);
      out.set(key, { key, at: s.from, to: s.to });
    }
  }
  return [...out.values()];
}

const SHOT_BYTES = 60_000;
const LOW_BPS = 90_000; // 480p crf 28 + 96k 声音，约每秒 90 KB

/** 画面预计体积（预检显示、空间核对）：原画质按原片平均码率估。 */
export function visualEstimate(mode: KeepVisualMode, hasVideo: boolean, lines: number, seconds: number, mediaBytes: number, dur: number): number {
  if (mode === 'none' || !hasVideo) return 0;
  if (mode === 'shot') return lines * SHOT_BYTES;
  if (mode === 'low') return Math.round(seconds * LOW_BPS);
  return dur > 0 ? Math.round(seconds * (mediaBytes / dur)) : 0;
}

/** 这次要生成的画面共多大、其中要新写多大（have = 已在旧清单里的画面 key，重建时直接复用）。可省空间与空间核对用 fresh。 */
export function visualCost(
  mode: KeepVisualMode, hasVideo: boolean, reqs: readonly VisualRequest[], have: ReadonlySet<string>, mediaBytes: number, dur: number,
): { total: number; fresh: number } {
  const of = (rs: readonly VisualRequest[]) => visualEstimate(mode, hasVideo, rs.length, rs.reduce((a, r) => a + (r.to - r.at), 0), mediaBytes, dur);
  return { total: of(reqs), fresh: of(reqs.filter(r => !have.has(r.key))) };
}

/** 旧清单里、且此刻真在本机（kept-audio/ 里同名同大小）的画面 key：重建能直接复用的。here 读不出 = 一个都不算（宁可多估）。 */
export const visualKeys = (row: Pick<KeepAudioRow, 'visual'> | null | undefined, here: ReadonlyMap<string, number> | null | undefined): Set<string> =>
  new Set(here ? visualOf(row)?.items.filter(i => here.get(i.file) === i.bytes).map(i => i.key) ?? [] : []);

/** 清单引用的文件去重后的总字节（原声 + 画面）。 */
export function rowBytes(row: KeepAudioRow): number {
  const m = new Map<string, number>();
  row.segs.forEach(s => m.set(s.file, s.bytes));
  visualOf(row)?.items.forEach(i => m.set(i.file, i.bytes));
  return [...m.values()].reduce((a, b) => a + b, 0);
}

// 回听跳到标记会提前约 0.15 s 起播（utils/markReplayPure.ts）：即将开始的那句优先，免得先闪一下上一句。
const SHOT_LEAD = 0.4;

/** 回听时某一刻该显示哪张截图：即将开始（SHOT_LEAD 内）或正在播的那句用它的（句中点）；不在任何句里用时间上最近的一张。 */
export function shotAt(v: KeepVisual, lines: readonly { start: number; end: number; lost?: true }[], t: number): KeepVisualItem | null {
  if (v.mode !== 'shot' || !v.items.length) return null;
  const near = lines.filter(l => !l.lost && t >= l.start - SHOT_LEAD && t <= l.end);
  const ahead = near.filter(l => l.start > t + 0.02).sort((a, b) => a.start - b.start)[0];
  const line = ahead ?? near.sort((a, b) => b.start - a.start)[0];
  if (line) {
    const mid = Math.round(((line.start + line.end) / 2) * 1000) / 1000;
    const hit = v.items.find(i => Math.abs(i.at - mid) < 0.002);
    if (hit) return hit;
  }
  return v.items.reduce((a, b) => (Math.abs(b.at - t) < Math.abs(a.at - t) ? b : a));
}

/** 视频档：某个原声片段（同区间）对应的画面片段。 */
export const clipFor = (v: KeepVisual, seg: { from: number; to: number }) =>
  v.mode === 'shot' ? null : v.items.find(i => Math.abs(i.at - seg.from) < 0.002 && Math.abs((i.to ?? 0) - seg.to) < 0.002) ?? null;
