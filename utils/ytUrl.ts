// Which YouTube video a URL points at: one parser for importing, de-duplicating and the playlist
// page's 「已导入」 (docs/youtube.md「播放清单」). Must accept the same shapes as the Rust check
// (src-tauri/src/import/playlist.rs `youtube_video_id`).
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

export function youtubeVideoIdFromUrl(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const seg = u.pathname.split('/').filter(Boolean);
    let id: string | null = null;
    if (host === 'youtu.be') id = seg[0] ?? null;
    else if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      if (seg[0] === 'watch') id = u.searchParams.get('v');
      else if (['shorts', 'live', 'embed', 'v'].includes(seg[0])) id = seg[1] ?? null;
    }
    return id && YT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}
