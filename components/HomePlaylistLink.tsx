// 「YouTube 清单 ›」 beside 「全部素材」 on the Learn home (docs/youtube.md「播放清单」): gone when the
// YouTube entry is switched off; shows how many new videos the remembered lists have.
import React from 'react';
import { ChevronRight, Youtube } from 'lucide-react';
import { useT } from '../utils/i18n';
import { useYouTubeEntry } from '../utils/youtube';
import { totalNew, useSavedPlaylists } from '../utils/ytPlaylist';

const HomePlaylistLink: React.FC<{ onOpen: () => void }> = ({ onOpen }) => {
  const t = useT();
  const on = useYouTubeEntry();
  const fresh = totalNew(useSavedPlaylists());
  if (!on) return null;
  return (
    <button type="button" onClick={onOpen} data-playlist-link=""
      className="press inline-flex items-center gap-2 h-11 px-3 rounded-full text-sm font-medium text-ink hover:bg-shade transition-colors">
      <Youtube size={16} className="text-accent" />
      {t('playlist.entry')}
      {fresh > 0 && <span className="text-accent tabular-nums">{t('playlist.newCount', { n: fresh })}</span>}
      <ChevronRight size={15} className="text-mute" />
    </button>
  );
};

export default HomePlaylistLink;
