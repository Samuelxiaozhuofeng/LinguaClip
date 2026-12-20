// One YouTube playlist on the Learn page (docs/youtube.md「播放清单」): every video with its
// cover, length and title; 「预览」 opens it in the app's YouTube window, 「导入」 goes through the
// usual import queue (a card on Learn), imported ones show 「打开」. 「记住清单」 keeps it on the
// playlist page and marks videos added later as 「新」.
import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Bookmark, BookmarkCheck, Check, ListChecks, Loader2, Play } from 'lucide-react';
import type { VideoRecord } from '../types';
import type { YouTubePlaylist, YouTubePlaylistVideo } from '../utils/desktop';
import { useT } from '../utils/i18n';
import { IMPORT_LANGS, loadImportLang } from '../utils/importLangs';
import { retryImport, startYouTubeVideo } from '../utils/importJob';
import { openYouTube, type YouTubeQuality } from '../utils/youtube';
import {
  PAGE, findSaved, forgetPlaylist, formatDuration, markSeen, recordsByYtId, rememberPlaylist, setSavedLang,
  thumbUrl, useSavedPlaylists,
} from '../utils/ytPlaylist';
import { dialog } from './Dialog';
import { Btn, inputCls } from './ui';
import ImportQualityButton from './ImportQualityButton';

type Props = {
  info: YouTubePlaylist;
  url: string;
  records: VideoRecord[];
  jobLabel: (job: NonNullable<VideoRecord['importJob']>) => string;
  onOpenRecord: (r: VideoRecord) => void;
  onBack: () => void;
};

const PlaylistVideos: React.FC<Props> = ({ info, url, records, jobLabel, onOpenRecord, onBack }) => {
  const t = useT();
  const saved = useSavedPlaylists().find(p => p.id === info.id);
  const [limit, setLimit] = useState(PAGE);
  const [lang, setLang] = useState(() => findSaved(info.id)?.lang ?? loadImportLang());
  const [busy, setBusy] = useState<Set<string>>(new Set());
  // 「多选」: null = off; otherwise the videos ticked for one 「导入选中的」.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  // What was new when this list was opened; opening it counts as having seen everything.
  const [fresh] = useState(() => {
    const p = findSaved(info.id);
    if (!p) return new Set<string>();
    const seen = new Set(p.seen);
    return new Set(info.videos.map(v => v.id).filter(id => !seen.has(id)));
  });
  useEffect(() => { if (findSaved(info.id)) markSeen(info.id, info.videos.map(v => v.id)); }, [info]);

  const byYt = useMemo(() => recordsByYtId(records), [records]);
  const importedN = info.videos.filter(v => byYt.has(v.id) && !byYt.get(v.id)!.importJob).length;

  const changeLang = (l: string) => { setLang(l); if (saved) setSavedLang(info.id, l); };
  const toggleSaved = () => { if (saved) forgetPlaylist(info.id); else rememberPlaylist(info, url, lang); };

  const preview = (v: YouTubePlaylistVideo) => {
    openYouTube({ id: v.id, list: info.id || undefined }).catch(err => {
      console.error('YouTube window:', err);
      dialog.alert(t('youtube.openFailTitle'), String(err));
    });
  };
  const run = (id: string, job: () => Promise<boolean>) => {
    setBusy(s => new Set(s).add(id));
    job().catch(console.error).finally(() => setBusy(s => { const n = new Set(s); n.delete(id); return n; }));
  };

  // Not imported yet, or failed (importing again retries that card).
  const importable = (v: YouTubePlaylistVideo) => { const r = byYt.get(v.id); return !busy.has(v.id) && (!r || (!!r.importJob && r.importJob.error !== undefined)); };
  const togglePick = (id: string) => setPicked(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const shown = info.videos.slice(0, limit);
  const pickedN = picked ? info.videos.filter(v => picked.has(v.id) && importable(v)).length : 0;
  // One after another, in list order: the import queue keeps that order.
  const importPicked = (quality?: YouTubeQuality) => {
    if (!picked) return;
    const ids = info.videos.filter(v => picked.has(v.id) && importable(v)).map(v => v.id);
    if (!ids.length) return; // the last pick got imported elsewhere while the menu was open
    setPicked(null);
    setBusy(s => new Set([...s, ...ids]));
    (async () => {
      for (const id of ids) {
        await startYouTubeVideo(id, lang, quality).catch(console.error);
        setBusy(s => { const n = new Set(s); n.delete(id); return n; });
      }
    })();
  };

  const action = (v: YouTubePlaylistVideo) => {
    const r = byYt.get(v.id);
    if (busy.has(v.id)) return <Loader2 size={16} className="animate-spin text-mute" />;
    if (r?.importJob && r.importJob.error !== undefined) return (
      <span className="flex items-center gap-3">
        <span className="text-xs text-mute">{t('playlist.failed')}</span>
        <Btn size="sm" onClick={() => run(v.id, () => retryImport(r.id))}>{t('playlist.retry')}</Btn>
      </span>
    );
    if (r?.importJob) return <span className="text-xs text-mute tabular-nums">{jobLabel(r.importJob)}</span>;
    if (picked && !r) return null;
    if (r) return (
      <span className="flex items-center gap-3">
        <span className="text-xs text-mute inline-flex items-center gap-1"><Check size={14} />{t('playlist.imported')}</span>
        <Btn size="sm" onClick={() => onOpenRecord(r)}>{t('playlist.openVideo')}</Btn>
      </span>
    );
    return (
      <span className="flex items-center gap-1.5">
        <Btn size="sm" flat onClick={() => preview(v)} title={t('playlist.previewTitle')}><Play size={13} />{t('playlist.preview')}</Btn>
        <ImportQualityButton label={t('playlist.import')} onImport={q => run(v.id, () => startYouTubeVideo(v.id, lang, q))} />
      </span>
    );
  };

  const note = info.mix ? t('playlist.mix') : info.truncated ? t('playlist.capped', { n: info.videos.length }) : null;

  return (
    <div className="flex flex-col gap-4" data-playlist={info.id}>
      <button type="button" onClick={onBack} className="self-start text-sm text-mute hover:text-ink inline-flex items-center gap-1.5">
        <ArrowLeft size={16} />{t('playlist.back')}
      </button>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-[24px] font-semibold tracking-[-0.02em] leading-snug text-ink">{info.title}</h2>
          <p className="mt-1 text-[13px] text-mute">
            {[info.channel, t('playlist.videos', { n: info.count }), importedN > 0 && t('playlist.importedN', { n: importedN })].filter(Boolean).join(' · ')}
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <label className="flex items-center gap-2 text-xs text-mute">{t('playlist.lang')}
            <select value={lang} onChange={e => changeLang(e.target.value)} className={`${inputCls} !w-36 !h-8`}>
              {IMPORT_LANGS.map(o => <option key={o.value} value={o.value}>{t(o.key)}</option>)}
            </select>
          </label>
          {info.videos.length > 1 && (
            <Btn size="sm" onClick={() => setPicked(p => (p ? null : new Set()))} aria-pressed={!!picked}>
              <ListChecks size={14} />{t(picked ? 'playlist.pickOff' : 'playlist.pick')}
            </Btn>
          )}
          {!info.mix && (
            <Btn size="sm" onClick={toggleSaved} aria-pressed={!!saved}>
              {saved ? <><BookmarkCheck size={14} className="text-accent" />{t('playlist.remembered')}</> : <><Bookmark size={14} />{t('playlist.remember')}</>}
            </Btn>
          )}
        </div>
      </div>
      {note && <p className="text-xs text-mute">{note}</p>}
      {info.videos.length === 0 ? <p className="py-6 text-sm text-mute">{t('playlist.empty')}</p> : (
        <ul className="border-t border-line">
          {shown.map(v => (
            <li key={v.id} className={`py-3 border-b border-line flex items-center gap-4 ${picked && importable(v) ? 'cursor-pointer' : ''}`} data-yt={v.id}
              onClick={picked && importable(v) ? () => togglePick(v.id) : undefined}>
              {picked && (
                <input type="checkbox" className="w-4 h-4 shrink-0 accent-accent disabled:opacity-30" aria-label={v.title}
                  disabled={!importable(v)} checked={picked.has(v.id) && importable(v)} onClick={e => e.stopPropagation()} onChange={() => togglePick(v.id)} />
              )}
              <span className="relative w-[128px] aspect-video shrink-0 rounded-lg bg-shade overflow-hidden">
                <img src={thumbUrl(v.id)} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" onError={e => { e.currentTarget.style.display = 'none'; }} />
                {v.duration && <span className="absolute right-1 bottom-1 rounded px-1 text-[11px] font-medium tabular-nums bg-black/75 text-white">{formatDuration(v.duration)}</span>}
              </span>
              <div className="flex-1 min-w-0">
                <p className="text-[15px] font-medium leading-snug text-ink line-clamp-2">
                  {fresh.has(v.id) && <span className="mr-2 align-middle text-[11px] font-semibold text-accent">{t('playlist.new')}</span>}
                  {v.title}
                </p>
                {v.channel && v.channel !== info.channel && <p className="mt-0.5 text-xs text-mute truncate">{v.channel}</p>}
              </div>
              <div className="shrink-0">{action(v)}</div>
            </li>
          ))}
        </ul>
      )}
      {picked && (
        <div className="sticky bottom-4 z-10 rounded-2xl bg-page border border-line shadow-card px-5 py-3 flex flex-wrap items-center gap-x-4 gap-y-2" role="region" aria-label={t('playlist.pick')}>
          <span className="text-sm font-medium text-ink tabular-nums">{t('playlist.picked', { n: pickedN })}</span>
          <button type="button" className="text-sm text-mute hover:text-ink underline-offset-4 hover:underline"
            onClick={() => setPicked(new Set(shown.filter(importable).map(v => v.id)))}>{t('playlist.pickAll')}</button>
          {pickedN >= 4 && <span className="text-xs text-mute">{t('playlist.queueHint')}</span>}
          <ImportQualityButton className="ml-auto" up label={t('playlist.importPicked', { n: pickedN })} disabled={pickedN === 0} onImport={importPicked} />
        </div>
      )}
      {info.videos.length > limit && <Btn className="self-center" onClick={() => setLimit(n => n + PAGE)}>{t('playlist.more', { n: Math.min(PAGE, info.videos.length - limit) })}</Btn>}
      <p className="text-xs text-mute">{t('playlist.footer')}</p>
    </div>
  );
};

export default PlaylistVideos;
