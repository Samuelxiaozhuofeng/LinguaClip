// 首页视频卡片「…」菜单里的「重新转录」：确认框（写明替换字幕、额度、卡片与进度怎么挪）+ 失败卡上的「保留现在的字幕」。
import React from 'react';
import type { VideoRecord } from '../types';
import type { MenuItem } from './ui';
import { dialog } from './Dialog';
import { t } from '../utils/i18n';
import { parseSRT } from '../utils/srtParser';
import { CLOUD, getTranscribeConfig } from '../utils/transcribeConfig';
import { canRetranscribe, keepCurrentSubtitles, startRetranscribe } from '../utils/retranscribe';

async function confirmAndStart(v: VideoRecord, onChanged: () => void): Promise<void> {
  const mode = getTranscribeConfig().mode;
  const cloud = mode === 'cloud' || mode === 'bailian' ? t(CLOUD[mode].name) : null;
  const ok = await dialog.confirm(
    t('retranscribe.title', { name: v.displayName }),
    t('retranscribe.body', {
      engine: cloud ?? t('transcribe.local'),
      n: parseSRT(v.subtitleText).length,
      cost: cloud ? t('retranscribe.costCloud', { name: cloud }) : t('retranscribe.costLocal'),
    }),
    { ok: t('retranscribe.ok'), safeEnter: true },
  );
  if (!ok) return;
  const started = await startRetranscribe(v.id).catch(err => { console.error(err); return false; });
  onChanged();
  if (!started) dialog.alert(t('retranscribe.failTitle'), t('retranscribe.failBody'));
}

/** The card menu's item, or null where there is nothing to transcribe again. */
export function retranscribeMenuItem(v: VideoRecord, onChanged: () => void): MenuItem | null {
  if (!canRetranscribe(v)) return null;
  return { label: t('retranscribe.menu'), onClick: () => { confirmAndStart(v, onChanged).catch(console.error); } };
}

/** On a failed / interrupted re-transcription: go back to practising the old subtitles. */
export function KeepOldSubtitles({ v, onChanged }: { v: VideoRecord; onChanged: () => void }) {
  if (!v.importJob?.redo || !v.importJob.error) return null;
  return (
    <>
      <span className="mx-2 text-mute">·</span>
      <button type="button" onClick={() => { keepCurrentSubtitles(v.id).then(onChanged, console.error); }} className="text-ink hover:underline underline-offset-4">
        {t('retranscribe.keepOld')}
      </button>
    </>
  );
}
