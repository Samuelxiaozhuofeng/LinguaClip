// 手机副本的「现在用哪一版」与持有者计算（docs/keep-audio.md §8，纯逻辑，同步回合 / 回听列表 / 复习卡回退共用）：
// 新版片段没收齐而旧版本机齐全 → 先用旧版（held，每集一个槽）；换版 / 不再发 / 收起时被替下的条目进「为卡留」（cardHeld，跨版本按行累积），
// 只留本机复习卡还要用的行；物理文件按所有目标的引用并集保护。
import { keptSpan } from './keepAudioCapsPure';
import { segOfLine, type KeepAudioRow } from './keepAudioPure';
import type { KeepOp, KeepSyncItem } from './keepSyncCodec';
import type { KeepCardRef, KeepCopy, KeepPhoneFiles } from './keepSyncTypes';

/** 副本库里一份副本的行 id：同一台电脑在不同同步目标上各存一份（旧库的 `copy:<电脑id>` 照读）。 */
export const copyRowId = (target: string, from: string) => `copy:${from}|${target}`;

export const itemFiles = (item: KeepSyncItem) => [...new Set(item.segs.map(s => s.file))];
export const itemReady = (item: KeepSyncItem, files: Pick<KeepPhoneFiles, 'ok'>) => itemFiles(item).every(n => !!files.ok[n]);
const sameItem = (a: KeepSyncItem, b: KeepSyncItem) => JSON.stringify([a.srt, a.lines, a.segs]) === JSON.stringify([b.srt, b.lines, b.segs]);

/** 这份副本现在显示 / 回听用的条目：新版没收齐、旧版齐全 → 旧版（标记、标题取新版的）。 */
export function effectiveItems(c: KeepCopy, files: Pick<KeepPhoneFiles, 'ok'>): KeepSyncItem[] {
  if (c.retired) return [];
  return (c.manifest?.items ?? []).map(it => {
    const h = c.held?.[it.videoId];
    if (h?.why === 'old' && !itemReady(it, files) && itemReady(h.item, files)) return { ...h.item, title: it.title, marks: it.marks };
    return it;
  });
}

/** 这份副本为复习卡留的条目（按集）：新字段 cardHeld + 旧库 held 里的 why: card。 */
export function cardHeldOf(c: KeepCopy): Record<string, KeepSyncItem[]> {
  const out: Record<string, KeepSyncItem[]> = {};
  for (const [vid, list] of Object.entries(c.cardHeld ?? {})) out[vid] = [...list];
  for (const [vid, h] of Object.entries(c.held ?? {})) if (h.why === 'card') (out[vid] ??= []).push(h.item);
  return out;
}
const oldOnly = (held: KeepCopy['held']) => Object.fromEntries(Object.entries(held ?? {}).filter(([, h]) => h.why === 'old'));

/** 复习卡回退能用的条目（新到旧）：每份副本的当前条目 + 为复习卡留着的条目（收起的副本连旧版槽一起）。 */
export function cardItems(copies: readonly KeepCopy[], files: Pick<KeepPhoneFiles, 'ok'>): { item: KeepSyncItem; at: number }[] {
  return copies.flatMap(c => [
    ...effectiveItems(c, files),
    ...Object.values(c.held ?? {}).filter(h => h.why === 'card' || c.retired).map(h => h.item),
    ...Object.values(c.cardHeld ?? {}).flat(),
  ].map(item => ({ item, at: c.at }))).sort((a, b) => b.at - a.at);
}

/** 所有目标、所有副本（新版、旧版、为卡留的）引用的片段：同步清理一个都不删。 */
export function copiesHeld(copies: readonly KeepCopy[]): Set<string> {
  const out = new Set<string>();
  for (const c of copies) {
    for (const it of c.manifest?.items ?? []) itemFiles(it).forEach(n => out.add(n));
    for (const h of Object.values(c.held ?? {})) itemFiles(h.item).forEach(n => out.add(n));
    for (const it of Object.values(c.cardHeld ?? {}).flat()) itemFiles(it).forEach(n => out.add(n));
  }
  return out;
}

/** keptSpan 只读 lines / segs 的定位字段：同步条目可直接借用（segOfLine 认 id）。 */
const asRow = (item: KeepSyncItem) => item as unknown as KeepAudioRow;

/** 复习卡按「起点 + 文字 + 完整句尾」对上条目的覆盖行 → 用到的片段（§5，不退回只按时间）。 */
export function cardSpanFile(item: KeepSyncItem, c: Pick<KeepCardRef, 'start' | 'end' | 'text'>): string | null {
  return keptSpan(asRow(item), c.start, c.end, c.text)?.file ?? null;
}

/** 这些条目里，本机复习卡还要用的片段。 */
export function cardFiles(cards: readonly KeepCardRef[], items: readonly KeepSyncItem[]): Set<string> {
  const byVid = new Map<string, KeepSyncItem[]>();
  for (const it of items) byVid.set(it.videoId, [...(byVid.get(it.videoId) ?? []), it]);
  const out = new Set<string>();
  for (const c of cards) for (const it of byVid.get(c.videoId) ?? []) {
    const f = cardSpanFile(it, c);
    if (f) out.add(f);
  }
  return out;
}

/** 手机上本机原声清单（备份恢复来的）这一类持有者：有读不出的行 / 正在恢复 = 未知（null，同步清理一个不删）。 */
export function phoneKeepHolders(all: { files: ReadonlySet<string>; unknown: readonly string[] }, restorePending: boolean): string[] | null {
  if (restorePending || all.unknown.length) return null;
  return [...all.files];
}

/** 旧库只有一行 ops（不分目标）：发给这个目标里某台电脑的归这个目标，其余留在旧行等它自己的目标认领。 */
export function splitLegacyOps(legacy: readonly KeepOp[], froms: ReadonlySet<string>): { mine: KeepOp[]; rest: KeepOp[] } {
  return { mine: legacy.filter(o => froms.has(o.to)), rest: legacy.filter(o => !froms.has(o.to)) };
}

/** 只留本机已有文件的行（为卡留允许整集不齐）；一行都不剩 = null。keep 给了 = 再只留这些文件的行。 */
function onlyLines(item: KeepSyncItem, files: Pick<KeepPhoneFiles, 'ok'>, keep?: ReadonlySet<string>): KeepSyncItem | null {
  const lines = item.lines.filter(l => !!files.ok[l.file] && !!segOfLine(item.segs, l) && (!keep || keep.has(l.file)));
  if (!lines.length) return null;
  const used = new Set(lines.map(l => l.file));
  return { ...item, marks: [], lines, segs: item.segs.filter(s => used.has(s.file)) };
}
const lineKey = (l: KeepSyncItem['lines'][number]) => JSON.stringify([l.start, l.end, l.text, l.file]);

/** 为卡留的条目去重：同一行（起止 + 文字 + 文件）只留第一次出现的那份；空了的条目丢掉。 */
function dedupeCardHeld(byVid: Record<string, KeepSyncItem[]>): NonNullable<KeepCopy['cardHeld']> {
  const out: NonNullable<KeepCopy['cardHeld']> = {};
  for (const [vid, list] of Object.entries(byVid)) {
    const seen = new Set<string>();
    const kept: KeepSyncItem[] = [];
    for (const it of list) {
      const lines = it.lines.filter(l => !seen.has(lineKey(l)));
      lines.forEach(l => seen.add(lineKey(l)));
      if (!lines.length) continue;
      const used = new Set(lines.map(l => l.file));
      kept.push({ ...it, lines, segs: it.segs.filter(s => used.has(s.file)) });
    }
    if (kept.length) out[vid] = kept;
  }
  return out;
}

export type HeldParts = Pick<KeepCopy, 'held' | 'cardHeld'>;

/**
 * 收到新清单（或副本收起，next = []）时：每集上一份正在用的版本若和新版不同、且本机齐全，挂在 held（old）里等新版收齐；
 * 被替下的其余条目（上一个旧版槽、没收齐的上一版、新清单里没有了的集）里本机已有文件的行，都并进为卡留的候选（之后按复习卡筛）。
 * 之前为卡留的照留。
 */
export function holdOnReplace(prev: KeepCopy | null, next: KeepSyncItem[], files: Pick<KeepPhoneFiles, 'ok'>): HeldParts {
  if (!prev) return { held: {}, cardHeld: {} };
  const held: NonNullable<KeepCopy['held']> = {};
  const cand = cardHeldOf(prev);
  const cur = new Map(effectiveItems(prev, files).map(it => [it.videoId, it]));
  const nextById = new Map(next.map(it => [it.videoId, it]));
  for (const [vid, it] of nextById) {
    const old = cur.get(vid);
    if (old && !sameItem(old, it) && itemReady(old, files)) held[vid] = { item: { ...old, marks: [] }, why: 'old' };
  }
  const before = [...(prev.retired ? [] : prev.manifest?.items ?? []), ...Object.values(oldOnly(prev.held)).map(h => h.item)];
  for (const it of before) {
    const nx = nextById.get(it.videoId);
    if (nx && sameItem(nx, it)) continue;
    if (held[it.videoId] && sameItem(held[it.videoId].item, it)) continue;
    const part = onlyLines(it, files);
    if (part) (cand[it.videoId] ??= []).push(part);
  }
  return { held, cardHeld: dedupeCardHeld(cand) };
}

/**
 * 一轮下载之后整理（自动回收与手动删本地下载共用 cardFiles 这套按卡计算）：新版没收齐 → 旧版槽整份留；新版收齐或电脑不再发 →
 * 旧版槽并进为卡留的候选。cards = null（读不出卡）→ 为卡留的全部原样留着，不据此清理；读得出 → 每份只留「卡还在、且新版没在本机覆盖同一行」
 * 用到的、本机文件还在的行（允许整集不齐）。
 */
export function pruneHeld(c: KeepCopy, files: Pick<KeepPhoneFiles, 'ok'>, cards: readonly KeepCardRef[] | null): HeldParts {
  const held: NonNullable<KeepCopy['held']> = {};
  const cand = cardHeldOf(c);
  const live = new Map((c.retired ? [] : c.manifest?.items ?? []).map(it => [it.videoId, it]));
  for (const [vid, h] of Object.entries(oldOnly(c.held))) {
    const now = live.get(vid);
    if (now && !itemReady(now, files) && itemReady(h.item, files)) { held[vid] = h; continue; }
    (cand[vid] ??= []).push(h.item);
  }
  if (cards === null) return { held, cardHeld: dedupeCardHeld(cand) };
  const out: Record<string, KeepSyncItem[]> = {};
  for (const [vid, list] of Object.entries(cand)) {
    const now = live.get(vid);
    const need = cards.filter(k => k.videoId === vid && !(now && files.ok[cardSpanFile(now, k) ?? '']));
    for (const it of list) {
      const t = onlyLines(it, files, cardFiles(need, [it]));
      if (t) (out[vid] ??= []).push(t);
    }
  }
  return { held, cardHeld: dedupeCardHeld(out) };
}
