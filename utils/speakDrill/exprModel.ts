// 「我的表达」（docs/sentence-mining.md「我的表达（C）」）的数据形状：三个 meta 行的类型、内部版本、上限、
// 同一表达的身份（学习语言 + 保守规范原形 + 同一语境义）、来源去重键，以及读 / 恢复共用的结构校验（读坏不当空集合）。
import type { Intent } from '../phraseParse';
import type { AnswerWay, TargetUse, UseEvidence } from './turnSession';

export const EXPR_ROW = 'speaking_expr';
export const EXPR_LOG_ROW = 'speaking_expr_log';
export const EXPR_SEEN_ROW = 'speaking_expr_seen';
export const EXPR_ROWS = [EXPR_ROW, EXPR_LOG_ROW, EXPR_SEEN_ROW] as const;
export type ExprRowId = (typeof EXPR_ROWS)[number];
export const EXPR_DATA_V = 1; // inside the rows: never the database / sync / backup version
export const EXPR_MAX_LEVEL = 3; // writing challenge ladder: 0 (default) .. 3, independent of 3/7/21 schedule

export const MAX_SOURCES = 5;
export const MAX_LOG = 10;
export const MAX_SPANS = 256; // per material, per kind
export const MAX_SEEN_MATERIALS = 400;

// Where the user saw it: the line's own text kept, so a revised subtitle can be searched again.
export type ExprSource = {
  videoId: string; srt: string; // subtitle SHA-256 when it was added
  line: number; at: number; len: number; // line index (parse order), offset and length of the expression in it
  start: number; end: number; text: string; // the line's times and text
  addedAt?: number;
  off?: boolean; // subtitles changed and the place could not be found once: disabled (text practice still works)
};
// box 0..3 → 1 / 3 / 7 / 21 days; `round` = what the schedule was before the round in progress (a retry / re-rate replaces, never stacks).
export type ExprSched = { stage: number; dueAt: number; lastAt?: number; round?: { id: string; stage: number; dueAt: number } };
export type Expr = {
  id: string; key: string; lang: string;
  base: string; text: string; meaning: string; note?: string; intent?: Intent; pattern?: string;
  sources: ExprSource[];
  addedAt: number;
  out?: number; // 移出: off the schedule, history kept, can come back
  mute?: number; // 不再推荐: never picked automatically, still practisable by name
  lost?: boolean; // every source's material was deleted: 原声不可用
  level?: number; // writing challenge step 0..3 (default 0, capped at 3; docs/expr-write.md)
  sched: ExprSched;
};
// One round's use of an expression (no transcript, no recording, no recognised text).
export type ExprLogEntry = {
  r: string; a: string; l: string; at: number; // round, its first attempt, its latest attempt
  way: AnswerWay; hint: number; saw: boolean; trans: boolean;
  use: TargetUse; by: UseEvidence; again: boolean; alone: boolean;
  topic?: { videoId: string; line: number } | null; // the question it answered (null: a situation prompt)
};
export type ExprLog = { entries: ExprLogEntry[]; alone?: number; firstAlone?: number; lastAlone?: number };
export type SeenKind = 'text' | 'sound' | 'picture';
export type SeenSpan = [number, number, number]; // start, end, last touched (oldest goes first past the cap)
export type SeenEntry = { srt: string; media: string; at: number } & Partial<Record<SeenKind, SeenSpan[]>>;

export type ExprMap = Record<string, Expr>;
export type LogMap = Record<string, ExprLog>;
export type SeenMap = Record<string, SeenEntry>;
export type ExprRow<T> = { id: ExprRowId; v: number; items: Record<string, T> };

// Same expression = same learning language + conservative base form (case and spacing only; accents kept) + same meaning.
// Unsure → kept apart: nothing fuzzier than this.
export const normBase = (s: string) => s.normalize('NFC').toLocaleLowerCase().replace(/\s+/gu, ' ').replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '');
const normMeaning = (s: string) => s.normalize('NFC').trim().toLocaleLowerCase().replace(/\s+/gu, ' ');
export const exprKey = (lang: string, base: string, meaning: string) => `${lang.trim().toLowerCase()}\u0000${normBase(base)}\u0000${normMeaning(meaning)}`;
export const exprLevel = (e: Pick<Expr, 'level'> | undefined): number => {
  const n = e?.level;
  return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(EXPR_MAX_LEVEL, Math.floor(n))) : 0;
};
export const sourceKey = (s: Pick<ExprSource, 'videoId' | 'srt' | 'line' | 'at' | 'len'>) => `${s.videoId}\u0000${s.srt}\u0000${s.line}\u0000${s.at}\u0000${s.len}`;
export const sourcePhrase = (s: Pick<ExprSource, 'text' | 'at' | 'len'>) => s.text.slice(s.at, s.at + s.len);

export function newUuid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b); else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// --- Structure checks (the store before every write, and checkBackup) ---

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const optStr = (v: unknown) => v === undefined || str(v);
const optNum = (v: unknown) => v === undefined || num(v);

const sourceOk = (s: unknown) => isObj(s) && str(s.videoId) && str(s.srt) && num(s.line) && num(s.at) && num(s.len)
  && num(s.start) && num(s.end) && str(s.text) && optNum(s.addedAt) && (s.off === undefined || typeof s.off === 'boolean');
const schedOk = (s: unknown) => isObj(s) && num(s.stage) && num(s.dueAt) && optNum(s.lastAt)
  && (s.round === undefined || (isObj(s.round) && str(s.round.id) && num(s.round.stage) && num(s.round.dueAt)));
const exprOk = (k: string, e: unknown) => isObj(e) && e.id === k && str(e.key) && str(e.lang) && str(e.base) && str(e.text) && str(e.meaning)
  && optStr(e.note) && optStr(e.intent) && optStr(e.pattern) && Array.isArray(e.sources) && e.sources.length <= MAX_SOURCES && e.sources.every(sourceOk)
  && num(e.addedAt) && optNum(e.out) && optNum(e.mute) && (e.lost === undefined || typeof e.lost === 'boolean')
  && (e.level === undefined || (num(e.level) && Number.isInteger(e.level) && e.level >= 0 && e.level <= EXPR_MAX_LEVEL)) && schedOk(e.sched);
const entryOk = (x: unknown) => isObj(x) && str(x.r) && str(x.a) && str(x.l) && num(x.at) && str(x.way) && num(x.hint)
  && typeof x.saw === 'boolean' && typeof x.trans === 'boolean' && str(x.use) && (x.by === null || str(x.by))
  && typeof x.again === 'boolean' && typeof x.alone === 'boolean'
  && (x.topic === undefined || x.topic === null || (isObj(x.topic) && str(x.topic.videoId) && num(x.topic.line)));
const logOk = (_k: string, l: unknown) => isObj(l) && Array.isArray(l.entries) && l.entries.length <= MAX_LOG && l.entries.every(entryOk)
  && optNum(l.alone) && optNum(l.firstAlone) && optNum(l.lastAlone);
const spansOk = (v: unknown) => v === undefined || (Array.isArray(v) && v.length <= MAX_SPANS
  && v.every(s => Array.isArray(s) && s.length === 3 && s.every(num) && s[1] > s[0]));
const seenOk = (_k: string, e: unknown) => isObj(e) && str(e.srt) && str(e.media) && num(e.at) && spansOk(e.text) && spansOk(e.sound) && spansOk(e.picture);
const CHECK: Record<ExprRowId, (k: string, v: unknown) => boolean> = { [EXPR_ROW]: exprOk, [EXPR_LOG_ROW]: logOk, [EXPR_SEEN_ROW]: seenOk };

// null = fine (or absent); 'newer' = written by a newer version (never read as empty, never overwritten); else what is broken.
export function exprRowProblem(row: unknown, id: ExprRowId): null | 'newer' | string {
  if (row === undefined || row === null) return null;
  if (!isObj(row) || row.id !== id) return `${id}`;
  if (!num(row.v) || row.v < 1) return `${id}.v`;
  if (row.v > EXPR_DATA_V) return 'newer';
  if (!isObj(row.items)) return `${id}.items`;
  const bad = Object.entries(row.items).find(([k, v]) => !CHECK[id](k, v));
  return bad ? `${id}.items.${bad[0]}` : null;
}

// How many expressions a set of meta rows holds (the restore confirm shows it); null = unreadable.
export function exprCount(meta: readonly unknown[] | undefined): number | null {
  const row = (meta ?? []).find(r => isObj(r) && r.id === EXPR_ROW) as ExprRow<Expr> | undefined;
  if (!row) return 0;
  return exprRowProblem(row, EXPR_ROW) ? null : Object.keys(row.items).length;
}
