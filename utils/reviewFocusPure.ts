// 听辨片段与停止复习的纯逻辑（docs/relisten.md「听辨片段复习（第三期）」）：片段逐项校验、加 / 去、按原文重定位、
// 撤销删卡后重新盖章，跨端合并（focus 按 id 并集 + focusDel 删除永远赢 + resetAt；stopAt 带符号时间戳）与外来快照清洗。不碰 IndexedDB。
import type { Focus, FocusKind, ReviewCard } from './reviewSchedule';
import { bumpTs } from './syncClock';
import type { CardSyncMeta } from './syncTypes';

export const MAX_LOCAL_FOCUS = 5; // 本机给一句加片段的上限（跨端合并后超过不裁）

const KINDS: readonly FocusKind[] = ['exact', 'estimate', 'mismatch'];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numOr0 = (v: unknown) => (isNum(v) ? v : 0);
const own = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

// 单项骨架：有限时间、整数下标、非空文本、from < to、kind 合法。坏的不显示、原样保留、不覆写。
export function focusItemProblem(f: unknown): string | null {
  if (!isObj(f)) return 'item';
  if (typeof f.id !== 'string' || !f.id) return 'id';
  const at = f.at;
  if (!Array.isArray(at) || at.length !== 2 || !Number.isInteger(at[0]) || !Number.isInteger(at[1]) || at[0] < 0 || at[1] <= at[0]) return 'at';
  if (typeof f.text !== 'string' || !f.text) return 'text';
  if (!isNum(f.from) || !isNum(f.to) || f.from < 0 || !(f.from < f.to)) return 'time';
  if (f.shift !== undefined && !isNum(f.shift)) return 'shift';
  if (!KINDS.includes(f.kind as FocusKind)) return 'kind';
  if (f.lost !== undefined && f.lost !== true) return 'lost';
  if (!isNum(f.createdAt) || !isNum(f.updatedAt)) return 'stamp';
  if (typeof f.updatedBy !== 'string') return 'updatedBy';
  return null;
}

// 不变量 5：0 ≤ a < b ≤ text.length 且切出来等于片段原文。
export const focusFits = (f: Pick<Focus, 'at' | 'text'>, text: string): boolean =>
  f.at[1] <= text.length && text.slice(f.at[0], f.at[1]) === f.text;

// 原文里唯一出现的位置；0 次或多次 = -1。
export const uniqueAt = (text: string, part: string): number => {
  if (!part) return -1;
  const i = text.indexOf(part);
  return i >= 0 && text.indexOf(part, i + 1) < 0 ? i : -1;
};

// 读取时逐项校验：骨架坏的、id 重复的不给；位置对不上原文的按片段原文在现在的原文里重找（唯一出现就用新位置），
// 找不到才当 lost 给。合并从不写 lost（docs/relisten.md「同步」），所以「对不上」统一在这里按最终原文判。
export function readFocus(card: Pick<ReviewCard, 'focus' | 'text'>): Focus[] {
  if (!Array.isArray(card.focus)) return [];
  const count = new Map<string, number>();
  for (const f of card.focus) if (isObj(f) && typeof f.id === 'string') count.set(f.id, (count.get(f.id) ?? 0) + 1);
  const out: Focus[] = [];
  const text = typeof card.text === 'string' ? card.text : '';
  for (const f of card.focus) {
    if (focusItemProblem(f) || count.get(f.id) !== 1) continue;
    if (f.lost || focusFits(f, text)) { out.push(f); continue; }
    const i = uniqueAt(text, f.text);
    out.push(i < 0 ? { ...f, lost: true } : { ...f, at: [i, i + f.text.length] });
  }
  return out;
}

// 查词卡上的选区 → 用户选的那段文字（按查词卡原文切）：[a, b] 两个整数、0 ≤ a < b ≤ refText.length，否则 null（越界不靠 slice 截短）。
export function selectionWant(refText: unknown, at: unknown): string | null {
  if (typeof refText !== 'string' || !Array.isArray(at) || at.length !== 2) return null;
  const [a, b] = at;
  return Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a < b && b <= refText.length ? refText.slice(a, b) : null;
}

// 选的那段文字在卡原文里的位置：原下标切出来一样就用原下标，否则按文字唯一重找；0 次或多次 = null。
// 写入（addFocusTo）和查词卡按钮判定（listenFocusUi.focusBtnState）共用，按钮不会把另一段误认成已记片段。
export function pinSelection(text: string, want: string, a: number, b: number): [number, number] | null {
  if (!want || !Number.isInteger(a) || !Number.isInteger(b)) return null;
  if (text.slice(a, b) === want) return [a, b];
  const i = uniqueAt(text, want);
  return i < 0 ? null : [i, i + want.length];
}

export interface FocusInput { at: [number, number]; from: number; to: number; shift?: number; kind: FocusKind }
export type AddFocusVerdict = 'added' | 'exists' | 'full' | 'bad';
export interface FocusStamp { now: number; by: string; id: string }

// 给一张卡加一个片段（不碰别的字段，{...card} 保留 clip）。同一范围已记过 = exists；本机已满 5 个 = full；at 对不上原文 = bad。
// want = 用户在查词卡上选中的原文（ref.text 切出来的）：卡上原文和查词卡不一样时，按它在卡的原文里唯一定位，找不到 = bad。
export function addFocusTo(card: ReviewCard, input: FocusInput, stamp: FocusStamp, want?: string): { card: ReviewCard; verdict: AddFocusVerdict; focus?: Focus } {
  let [a, b] = Array.isArray(input.at) ? input.at : [NaN, NaN];
  const text = typeof card.text === 'string' ? card.text : '';
  if (want !== undefined) {
    const pinned = pinSelection(text, want, a, b);
    if (!pinned) return { card, verdict: 'bad' };
    [a, b] = pinned;
  }
  const f: Focus = {
    id: stamp.id, at: [a, b], text: Number.isInteger(a) && Number.isInteger(b) ? text.slice(a, b) : '',
    from: input.from, to: input.to, ...(input.shift ? { shift: input.shift } : {}), kind: input.kind,
    createdAt: stamp.now, updatedAt: stamp.now, updatedBy: stamp.by,
  };
  if (focusItemProblem(f) || !focusFits(f, text)) return { card, verdict: 'bad' };
  const seen = readFocus(card);
  const same = seen.find(x => !x.lost && x.at[0] === a && x.at[1] === b);
  if (same) return { card, verdict: 'exists', focus: same };
  if (seen.length >= MAX_LOCAL_FOCUS) return { card, verdict: 'full' };
  return { card: { ...card, focus: [...(Array.isArray(card.focus) ? card.focus : []), f] }, verdict: 'added', focus: f };
}

// 去掉一个片段；去掉最后一个就删键（不留 []），卡本身留着。
export function withoutFocus(card: ReviewCard, id: string): { card: ReviewCard; removed?: Focus } {
  if (!Array.isArray(card.focus)) return { card };
  const removed = card.focus.find(f => isObj(f) && f.id === id);
  if (!removed) return { card };
  const rest = card.focus.filter(f => !(isObj(f) && f.id === id));
  const { focus: _drop, ...bare } = card;
  return { card: rest.length ? { ...bare, focus: rest } : bare, removed };
}

// 按（新）原文重定位一个片段：lost 的不动；位置还对得上 → 只平移时间（delta）；对不上 → 原文里唯一出现就改 at 并平移，
// 0 次或多次 → lost、保留原时间。stamp 给了且有变化 → updatedAt 往前推（换句起点这种改动要赢过旧设备）。
export function relocateFocusItem(f: Focus, text: string, delta = 0, stamp?: { now: number; by: string }): Focus {
  if (f.lost) return f;
  let next: Focus;
  if (focusFits(f, text)) {
    if (!delta) return f;
    next = { ...f, from: f.from + delta, to: f.to + delta };
  } else {
    const i = uniqueAt(text, f.text);
    next = i < 0 ? { ...f, lost: true } : { ...f, at: [i, i + f.text.length], from: f.from + delta, to: f.to + delta };
  }
  if (next.from < 0) next = { ...f, lost: true }; // 平移到 0 秒以前：时间不可信，照 lost 留原时间
  return stamp ? { ...next, updatedAt: bumpTs(f.updatedAt, stamp.now), updatedBy: stamp.by } : next;
}

// 整张卡的片段按卡上现在的 text 重定位（骨架坏的原样留）。没变化就交回同一个对象。
export function relocateCardFocus(card: ReviewCard, opts: { delta?: number; now?: number; by?: string } = {}): ReviewCard {
  if (!Array.isArray(card.focus) || !card.focus.length) return card;
  const stamp = opts.now !== undefined ? { now: opts.now, by: opts.by ?? '' } : undefined;
  let changed = false;
  const focus = card.focus.map(f => {
    if (focusItemProblem(f)) return f;
    const n = relocateFocusItem(f, card.text, opts.delta ?? 0, stamp);
    if (n !== f) changed = true;
    return n;
  });
  return changed ? { ...card, focus } : card;
}

// --- 停止 / 恢复：带符号时间戳 ---

// 绝对值大者胜、同毫秒停止胜（同 syncCardMerge.mergeSignedTs）。
const signedMerge = (a: number, b: number) => (Math.abs(a) !== Math.abs(b) ? (Math.abs(a) > Math.abs(b) ? a : b) : (a >= b ? a : b));
// 一边的停止状态：只有卡上 stopped、没有 stopAt 的先规范成正时间戳。
export const stopStateOf = (card: Pick<ReviewCard, 'stopped'>, meta?: CardSyncMeta): number =>
  signedMerge(numOr0(meta?.stopAt), isNum(card.stopped) && card.stopped > 0 ? card.stopped : 0);
// 这张卡这一世的边界：resetAt 与还没被消费的墓碑取大。本世的新写入（加片段、撤销去片段、停止、恢复）一律盖在它之后，
// 时钟回拨也不会被自己的 resetAt 当成上一世丢掉。
export const focusFloor = (meta: CardSyncMeta | undefined, tomb = 0): number => Math.max(numOr0(meta?.resetAt), numOr0(tomb), 0);
// 写停止 / 恢复：±bumpTs(max(|stopAt|, stopped, 边界), now)。
export const nextStopAt = (card: Pick<ReviewCard, 'stopped'>, meta: CardSyncMeta | undefined, on: boolean, now: number, tomb = 0): number => {
  const t = bumpTs(Math.max(Math.abs(numOr0(meta?.stopAt)), numOr0(card.stopped), focusFloor(meta, tomb)), now);
  return on ? t : -t;
};

// --- 合并 ---

// 同 id 两个版本谁留：先比 createdAt（重新盖章 = 更新的一世，压过上一世哪怕它 updatedAt 更大），再比 updatedAt、updatedBy、内容。
// 全序取最大，再按 resetAt 过滤，与「先过滤再取最大」等价，所以合并顺序无关。
function focusWins(x: Record<string, unknown>, y: Record<string, unknown>): boolean {
  const cx = numOr0(x.createdAt), cy = numOr0(y.createdAt);
  if (cx !== cy) return cx > cy;
  const ux = numOr0(x.updatedAt), uy = numOr0(y.updatedAt);
  if (ux !== uy) return ux > uy;
  const bx = typeof x.updatedBy === 'string' ? x.updatedBy : '', by = typeof y.updatedBy === 'string' ? y.updatedBy : '';
  if (bx !== by) return bx > by;
  return JSON.stringify(x) > JSON.stringify(y);
}

export function mergeFocusDel(...dels: (Record<string, number> | undefined)[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of dels) {
    if (!isObj(d)) continue;
    for (const [k, v] of Object.entries(d)) if (k && isNum(v) && (!own(out, k) || v > out[k])) out[k] = v;
  }
  const sorted: Record<string, number> = {}; // same key order whichever side came first
  for (const k of Object.keys(out).sort()) sorted[k] = out[k];
  return sorted;
}

export interface FocusState { focus: Focus[]; stop: number; focusDel: Record<string, number>; resetAt: number }

// 这一项在这个边界下还算这一世的：createdAt 晚于 resetAt、没被删。
const aliveUnder = (f: Record<string, unknown>, resetAt: number, focusDel: Record<string, number>): boolean =>
  !own(focusDel, f.id as string) && !(resetAt > 0 && !(numOr0(f.createdAt) > resetAt));

// 两边并起来，只做集合运算：先按生命周期（focusDel、createdAt ≤ resetAt）过滤每一个版本，再在留下的版本里按 id 取胜者（focusWins）。不重定位、不写 lost（位置对不对得上留给读取 / 主动改字幕按最终原文判），所以交换 / 结合 / 幂等都成立。
// stop 绝对值大者胜、|stop| ≤ resetAt 不采纳；focusDel 按 id 取最大；resetAt 取最大。无截断。
export function mergeFocusState(
  a: Pick<ReviewCard, 'focus' | 'stopped'>, mA: CardSyncMeta | undefined,
  b: Pick<ReviewCard, 'focus' | 'stopped'>, mB: CardSyncMeta | undefined,
): FocusState {
  const resetAt = Math.max(numOr0(mA?.resetAt), numOr0(mB?.resetAt), 0);
  const focusDel = mergeFocusDel(mA?.focusDel, mB?.focusDel);
  const byId = new Map<string, Focus>();
  for (const f of [...(Array.isArray(a.focus) ? a.focus : []), ...(Array.isArray(b.focus) ? b.focus : [])]) {
    if (!isObj(f) || typeof f.id !== 'string' || !f.id) continue; // 连 id 都没有的项合并时丢弃
    if (!aliveUnder(f, resetAt, focusDel)) continue;
    const prev = byId.get(f.id);
    if (!prev || focusWins(f as unknown as Record<string, unknown>, prev as unknown as Record<string, unknown>)) byId.set(f.id, f);
  }
  const focus = [...byId.values()]
    .sort((x, y) => numOr0(x.createdAt) - numOr0(y.createdAt) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  let stop = signedMerge(stopStateOf(a, mA), stopStateOf(b, mB));
  if (stop !== 0 && Math.abs(stop) <= resetAt) stop = 0;
  return { focus, stop, focusDel, resetAt };
}

// 摊到卡 / 元数据上（空了删键）。
export const focusCardPart = (s: FocusState): Pick<ReviewCard, 'focus' | 'stopped'> => ({
  ...(s.focus.length ? { focus: s.focus } : {}),
  ...(s.stop > 0 ? { stopped: s.stop } : {}),
});
export const focusMetaPart = (s: FocusState): Pick<CardSyncMeta, 'stopAt' | 'focusDel' | 'resetAt'> => ({
  ...(s.stop !== 0 ? { stopAt: s.stop } : {}),
  ...(Object.keys(s.focusDel).length ? { focusDel: s.focusDel } : {}),
  ...(s.resetAt > 0 ? { resetAt: s.resetAt } : {}),
});

export function applyState(card: ReviewCard, meta: CardSyncMeta, s: FocusState): { card: ReviewCard; meta: CardSyncMeta } {
  const { focus: _f, stopped: _s, ...c } = card;
  const { stopAt: _a, focusDel: _d, resetAt: _r, ...m } = meta;
  return { card: { ...c, ...focusCardPart(s) }, meta: { ...m, ...focusMetaPart(s) } };
}

// 卡删了又新建（同步里墓碑被更晚出生的版本压过）：把墓碑时刻记成 resetAt，上一世的片段 / 停止状态不再采纳。
export function withResetAt(card: ReviewCard, meta: CardSyncMeta, at: number): { card: ReviewCard; meta: CardSyncMeta } {
  if (!(at > numOr0(meta.resetAt))) return { card, meta };
  const m = { ...meta, resetAt: at };
  return applyState(card, m, mergeFocusState(card, m, card, m));
}

// 撤销删卡 / 搬到一个删过的 id 上：片段和停止状态按现在重新盖章（盖在 floor 之后），不被当成上一世的状态丢掉。
export function restampFocusState(card: ReviewCard, meta: CardSyncMeta, floor: number, now: number, by: string): { card: ReviewCard; meta: CardSyncMeta } {
  const focus = Array.isArray(card.focus)
    ? card.focus.map(f => (isObj(f) ? { ...f, createdAt: bumpTs(Math.max(numOr0(f.createdAt), floor), now), updatedAt: bumpTs(Math.max(numOr0(f.updatedAt), floor), now), updatedBy: by } : f))
    : undefined;
  const stop = stopStateOf(card, meta);
  const t = stop !== 0 ? bumpTs(Math.max(Math.abs(stop), floor), now) : 0;
  const { focus: _f, stopped: _s, ...c } = card;
  const { stopAt: _a, ...m } = meta;
  return {
    card: { ...c, ...(focus?.length ? { focus } : {}), ...(stop > 0 ? { stopped: t } : {}) },
    meta: { ...m, ...(stop !== 0 ? { stopAt: stop > 0 ? t : -t } : {}) },
  };
}

// --- 外来快照清洗（syncSnapshotBuild.parsePeerSnapshot）：坏项丢弃，返回丢了几项 ---

export function sanitizeCardFocusFields(card: Record<string, unknown>): number {
  let dropped = 0;
  if (own(card, 'focus')) {
    if (!Array.isArray(card.focus)) { delete card.focus; dropped++; } else {
      const byId = new Map<string, Focus>();
      for (const f of card.focus) {
        if (focusItemProblem(f)) { dropped++; continue; }
        const x = f as Focus, prev = byId.get(x.id);
        if (prev) dropped++;
        if (!prev || focusWins(x as unknown as Record<string, unknown>, prev as unknown as Record<string, unknown>)) byId.set(x.id, x);
      }
      if (byId.size) card.focus = [...byId.values()]; else delete card.focus;
    }
  }
  if (own(card, 'stopped') && !(isNum(card.stopped) && card.stopped > 0)) { delete card.stopped; dropped++; }
  return dropped;
}

export function sanitizeMetaFocusFields(meta: Record<string, unknown>): number {
  let dropped = 0;
  if (own(meta, 'stopAt') && !(isNum(meta.stopAt) && meta.stopAt !== 0)) { delete meta.stopAt; dropped++; }
  if (own(meta, 'focusDel')) {
    const clean = mergeFocusDel(meta.focusDel as Record<string, number>);
    if (!isObj(meta.focusDel) || Object.keys(clean).length !== Object.keys(meta.focusDel).length) dropped++;
    if (Object.keys(clean).length) meta.focusDel = clean; else delete meta.focusDel;
  }
  if (own(meta, 'resetAt') && !(isNum(meta.resetAt) && meta.resetAt >= 0)) { delete meta.resetAt; dropped++; }
  return dropped;
}
