// 手机「标记回听」界面用的读写（docs/keep-audio.md §8）：按素材列出收到的副本与下载状态、记标记操作（乐观生效，等同步回传）、
// 删掉本地下载 / 重新下载。只改本机副本库与 kept-audio/ 里同步下载的文件，从不碰电脑、卡片、备份恢复来的片段。
import { bumpTs } from './syncClock';
import { phoneMarks } from './keepSyncMerge';
import type { KeepOp, KeepOpFields, KeepOpKind, KeepSyncItem } from './keepSyncCodec';
import type { KeepCardRef, KeepCopy, KeepPhoneFiles, KeepPhoneStore } from './keepSyncTypes';
import type { WatchMark } from './watchMarksPure';
import { wantedSegs, type KeepDlErr } from './keepSyncPhone';
import { cardFiles, cardHeldOf, effectiveItems, itemFiles } from './keepPhoneView';

export type KeepItemState = 'offline' | 'pending' | 'failed' | 'removed';
export interface PhoneKeepEntry {
  from: string;
  target: string;            // 副本所在的同步目标（记操作要记到这个目标下）
  item: KeepSyncItem;
  marks: WatchMark[];        // 乐观视图（含本机没确认的操作）
  replay: WatchMark[];       // 能回听的：标记那句是覆盖行
  state: KeepItemState;
  err?: KeepDlErr | string;
  okFiles: number;
  totalFiles: number;
}

const norm = (t: string) => t.normalize('NFC').replace(/\s+/g, ' ').trim();
// 起点 ±0.02 s、文字一致、句尾不超过覆盖行句尾 + 0.02 s（与 keepAudioCapsPure.keptSpan 同规则）。
const coveredLine = (item: KeepSyncItem, m: { start: number; end: number; text: string }) =>
  item.lines.find(l => Math.abs(l.start - m.start) <= 0.02 && m.end >= m.start && m.end <= l.end + 0.02 && norm(l.text) === norm(m.text)) ?? null;

/** 这条标记在手机上能不能回听：它那句是覆盖行。 */
export const markReplayable = (item: KeepSyncItem, m: { start: number; end: number; text: string }) => !!coveredLine(item, m);

export function entryState(item: KeepSyncItem, files: KeepPhoneFiles): Pick<PhoneKeepEntry, 'state' | 'err' | 'okFiles' | 'totalFiles'> {
  const names = itemFiles(item); // 多段共用一个文件：按去重后的文件计数
  const okFiles = names.filter(n => files.ok[n]).length;
  const base = { okFiles, totalFiles: names.length };
  if (okFiles === names.length) return { ...base, state: 'offline' };
  if (files.skip.includes(item.videoId)) return { ...base, state: 'removed' };
  const fail = names.map(n => files.failed[n]).find(Boolean);
  return fail ? { ...base, state: 'failed', err: fail.err } : { ...base, state: 'pending' };
}

/** 列表：每台电脑副本里的每集（新版没收齐先用旧版；同一集多台电脑 / 多个目标都发了 → 取清单更新的那份）。 */
export async function listPhoneKeep(store: KeepPhoneStore): Promise<PhoneKeepEntry[]> {
  const [copies, files] = await Promise.all([store.copies(), store.files()]);
  const ops = new Map<string, KeepOp[]>();
  for (const t of new Set(copies.map(c => c.target))) ops.set(t, (await store.ops(t)).ops);
  const best = new Map<string, { c: KeepCopy; item: KeepSyncItem }>();
  for (const c of copies) for (const item of effectiveItems(c, files)) {
    const had = best.get(item.videoId);
    if (!had || had.c.at < c.at) best.set(item.videoId, { c, item });
  }
  return [...best.values()].map(({ c, item }) => {
    const marks = phoneMarks(item, ops.get(c.target) ?? [], c.from, c.manifest!.gone);
    return { from: c.from, target: c.target, item, marks, replay: marks.filter(m => markReplayable(item, m)), ...entryState(item, files) };
  }).sort((a, b) => a.item.title.localeCompare(b.item.title));
}

/** 记一条标记操作：at 用 bumpTs（比本机已有操作都新），opId 稳定唯一。 */
export async function recordKeepOp(
  store: KeepPhoneStore, devId: string,
  input: { from: string; target: string; item: KeepSyncItem; kind: KeepOpKind; markId: string; fields?: KeepOpFields },
  now = Date.now(),
): Promise<KeepOp> {
  let made: KeepOp | null = null;
  await store.mutateOps(input.target, o => {
    const prev = o.ops.reduce((m, x) => Math.max(m, x.at), o.lastAt);
    const at = bumpTs(prev, now);
    made = {
      opId: `${devId.slice(0, 8)}-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      to: input.from, videoId: input.item.videoId, markId: input.markId, kind: input.kind,
      fields: input.fields ?? {}, at, devId, srt: input.item.srt,
    };
    return { ...o, ops: [...o.ops, made] };
  });
  return made!;
}

/**
 * 删掉这集在手机上的下载：只删同步下载、别的素材 / 备份恢复的清单 / 本机复习卡（与同步回收同一套 cardFiles）都不用的片段；
 * 之后不自动重下。持有者读不出（清单或卡片）= 一个不删（抛 keep:holders_unknown）。
 */
export async function removeLocalDownload(
  store: KeepPhoneStore, videoId: string,
  io: { removeFiles(names: string[]): Promise<void>; otherHeld(): Promise<string[] | null>; cards(): Promise<KeepCardRef[] | null> },
): Promise<number> {
  const [copies, files] = await Promise.all([store.copies(), store.files()]);
  const skip = [...new Set([...files.skip, videoId])];
  const stillWanted = new Set(wantedSegs(copies, skip).keys());
  // 别的素材还挂着的旧版 / 为复习卡留的条目也算还要
  for (const c of copies) for (const h of Object.values(c.held ?? {})) if (h.item.videoId !== videoId) itemFiles(h.item).forEach(n => stillWanted.add(n));
  // 为复习卡留的（所有集，含这一集）一个不删：它们本来就只剩卡要用的行
  for (const c of copies) for (const it of Object.values(cardHeldOf(c)).flat()) itemFiles(it).forEach(n => stillWanted.add(n));
  const other = await io.otherHeld().catch(() => null);
  const cards = await io.cards().catch(() => null);
  if (!other || !cards) throw new Error('keep:holders_unknown');
  const otherSet = new Set(other);
  const items = copies.flatMap(c => [
    ...(c.manifest?.items ?? []).filter(i => i.videoId === videoId),
    ...Object.values(c.held ?? {}).map(h => h.item).filter(i => i.videoId === videoId && !(c.retired || c.held?.[videoId]?.why === 'card')),
  ]);
  const forCards = cardFiles(cards, items);
  const mine = new Set(items.flatMap(itemFiles));
  const drop = [...mine].filter(n => files.ok[n] && !stillWanted.has(n) && !otherSet.has(n) && !forCards.has(n));
  if (drop.length) await io.removeFiles(drop);
  drop.forEach(n => delete files.ok[n]);
  await store.putFiles({ ...files, skip });
  return drop.length;
}

/** 重新下载这集：取消「删掉下载」、清掉失败退避，下一轮同步就会拉。 */
export async function retryKeepDownload(store: KeepPhoneStore, videoId: string): Promise<void> {
  const [copies, files] = await Promise.all([store.copies(), store.files()]);
  const mine = new Set(copies.flatMap(c => (c.manifest?.items ?? []).filter(i => i.videoId === videoId).flatMap(i => i.segs.map(s => s.file))));
  for (const n of mine) delete files.failed[n];
  await store.putFiles({ ...files, skip: files.skip.filter(v => v !== videoId) });
}
