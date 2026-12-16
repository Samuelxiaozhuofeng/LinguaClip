// 已导入视频的「重新转录」：按当前转录方式在同一条记录上重跑导入链路，完成后新字幕替换旧字幕并挪好卡片与进度；失败绝不动旧字幕（docs/import.md「重新转录」）。
import type { VideoRecord } from '../types';
import { startImportCommand } from './desktop';
import { mediaKindOf } from './mediaKind';
import { videoLang } from './deckLang';
import { engineArgs } from './transcribeConfig';
import { parseSRT } from './srtParser';
import { remapVideoCards } from './reviewRemap';
import { bumpTs } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { sectionLengthOf } from './sections';
import { invalidateWordsCache } from './wordTimes';
import { cancelPhraseJob } from './phrasePrep';
import { remapPosition, retranscribePairs } from './retranscribeMap';
import * as VideoStorage from './videoStorage';

// The languages start_import accepts (src-tauri/src/import.rs); anything else goes as auto.
const WHISPER_LANGS = new Set(['en', 'es', 'ja', 'zh', 'fr', 'de', 'ko', 'no']);

/** A finished video / audio record with a file on disk: articles, pictures, book chapters and
 *  AI-made material have nothing to transcribe again. */
export function canRetranscribe(v: VideoRecord): boolean {
  if (v.importJob || !v.videoPath || !v.subtitleText || v.book || v.generated) return false;
  const kind = mediaKindOf(v);
  return kind === 'video' || kind === 'audio';
}

/** The record's language as set by hand, else guessed from its subtitles; unknown = auto. */
export function retranscribeLang(v: VideoRecord): string {
  const l = videoLang(v);
  return WHISPER_LANGS.has(l) ? l : 'auto';
}

/** Puts the record back into the import pipeline (same id, its own file, current engine). The
 *  old subtitles stay in the record until the new ones are in. False = could not start (the
 *  card then shows the error with retry / keep the current subtitles). */
export async function startRetranscribe(id: string): Promise<boolean> {
  const rec = await VideoStorage.getVideoRecord(id);
  if (!rec || !canRetranscribe(rec)) return false;
  const source = rec.videoPath!;
  const lang = retranscribeLang(rec);
  const job: NonNullable<VideoRecord['importJob']> = { stage: 'extract', percent: 0, source, lang, quality: 1080, redo: true };
  const saved = await VideoStorage.updateVideoWith(id, r => (r.importJob ? null : { ...r, importJob: job }));
  if (!saved) return false;
  try {
    await startImportCommand({ id, source, lang, quality: 1080, ...engineArgs(), convert: false, subs: null, name: rec.podcast?.name ?? null });
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    await VideoStorage.updateVideoWith(id, r => (r.importJob ? { ...r, importJob: { ...r.importJob, error: detail } } : null));
    return false;
  }
}

/** The new transcript is in (already re-cut): swap it in, move cards and the practice position
 *  onto it. Null = nothing written (record gone, job dropped, or an empty transcript, which is
 *  recorded as the card's error while the old subtitles stay). */
export async function finishRetranscribe(id: string, newText: string): Promise<VideoRecord | null> {
  const cur = await VideoStorage.getVideoRecord(id);
  if (!cur?.importJob?.redo) return null;
  const newLines = parseSRT(newText);
  if (newLines.length === 0) {
    await VideoStorage.updateVideoWith(id, r => (r.importJob ? { ...r, importJob: { ...r.importJob, error: 'transcribe:empty' } } : null));
    return null;
  }
  cancelPhraseJob(id); // phrases being found for the old subtitles: stop; import prep starts anew after
  const oldLines = parseSRT(cur.subtitleText);
  await remapVideoCards({
    videoId: id,
    remapId: `retranscribe:${id}:${Date.now()}`,
    newSubtitleText: newText,
    newSubsAt: bumpTs(cur.subsAt ?? 0, Date.now()),
    newSubsBy: getSyncDeviceId(),
    pairs: retranscribePairs(oldLines, newLines),
    patch: remapPosition(cur, oldLines, newLines, sectionLengthOf(cur)),
  });
  invalidateWordsCache(id); // Rust wrote a fresh <id>.words.json
  // 听辨片段：文字已在 remap 的事务里重定位，时间按新 words.json 异步重算（loaded late: never blocks the swap）.
  void import('./reviewFocusTimes').then(m => m.refreshFocusTimes(id)).catch(console.error);
  return VideoStorage.updateVideoWith(id, r => {
    if (!r.importJob) return null;
    const rest = { ...r, lastPracticed: bumpTs(r.lastPracticed, Date.now()) };
    delete rest.importJob;
    return rest;
  });
}

/** A failed / interrupted re-transcription: drop the job, the card is back on its old subtitles. */
export async function keepCurrentSubtitles(id: string): Promise<void> {
  await VideoStorage.updateVideoWith(id, r => {
    if (!r.importJob?.redo) return null;
    const rest = { ...r };
    delete rest.importJob;
    return rest;
  });
}
