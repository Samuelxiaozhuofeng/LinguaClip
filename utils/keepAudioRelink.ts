// 重新关联原片的身份核验（docs/keep-audio.md §6「重新关联原片」，依赖注入，test-keep-audio-release.mjs 守着；真实依赖 keepAudioRelinkRun.ts）：
// 时长与清单 media.dur 差 ≤ 1 s、清单用的音轨号在新文件里存在 → 抽至多 3 条最长的覆盖行，新文件同一时间窗与已保存片段各自解码成
// 每 50 ms 一格的响度包络，皮尔逊相关 ≥ 0.6 算吻合；至少比上 1 条且条条吻合才通过。任何一步做不了 = 不通过（不自动关联）。
import { segOfLine, type KeepAudioRow, type KeepLine } from './keepAudioPure';
import type { KeepProbe } from './keepAudioTypes';
import type { Decoded } from './keepAudioPlayCheck';

export const RELINK = { DUR_EPS: 1, MIN_LINE: 0.6, LINES: 3, STEP: 0.05, MIN_CORR: 0.6 } as const;

export type RelinkWhy = 'probe' | 'dur' | 'track' | 'noLines' | 'compare' | 'mismatch';
export type RelinkVerdict = { ok: true; corr: number[] } | { ok: false; why: RelinkWhy; detail?: string };

export interface RelinkDeps {
  probe(path: string): Promise<KeepProbe>;
  /** 新文件 [from, to]（原片绝对秒）这段声音，已解码；做不到就抛错。 */
  cutDecoded(path: string, probe: KeepProbe, track: number, from: number, to: number): Promise<Decoded>;
  /** 已保存片段文件，已解码。 */
  keptDecoded(file: string): Promise<Decoded>;
}

/** 按时间均匀分三段，每段挑最长的一条（≥ MIN_LINE）。 */
export function pickRelinkLines(row: KeepAudioRow, n: number = RELINK.LINES): KeepLine[] {
  const live = row.lines.filter(l => !l.lost && l.end - l.start >= RELINK.MIN_LINE).sort((a, b) => a.start - b.start);
  if (live.length <= n) return live;
  const out: KeepLine[] = [];
  for (let k = 0; k < n; k++) {
    const part = live.slice(Math.floor((k * live.length) / n), Math.floor(((k + 1) * live.length) / n));
    out.push(part.reduce((best, l) => (l.end - l.start > best.end - best.start ? l : best)));
  }
  return out;
}

/** 从 t0 起 len 秒的响度包络（每 STEP 一格 RMS）。 */
export function envelope(d: Decoded, t0: number, len: number, step: number = RELINK.STEP): number[] {
  const out: number[] = [];
  const per = Math.max(1, Math.round(step * d.sampleRate));
  const start = Math.max(0, Math.round(t0 * d.sampleRate));
  const end = Math.min(d.length, Math.round((t0 + len) * d.sampleRate));
  for (let i = start; i + per <= end; i += per) {
    let sum = 0;
    for (let j = i; j < i + per; j++) sum += d.data[j] * d.data[j];
    out.push(Math.sqrt(sum / per));
  }
  return out;
}

/** 皮尔逊相关；任一边没有起伏（全静音 / 单音）= NaN（不算吻合）。 */
export function pearson(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 4) return NaN;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; va += x * x; vb += y * y; }
  if (va < 1e-12 || vb < 1e-12) return NaN;
  return num / Math.sqrt(va * vb);
}

/** 只看探测结果：时长与音轨。 */
export function relinkMeta(row: KeepAudioRow, p: KeepProbe): RelinkVerdict | null {
  if (!p.isFile) return { ok: false, why: 'probe', detail: 'notFile' };
  if (!(p.dur && Math.abs(p.dur - row.media.dur) <= RELINK.DUR_EPS)) return { ok: false, why: 'dur', detail: `${p.dur ?? '?'} vs ${row.media.dur}` };
  if (!p.tracks.some(t => t.index === row.media.track)) return { ok: false, why: 'track', detail: `${row.media.track}/${p.tracks.length}` };
  return null;
}

export async function verifyRelink(row: KeepAudioRow, path: string, deps: RelinkDeps): Promise<RelinkVerdict> {
  let p: KeepProbe;
  try { p = await deps.probe(path); } catch (e) { return { ok: false, why: 'probe', detail: e instanceof Error ? e.message : String(e) }; }
  const meta = relinkMeta(row, p);
  if (meta) return meta;
  const lines = pickRelinkLines(row);
  if (!lines.length) return { ok: false, why: 'noLines' };
  const corr: number[] = [];
  for (const l of lines) {
    const seg = segOfLine(row.segs, l);
    if (!seg) return { ok: false, why: 'compare', detail: 'seg' };
    let mine: Decoded, theirs: Decoded;
    try {
      mine = await deps.keptDecoded(seg.file);
      theirs = await deps.cutDecoded(path, p, row.media.track, l.start, l.end);
    } catch (e) {
      return { ok: false, why: 'compare', detail: e instanceof Error ? e.message : String(e) };
    }
    const len = l.end - l.start;
    const c = pearson(envelope(mine, l.start - seg.from, len), envelope(theirs, 0, len));
    corr.push(c);
    if (!(c >= RELINK.MIN_CORR)) return { ok: false, why: 'mismatch', detail: `${l.start.toFixed(2)}: ${Number.isNaN(c) ? 'flat' : c.toFixed(2)}` };
  }
  return { ok: true, corr };
}
