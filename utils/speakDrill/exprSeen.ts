// 「我的表达」的长期曝光（docs/sentence-mining.md「防剧透（长期）」）纯函数：键 = 素材 id + 字幕 SHA-256 + 媒体身份，
// 文字 / 声音 / 画面分开记；只合并重叠或相接、绝不跨空洞；每素材每类型最多 256 段、超限丢最久没碰过的；
// 回放判定严格落在曝光内（原始曝光区间直接完整包含该段，不收不放，全 C 共用 strictCovers），差一点就退化成文字。
import { covers, mergeSpans, type Span } from '../exposure';
import { sha256Hex } from '../syncClock';
import { MAX_SEEN_MATERIALS, MAX_SPANS, type SeenEntry, type SeenKind, type SeenMap, type SeenSpan } from './exprModel';

const TOUCH = 0.001;

// Overlapping / touching spans merged (the merged one keeps the newest touch); past the cap the least recently touched go.
export function mergeSeen(list: readonly SeenSpan[], add: Span, now: number, cap = MAX_SPANS): SeenSpan[] {
  if (!(add[1] > add[0]) || !Number.isFinite(add[0]) || !Number.isFinite(add[1])) return list.slice();
  const all: SeenSpan[] = [...list.map(s => [s[0], s[1], s[2]] as SeenSpan), [add[0], add[1], now] as SeenSpan].sort((a, b) => a[0] - b[0]);
  const out: SeenSpan[] = [];
  for (const s of all) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1] + TOUCH) { last[1] = Math.max(last[1], s[1]); last[2] = Math.max(last[2], s[2]); } else out.push(s);
  }
  if (out.length <= cap) return out;
  const keep = new Set(out.map((s, i) => [s[2], i] as const).sort((a, b) => b[0] - a[0] || b[1] - a[1]).slice(0, cap).map(x => x[1]));
  return out.filter((_, i) => keep.has(i));
}

export type SeenId = { srt: string; media: string };
// Adds what was really seen. Another subtitle version or another media file: the old entry is void and starts over.
export function addSeen(entry: SeenEntry | undefined, id: SeenId, kinds: readonly SeenKind[], span: Span, now: number): SeenEntry {
  const base: SeenEntry = entry && entry.srt === id.srt && entry.media === id.media ? { ...entry } : { srt: id.srt, media: id.media, at: now };
  for (const k of kinds) base[k] = mergeSeen(base[k] ?? [], span, now);
  base.at = now;
  return base;
}

// What was seen of this material, as it is now (another version / file = nothing), for the kinds asked.
export function seenSpans(entry: SeenEntry | undefined, id: SeenId, kinds: readonly SeenKind[]): Span[] {
  if (!entry || entry.srt !== id.srt || entry.media !== id.media) return [];
  return mergeSpans(kinds.flatMap(k => (entry[k] ?? []).map(s => [s[0], s[1]] as Span)));
}

// Long-term replay must lie strictly inside what was seen: one seen span holds all of [start, end] as it is —
// no slack either way (B forgives its sampling at the edges; across sessions nothing is forgiven, nothing shaved).
// Every long-term check (planning, playing, the detail's replay) goes through this one rule.
export const STRICT_SLACK = 0;
export const strictCovers = (spans: readonly Span[], start: number, end: number) => covers(spans, start, end, STRICT_SLACK);

// Too many materials: the ones not touched for longest go (their expressions fall back to text).
export function capMaterials(items: SeenMap, max = MAX_SEEN_MATERIALS): SeenMap {
  const ids = Object.keys(items);
  if (ids.length <= max) return items;
  const keep = new Set(ids.sort((a, b) => items[b].at - items[a].at).slice(0, max));
  return Object.fromEntries(Object.entries(items).filter(([k]) => keep.has(k)));
}

// What the main player's stretch grants, by page: watching a video = sound + picture; anything audio = sound
// only (a blind listen never unlocks a picture); a line read in the reader = text only.
export function kindsFor(where: 'watch' | 'listen' | 'reader', video: boolean, sessionKind: 'av' | 'text'): SeenKind[] {
  if (sessionKind === 'text') return ['text'];
  return where === 'watch' && video ? ['sound', 'picture'] : ['sound'];
}

// The media file's identity (its path, hashed): another file = the exposure no longer counts.
export const mediaIdOf = (path: string | undefined | null) => (path ? sha256Hex(path).slice(0, 16) : '');
