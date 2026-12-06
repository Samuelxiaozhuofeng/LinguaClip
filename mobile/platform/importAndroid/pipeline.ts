// Android 原生导入后台执行管线：播客流式下载、本地抽音轨、WAV 解码、分片压片与断点续传转录、字幕收尾落库。
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { VideoRecord } from '../../../types';
import { t } from '../../../utils/i18n';
import { resegment, type Word } from '../../../utils/resegment';
import { parseSRT } from '../../../utils/srtParser';
import * as VideoStorage from '../../../utils/videoStorage';
import { callAndroid, type ExtractedAudio } from '../androidBridge';
import { writeCacheText } from '../desktop';
import { computePendingPieces, parseAndroidImportError } from './helpers';
import {
  activeJobs,
  cancelledJobs,
  cleanupJobTmpFiles,
  fileExistsNonEmpty,
  getPaths,
  interruptedJobs,
  notify,
  requireCloudConfig,
  setJob,
} from './jobState';
import type { AndroidPaths, TranscribePlan } from './types';

export interface RunJobOptions {
  isRetry: boolean;
  downloadFn?: (id: string, url: string) => Promise<string>;
}

/** Step 1: Ensure private-storage audio exists (download podcast or extract local media track). */
async function acquireAudio(
  id: string,
  initial: VideoRecord,
  paths: AndroidPaths,
  opts: RunJobOptions,
): Promise<string> {
  const job = initial.importJob!;
  let extractedPath = job.extractedPath || '';
  const hasExtracted = !!extractedPath && await fileExistsNonEmpty(extractedPath);
  if (hasExtracted) return extractedPath;

  if (initial.podcast && /^https?:\/\//i.test(job.source)) {
    await setJob(id, { stage: 'download', percent: undefined, downloadBytes: 0, error: undefined });
    notify();
    await callAndroid('processing.update', {
      jobId: id,
      detail: t('m.stageDownload', { pct: 0 }),
      percent: -1,
    });
    let unlisten: (() => void) | null = null;
    try {
      if (!opts.downloadFn) {
        unlisten = await listen<{ id: string; stage: 'queued' | 'download'; percent: number | null; bytes: number }>(
          'podcast-download',
          ev => {
            const p = ev.payload;
            if (!p || p.id !== id) return;
            const detail = p.stage === 'queued'
              ? t('m.stageQueued')
              : typeof p.percent === 'number'
                ? t('m.stageDownload', { pct: p.percent })
                : t('m.stageDownloadBytes', { mb: (p.bytes / 1048576).toFixed(1) });
            void setJob(id, {
              stage: p.stage,
              percent: typeof p.percent === 'number' ? p.percent : undefined,
              downloadBytes: p.bytes,
            }).then(notify, () => {});
            void callAndroid('processing.update', {
              jobId: id,
              detail,
              percent: typeof p.percent === 'number' ? p.percent : -1,
            }).catch(() => {});
          },
        );
      }
      const downloaded = opts.downloadFn
        ? await opts.downloadFn(id, job.source)
        : await invoke<string>('download_podcast_audio_stream', {
          id,
          url: job.source,
        });
      extractedPath = downloaded;
      await setJob(id, { extractedPath, source: extractedPath, downloadBytes: undefined });
      notify();
      return extractedPath;
    } finally {
      unlisten?.();
    }
  }

  if (opts.isRetry && job.source.startsWith('content://')) {
    throw new Error('audio:reimport');
  }
  await setJob(id, { stage: 'extract', error: undefined });
  notify();
  await callAndroid('processing.update', {
    jobId: id,
    detail: t('m.stageExtract'),
    percent: -1,
  });
  const res = await callAndroid<ExtractedAudio>('processing.runExtract', {
    jobId: id,
    input: job.source,
    outStemPath: `${paths.mediaDir}/${id}`,
    trackIndex: typeof job.trackIndex === 'number' ? job.trackIndex : -1,
  });
  extractedPath = res.path;
  // Persist private path immediately so retries never depend on transient content:// permissions.
  await setJob(id, { extractedPath, source: extractedPath });
  notify();
  return extractedPath;
}

/** Step 2: Fast-path when user attached their own .srt subtitles (zero cloud quota spent). */
async function commitOwnSrt(id: string, extractedPath: string): Promise<void> {
  const done = await VideoStorage.updateVideoWith(id, r => {
    if (!r.importJob) return null;
    if (!r.subtitleText.trim()) return null;
    const rest = { ...r };
    delete rest.importJob;
    return {
      ...rest,
      videoPath: extractedPath,
      subtitleFileName: `${id}.srt`,
      totalSubtitles: parseSRT(r.subtitleText).length,
      lastPracticed: Date.now(),
    };
  });
  if (!done) throw new Error('srt:empty');
}

/** Steps 3–6: Validate cloud config, decode WAV, plan chunks, compress & upload pending pieces. */
async function transcribeResumablePieces(
  id: string,
  extractedPath: string,
  paths: AndroidPaths,
  lang: string,
  checkAlive: () => Promise<VideoRecord>,
): Promise<number> {
  // Step 3: Validate cloud config before spending CPU on WAV decode
  const cloud = requireCloudConfig();

  // Step 4: Decode to 16kHz mono WAV (reuse existing WAV on retry)
  const wavPath = `${paths.tmpDir}/${id}.wav`;
  if (!(await fileExistsNonEmpty(wavPath, 45))) {
    await setJob(id, { stage: 'extract', error: undefined });
    notify();
    await callAndroid('processing.update', {
      jobId: id,
      detail: t('m.stageExtract'),
      percent: -1,
    });
    await callAndroid('processing.runDecodeWav', {
      jobId: id,
      input: extractedPath,
      outWavPath: wavPath,
    });
  }

  await checkAlive();

  // Step 5: Load or create resumable chunk plan
  const plan = await invoke<TranscribePlan>('transcribe_plan', {
    id,
    mediaPath: extractedPath,
    wavPath,
    lang,
    pieceSecs: 3600,
  });
  const { pending, doneCount: initialDone, totalCount } = computePendingPieces(plan);
  let doneCount = initialDone;

  await setJob(id, {
    stage: 'cloud',
    pieceDone: doneCount,
    pieceTotal: totalCount,
    percent: totalCount > 0 ? Math.round((doneCount * 100) / totalCount) : 0,
    error: undefined,
  });
  notify();

  // Step 6: Compress & upload only pending pieces (already-finished pieces stay cached on disk)
  for (const piece of pending) {
    await checkAlive();
    const stepPct = totalCount > 0 ? Math.round((doneCount * 100) / totalCount) : 0;
    await callAndroid('processing.update', {
      jobId: id,
      detail: t('m.stageChunk', { done: Math.min(doneCount + 1, totalCount), total: totalCount }),
      percent: stepPct,
    });

    const piecePath = `${paths.tmpDir}/${id}.piece.${piece.index}.m4a`;
    if (!(await fileExistsNonEmpty(piecePath))) {
      await callAndroid('processing.runCompressPiece', {
        jobId: id,
        wavPath,
        fromSample: piece.fromSample,
        toSample: piece.toSample,
        outM4aPath: piecePath,
        bitrate: 32_000,
      });
    }

    await checkAlive();
    await invoke<boolean>('transcribe_piece', {
      id,
      planId: plan.planId,
      idx: piece.index,
      piecePath,
      offsetMs: piece.offsetMs,
      provider: cloud.provider,
      apiKey: cloud.apiKey,
      baseUrl: cloud.baseUrl ?? null,
      model: cloud.model ?? null,
      lang,
    });

    doneCount += 1;
    const pct = totalCount > 0 ? Math.round((doneCount * 100) / totalCount) : 100;
    await setJob(id, { stage: 'cloud', pieceDone: doneCount, pieceTotal: totalCount, percent: pct });
    await callAndroid('processing.update', {
      jobId: id,
      detail: t('m.stageChunk', { done: doneCount, total: totalCount }),
      percent: pct,
    });
    notify();
  }

  return totalCount;
}

/** Step 7: Stitch, collapse repetitions, resegment, commit record, and clean up tmp. */
async function finalizeTranscript(
  id: string,
  extractedPath: string,
  tmpDir: string,
  pieceTotal: number,
  checkAlive: () => Promise<VideoRecord>,
): Promise<void> {
  const finalized = await invoke<{ subtitleText: string; words: Word[] }>('transcribe_finalize', { id });
  await setJob(id, { stage: 'segment', percent: 100 });
  await callAndroid('processing.update', { jobId: id, detail: t('m.segmenting'), percent: 100 });
  notify();

  const recut = finalized.words?.length ? await resegment(finalized.words) : null;
  const finalSrt = recut && recut.trim() ? recut : finalized.subtitleText;
  if (!finalSrt || !finalSrt.trim()) throw new Error('cloud:empty');
  const cues = parseSRT(finalSrt);
  if (cues.length === 0) throw new Error('cloud:empty');

  await checkAlive();
  const finished = await VideoStorage.updateVideoWith(id, r => {
    if (!r.importJob) return null;
    const rest = { ...r };
    delete rest.importJob;
    return {
      ...rest,
      videoPath: extractedPath,
      subtitleText: finalSrt,
      subtitleFileName: `${id}.srt`,
      totalSubtitles: cues.length,
      lastPracticed: Date.now(),
    };
  });
  if (finished && finalized.words?.length) {
    writeCacheText(id, 'words', JSON.stringify(finalized.words)).catch(console.error);
  }
  if (tmpDir) {
    await cleanupJobTmpFiles(id, tmpDir, pieceTotal);
  }
}

export async function runAndroidJob(id: string, opts: RunJobOptions): Promise<void> {
  if (activeJobs.has(id)) return;
  activeJobs.add(id);
  cancelledJobs.delete(id);
  interruptedJobs.delete(id);

  const checkAlive = async (): Promise<VideoRecord> => {
    if (interruptedJobs.has(id)) throw new Error('interrupted');
    if (cancelledJobs.has(id)) throw new Error('cancelled');
    const cur = await VideoStorage.getVideoRecord(id);
    if (!cur || !cur.importJob) {
      await invoke('android_cancel_job', { id, permanent: true }).catch(() => {});
      throw new Error('cancelled');
    }
    return cur;
  };

  try {
    const initial = await setJob(id, { error: undefined });
    notify();
    if (!initial?.importJob) return;

    const paths = await getPaths();
    const job = initial.importJob;
    const lang = job.lang || 'auto';

    await callAndroid('processing.begin', {
      jobId: id,
      title: initial.displayName,
      detail: t(initial.podcast ? 'm.stageQueued' : 'm.stageExtract'),
      percent: -1,
    });

    const extractedPath = await acquireAudio(id, initial, paths, opts);
    await checkAlive();

    if (job.subs === 'own') {
      await commitOwnSrt(id, extractedPath);
      return;
    }

    const pieceTotal = await transcribeResumablePieces(id, extractedPath, paths, lang, checkAlive);
    await checkAlive();
    await finalizeTranscript(id, extractedPath, paths.tmpDir, pieceTotal, checkAlive);
  } catch (err) {
    const reason = interruptedJobs.has(id) ? 'interrupted' : cancelledJobs.has(id) ? 'cancelled' : err;
    const parsed = parseAndroidImportError(reason);
    if (parsed.code !== 'cancelled') console.error('[importAndroid]', err);
    await setJob(id, { error: parsed.code }).catch(console.error);
  } finally {
    activeJobs.delete(id);
    cancelledJobs.delete(id);
    interruptedJobs.delete(id);
    await callAndroid('processing.end', { jobId: id }).catch(() => {});
    notify();
  }
}
