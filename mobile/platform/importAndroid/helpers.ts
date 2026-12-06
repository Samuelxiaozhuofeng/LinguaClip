// Android 导入纯逻辑辅助函数：默认音轨选择、外挂字幕校验切句、断点续传分片计算与错误码映射。
import { t } from '../../../utils/i18n';
import { splitLongLines } from '../../../utils/splitLong';
import { parseSRT } from '../../../utils/srtParser';
import { errText } from '../../ui';
import type { AudioTrackInfo } from '../androidBridge';
import type { CutPiece, TranscribePlan } from './types';

/** Picks the first default supported track, else the first supported track, else -1. */
export function selectDefaultTrack(tracks: AudioTrackInfo[]): number {
  let firstSupported = -1;
  for (const tr of tracks) {
    const supported = tr.supported !== false;
    if (!supported) continue;
    if (firstSupported < 0) firstSupported = tr.index;
    if (tr.isDefault) return tr.index;
  }
  return firstSupported;
}

/** Validates an attached .srt file and optionally splits over-long non-CJK lines. */
export function validateAndPrepareSrt(rawText: string, splitLong: boolean): { text: string; count: number } {
  const cleaned = rawText.replace(/^\uFEFF/, '');
  const initial = parseSRT(cleaned);
  if (initial.length === 0) throw new Error('srt:empty');
  const text = splitLong ? splitLongLines(cleaned) : cleaned;
  const count = parseSRT(text).length;
  if (count === 0) throw new Error('srt:empty');
  return { text, count };
}

/** Computes remaining pieces to upload from a resumable TranscribePlan. */
export function computePendingPieces(plan: TranscribePlan): {
  pending: CutPiece[];
  doneSet: Set<number>;
  doneCount: number;
  totalCount: number;
} {
  const validIndices = new Set(plan.pieces.map(p => p.index));
  const doneSet = new Set<number>();
  for (const idx of plan.doneIndices ?? []) {
    if (validIndices.has(idx)) doneSet.add(idx);
  }
  const pending = plan.pieces.filter(p => !doneSet.has(p.index));
  return {
    pending,
    doneSet,
    doneCount: doneSet.size,
    totalCount: plan.pieces.length,
  };
}

/** Normalizes an arbitrary error thrown during Android import into a stable error code. */
export function parseAndroidImportError(err: unknown): { code: string; codec?: string } {
  const raw = (err instanceof Error ? err.message : String(err ?? '')).trim();
  if (!raw) return { code: 'cloud:unknown' };
  if (raw.startsWith('audio:unsupported_codec:')) {
    const codec = raw.slice('audio:unsupported_codec:'.length).trim() || 'unknown';
    return { code: raw, codec };
  }
  if (raw === 'audio:no_track') return { code: 'audio:no_track' };
  if (raw === 'audio:reimport') return { code: 'audio:reimport' };
  if (raw === 'srt:empty') return { code: 'srt:empty' };
  if (raw === 'cancelled') return { code: 'cancelled' };
  if (raw === 'interrupted') return { code: 'interrupted' };
  if (raw === 'cloud:nokey') return { code: 'cloud:nokey' };
  if (raw === 'cloud:missing-url') return { code: 'cloud:missing-url' };
  if (raw.startsWith('download:')) return { code: raw };
  return { code: raw };
}

/** Formats Android-specific and shared cloud import error codes into user-facing copy. */
export function formatAndroidImportError(code: string): string {
  const parsed = parseAndroidImportError(code);
  if (parsed.codec) return t('m.errUnsupportedCodec', { codec: parsed.codec });
  if (parsed.code === 'audio:no_track') return t('m.errNoTrack');
  if (parsed.code === 'audio:reimport') return t('m.errReimportFile');
  if (parsed.code === 'cloud:missing-url') return t('m.errCustomUrl');
  if (parsed.code === 'cancelled') return t('m.errCancelled');
  if (parsed.code === 'srt:empty') return t('m.srtEmpty');
  if (parsed.code.startsWith('download:')) {
    return t('m.errDownload', { msg: parsed.code.slice('download:'.length).slice(0, 120) });
  }
  return errText(parsed.code);
}

export function baseName(uriOrPath: string): string {
  const clean = uriOrPath.split('?')[0].split('#')[0];
  const seg = clean.split(/[\\/]/).pop() || 'subtitles.srt';
  try { return decodeURIComponent(seg); } catch { return seg; }
}
