// The Learn page's 「YouTube 清单」 (docs/youtube.md「播放清单」): paste a playlist link, or open
// a remembered one (its new videos counted by a quiet re-read when this page opens); an
// opened list shows its videos (PlaylistVideos). Only while the YouTube entry is switched on.
import React, { useEffect, useState } from 'react';
import { ArrowLeft, ChevronLeft, Loader2, X } from 'lucide-react';
import type { VideoRecord } from '../types';
import { useT } from '../utils/i18n';
import { canYouTubeLogin, isCookieError, openYouTubeLogin } from '../utils/importJob';
import { IS_WINDOWS } from '../utils/platform';
import {
  REFRESH_MS, forgetPlaylist, lastUnsaved, loadSaved, newIds, playlistIdFromUrl, restorePlaylist, setLastUnsaved,
  thumbUrl, useSavedPlaylists, type SavedPlaylist,
} from '../utils/ytPlaylist';
import PlaylistVideos from './PlaylistVideos';
import { readPlaylist, usePlaylistRead } from './usePlaylistRead';
import { Btn, inputCls } from './ui';

type Shared = {
  records: VideoRecord[];
  jobLabel: (job: NonNullable<VideoRecord['importJob']>) => string;
  onOpenRecord: (r: VideoRecord) => void;
};

const OpenedList: React.FC<Shared & { url: string; onBack: () => void }> = ({ url, onBack, ...shared }) => {
  const t = useT();
  // A remembered list not checked for a while is asked again (joining the page's quiet refresh if it is under way).
  const [stale] = useState(() => {
    const id = playlistIdFromUrl(url);
    const p = id ? loadSaved().find(x => x.id === id) : undefined;
    return !!p && Date.now() - p.checkedAt >= REFRESH_MS;
  });
  const { state, retry, tool, download } = usePlaylistRead(url, stale);
  useEffect(() => {
    if (state.kind === 'ready' && !loadSaved().some(p => p.id === state.info.id)) setLastUnsaved({ info: state.info, url });
  }, [state, url]);

  if (state.kind === 'ready') return <PlaylistVideos info={state.info} url={url} onBack={onBack} {...shared} />;
  const back = (
    <button type="button" onClick={onBack} className="self-start text-sm text-mute hover:text-ink inline-flex items-center gap-1.5">
      <ArrowLeft size={16} />{t('playlist.back')}
    </button>
  );
  const body = state.kind === 'loading' ? (
    <p className="text-sm text-mute inline-flex items-center gap-2"><Loader2 size={16} className="animate-spin" />{t('playlist.loading')}</p>
  ) : state.kind === 'noTool' ? <>
    <p className="text-sm max-w-md leading-relaxed">{tool.pct !== null ? t('playlist.downloading', { pct: tool.pct }) : tool.failed ? t('playlist.downloadFail') : t('playlist.noTool', { size: state.mb ?? 100 })}</p>
    <Btn tone="accent" disabled={tool.pct !== null} onClick={download}>{t('playlist.download')}</Btn>
  </> : <>
    <p className="text-sm max-w-md leading-relaxed">{isCookieError(state.raw) ? t(IS_WINDOWS ? 'playlist.needLoginWin' : 'playlist.needLogin') : t('playlist.loadFail')}</p>
    <span className="flex gap-2">
      {canYouTubeLogin(state.raw) && <Btn onClick={() => { openYouTubeLogin().catch(console.error); }}>{t('home.ytLogin')}</Btn>}
      <Btn onClick={retry}>{t('playlist.tryAgain')}</Btn>
    </span>
  </>;
  return <div className="flex flex-col gap-4">{back}<div className="py-10 flex flex-col items-center gap-4 text-center">{body}</div></div>;
};

const Cover: React.FC<{ id: string | undefined }> = ({ id }) => (
  <span className="relative w-[96px] aspect-video shrink-0 rounded-lg bg-shade overflow-hidden">
    {id && <img src={thumbUrl(id)} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" onError={e => { e.currentTarget.style.display = 'none'; }} />}
  </span>
);

const PlaylistHub: React.FC<Shared & { initialUrl?: string; filterSeg: React.ReactNode; onBack: () => void }> = ({ initialUrl, filterSeg, onBack, ...shared }) => {
  const t = useT();
  const saved = useSavedPlaylists();
  const [opened, setOpened] = useState<string | null>(initialUrl ?? null);
  const [paste, setPaste] = useState('');
  const [bad, setBad] = useState(false);
  const [undo, setUndo] = useState<{ item: SavedPlaylist; index: number } | null>(null);
  useEffect(() => { if (initialUrl) setOpened(initialUrl); }, [initialUrl]);
  useEffect(() => {
    if (!undo) return;
    const id = window.setTimeout(() => setUndo(null), 6000);
    return () => window.clearTimeout(id);
  }, [undo]);

  // Quietly re-read remembered lists one by one: new videos show as 「N 个新视频」. Failures stay quiet.
  useEffect(() => {
    let stop = false;
    (async () => {
      for (const p of loadSaved()) {
        if (stop) return;
        if (Date.now() - p.checkedAt < REFRESH_MS) continue;
        try { await readPlaylist(p.url, true); } catch (err) { console.warn('playlist refresh:', err); }
      }
    })();
    return () => { stop = true; };
  }, []);

  const submit = () => {
    const url = paste.trim();
    if (!playlistIdFromUrl(url)) { setBad(true); return; }
    setPaste(''); setOpened(url);
  };
  const forget = (id: string) => { const e = forgetPlaylist(id); if (e) setUndo(e); };

  const recent = lastUnsaved && !saved.some(p => p.id === lastUnsaved!.info.id) ? lastUnsaved : null;
  const row = (key: string, cover: string | undefined, title: string, meta: string, fresh: number, open: () => void, remove?: () => void) => (
    <li key={key} className="py-3 border-b border-line flex items-center gap-4">
      <button type="button" onClick={open} className="flex-1 min-w-0 flex items-center gap-4 text-left group">
        <Cover id={cover} />
        <span className="min-w-0">
          <span className="block text-[15px] font-medium leading-snug text-ink truncate group-hover:underline underline-offset-4">{title}</span>
          <span className="block mt-0.5 text-xs text-mute truncate">
            {meta}{fresh > 0 && <span className="text-accent font-medium"> · {t('playlist.newCount', { n: fresh })}</span>}
          </span>
        </span>
      </button>
      {remove && <Btn size="sm" flat square onClick={remove} aria-label={t('playlist.forget')} title={t('playlist.forget')}><X size={14} /></Btn>}
    </li>
  );

  return (
    <div className="max-w-[920px] mx-auto" data-playlist-hub="">
      <div className="mb-4 flex items-center gap-2 min-w-0">
        <Btn size="sm" flat onClick={onBack}><ChevronLeft size={15} /> {t('home.libraryBack')}</Btn>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">{t('playlist.entry')}</h1>
      </div>
      {filterSeg && <div className="mb-4">{filterSeg}</div>}
      <div className="rounded-2xl bg-page border border-line shadow-card px-6 sm:px-7 py-6">
        {opened ? <OpenedList key={opened} url={opened} onBack={() => setOpened(null)} {...shared} /> : (
          <div className="flex flex-col gap-3">
            <form className="flex gap-2.5" onSubmit={e => { e.preventDefault(); submit(); }}>
              <input value={paste} onChange={e => { setPaste(e.target.value); setBad(false); }} placeholder={t('playlist.paste')} aria-label={t('playlist.paste')} className={inputCls} />
              <Btn type="submit" tone="accent" disabled={!paste.trim()}>{t('playlist.open')}</Btn>
            </form>
            <p className={`text-xs ${bad ? 'text-ink' : 'text-mute'}`} aria-live="polite">{bad ? t('playlist.notPlaylist') : t('playlist.pasteHint')}</p>
            {undo && (
              <p className="text-sm text-ink flex items-center gap-3" role="status">
                {t('playlist.forgotten', { name: undo.item.title })}
                <button type="button" className="text-accent font-medium hover:underline underline-offset-4" onClick={() => { restorePlaylist(undo); setUndo(null); }}>{t('playlist.undo')}</button>
              </p>
            )}
            {recent && <>
              <span className="pt-3 text-xs font-semibold tracking-wider text-mute">{t('playlist.recent')}</span>
              <ul className="border-t border-line">
                {row(recent.info.id, recent.info.videos[0]?.id, recent.info.title, [recent.info.channel, t('playlist.videos', { n: recent.info.count })].filter(Boolean).join(' · '), 0, () => setOpened(recent.url))}
              </ul>
            </>}
            <span className="pt-3 text-xs font-semibold tracking-wider text-mute">{t('playlist.saved')}</span>
            {saved.length === 0 ? <p className="text-sm text-mute leading-relaxed">{t('playlist.noSaved')}</p> : (
              <ul className="border-t border-line">
                {saved.map(p => row(p.id, p.ids[0], p.title, [p.channel, t('playlist.videos', { n: p.count })].filter(Boolean).join(' · '), newIds(p).length, () => setOpened(p.url), () => forget(p.id)))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default PlaylistHub;
