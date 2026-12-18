// 听辨片段复习电脑端界面的纯逻辑（docs/relisten.md「听辨片段复习（第三期）」3b）：查词卡「加入听辨复习」按钮态与选区换字符起止、
// 复习「听辨」卡面用哪些片段 / 哪段能放 / 原文朱红分段、待定打分（改选不写两次）、卡片库筛选档位。不碰 IndexedDB、不碰界面。
import type { Clip, Focus, ReviewCard } from './reviewSchedule';
import { hasAudio, inReview } from './reviewSchedule';
import { MAX_LOCAL_FOCUS, pinSelection, readFocus, selectionWant } from './reviewFocusPure';
import { parseClipSpanFromFile } from './clipSpan';
import { isPictureId } from './picture/ids';
import { tokenizeText, TokenType } from './textTokenizer';
import type { UnitSel } from './listenSpan';

// 听辨条的选区（WORD 单位下标）→ 这句原文里的字符起止 [a, b)（reviewFocusTimes.unitSelOf 的反向）。分词拼不回原文 / 越界 = null。
export function charRangeOf(text: string, sel: UnitSel): [number, number] | null {
  const tokens = tokenizeText(text);
  if (tokens.map(t => t.value).join('') !== text) return null;
  let pos = 0, k = -1, a = -1;
  for (const tk of tokens) {
    const start = pos;
    pos += tk.value.length;
    if (tk.type !== TokenType.WORD) continue;
    k++;
    if (k === sel.from) a = start;
    if (k === sel.to) return a >= 0 && pos > a ? [a, pos] : null;
  }
  return null;
}

// 查词卡底部按钮：add 可加；in 这段已在听辨复习；resume 这段记过但这句不在复习（停止 / 听懂了）→ 点了恢复；full 已记满 5 段。
// at 是查词卡原文（refText）里的下标；和写入同一套核对（下标切出来一样，否则按文字在卡原文里唯一重找），卡原文和查词卡不一样时
// 不把另一段误认成已记片段。找不到 = add（点了由写入口报「对不上」）。
export type FocusBtn = 'add' | 'in' | 'resume' | 'full';
export function focusBtnState(card: ReviewCard | null, at: [number, number] | null, refText: string): FocusBtn {
  if (!card || !at) return 'add';
  const want = selectionWant(refText, at);
  const pin = want ? pinSelection(typeof card.text === 'string' ? card.text : '', want, at[0], at[1]) : null;
  const seen = readFocus(card);
  if (pin && seen.some(f => !f.lost && f.at[0] === pin[0] && f.at[1] === pin[1])) return inReview(card) ? 'in' : 'resume';
  return seen.length >= MAX_LOCAL_FOCUS ? 'full' : 'add';
}

// 复习卡面放的片段：读得出、没 lost，按在句子里的位置排，最多 5 个（跨端合并后超过的卡面不放，卡片库可整理）。
export const listenFocusOf = (card: Pick<ReviewCard, 'focus' | 'text'>): Focus[] =>
  readFocus(card).filter(f => !f.lost).sort((x, y) => x.at[0] - y.at[0] || x.at[1] - y.at[1]).slice(0, MAX_LOCAL_FOCUS);

// 这张卡在复习里换「听辨」卡面：有声音的句子卡（看图卡除外）且至少一个有效片段。
export const hasListenFace = (card: ReviewCard | undefined | null): boolean =>
  !!card && card.deck === 'line' && hasAudio(card) && !isPictureId(card.videoId) && listenFocusOf(card).length > 0;

// 这个片段在这张卡现在的声音来源里放不放得出来：放的是原视频 → 能；放的是卡自己的片段文件（视频删了）→ 时间要落在文件里。
// 片段文件只知道从哪开始（clip.from）；文件名带 [from-to] 的新片段知道到哪，老片段只认到句尾（宁可说放不了，也不放错地方）。
const EPS = 0.02;
export function focusPlayable(f: Pick<Focus, 'from' | 'to'>, card: Pick<ReviewCard, 'end' | 'clip'>, src: { path: string; offset: number; span?: { from: number; to: number } } | null | undefined): boolean {
  if (!src || !(f.from < f.to) || f.from < 0) return false;
  // Kept original sound (docs/keep-audio.md §5): only inside the line's own logical segment.
  if (src.span) return f.from >= src.span.from - EPS && f.to <= src.span.to + EPS;
  const clip: Clip | undefined = card.clip;
  if (!clip || !src.path.endsWith(clip.file)) return true;
  const span = parseClipSpanFromFile(clip.file);
  const end = span && Math.abs(span.from - clip.from) < EPS ? span.to : card.end;
  return f.from >= clip.from - EPS && f.to <= end + EPS;
}

// 翻面后的原文：片段处朱红底（重叠的并在一起）。
export function highlightParts(text: string, focus: Pick<Focus, 'at'>[]): { text: string; on: boolean }[] {
  const spans = focus.map(f => [Math.max(0, f.at[0]), Math.min(text.length, f.at[1])] as [number, number])
    .filter(([a, b]) => a < b).sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]); else merged.push([...s]);
  }
  const out: { text: string; on: boolean }[] = [];
  let pos = 0;
  for (const [a, b] of merged) {
    if (a > pos) out.push({ text: text.slice(pos, a), on: false });
    out.push({ text: text.slice(a, b), on: true });
    pos = b;
  }
  if (pos < text.length) out.push({ text: text.slice(pos), on: false });
  return out;
}

// 灰块示意长度：字数越多块越多（6～28 根），高度按位置固定伪随机，同一段每次画得一样。
export function barHeights(text: string): number[] {
  const n = Math.max(6, Math.min(28, Math.round([...text].length * 0.6)));
  return Array.from({ length: n }, (_, j) => 8 + Math.round(Math.abs(Math.sin((j + 4) * 0.78) * Math.cos(j * 0.36)) * 30));
}

// 听辨卡的打分：先判断（1 没听出来 = Again / 3 听出来了 = Good），翻面后可改选；只在「下一张」或离开这张卡时写一次，用最后一次选择。
export type ListenChoice = 1 | 3;
// none 从没选过；picked 选了还没写；written 已写；void 作废（移出复习 / 听懂了）。
export type GradeState = 'none' | 'picked' | 'written' | 'void';
export function createListenGrade(record: (g: ListenChoice) => void) {
  let choice: ListenChoice | null = null, state: GradeState = 'none';
  return {
    pick(g: ListenChoice): boolean { if (state === 'written' || state === 'void') return false; choice = g; state = 'picked'; return true; },
    choice: () => choice,
    state: () => state,
    // 写入排期：没选过 / 已写过 / 已作废 = null（不写第二次）。
    commit(): ListenChoice | null {
      if (state !== 'picked' || choice === null) return null;
      state = 'written';
      record(choice);
      return choice;
    },
    // 这张卡被删 / 停止 / 听懂了：待定选择作废，不写。
    drop() { if (state !== 'written') state = 'void'; },
  };
}

// 离开复习时正显示的那张卡怎么办（退出、别的路径卸载、跳过共用）：commit = 写下听辨卡的待定选择；defer = 没打分，下次排后面；
// none = 什么都不做（已写过 / 已作废的听辨卡、本轮重来过的卡、没有卡）。只看打分状态，不凭「commit 写没写」猜有没有打分。
export type Leave = 'commit' | 'defer' | 'none';
export function leaveAction(o: { card: boolean; grade: GradeState | null; repeated: boolean }): Leave {
  if (!o.card) return 'none';
  if (o.grade === 'picked') return 'commit';
  if (o.grade === 'written' || o.grade === 'void') return 'none';
  return o.repeated ? 'none' : 'defer';
}

// 「移出复习」「恢复」连点：同一张卡上一次还没写完就忽略这一次（不写第二遍、不顶掉唯一的撤销凭据）。
export function createInFlight() {
  const busy = new Set<string>();
  return {
    begin: (id: string): boolean => { if (busy.has(id)) return false; busy.add(id); return true; },
    end: (id: string) => { busy.delete(id); },
  };
}

// 卡片库档位：停止复习的卡只在「已停止」出现，别的档（含「全部」）都不列。
export type CardStatus = 'all' | 'due' | 'later' | 'saved' | 'silent' | 'stopped';
export function cardInStatus(c: ReviewCard, status: CardStatus, now: number, playable: boolean): boolean {
  if (status === 'stopped') return !!c.stopped;
  if (c.stopped) return false;
  if (status === 'all') return true;
  if (status === 'saved') return !!c.saved;
  if (status === 'silent') return !playable;
  return (inReview(c) || !!c.mastered) && (inReview(c) && c.fsrs.due <= now) === (status === 'due');
}
