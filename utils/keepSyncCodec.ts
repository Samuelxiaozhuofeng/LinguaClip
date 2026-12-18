// 保留原声发到手机（docs/keep-audio.md §8）的网盘文件格式与严格解析（纯逻辑，PWA 安全）：
// 电脑清单 keep/<devId>.json.gz、手机回传 keep/<phoneId>.ops.json.gz；坏 / 未知版本 = null（调用方保留旧副本，不当成删除）。
import type { WatchMark } from './watchMarksPure';
import { segOfLine } from './keepAudioPure';

export const KEEP_SYNC_V = 1;
export const KEEP_SEG_RE = /^[0-9a-f]{32}\.m4a$/;
export const KEEP_DEV_RE = /^[0-9a-f-]{1,80}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MARK_ID_RE = /^\d{1,7}\.\d{2}$/;
const UNDERSTOOD = ['blind', 'faded', 'text'] as const;

// 逻辑段 id（= 电脑清单的 cutKey，可缺：旧电脑一文件一段）；行的 seg 指向它，多段可共用一个 file（docs/keep-audio.md §2.1）。
export interface KeepSyncLine { start: number; end: number; text: string; file: string; seg?: string; idx?: number }
export interface KeepSyncSeg { file: string; sha256: string; bytes: number; from: number; to: number; id?: string }
export interface KeepSyncItem {
  videoId: string;
  title: string;
  lang?: string;
  srt: string;
  dur: number;
  marks: WatchMark[];
  lines: KeepSyncLine[];
  segs: KeepSyncSeg[];
}
// gone：电脑上已删的标记（发布时比对上一版发现的），手机据此不再显示，回传的旧「新增」也不复活它。
// dev 可缺（旧电脑不写）：与 at 组成协议版本 (at, dev) 比较；缺 = 同 at 时算删除赢。
export interface KeepGone { v: string; m: string; at: number; dev?: string }
export interface KeepManifest {
  v: number;
  devId: string;
  at: number;
  opsApplied: Record<string, number>; // 手机 id → 电脑已收下（应用 / 判旧 / 暂存）的该手机操作的最大 at
  gone: KeepGone[];
  items: KeepSyncItem[];
}

export type KeepOpKind = 'add' | 'remove' | 'understood' | 'ununderstood' | 'visit';
export interface KeepOpFields { start?: number; end?: number; text?: string; understood?: WatchMark['understood']; understoodAt?: number; visitedAt?: number }
export interface KeepOp {
  opId: string;
  to: string;       // 目标电脑 devId（这条标记来自哪台电脑的清单）
  videoId: string;
  markId: string;   // = start.toFixed(2)
  kind: KeepOpKind;
  fields: KeepOpFields;
  at: number;       // 手机 bumpTs
  devId: string;    // 手机 devId
  srt: string;      // 手机看到的清单 srt（电脑的清单 srt 变了 → 暂存不应用）
}
export interface KeepOpsFile {
  v: number;
  devId: string;
  at: number;
  ops: KeepOp[];
  got: Record<string, number>; // 电脑 devId → 手机已收下的清单 at（电脑据此判断能否删远端片段）
  have: string[];             // 手机本地已校验可离线的片段名
  miss?: string[];            // 手机下载时网盘上找不到的片段名（可缺：旧手机不报）；电脑据此核对远端并补传
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === 'string';
const posInt = (v: unknown): v is number => num(v) && Number.isInteger(v) && v >= 0;
const segKey = (v: unknown): v is string => str(v) && v.length > 0 && v.length <= 128;

function parseStampMap(v: unknown): Record<string, number> | null {
  if (v === undefined) return {};
  if (!isObj(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v)) {
    if (!KEEP_DEV_RE.test(k) || !num(n) || n < 0) return null;
    out[k] = n;
  }
  return out;
}

function parseMark(v: unknown): WatchMark | null {
  if (!isObj(v) || !str(v.id) || !MARK_ID_RE.test(v.id) || !num(v.start) || !num(v.end) || !str(v.text)) return null;
  if (!num(v.session) || !num(v.createdAt) || !num(v.updatedAt) || v.start.toFixed(2) !== v.id) return null;
  if (v.visitedAt !== undefined && !num(v.visitedAt)) return null;
  if (v.understood !== undefined && !UNDERSTOOD.includes(v.understood as never)) return null;
  if (v.understoodAt !== undefined && !num(v.understoodAt)) return null;
  const m: WatchMark = { id: v.id, start: v.start, end: v.end, text: v.text, session: v.session, createdAt: v.createdAt, updatedAt: v.updatedAt };
  if (v.visitedAt !== undefined) m.visitedAt = v.visitedAt as number;
  if (v.helped === true) m.helped = true;
  if (v.understood !== undefined) m.understood = v.understood as WatchMark['understood'];
  if (v.understoodAt !== undefined) m.understoodAt = v.understoodAt as number;
  return m;
}

function parseItem(v: unknown): KeepSyncItem | null {
  if (!isObj(v) || !str(v.videoId) || !v.videoId || !str(v.title) || !str(v.srt) || !num(v.dur) || v.dur <= 0) return null;
  if (v.lang !== undefined && !str(v.lang)) return null;
  if (!Array.isArray(v.marks) || !Array.isArray(v.lines) || !Array.isArray(v.segs)) return null;
  const segs: KeepSyncSeg[] = [];
  const byFile = new Map<string, KeepSyncSeg>();
  const ids = new Set<string>();
  for (const s of v.segs) {
    if (!isObj(s) || !str(s.file) || !KEEP_SEG_RE.test(s.file) || !str(s.sha256) || !SHA_RE.test(s.sha256)) return null;
    if (s.file !== `${s.sha256.slice(0, 32)}.m4a` || !num(s.bytes) || s.bytes <= 0 || !num(s.from) || !num(s.to) || s.from < 0 || s.to <= s.from) return null;
    if (s.id !== undefined && !segKey(s.id)) return null;
    // 共用一个物理文件的逻辑段：内容必须一致；没有 id 的段（旧电脑）不许和别的段同名。
    const had = byFile.get(s.file);
    if (had && (s.id === undefined || had.id === undefined || had.sha256 !== s.sha256 || had.bytes !== s.bytes)) return null;
    if (s.id !== undefined && ids.has(s.id as string)) return null;
    const seg: KeepSyncSeg = { file: s.file, sha256: s.sha256, bytes: s.bytes, from: s.from, to: s.to, ...(s.id !== undefined ? { id: s.id as string } : {}) };
    if (seg.id) ids.add(seg.id);
    byFile.set(seg.file, seg);
    segs.push(seg);
  }
  const lines: KeepSyncLine[] = [];
  for (const l of v.lines) {
    if (!isObj(l) || !num(l.start) || !num(l.end) || l.end < l.start || !str(l.text) || !str(l.file)) return null;
    if (l.seg !== undefined && !segKey(l.seg)) return null;
    const seg = segOfLine(segs, { file: l.file, seg: l.seg as string | undefined });
    if (!seg || l.start < seg.from - 0.002 || l.end > seg.to + 0.002) return null;
    if (l.idx !== undefined && !posInt(l.idx)) return null;
    lines.push({
      start: l.start, end: l.end, text: l.text, file: l.file,
      ...(l.seg !== undefined ? { seg: l.seg as string } : {}), ...(l.idx !== undefined ? { idx: l.idx as number } : {}),
    });
  }
  const marks: WatchMark[] = [];
  for (const m of v.marks) {
    const mk = parseMark(m);
    if (!mk) return null;
    marks.push(mk);
  }
  return { videoId: v.videoId, title: v.title, ...(v.lang !== undefined ? { lang: v.lang as string } : {}), srt: v.srt, dur: v.dur, marks, lines, segs };
}

/** 电脑清单：严格解析。版本不认识 / 任何一项坏 → null（整份不用，保留旧副本）。多余字段忽略。 */
export function parseKeepManifest(raw: string): KeepManifest | null {
  let o: unknown;
  try { o = JSON.parse(raw); } catch { return null; }
  if (!isObj(o) || o.v !== KEEP_SYNC_V || !str(o.devId) || !KEEP_DEV_RE.test(o.devId) || !num(o.at) || o.at <= 0) return null;
  const opsApplied = parseStampMap(o.opsApplied);
  if (!opsApplied || !Array.isArray(o.items)) return null;
  const gone: KeepGone[] = [];
  for (const g of Array.isArray(o.gone) ? o.gone : []) {
    if (!isObj(g) || !str(g.v) || !str(g.m) || !MARK_ID_RE.test(g.m) || !num(g.at) || (g.dev !== undefined && !str(g.dev))) return null;
    gone.push({ v: g.v, m: g.m, at: g.at, ...(str(g.dev) ? { dev: g.dev } : {}) });
  }
  const items: KeepSyncItem[] = [];
  const seen = new Set<string>();
  for (const it of o.items) {
    const item = parseItem(it);
    if (!item || seen.has(item.videoId)) return null;
    seen.add(item.videoId);
    items.push(item);
  }
  return { v: KEEP_SYNC_V, devId: o.devId, at: o.at, opsApplied, gone, items };
}

const KINDS: readonly KeepOpKind[] = ['add', 'remove', 'understood', 'ununderstood', 'visit'];

/** 一条操作：缺字段 / 类型不对 = null（跳过这条，绝不当成删除）。 */
export function parseKeepOp(v: unknown): KeepOp | null {
  if (!isObj(v) || !str(v.opId) || !v.opId || v.opId.length > 80 || !str(v.to) || !KEEP_DEV_RE.test(v.to)) return null;
  if (!str(v.videoId) || !v.videoId || !str(v.markId) || !MARK_ID_RE.test(v.markId) || !KINDS.includes(v.kind as KeepOpKind)) return null;
  if (!num(v.at) || v.at <= 0 || !str(v.devId) || !KEEP_DEV_RE.test(v.devId) || !str(v.srt) || !isObj(v.fields)) return null;
  const f = v.fields;
  const fields: KeepOpFields = {};
  const kind = v.kind as KeepOpKind;
  if (kind === 'add') {
    if (!num(f.start) || !num(f.end) || f.end < f.start || !str(f.text) || f.start.toFixed(2) !== v.markId) return null;
    Object.assign(fields, { start: f.start, end: f.end, text: f.text });
  } else if (kind === 'understood') {
    if (!UNDERSTOOD.includes(f.understood as never) || !num(f.understoodAt)) return null;
    Object.assign(fields, { understood: f.understood, understoodAt: f.understoodAt });
  } else if (kind === 'visit') {
    if (!num(f.visitedAt)) return null;
    fields.visitedAt = f.visitedAt;
  }
  return { opId: v.opId, to: v.to, videoId: v.videoId, markId: v.markId, kind, fields, at: v.at, devId: v.devId, srt: v.srt };
}

/** 手机回传文件：外壳坏 / 未知版本 = null；单条坏操作跳过（计数），不影响其余。 */
export function parseKeepOps(raw: string): { file: KeepOpsFile; skipped: number } | null {
  let o: unknown;
  try { o = JSON.parse(raw); } catch { return null; }
  if (!isObj(o) || o.v !== KEEP_SYNC_V || !str(o.devId) || !KEEP_DEV_RE.test(o.devId) || !num(o.at)) return null;
  const got = parseStampMap(o.got);
  if (!got) return null;
  const ops: KeepOp[] = [];
  let skipped = 0;
  for (const op of Array.isArray(o.ops) ? o.ops : []) {
    const p = parseKeepOp(op);
    if (p && p.devId === o.devId) ops.push(p);
    else skipped++;
  }
  const names = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((n): n is string => str(n) && KEEP_SEG_RE.test(n)))] : []);
  const miss = names(o.miss);
  return { file: { v: KEEP_SYNC_V, devId: o.devId, at: o.at, ops, got, have: names(o.have), ...(miss.length ? { miss } : {}) }, skipped };
}

/** 清单内容指纹（不含 at）：没变就不重发。 */
export function keepManifestHash(m: Pick<KeepManifest, 'opsApplied' | 'gone' | 'items'>): string {
  return stableHash(JSON.stringify({ o: Object.entries(m.opsApplied).sort(), g: m.gone, i: m.items }));
}

/** 小而稳定的字符串指纹（FNV-1a 双路 → 16 位十六进制；只用于「变没变」）。 */
export function stableHash(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export const keepManifestPath = (devId: string) => `keep/${devId}.json.gz`;
export const keepOpsPath = (devId: string) => `keep/${devId}.ops.json.gz`;
export const keepSegPath = (devId: string, file: string) => `keep/${devId}/${file}`;

/** keep/ 目录里的条目 → { 电脑清单, 手机回传 }（按 devId）。 */
export function splitKeepEntries<E extends { name: string }>(entries: readonly E[]): { manifests: Map<string, E>; ops: Map<string, E> } {
  const manifests = new Map<string, E>(), ops = new Map<string, E>();
  for (const e of entries) {
    if (e.name.endsWith('.ops.json.gz')) {
      const id = e.name.slice(0, -'.ops.json.gz'.length);
      if (KEEP_DEV_RE.test(id)) ops.set(id, e);
    } else if (e.name.endsWith('.json.gz')) {
      const id = e.name.slice(0, -'.json.gz'.length);
      if (KEEP_DEV_RE.test(id)) manifests.set(id, e);
    }
  }
  return { manifests, ops };
}
