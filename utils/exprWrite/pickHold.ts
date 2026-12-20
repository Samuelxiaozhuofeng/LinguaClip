// 写一句选词新建词卡的可撤销暂挂标记（纯逻辑，零 Tauri / 零循环依赖）：撤销期内不发布新增、保留既有墓碑，超期或改动即放行。
import { hasReviewTrace, type ReviewCard } from '../reviewSchedule';
import type { CardSyncMeta } from '../syncTypes';

export const META_PICK_HOLDS = 'expr_write_holds';
export const PICK_HOLD_TTL_MS = 10 * 60_000;

export interface PickHold {
  token: string;
  createdAt: number;
  bornAt: number;
  noteAt: number;
  noteBy: string;
  text: string;
  word: string;
  definition: string;
  prevTomb: number;
  hadKept: boolean;
  expiresAt: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parseHold(v: unknown): PickHold | null {
  if (!isRecord(v)) return null;
  if (typeof v.token !== 'string' || !v.token) return null;
  if (!isNum(v.createdAt) || !isNum(v.bornAt) || !isNum(v.noteAt) || !isNum(v.prevTomb) || !isNum(v.expiresAt)) return null;
  if (typeof v.noteBy !== 'string' || typeof v.text !== 'string' || typeof v.word !== 'string' || typeof v.definition !== 'string') return null;
  if (typeof v.hadKept !== 'boolean') return null;
  return {
    token: v.token,
    createdAt: v.createdAt,
    bornAt: v.bornAt,
    noteAt: v.noteAt,
    noteBy: v.noteBy,
    text: v.text,
    word: v.word,
    definition: v.definition,
    prevTomb: v.prevTomb,
    hadKept: v.hadKept,
    expiresAt: v.expiresAt,
  };
}

export function readPickHoldsRow(row: unknown): Record<string, PickHold> {
  if (!isRecord(row) || !isRecord(row.map)) return {};
  const out: Record<string, PickHold> = {};
  for (const [k, v] of Object.entries(row.map)) {
    const h = parseHold(v);
    if (k && h) out[k] = h;
  }
  return out;
}

export function readPickHoldsFromReviewMeta(metaRows: Record<string, unknown>[]): Record<string, PickHold> {
  const row = metaRows.find(r => isRecord(r) && r.id === META_PICK_HOLDS);
  return readPickHoldsRow(row);
}

export function isUntouchedPickCard(cur: ReviewCard, meta: CardSyncMeta | undefined, hold: PickHold): boolean {
  return cur.createdAt === hold.createdAt
    && (meta?.bornAt ?? 0) === hold.bornAt
    && (meta?.noteAt ?? 0) === hold.noteAt
    && (meta?.noteBy ?? '') === hold.noteBy
    && !hasReviewTrace(cur, meta)
    && !cur.saved
    && cur.reasons.length === 1 && cur.reasons[0] === 'lookup'
    && !cur.clip && !cur.ankiAt && !cur.ai && !cur.videoPath
    && cur.text === hold.text
    && cur.word === hold.word
    && cur.definition === hold.definition
    && (cur.example ?? '') === '';
}

/** True only while inside the undo window (guards backwards clock jumps too) and the card is untouched. */
export function isPickHoldActive(cur: ReviewCard, meta: CardSyncMeta | undefined, hold: PickHold, now: number): boolean {
  if (now < hold.createdAt || now >= hold.expiresAt) return false;
  return isUntouchedPickCard(cur, meta, hold);
}
