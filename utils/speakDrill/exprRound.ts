// 「我的表达」一轮怎么出题（docs/sentence-mining.md「排期与推荐」「防剧透（长期）」）纯函数：一轮可以跨多个素材，
// 每题带自己的字幕、媒体与曝光（TurnCtx）。来源按当前字幕找回（找不到 / 有歧义就不用），多个来源轮流当语境（换语境），
// 优先有「已见、意图匹配的真实问题」的那个，没有就本地情境模板；一个可用来源都没有 = 纯文字题。零 AI 请求。
// 题面只用任一类曝光（文字 / 声音 / 画面）严格覆盖的问题；声音只在声音曝光严格覆盖时给，画面只在画面也严格覆盖时给。
// 「严格」= exprSeen.ts 的 strictCovers（原始曝光直接包含，不收不放）；题目 ctx 带 slack 0，播放前再验也按它。
import type { Span } from '../exposure';
import type { Turn } from '../phraseParse';
import { clipFor, planRound, type PlanLine, type ReplyTurn, type TurnClip, type TurnTarget } from './turnPlan';
import { resolveSource } from './exprEdit';
import { STRICT_SLACK, strictCovers, type SeenId } from './exprSeen';
import type { Expr, ExprSource, SeenKind } from './exprModel';

// One item's own material: what it is drawn from, played from and checked against.
// slack: how the exposure is checked right before playing (「我的表达」: 0 = strictly inside; none = B's own).
export type TurnCtx = { key: string; lines: PlanLine[]; src: string | null; picture: boolean; exposure: () => Span[]; slack?: number };
export type CtxTurn = ReplyTurn & { ctx?: TurnCtx; exprId?: string };
export type ExprMaterial = { id: string; srt: string; media: string; lines: PlanLine[]; src: string | null; video: boolean; turns?: Turn[] };
export type SeenOf = (videoId: string, id: SeenId, kinds: readonly SeenKind[]) => Span[];

const ANY: SeenKind[] = ['text', 'sound', 'picture'];
const NO_CTX: TurnCtx = { key: '', lines: [], src: null, picture: false, exposure: () => [] };
const inside = (spans: Span[], c: TurnClip | null) => !c || strictCovers(spans, c.start, c.stop);

function textOnly(e: Expr): CtxTurn {
  const target: TurnTarget = { id: `e:${e.id}`, line: -1, at: 0, text: e.text, base: e.base, meaning: e.meaning, note: e.note ?? '', intent: e.intent, pattern: e.pattern, source: 'phrase' };
  return { occurrenceId: `e:${e.id}`, mode: 'situation', reason: 'chosen', target, question: null, clip: null, answer: null, original: null, originalSeen: false, intent: e.intent ?? null, ctx: NO_CTX, exprId: e.id };
}

// One expression → one item. `spin` rotates which source is tried first (a different context each round).
export function exprItem(e: Expr, mats: ReadonlyMap<string, ExprMaterial>, seen: SeenOf, spin = 0): CtxTurn {
  const places = e.sources.flatMap(s => {
    const m = mats.get(s.videoId);
    const pos = m ? resolveSource(s, { srt: m.srt, lines: m.lines }) : null;
    return m && pos ? [{ s, m, pos }] : [];
  });
  if (!places.length) return textOnly(e);
  const k = ((spin % places.length) + places.length) % places.length;
  const order = [...places.slice(k), ...places.slice(0, k)];
  let best: CtxTurn | null = null;
  for (const { s, m, pos } of order) {
    const id = { srt: m.srt, media: m.media };
    const target: TurnTarget = {
      id: `${pos.line}|${pos.at}`, line: pos.line, at: pos.at, text: m.lines[pos.line].text.slice(pos.at, pos.at + s.len),
      base: e.base, meaning: e.meaning, note: e.note ?? '', intent: e.intent, pattern: e.pattern, source: 'phrase',
    };
    const res = planRound({ origin: 'phrase', chosen: [target], lines: m.lines, exposure: seen(m.id, id, ANY), candidates: [], turns: m.turns, limit: 1, slack: STRICT_SLACK });
    const it = res.items[0];
    if (!it) continue;
    // Sound only where sound was strictly seen; the picture only where the picture was too.
    const sound = seen(m.id, id, ['sound']);
    const clip = it.clip && clipFor(it, 'question', m.lines, sound, STRICT_SLACK) ? it.clip : null;
    const originalSeen = it.originalSeen && !!clipFor({ ...it, originalSeen: true }, 'original', m.lines, sound, STRICT_SLACK);
    const answerClip = it.answer ? clipFor(it, 'answer', m.lines, sound, STRICT_SLACK) : null;
    const origClip = originalSeen ? clipFor({ ...it, originalSeen }, 'original', m.lines, sound, STRICT_SLACK) : null;
    const playable = !!(clip || origClip || answerClip) && !!m.src;
    const pic = seen(m.id, id, ['picture']);
    const picture = playable && m.video && [clip, origClip, answerClip].every(c => inside(pic, c));
    const ctx: TurnCtx = { key: m.id, lines: m.lines, src: playable ? m.src : null, picture, exposure: () => seen(m.id, id, ['sound']), slack: STRICT_SLACK };
    const item: CtxTurn = { ...it, occurrenceId: `e:${e.id}`, clip, originalSeen, ctx, exprId: e.id };
    if (item.mode === 'reply') return item;
    best ??= item;
  }
  return best ?? textOnly(e);
}

// A source in the detail list: where it is now, and its line's own sound only when the sound exposure
// strictly holds the whole line (the same rule as a round).
export type Place = { s: ExprSource; text: string; at: number; len: number; clip: TurnClip | null; src: string | null; state: 'ok' | 'off' | 'gone' };
export function placeOf(s: ExprSource, m: ExprMaterial | undefined, sound: readonly Span[]): Place {
  if (!m) return { s, text: s.text, at: s.at, len: s.len, clip: null, src: null, state: 'gone' };
  const pos = resolveSource(s, m);
  if (!pos) return { s, text: s.text, at: s.at, len: s.len, clip: null, src: null, state: 'off' };
  const l = m.lines[pos.line];
  const heard = !!m.src && strictCovers(sound, l.start, l.end);
  return { s, text: l.text, at: pos.at, len: s.len, clip: heard ? { start: l.start, stop: l.end } : null, src: heard ? m.src : null, state: 'ok' };
}

export function exprRoundItems(exprs: readonly Expr[], mats: ReadonlyMap<string, ExprMaterial>, seen: SeenOf, spinOf: (e: Expr) => number = () => 0): CtxTurn[] {
  return exprs.map(e => exprItem(e, mats, seen, spinOf(e)));
}
