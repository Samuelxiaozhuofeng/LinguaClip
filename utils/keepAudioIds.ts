// 原声清单跟着素材 id 走（docs/keep-audio.md §7）：同步换 id 时整行搬到新 id，同步删掉素材时只改 orphan（绝不删片段）。
// syncApply 在搬看剧标记的同一处懒加载这里；只碰 keep_audio:* 行，不碰任何文件。
import { parseSRT } from './srtParser';
import { srtHash } from './syncClock';
import { moveKeepAudio, orphanKeepAudio } from './keepAudioStore';

export async function syncKeepAudioBatch(ops: {
  gone: readonly string[];
  moved: readonly { from: string; to: string; same: boolean; subtitleText?: string }[];
}): Promise<void> {
  for (const id of ops.gone) await orphanKeepAudio(id).catch(e => console.error('[keepAudio] orphan after sync failed:', id, e));
  for (const m of ops.moved) {
    const lines = m.subtitleText ? parseSRT(m.subtitleText).map(l => ({ start: l.startTime, text: l.text })) : null;
    const srt = m.subtitleText ? srtHash(m.subtitleText) : null;
    await moveKeepAudio(m.from, m.to, m.same, lines, srt).catch(e => console.error('[keepAudio] move after sync failed:', m, e));
  }
}
