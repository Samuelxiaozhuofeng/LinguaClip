// 手机复习卡取声的最后一层回退（docs/keep-audio.md §5 / §8）：原片、clips/ 都没有时，用这句的保留原声——
// 先找电脑同步来且已校验下载的片段（副本清单 + files.ok），再找本机自己的原声清单（备份恢复来的）。只读，不写任何库。
import type { ReviewCard } from '../../utils/review';
import { keepPhoneStore } from '../../utils/keepPhoneStore';
import { keptSpan } from '../../utils/keepAudioCapsPure';
import { loadKeepAudio } from '../../utils/keepAudioStore';
import { cardItems } from '../../utils/keepPhoneView';
import type { KeepAudioRow } from '../../utils/keepAudioPure';
import type { KeepSyncItem } from '../../utils/keepSyncCodec';
import { keptAudioPath, videoSrcFromPath } from '../platform/desktop';

type Span = { file: string; offset: number };

/** keptSpan 只读 lines（start/end/text/file/seg/lost）与 segs（file/from/to/id）：同步清单的条目可以直接借用（segOfLine 认 id）。 */
const asRow = (item: KeepSyncItem) => item as unknown as KeepAudioRow;

export async function syncedCardSpan(c: Pick<ReviewCard, 'videoId' | 'start' | 'end' | 'text'>): Promise<Span | null> {
  const [copies, files] = await Promise.all([keepPhoneStore.copies(), keepPhoneStore.files()]);
  // 每份副本现在用的版本（新版没收齐先用旧版）+ 为复习卡留着的条目，新到旧
  for (const { item } of cardItems(copies, files).filter(x => x.item.videoId === c.videoId)) {
    const hit = keptSpan(asRow(item), c.start, c.end, c.text); // 有文字就只按文字 + 完整范围，不退回纯时间
    if (hit && files.ok[hit.file]) return { file: hit.file, offset: hit.offset };
  }
  return null;
}

export async function cardKeptSrc(c: ReviewCard): Promise<{ src: string; offset: number } | null> {
  let span: Span | null = await syncedCardSpan(c).catch(() => null);
  if (!span) {
    const load = await loadKeepAudio(c.videoId).catch(() => null);
    if (load?.status === 'ok') span = keptSpan(load.row, c.start, c.end, c.text);
  }
  if (!span) return null;
  return { src: videoSrcFromPath(await keptAudioPath(span.file)), offset: span.offset };
}
