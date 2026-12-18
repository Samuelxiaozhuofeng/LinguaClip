// 原声清单 keep_audio:<videoId>（docs/keep-audio.md §2.1）的类型与严格校验（纯逻辑：存储口 utils/keepAudioStore.ts 与备份校验 utils/backup.ts 共用）。
import { KEEP_ROLES, type KeepRole } from './keepAudioPlan';

export const KEEP_PREFIX = 'keep_audio:';
export const KEEP_DATA_V = 1; // 行内版本号，绝不改动 IndexedDB / 备份 / 同步版本号
export const KEPT_FILE_RE = /^[0-9a-f]{32}\.m4a$/;
const SHA_RE = /^[0-9a-f]{64}$/;

export interface KeepMedia { name: string; bytes: number; mtimeMs: number; head: string; dur: number; track: number; codec?: string; rate?: number; ch?: number }
// 逻辑段：cutKey 是它在行内的唯一身份；多个逻辑段可共用一个物理文件 file（字节相同 → 内容寻址同名，§2.1）。
export interface KeepSeg { file: string; sha256: string; bytes: number; from: number; to: number; cutKey: string; verifiedAt: number }
// seg = 所在逻辑段的 cutKey（旧清单没有：按 file 找，且同名段必须唯一）。
export interface KeepLine { start: number; end: number; text: string; file: string; seg?: string; roles: KeepRole[]; lost?: true }

/** 一条覆盖行的逻辑段（唯一入口，别处不许按文件找段）：有 seg 按 cutKey 找且文件要一致；没有 seg 按文件找，同名段必须唯一。 */
export function segOfLine<S extends { file: string }>(segs: readonly (S & { cutKey?: string; id?: string })[], line: { file: string; seg?: string }): S | null {
  if (line.seg !== undefined) {
    const s = segs.find(x => (x.cutKey ?? x.id) === line.seg);
    return s && s.file === line.file ? s : null;
  }
  const same = segs.filter(x => x.file === line.file);
  return same.length === 1 ? same[0] : null;
}

/** 按物理文件去重后的总字节（共用一个文件的逻辑段只算一次）。 */
export const uniqueBytes = (segs: readonly { file: string; bytes: number }[]) =>
  [...new Map(segs.map(s => [s.file, s.bytes])).values()].reduce((n, b) => n + b, 0);

export interface KeepAudioRow {
  id: string;
  v: number;
  videoId: string;
  srt: string;
  media: KeepMedia;
  segs: KeepSeg[];
  lines: KeepLine[];
  released?: { at: number; how: 'trash' | 'external' };
  orphan?: true;
  visual?: unknown; // 保留的画面（utils/keepVisual.ts visualOf 校验后才用；读坏 = 没有画面，不影响整行）
  createdAt: number;
  updatedAt: number;
}

export const keepRowId = (videoId: string) => `${KEEP_PREFIX}${videoId}`;
export const videoIdFromKeepRowId = (id: string) => (id.startsWith(KEEP_PREFIX) && id.length > KEEP_PREFIX.length ? id.slice(KEEP_PREFIX.length) : null);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const optNum = (v: unknown) => v === undefined || num(v);
const EPS = 0.002;

function segProblem(s: unknown): string | null {
  if (!isObj(s)) return 'seg';
  if (!str(s.file) || !KEPT_FILE_RE.test(s.file)) return 'seg.file';
  if (!str(s.sha256) || !SHA_RE.test(s.sha256) || s.file !== `${s.sha256.slice(0, 32)}.m4a`) return 'seg.sha256';
  if (!num(s.bytes) || s.bytes <= 0) return 'seg.bytes';
  if (!num(s.from) || !num(s.to) || s.from < 0 || s.to <= s.from) return 'seg.range';
  if (!str(s.cutKey) || !s.cutKey) return 'seg.cutKey';
  if (!num(s.verifiedAt)) return 'seg.verifiedAt';
  return null;
}

// 整行严格校验：null = 好；'newer' = 新版本写的（原样保留、不读不写）；其他 = 坏在哪。
export function keepRowProblem(row: unknown, expectedId?: string): null | 'newer' | string {
  if (!isObj(row)) return 'row';
  if (!str(row.id) || videoIdFromKeepRowId(row.id) === null || (expectedId !== undefined && row.id !== expectedId)) return 'id';
  if (!num(row.v) || row.v < 1) return 'v';
  if (row.v > KEEP_DATA_V) return 'newer';
  if (row.videoId !== videoIdFromKeepRowId(row.id)) return 'videoId';
  if (!str(row.srt)) return 'srt';
  const m = row.media;
  if (!isObj(m) || !str(m.name) || !num(m.bytes) || m.bytes < 0 || !num(m.mtimeMs) || !str(m.head) || !SHA_RE.test(m.head)
    || !num(m.dur) || m.dur <= 0 || !Number.isInteger(m.track) || (m.track as number) < 0) return 'media';
  if ((m.codec !== undefined && !str(m.codec)) || !optNum(m.rate) || !optNum(m.ch)) return 'media';
  if (!Array.isArray(row.segs) || !Array.isArray(row.lines)) return 'lists';
  const keys = new Set<string>();
  const files = new Map<string, KeepSeg>();
  for (const s of row.segs) {
    const p = segProblem(s);
    if (p) return p;
    const seg = s as unknown as KeepSeg;
    if (keys.has(seg.cutKey)) return 'seg.dup';
    keys.add(seg.cutKey);
    // 共用一个物理文件的逻辑段：内容必须是同一份。
    const had = files.get(seg.file);
    if (had && (had.sha256 !== seg.sha256 || had.bytes !== seg.bytes)) return 'seg.shared';
    files.set(seg.file, seg);
  }
  for (const l of row.lines) {
    if (!isObj(l) || !num(l.start) || !num(l.end) || l.end < l.start || !str(l.text)) return 'line';
    if (!Array.isArray(l.roles) || !l.roles.length || !l.roles.every(r => KEEP_ROLES.includes(r as KeepRole))) return 'line.roles';
    if (l.lost !== undefined && l.lost !== true) return 'line.lost';
    if (l.seg !== undefined && (!str(l.seg) || !l.seg)) return 'line.seg';
    const seg = str(l.file) ? segOfLine(row.segs as KeepSeg[], { file: l.file, seg: l.seg as string | undefined }) : null;
    if (!seg) return 'line.file';
    // 覆盖行必须整句在自己的片段里（lost 行是字幕改后对不上的旧行，原时间仍在片段里）。
    if (l.start < seg.from - EPS || l.end > seg.to + EPS) return 'line.range';
  }
  if (row.released !== undefined) {
    const r = row.released;
    if (!isObj(r) || !num(r.at) || (r.how !== 'trash' && r.how !== 'external')) return 'released';
  }
  if (row.orphan !== undefined && row.orphan !== true) return 'orphan';
  if (!num(row.createdAt) || !num(row.updatedAt)) return 'time';
  return null;
}

// 片段内偏移 = line.start - seg.from（docs/keep-audio.md §2.1）：覆盖行 → 播放源。
export function keptSourceOf(row: KeepAudioRow, start: number): { file: string; offset: number; line: KeepLine } | null {
  const line = row.lines.find(l => !l.lost && Math.abs(l.start - start) <= 0.02);
  if (!line) return null;
  const seg = segOfLine(row.segs, line);
  return seg ? { file: seg.file, offset: seg.from, line } : null;
}
