import React from 'react';
import { BookMarked, BookOpen, Image as ImageIcon, Plus, Youtube } from 'lucide-react';
import { VideoRecord } from '../types';
import { HomeStarter } from '@pro';
import { useT } from '../utils/i18n';
import { openYouTube, useYouTubeEntry } from '../utils/youtube';
import { dialog } from './Dialog';
import { Btn } from './ui';

interface HomeEmptyProps {
  kind: 'all' | 'video' | 'podcast' | 'article' | 'picture';
  onAddLocal: () => void;
  onAddArticle?: () => void;
  onAddEpub?: () => void;
  onAddPodcast?: () => void;
  onAddPicture?: () => void;
  podcastPicker?: React.ReactNode;
  onOpenPlaylists?: () => void; // the Learn page's 「YouTube 清单」 (docs/youtube.md「播放清单」)
  onOpenStarter: (r: VideoRecord) => void;
}

// The Learn page's empty states: whole library empty, filtered to videos / articles with none yet,
// or filtered to podcasts with none yet (shows PodcastPicker inline; the filtered ones appear inside 「全部素材」).
const HomeEmpty: React.FC<HomeEmptyProps> = ({ kind, onAddLocal, onAddArticle, onAddEpub, onAddPodcast, onAddPicture, podcastPicker, onOpenPlaylists, onOpenStarter }) => {
  const t = useT();
  const ytOn = useYouTubeEntry();
  const openYt = () => {
    openYouTube().catch(err => {
      console.error('YouTube window:', err);
      dialog.alert(t('youtube.openFailTitle'), String(err));
    });
  };

  const playlistLink = ytOn && onOpenPlaylists && (
    <button type="button" onClick={onOpenPlaylists} className="mt-4 text-[13px] text-mute hover:text-ink transition-colors underline-offset-4 hover:underline">
      {t('playlist.orPick')}
    </button>
  );

  if (kind === 'podcast') {
    return <>{podcastPicker}</>;
  }

  if (kind === 'picture') {
    return (
      <div className="pt-14 pb-8 flex flex-col items-center text-center">
        <p className="text-2xl font-semibold tracking-[-0.01em]">{t('picture.noPicturesYet')}</p>
        <p className="mt-2.5 text-sm text-mute max-w-sm leading-relaxed">{t('picture.noPicturesHint')}</p>
        {onAddPicture && (
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <Btn tone="accent" onClick={onAddPicture}><ImageIcon size={16} /> {t('picture.addBtn')}</Btn>
          </div>
        )}
      </div>
    );
  }

  if (kind === 'article') {
    return (
      <div className="pt-14 pb-8 flex flex-col items-center text-center">
        <p className="text-2xl font-semibold tracking-[-0.01em]">{t('home.noArticlesYet')}</p>
        <p className="mt-2.5 text-sm text-mute max-w-sm leading-relaxed">{t('home.noArticlesHint')}</p>
        {(onAddArticle || onAddEpub) && (
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {onAddArticle && <Btn tone="accent" onClick={onAddArticle}><BookOpen size={16} /> {t('home.addArticleBtn')}</Btn>}
            {onAddEpub && <Btn onClick={onAddEpub}><BookMarked size={16} /> {t('home.addEpubBtn')}</Btn>}
          </div>
        )}
      </div>
    );
  }

  if (kind === 'video') {
    return (
      <div className="pt-14 pb-8 flex flex-col items-center text-center">
        <p className="text-2xl font-semibold tracking-[-0.01em]">{t('home.noVideosYet')}</p>
        <p className="mt-2.5 text-sm text-mute max-w-sm leading-relaxed">{t('home.noVideosHint')}</p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <Btn tone="accent" onClick={onAddLocal}><Plus size={16} /> {t('home.addVideo')}</Btn>
          {ytOn && <Btn onClick={openYt}><Youtube size={16} className="text-accent" /> {t('youtube.entry')}</Btn>}
        </div>
        {playlistLink}
      </div>
    );
  }

  return (
    <div className="pt-16 flex flex-col items-center text-center">
      <p className="text-[40px] font-semibold tracking-[-0.02em] leading-tight">{t('home.nothingHereYet')}</p>
      <p className="mt-3 text-sm text-mute max-w-sm leading-relaxed">{t('home.nothingHereHint')}</p>
      <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
        <Btn tone="accent" size="lg" onClick={onAddLocal}><Plus size={18} /> {t('home.addVideo')}</Btn>
        {onAddPicture && <Btn size="lg" onClick={onAddPicture}><ImageIcon size={18} /> {t('picture.menuLabel')}</Btn>}
        {onAddArticle && <Btn size="lg" onClick={onAddArticle}><BookOpen size={18} /> {t('home.addArticleBtn')}</Btn>}
        {onAddEpub && <Btn size="lg" onClick={onAddEpub}><BookMarked size={18} /> {t('home.addEpubBtn')}</Btn>}
        {ytOn && <Btn size="lg" onClick={openYt}><Youtube size={18} className="text-accent" /> {t('youtube.entry')}</Btn>}
      </div>
      {playlistLink}
      {HomeStarter && <div className="mt-10 w-full max-w-2xl text-left"><HomeStarter onOpen={onOpenStarter} /></div>}
      {onAddPodcast && (
        <button
          type="button"
          onClick={onAddPodcast}
          className="mt-5 text-[13px] text-mute hover:text-ink transition-colors underline-offset-4 hover:underline"
        >
          {t('home.orPodcast')}
        </button>
      )}
    </div>
  );
};

export default HomeEmpty;
