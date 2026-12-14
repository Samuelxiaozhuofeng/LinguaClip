// 「我的表达」练习时要用到的素材（docs/sentence-mining.md「排期与推荐」）：按来源读记录、按当前字幕算版本与行、
// 媒体身份与本地播放地址；有现成词组缓存就带上它的问句标注（只读文件，零 AI 请求）。长期曝光按「此刻」的版本查。
import type { VideoRecord } from '../../types';
import { getAllVideoRecords } from '../videoStorage';
import { videoSrcFromPath } from '../desktop';
import { mediaKindOf } from '../mediaKind';
import { readPhrases } from '../phrasePrep';
import { parseSRT } from '../srtParser';
import { srtHash } from '../syncClock';
import { exprState } from './exprStore';
import { mediaIdOf, seenSpans } from './exprSeen';
import type { ExprMaterial, SeenOf } from './exprRound';

export function materialOf(r: VideoRecord): ExprMaterial {
  const kind = mediaKindOf(r);
  return {
    id: r.id, srt: srtHash(r.subtitleText ?? ''), media: mediaIdOf(r.videoPath),
    lines: parseSRT(r.subtitleText ?? '').map(l => ({ text: l.text, start: l.startTime, end: l.endTime })),
    src: r.videoPath && kind !== 'article' && kind !== 'image' ? videoSrcFromPath(r.videoPath) : null,
    video: kind === 'video',
  };
}

// The records these ids point at (gone ones simply missing), with their questions when asked for.
export async function loadMaterials(ids: readonly string[], withTurns: boolean): Promise<Map<string, ExprMaterial>> {
  const want = new Set(ids);
  const recs = (await getAllVideoRecords()).filter(r => want.has(r.id) && !r.importJob && r.subtitleText);
  const out = new Map<string, ExprMaterial>();
  await Promise.all(recs.map(async r => {
    const m = materialOf(r);
    if (withTurns) m.turns = (await readPhrases(r.id, r.subtitleText).catch(() => null))?.turns;
    out.set(r.id, m);
  }));
  return out;
}

export async function recordNames(): Promise<Map<string, string>> {
  return new Map((await getAllVideoRecords()).map(r => [r.id, r.displayName]));
}

// What was seen of a material, read right now (a deleted material / another version → nothing).
export const seenNow: SeenOf = (videoId, id, kinds) => seenSpans(exprState().seen[videoId], id, kinds);
