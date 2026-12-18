// 保留原声的覆盖计算（docs/keep-audio.md §3，纯函数，test-keep-audio-plan.mjs 守着）：标记 + 前后句、卡片所在句 → 覆盖行、需核实名单、合并后的物理区间、统计与体积估算。
import type { WatchMark } from './watchMarksPure';
import type { Focus } from './reviewSchedule';

// 可调常量只在这一处（秒；码率 kbps）。
export const KEEP_CONST = {
  LEAD: 0.35,      // 句首前多留
  TAIL: 0.5,       // 句尾后多留
  MERGE_GAP: 1.0,  // 两段间隙 ≤ 这个就并成一个文件
  MAX_SEG: 300,    // 单个文件最长（超过再切开；单句本身更长时独占一个文件）
  MATCH_EPS: 0.02, // 标记 / 卡片按起点找行的容差
  KBPS: 96,        // 估算体积用的码率（与 keepCutArgs 的 -b:a 一致）
} as const;

export type KeepRole = 'mark' | 'ctx' | 'card' | 'word' | 'focus' | 'kept';
export const KEEP_ROLES: readonly KeepRole[] = ['mark', 'ctx', 'card', 'word', 'focus', 'kept'];

export interface PlanLineIn { startTime: number; endTime: number; text: string }
export interface PlanCardIn { videoId?: string; deck: 'line' | 'word'; start: number; end: number; text: string; focus?: Focus[] }

export interface KeepPlanInput {
  lines: readonly PlanLineIn[];            // parseSRT 结果（乱序也行，这里重排）
  marks: readonly WatchMark[];
  cards: readonly PlanCardIn[];            // 带 videoId 时只取这一集的
  videoId?: string;
  dur: number;                             // 原片时长（秒）
  mediaBytes?: number;                     // 原片大小：给了才算节省量
  prevLines?: readonly { start: number; end: number; text: string }[]; // 旧清单覆盖行：重建时保留（角色 kept）
  isReused?: (seg: { from: number; to: number }) => boolean; // 已有同 cutKey 的验证片段
}

// need = 这行要求片段装下的原片区间 [句首 − LEAD, 句尾 + TAIL] ∪ 听辨选区（夹到时长、毫秒取整）：释放授权按它核对覆盖（utils/keepAudioCover.ts）。
export interface KeepPlanLine { row: number; start: number; end: number; text: string; roles: KeepRole[]; seg: number; need: [number, number] }
export interface KeepPlanSeg { from: number; to: number; rows: number[]; reused: boolean }
// range = 起点与文字对上了，但标记的句尾超过了那句字幕的句尾（覆盖行装不下这条标记要放的范围）。
export interface KeepNeedCheck { kind: 'lost' | 'missing' | 'range'; markId: string; start: number; end: number; text: string }

export interface KeepPlanStats {
  marks: number;           // 回听条数（有效标记）
  edgeMarks: number;       // 标在首句 / 末句（缺前句或后句）
  overlapPairs: number;    // 涉及覆盖行的相邻字幕时间重叠对数
  straddle: number;        // 同时落在两个文件里的覆盖行（相邻文件互相重叠）
  splitByMax: number;      // 因 MAX_SEG 被迫切开的次数
  dupStart: number;        // 与别的行同一秒开始的覆盖行
  understood: number;      // 已听懂的标记
  markNoCard: number;      // 标记句没有卡片
  cardOnly: number;        // 只因卡片覆盖（不是标记 / 前后句 / 旧清单）的句子
  badLines: number;        // 坏时间行（非数、负数、尾早于头、起点超出时长）：不参与
  zeroLen: number;         // 零长度行（照常可覆盖）
  unmatchedCards: number;  // 找不到所在句的卡片（不阻止释放；没有自带片段的卡之后会缺声音）
  keptLost: number;        // 旧清单里对不上新字幕的行
}

export interface KeepPlan {
  lines: KeepPlanLine[];
  segs: KeepPlanSeg[];
  needCheck: KeepNeedCheck[];
  prevLost: number[];      // prevLines 里对不上新字幕的下标（构建时按 lost 行连旧片段一起留着，不猜新位置）
  blocked: boolean;        // 有需核实的标记 → 阻止释放
  unmatched: { idx: number; start: number; end: number; text: string }[]; // 找不到所在句 / 句尾超出的卡（idx = input.cards 下标），不阻止释放
  stats: KeepPlanStats;
  estimate: { seconds: number; newBytes: number; saving: number | null; skip: null | 'nothing' | 'noSaving' };
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const floor3 = (x: number) => Math.floor(x * 1000 + 1e-6) / 1000;
const ceil3 = (x: number) => Math.ceil(x * 1000 - 1e-6) / 1000;

interface Row { start: number; end: number; text: string; key: string }

function rowsOf(lines: readonly PlanLineIn[], dur: number): { rows: Row[]; bad: number; zero: number } {
  let bad = 0;
  let zero = 0;
  const ok: { r: Row; i: number }[] = [];
  lines.forEach((l, i) => {
    const s = l?.startTime;
    const e = l?.endTime;
    if (typeof s !== 'number' || typeof e !== 'number' || !Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e < s || s >= dur || typeof l.text !== 'string') {
      bad++;
      return;
    }
    if (e === s) zero++;
    ok.push({ r: { start: s, end: e, text: l.text, key: norm(l.text) }, i });
  });
  ok.sort((a, b) => (a.r.start - b.r.start) || (a.i - b.i)); // 同起点按原序号稳定
  return { rows: ok.map(x => x.r), bad, zero };
}

// 起点 ±EPS 且文本一致的行；多条取时间最近、再取靠前的。
function findRow(rows: Row[], start: number, text: string): number {
  const key = norm(text);
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].start < start - KEEP_CONST.MATCH_EPS) lo = mid + 1; else hi = mid;
  }
  let best = -1;
  for (let i = lo; i < rows.length && rows[i].start <= start + KEEP_CONST.MATCH_EPS; i++) {
    if (rows[i].key !== key) continue;
    if (best < 0 || Math.abs(rows[i].start - start) < Math.abs(rows[best].start - start)) best = i;
  }
  return best;
}

export function planKeepAudio(input: KeepPlanInput): KeepPlan {
  const { dur } = input;
  if (!(typeof dur === 'number' && Number.isFinite(dur) && dur > 0)) throw new Error(`keepPlan: bad duration ${dur}`);
  const { rows, bad, zero } = rowsOf(input.lines, dur);
  const roles = new Map<number, Set<KeepRole>>();
  const extra = new Map<number, [number, number][]>(); // 听辨选区：物理区间要整段装下
  const add = (row: number, role: KeepRole) => {
    if (row < 0 || row >= rows.length) return;
    if (!roles.has(row)) roles.set(row, new Set());
    roles.get(row)!.add(role);
  };

  const needCheck: KeepNeedCheck[] = [];
  const markRows: number[] = [];
  let understood = 0;
  let edgeMarks = 0;
  for (const m of input.marks) {
    if (m.understood) understood++;
    const row = m.lost ? -1 : findRow(rows, m.start, m.text);
    const over = row >= 0 && !(m.end <= rows[row].end + KEEP_CONST.MATCH_EPS);
    if (row < 0 || over) {
      needCheck.push({ kind: m.lost ? 'lost' : over ? 'range' : 'missing', markId: m.id, start: m.start, end: m.end, text: m.text });
      continue;
    }
    markRows.push(row);
    if (row === 0 || row === rows.length - 1) edgeMarks++;
    add(row, 'mark');
    add(row - 1, 'ctx');
    add(row + 1, 'ctx');
  }

  const cardRows = new Set<number>();
  let unmatchedCards = 0;
  const unmatched: KeepPlan['unmatched'] = [];
  for (const [idx, c] of input.cards.entries()) {
    if (input.videoId !== undefined && c.videoId !== undefined && c.videoId !== input.videoId) continue;
    if (!(typeof c.start === 'number' && c.start >= 0)) continue; // 无声旧收藏 / 看图例句
    const row = findRow(rows, c.start, c.text);
    // 卡片句尾超过那句字幕的句尾：覆盖行装不下它（keptSpan 也不会给它原声）→ 同「找不到行」，不冒充有原声。
    if (row < 0 || !(c.end <= rows[row].end + KEEP_CONST.MATCH_EPS)) { unmatchedCards++; unmatched.push({ idx, start: c.start, end: c.end, text: c.text }); continue; }
    cardRows.add(row);
    add(row, c.deck === 'word' ? 'word' : 'card');
    for (const f of c.focus ?? []) {
      if (f.lost || !Number.isFinite(f.from) || !Number.isFinite(f.to) || f.to <= f.from) continue;
      add(row, 'focus');
      if (!extra.has(row)) extra.set(row, []);
      extra.get(row)!.push([f.from, f.to]);
    }
  }

  const prevLost: number[] = [];
  (input.prevLines ?? []).forEach((p, i) => {
    const row = findRow(rows, p.start, p.text);
    if (row < 0) prevLost.push(i); else add(row, 'kept');
  });

  // 每行物理区间 [start-LEAD, end+TAIL]（加听辨选区），夹到 [0, 时长]，毫秒取整且一定装得下本句。
  const items = [...roles.keys()].sort((a, b) => a - b).map(row => {
    const r = rows[row];
    let a = r.start - KEEP_CONST.LEAD;
    let b = r.end + KEEP_CONST.TAIL;
    for (const [f, t] of extra.get(row) ?? []) { a = Math.min(a, f); b = Math.max(b, t); }
    return { row, a: Math.max(0, floor3(a)), b: Math.min(ceil3(dur), ceil3(b)) };
  }).sort((x, y) => (x.a - y.a) || (x.b - y.b) || (x.row - y.row));

  const segs: KeepPlanSeg[] = [];
  let splitByMax = 0;
  for (const it of items) {
    const cur = segs[segs.length - 1];
    const near = cur && it.a - cur.to <= KEEP_CONST.MERGE_GAP;
    if (near && Math.max(cur.to, it.b) - cur.from <= KEEP_CONST.MAX_SEG) {
      cur.to = Math.max(cur.to, it.b);
      cur.rows.push(it.row);
      continue;
    }
    if (near) splitByMax++;
    segs.push({ from: it.a, to: it.b, rows: [it.row], reused: false });
  }
  const needOf = new Map(items.map(it => [it.row, [it.a, it.b] as [number, number]]));
  const segOf = new Map<number, number>();
  segs.forEach((s, i) => {
    s.reused = !!input.isReused?.({ from: s.from, to: s.to });
    s.rows.forEach(r => segOf.set(r, i));
  });

  const lines: KeepPlanLine[] = [...roles.keys()].sort((a, b) => a - b).map(row => ({
    row, start: rows[row].start, end: rows[row].end, text: rows[row].text,
    roles: KEEP_ROLES.filter(k => roles.get(row)!.has(k)), seg: segOf.get(row)!, need: needOf.get(row)!,
  }));

  const covered = new Set(roles.keys());
  let overlapPairs = 0;
  for (let i = 0; i + 1 < rows.length; i++) {
    if ((covered.has(i) || covered.has(i + 1)) && rows[i].end > rows[i + 1].start) overlapPairs++;
  }
  const sameStart = (i: number) =>
    (i > 0 && Math.abs(rows[i - 1].start - rows[i].start) < 1e-9) || (i + 1 < rows.length && Math.abs(rows[i + 1].start - rows[i].start) < 1e-9);
  const straddle = lines.filter(l => segs.filter(s => l.start >= s.from && l.end <= s.to).length > 1).length;
  const markRowSet = new Set(markRows);
  const cardOnly = lines.filter(l => !l.roles.some(r => r === 'mark' || r === 'ctx' || r === 'kept')).length;

  const seconds = segs.reduce((n, s) => n + (s.to - s.from), 0);
  const perSec = (KEEP_CONST.KBPS * 1000) / 8;
  const newBytes = Math.round(segs.filter(s => !s.reused).reduce((n, s) => n + (s.to - s.from), 0) * perSec);
  const saving = typeof input.mediaBytes === 'number' && Number.isFinite(input.mediaBytes) ? input.mediaBytes - newBytes : null;
  const skip = !lines.length ? 'nothing' : saving !== null && saving <= 0 ? 'noSaving' : null;

  return {
    lines,
    segs,
    needCheck,
    prevLost,
    blocked: needCheck.length > 0,
    unmatched,
    stats: {
      marks: input.marks.length,
      edgeMarks,
      overlapPairs,
      straddle,
      splitByMax,
      dupStart: lines.filter(l => sameStart(l.row)).length,
      understood,
      markNoCard: [...markRowSet].filter(r => !cardRows.has(r)).length,
      cardOnly,
      badLines: bad,
      zeroLen: zero,
      unmatchedCards,
      keptLost: prevLost.length,
    },
    estimate: { seconds: Math.round(seconds * 1000) / 1000, newBytes, saving, skip },
  };
}
