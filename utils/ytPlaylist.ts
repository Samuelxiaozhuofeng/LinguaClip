// YouTube playlists on the Learn page (docs/youtube.md「播放清单」): telling a list URL apart,
// the remembered lists (localStorage `linguaclip_yt_playlists`: id, name, channel, language,
// the video ids last read and the ones the user has seen, last refresh time), which records
// came from which YouTube video, and a per-run cache of lists already read.
import { useSyncExternalStore } from 'react';
import type { VideoRecord } from '../types';
import type { YouTubePlaylist } from './desktop';
import { youtubeVideoIdFromUrl } from './ytUrl';

export const PLAYLISTS_KEY = 'linguaclip_yt_playlists';
export const PAGE = 50;
// Re-reading a remembered list at most this often when the playlist page opens.
export const REFRESH_MS = 30 * 60 * 1000;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const LIST_ID = /^[A-Za-z0-9_-]{2,64}$/;

export type SavedPlaylist = {
  id: string;
  url: string; // what to read it from again (a Mix needs its video)
  title: string;
  channel: string | null;
  lang: string;
  count: number;
  ids: string[]; // the videos as last read, in list order
  seen: string[]; // the videos the user has had in front of them
  checkedAt: number;
};

const youTubeUrl = (input: string): URL | null => {
  try {
    const u = new URL(input.trim());
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be' ? u : null;
  } catch {
    return null;
  }
};

// The list a pasted URL names (`list=`), or null. Mirrors the Rust check (import/playlist.rs).
export function playlistIdFromUrl(input: string): string | null {
  const id = youTubeUrl(input)?.searchParams.get('list') ?? null;
  if (!id || !LIST_ID.test(id)) return null;
  // A Mix opens only from a video in it: the URL's own, or the one its id is made of.
  if (id.startsWith('RD') && !youTubeUrl(input)!.searchParams.get('v') && !VIDEO_ID.test(id.slice(2))) return null;
  return id;
}

// Only a list (no video): what 「添加视频」 sends to the playlist page instead.
export const isBarePlaylistUrl = (input: string): boolean => {
  const u = youTubeUrl(input);
  return !!u && !!playlistIdFromUrl(input) && u.hostname !== 'youtu.be' && !(u.pathname === '/watch' && u.searchParams.get('v'));
};

export const thumbUrl = (videoId: string) => `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

// "12:02" / "1:02:03"
export function formatDuration(sec: number | null): string {
  if (!sec || sec < 0) return '';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// The YouTube video a record came from: its import's URL, or the `[id]` yt-dlp puts in the file name.
export function ytIdOfRecord(r: VideoRecord): string | null {
  const fromJob = r.importJob?.source ? youtubeVideoIdFromUrl(r.importJob.source) : null;
  if (fromJob) return fromJob;
  for (const name of [r.videoFileName, r.videoPath]) {
    const m = name && /\[([A-Za-z0-9_-]{11})\]\.[A-Za-z0-9]+$/.exec(name);
    if (m) return m[1];
  }
  return null;
}

// Video id → the record to show for it: a finished one beats an import in flight, a newer beats an older.
export function recordsByYtId(records: VideoRecord[]): Map<string, VideoRecord> {
  const map = new Map<string, VideoRecord>();
  const rank = (r: VideoRecord) => (r.importJob ? (r.importJob.error ? 0 : 1) : 2);
  for (const r of records) {
    const id = ytIdOfRecord(r);
    if (!id) continue;
    const old = map.get(id);
    if (!old || rank(r) > rank(old) || (rank(r) === rank(old) && r.dateAdded > old.dateAdded)) map.set(id, r);
  }
  return map;
}

// --- remembered lists ---

const listeners = new Set<() => void>();
let cached: SavedPlaylist[] | null = null;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function loadSaved(): SavedPlaylist[] {
  if (cached) return cached;
  let raw: unknown = null;
  try { raw = JSON.parse(localStorage.getItem(PLAYLISTS_KEY) || '[]'); } catch { raw = null; }
  cached = (Array.isArray(raw) ? raw : []).filter(p => p && typeof p.id === 'string' && typeof p.url === 'string').map(p => ({
    id: p.id, url: p.url, title: String(p.title ?? ''), channel: typeof p.channel === 'string' ? p.channel : null,
    lang: typeof p.lang === 'string' ? p.lang : 'auto', count: Number(p.count) || 0,
    ids: strings(p.ids), seen: strings(p.seen), checkedAt: Number(p.checkedAt) || 0,
  }));
  return cached;
}

function write(list: SavedPlaylist[]): void {
  cached = list;
  try { localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(list)); } catch { /* kept for this run */ }
  listeners.forEach(fn => fn());
}

const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const useSavedPlaylists = () => useSyncExternalStore(subscribe, loadSaved);
export const findSaved = (id: string) => loadSaved().find(p => p.id === id);
export const newIds = (p: SavedPlaylist): string[] => { const seen = new Set(p.seen); return p.ids.filter(id => !seen.has(id)); };
export const totalNew = (list: SavedPlaylist[]) => list.reduce((n, p) => n + newIds(p).length, 0);

const fromInfo = (info: YouTubePlaylist) => ({ title: info.title, channel: info.channel, count: info.count, ids: info.videos.map(v => v.id), checkedAt: Date.now() });

// Newest remembered first. Everything read now counts as seen: only later additions are 「新」.
export function rememberPlaylist(info: YouTubePlaylist, url: string, lang: string): void {
  const rest = loadSaved().filter(p => p.id !== info.id);
  const base = fromInfo(info);
  write([{ id: info.id, url, lang, ...base, seen: base.ids }, ...rest]);
}

// Returns what was removed, so the caller can put it back in its place.
export function forgetPlaylist(id: string): { item: SavedPlaylist; index: number } | null {
  const list = loadSaved();
  const index = list.findIndex(p => p.id === id);
  if (index < 0) return null;
  write(list.filter(p => p.id !== id));
  return { item: list[index], index };
}

// Remembered again meanwhile (maybe with another language): that one stays.
export function restorePlaylist(entry: { item: SavedPlaylist; index: number }): void {
  if (loadSaved().some(p => p.id === entry.item.id)) return;
  const list = [...loadSaved()];
  list.splice(Math.min(entry.index, list.length), 0, entry.item);
  write(list);
}

const patch = (id: string, fn: (p: SavedPlaylist) => SavedPlaylist) => {
  const list = loadSaved();
  if (list.some(p => p.id === id)) write(list.map(p => (p.id === id ? fn(p) : p)));
};

// A fresh read of a remembered list: new videos stay unseen until the list is opened.
export const updateSaved = (info: YouTubePlaylist) => patch(info.id, p => ({ ...p, ...fromInfo(info) }));
// Opened: the videos shown have been in front of the user (seen ids no longer in the list are dropped).
export const markSeen = (id: string, shown: string[]) => patch(id, p => {
  const now = new Set([...p.ids, ...shown]);
  return { ...p, seen: [...new Set([...p.seen.filter(s => now.has(s)), ...shown])] };
});
export const setSavedLang = (id: string, lang: string) => patch(id, p => ({ ...p, lang }));

// --- this run only ---

// Lists read in this run (no re-read when coming back), and the last one opened without remembering it.
export const sessionLists = new Map<string, { info: YouTubePlaylist; url: string }>();
export let lastUnsaved: { info: YouTubePlaylist; url: string } | null = null;
export const setLastUnsaved = (v: typeof lastUnsaved) => { lastUnsaved = v; };
