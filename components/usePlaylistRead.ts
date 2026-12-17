// Reading one YouTube playlist for the Learn page's 「清单」 (docs/youtube.md「播放清单」):
// loading / ready / could not / the YouTube parts are missing (download them right here,
// then read again). A list read once in this run opens again without asking YouTube.
import { useCallback, useEffect, useRef, useState } from 'react';
import { readYouTubePlaylist, youtubeToolStatus, type YouTubePlaylist } from '../utils/desktop';
import { downloadYouTubeTool, useYouTubeToolDownload } from '../utils/youtube';
import { findSaved, sessionLists, updateSaved } from '../utils/ytPlaylist';

export type PlaylistRead =
  | { kind: 'loading' }
  | { kind: 'ready'; info: YouTubePlaylist }
  | { kind: 'error'; raw: string }
  | { kind: 'noTool'; mb: number | null };

// Asked again while a read is under way (the page's quiet refresh, StrictMode, opening it): the same read.
const reading = new Map<string, Promise<YouTubePlaylist>>();

// `force`: ask YouTube even if this run read it already. Only a real read refreshes a remembered list
// (its 「新」 videos and the time it was last checked).
export function readPlaylist(url: string, force = false): Promise<YouTubePlaylist> {
  const id = new URL(url).searchParams.get('list') ?? '';
  const known = sessionLists.get(id);
  if (known && !force) return Promise.resolve(known.info);
  const inflight = reading.get(id);
  if (inflight) return inflight;
  const run = readYouTubePlaylist(url).then(info => {
    sessionLists.set(id, { info, url });
    if (findSaved(info.id)) updateSaved(info);
    return info;
  }).finally(() => reading.delete(id));
  reading.set(id, run);
  return run;
}

export function usePlaylistRead(url: string, fresh: boolean) {
  const [state, setState] = useState<PlaylistRead>({ kind: 'loading' });
  const tool = useYouTubeToolDownload();
  const seq = useRef(0);

  const load = useCallback((force: boolean) => {
    const n = ++seq.current;
    setState({ kind: 'loading' });
    readPlaylist(url, force).then(
      info => { if (n === seq.current) setState({ kind: 'ready', info }); },
      async err => {
        const raw = String(err);
        if (n !== seq.current) return;
        if (raw.startsWith('missing:')) {
          const status = await youtubeToolStatus().catch(() => null);
          if (n === seq.current) setState({ kind: 'noTool', mb: status ? Math.max(1, Math.round(status.bytes / 1e6)) : null });
          return;
        }
        setState({ kind: 'error', raw });
      },
    );
  }, [url]);

  useEffect(() => { load(fresh); return () => { seq.current++; }; }, [load, fresh]);

  // The parts just finished downloading: read the list now.
  const wasDownloading = useRef(false);
  useEffect(() => {
    if (tool.pct !== null) { wasDownloading.current = true; return; }
    if (wasDownloading.current && !tool.failed && state.kind === 'noTool') load(false);
    wasDownloading.current = false;
  }, [tool.pct, tool.failed, state.kind, load]);

  const download = () => { downloadYouTubeTool().catch(console.error); };
  return { state, retry: () => load(true), tool, download };
}
