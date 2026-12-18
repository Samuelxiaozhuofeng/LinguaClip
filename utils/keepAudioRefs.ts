// 原声片段的引用与持有者（docs/keep-audio.md §7，纯逻辑，test-keep-audio-backup.mjs 守着）：备份名单 keptAudio、
// manifest 校验、哪些集受缺失影响、删一集时哪些文件没人用、「清理没人用的文件」挑哪些、换 id 时清单怎么搬。
import { KEEP_PREFIX, KEPT_FILE_RE, keepRowId, keepRowProblem, videoIdFromKeepRowId, type KeepAudioRow } from './keepAudioPure';
import { rowFiles, VISUAL_FILE_RE } from './keepVisual';

export interface KeptRef { name: string; sha256: string; bytes: number }

const SHA_RE = /^[0-9a-f]{64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// 一个片段条目像不像样：名字白名单、哈希 64 位且前 32 位就是名字、大小正数。
const refOk = (r: unknown): r is KeptRef =>
  isObj(r) && typeof r.name === 'string' && KEPT_FILE_RE.test(r.name) && typeof r.sha256 === 'string' && SHA_RE.test(r.sha256)
  && r.name === `${r.sha256.slice(0, 32)}.m4a` && typeof r.bytes === 'number' && Number.isFinite(r.bytes) && r.bytes > 0;

/**
 * 备份里的 reviewMeta → 这份备份引用的片段（去重、按名排序）、「哪个片段属于哪些集」、每个文件要装下的最长逻辑段（秒，恢复解码校验用）。
 * 好行看 segs；新版本行（v > 1）里能认出的 segs 也算引用（宁多不少）；坏行备份校验会拒，这里跳过。
 * 同名不同哈希 / 大小 = 数据矛盾 → problem。
 */
export function keptAudioRefs(reviewMeta: readonly unknown[]): { refs: KeptRef[]; owners: Map<string, string[]>; need: Map<string, number>; problem: string | null } {
  const byName = new Map<string, KeptRef>();
  const owners = new Map<string, string[]>();
  const need = new Map<string, number>();
  let problem: string | null = null;
  for (const row of reviewMeta) {
    if (!isObj(row) || typeof row.id !== 'string' || !row.id.startsWith(KEEP_PREFIX)) continue;
    const p = keepRowProblem(row, row.id);
    if (p && p !== 'newer') continue;
    const vid = videoIdFromKeepRowId(row.id)!;
    for (const s of Array.isArray(row.segs) ? row.segs : []) {
      const ref = isObj(s) ? { name: s.file, sha256: s.sha256, bytes: s.bytes } : null;
      if (!refOk(ref)) continue;
      const had = byName.get(ref.name);
      if (had && (had.sha256 !== ref.sha256 || had.bytes !== ref.bytes)) problem ??= `keptAudio.${ref.name} differs`;
      if (!had) byName.set(ref.name, ref);
      const len = isObj(s) && typeof s.from === 'number' && typeof s.to === 'number' && s.to > s.from ? s.to - s.from : 0;
      need.set(ref.name, Math.max(need.get(ref.name) ?? 0, len));
      const list = owners.get(ref.name) ?? [];
      if (!list.includes(vid)) owners.set(ref.name, [...list, vid]);
    }
  }
  const refs = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { refs, owners, need, problem };
}

/**
 * 恢复要核对的片段（docs/keep-audio.md §7「恢复」）：从 data.reviewMeta 的原声清单独立推导的引用 ∪ manifest.keptAudio。
 * 清单引用了 manifest 没列的 = 仍要核对（缺了就进「原声不完整」确认流程，不当没有）；两边同名不同哈希 / 大小、清单自相矛盾 = problem（整份拒）。
 */
export function keptClosure(manifest: unknown, reviewMeta: readonly unknown[]): { refs: KeptRef[]; need: Map<string, number>; owners: Map<string, string[]>; problem: string | null } {
  const derived = keptAudioRefs(reviewMeta);
  const listed = isObj(manifest) && Array.isArray(manifest.keptAudio) ? (manifest.keptAudio as unknown[]).filter(refOk) : [];
  const byName = new Map(derived.refs.map(r => [r.name, r]));
  let problem = derived.problem;
  for (const r of listed) {
    const had = byName.get(r.name);
    if (had && (had.sha256 !== r.sha256 || had.bytes !== r.bytes)) problem ??= `keptAudio.${r.name} conflicts with reviewMeta`;
    if (!had) byName.set(r.name, { name: r.name, sha256: r.sha256, bytes: r.bytes });
  }
  const refs = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { refs, need: derived.need, owners: derived.owners, problem };
}

/** manifest.keptAudio 的结构：没有 = 旧备份（不引用）；有就得是条目数组、条目像样、名字不重复。 */
export function keptManifestProblem(v: unknown): string | null {
  if (v === undefined) return null;
  if (!Array.isArray(v)) return 'manifest.keptAudio';
  const seen = new Set<string>();
  for (const [i, r] of v.entries()) {
    if (!refOk(r)) return `manifest.keptAudio[${i}]`;
    if (seen.has(r.name)) return `manifest.keptAudio[${i}] repeated`;
    seen.add(r.name);
  }
  return null;
}

/** 坏 / 缺的片段影响哪些集（videoId 去重、按出现顺序）。 */
export const affectedVideos = (bad: readonly string[], owners: Map<string, string[]>): string[] =>
  [...new Set(bad.flatMap(n => owners.get(n) ?? []))];

// 本机原生校验的结果：zip = 备份里的条目对（手动备份：已装进 zip 且字节对）；local = 备份里没有（或坏）但本机 kept-audio/ 有对的；
// missing / bad = 两边都没有对的；tooBig = 超过单文件上限没装进去（手动备份）。
export type KeptCheckState = 'zip' | 'local' | 'missing' | 'bad' | 'tooBig';
export interface KeptCheck { name: string; state: KeptCheckState }
export const badChecks = (list: readonly KeptCheck[]) => list.filter(c => c.state !== 'zip' && c.state !== 'local').map(c => c.name);

/**
 * 持有者合集（§7）：任一来源读不出（null）→ 整体未知（null）。
 * rows = 全部好清单行；unknownRows > 0（有坏 / 新版本行）= 不知道它们引用了什么 → 未知。
 */
export function keptHolders(src: {
  rows: readonly KeepAudioRow[] | null;
  unknownRows: number;
  backups: readonly string[] | null;
  jobs: readonly string[] | null;
  sync: readonly string[] | null;
}): { held: Set<string> } | { unknown: string } {
  if (!src.rows) return { unknown: 'rows' };
  if (src.unknownRows > 0) return { unknown: 'rowsUnknown' };
  if (!src.backups) return { unknown: 'backups' };
  if (!src.jobs) return { unknown: 'jobs' };
  if (!src.sync) return { unknown: 'sync' };
  const held = new Set<string>([...src.backups, ...src.jobs, ...src.sync]);
  for (const r of src.rows) rowFiles(r).forEach(f => held.add(f)); // 原声片段 + 画面
  return { held };
}

export const ORPHAN_MIN_AGE_MS = 24 * 3600_000;

/** 「清理没人用的文件」：只挑 .m4a 与画面（.jpg / .mp4）、没人持有、修改时间早于 now - 24 h 的。 */
export function orphanFiles(files: readonly { name: string; mtimeMs: number }[], held: Set<string>, now: number): string[] {
  return files.filter(f => (KEPT_FILE_RE.test(f.name) || VISUAL_FILE_RE.test(f.name)) && !held.has(f.name) && Number.isFinite(f.mtimeMs) && f.mtimeMs <= now - ORPHAN_MIN_AGE_MS)
    .map(f => f.name).sort();
}

/** 删掉一集的清单后：它的片段里还有谁持有（别的清单 / 备份 / 日志 / 同步）的留下，其余可删。 */
export function exclusiveFiles(row: KeepAudioRow, held: Set<string>): { drop: string[]; keep: string[] } {
  const files = [...new Set(rowFiles(row))].sort();
  return { drop: files.filter(f => !held.has(f)), keep: files.filter(f => held.has(f)) };
}

const norm = (t: string) => t.normalize('NFC').replace(/\s+/g, ' ').trim();

/**
 * 换 id（同步去重）时搬清单：字幕不同就按起点 ±0.02 s + 文本重新对齐，对不上的标 lost（不猜新位置）；
 * newLines 没给（拿不到新字幕）且字幕不同 → 全部标 lost。片段、媒体身份原样带走。
 */
export function movedKeepRow(
  row: KeepAudioRow,
  toId: string,
  same: boolean,
  newLines: readonly { start: number; text: string }[] | null,
  newSrt: string | null,
  now: number,
): KeepAudioRow {
  const lines = row.lines.map(l => {
    if (same || l.lost) return l;
    const hit = newLines?.some(n => Math.abs(n.start - l.start) <= 0.02 && norm(n.text) === norm(l.text));
    return hit ? l : { ...l, lost: true as const };
  });
  return {
    ...row, id: keepRowId(toId), videoId: toId, lines,
    srt: !same && newSrt ? newSrt : row.srt, updatedAt: Math.max(now, row.updatedAt + 1),
  };
}
