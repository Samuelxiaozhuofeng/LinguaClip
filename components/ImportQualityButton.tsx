// Split 「导入」 button for the YouTube playlist page (docs/youtube.md「播放清单」 → 导入时选画质):
// the left half imports at the Settings default quality; the arrow picks 1080p / 720p / 480p for
// this one import only (nothing is saved).
import React from 'react';
import { ChevronDown } from 'lucide-react';
import { useT } from '../utils/i18n';
import { YOUTUBE_QUALITIES, useYouTubeQuality, type YouTubeQuality } from '../utils/youtube';
import { Btn, Menu } from './ui';

type Props = {
  label: React.ReactNode;
  onImport: (quality?: YouTubeQuality) => void;
  disabled?: boolean;
  up?: boolean; // open the menu upwards (the bottom bar)
  className?: string;
};

const ImportQualityButton: React.FC<Props> = ({ label, onImport, disabled, up, className = '' }) => {
  const t = useT();
  const def = useYouTubeQuality();
  const items = YOUTUBE_QUALITIES.map(q => ({
    label: <span className="flex-1 flex items-center justify-between gap-3">
      {t(`import.quality${q}` as const)}
      {q === def && <span className="text-xs text-mute">{t('playlist.qualityDefault')}</span>}
    </span>,
    onClick: () => onImport(q),
  }));
  return (
    <span className={`inline-flex items-center ${className}`} onClick={e => e.stopPropagation()}>
      <Btn size="sm" tone="accent" disabled={disabled} className="!rounded-r-none" onClick={() => onImport()}>{label}</Btn>
      <span aria-hidden className={`w-px h-8 bg-page ${disabled ? 'opacity-0' : 'opacity-40'}`} />
      <Menu items={items} up={up} className="!min-w-[160px]" trigger={(open, toggle) => (
        <Btn size="sm" tone="accent" disabled={disabled} className="!rounded-l-none !px-1.5" onClick={toggle}
          aria-label={t('playlist.chooseQuality')} aria-haspopup="menu" aria-expanded={open}>
          <ChevronDown size={14} />
        </Btn>
      )} />
    </span>
  );
};

export default ImportQualityButton;
