import React, { useEffect, useState } from 'react';
import { Download, FolderOpen, Loader2 } from 'lucide-react';
import { Btn, Field, Seg } from './ui';
import { useT } from '../utils/i18n';
import { revealInFolder, youtubeToolStatus, type YouTubeToolStatus } from '../utils/desktop';
import {
  YOUTUBE_QUALITIES, downloadYouTubeTool, setYouTubeQuality, useYouTubeQuality, useYouTubeToolDownload,
} from '../utils/youtube';
import { highlightCls, SettingControlRow } from './SettingsRows';

// Settings → Import & transcribe → folded details (docs/youtube.md):
// Download quality and the local YouTube parts (yt-dlp, deno, ffmpeg); the Home entry lives in General.
export const YouTubeQualityRow: React.FC<{ onSaved?: () => void; highlighted?: boolean }> = ({ onSaved, highlighted = false }) => {
  const t = useT();
  const quality = useYouTubeQuality();
  return (
    <SettingControlRow
      id="s-yt-quality"
      label={t('youtube.settingQuality')}
      hint={t('youtube.settingQualityHint')}
      highlighted={highlighted}
    >
      <Seg
        size="sm"
        value={quality}
        onChange={v => { setYouTubeQuality(v); onSaved?.(); }}
        options={YOUTUBE_QUALITIES.map(q => ({ value: q, label: `${q}p` }))}
      />
    </SettingControlRow>
  );
};

export const YouTubeToolRow: React.FC<{ highlighted?: boolean }> = ({ highlighted = false }) => {
  const t = useT();
  const [st, setSt] = useState<YouTubeToolStatus | null>(null);
  const { pct, failed } = useYouTubeToolDownload();
  const idle = pct === null;
  useEffect(() => {
    youtubeToolStatus().then(setSt).catch(err => console.error(err));
  }, [idle]);

  return (
    <div id="s-yt-tool" className={`py-3 scroll-mt-10 ${highlightCls(highlighted)}`}>
      <Field
        label={t('youtube.settingTool')}
        hint={t('youtube.settingToolHint')}
        right={st?.path && (
          <Btn type="button" size="sm" flat onClick={() => revealInFolder(st.path!).catch(err => console.error(err))}>
            <FolderOpen size={14} /> {t('convert.reveal')}
          </Btn>
        )}
      >
        <div className="space-y-2 text-sm">
          {pct !== null ? (
            <span className="inline-flex items-center gap-2 text-mute"><Loader2 size={14} className="animate-spin" />{t('youtube.toolDownloading', { pct })}</span>
          ) : st?.ready ? (
            <span className="text-mute">{t('youtube.toolReady')}</span>
          ) : (
            <div className="flex items-center gap-3">
              {failed && <span className="text-mute">{t('youtube.toolFailed')}</span>}
              <Btn size="sm" onClick={() => { downloadYouTubeTool(); }} disabled={!st}>
                <Download size={14} />{t('youtube.toolDownload', { size: st ? Math.ceil(st.bytes / 1_000_000) : '…' })}
              </Btn>
            </div>
          )}
          {st && <p className="text-xs font-mono text-mute break-all">{st.path ?? st.dir}</p>}
        </div>
      </Field>
    </div>
  );
};
