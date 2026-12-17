/**
 * YouTube playlists on the Learn page (docs/youtube.md「播放清单」, utils/ytPlaylist.ts):
 * - which URLs name a list, and which are a bare list (no video) that 「添加视频」 must not download;
 * - which record came from which YouTube video (import URL or yt-dlp's `[id]` file name);
 * - remembered lists: remember / new videos after a re-read / opened = seen / forget + undo in place;
 * - the remembered lists ride in backups but stay on this desktop (DEVICE_ONLY).
 * Run with: node test-yt-playlist.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

const store = {};
globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };

const out = join(tmpdir(), `yt-playlist-${process.pid}.mjs`);
await build({ stdin: { contents: "export * from './utils/ytPlaylist.ts';", resolveDir: '.', loader: 'ts' }, bundle: true, format: 'esm', outfile: out, logLevel: 'error' });
const P = await import(out);

// 1. List URLs.
const LIST = 'https://www.youtube.com/playlist?list=PLQGxDRfENoxJ_cdraefXK67ozp8LxI_Ar';
assert.equal(P.playlistIdFromUrl(LIST), 'PLQGxDRfENoxJ_cdraefXK67ozp8LxI_Ar');
assert.equal(P.playlistIdFromUrl('https://www.youtube.com/watch?v=ybfyLfI5Ml0&list=PLabc&index=2'), 'PLabc', 'a video inside a list still names the list');
assert.equal(P.playlistIdFromUrl('https://www.youtube.com/watch?v=ybfyLfI5Ml0&list=RDybfyLfI5Ml0'), 'RDybfyLfI5Ml0', 'a Mix opened from its video');
assert.equal(P.playlistIdFromUrl('https://www.youtube.com/playlist?list=RDCLAKshort'), null, 'a Mix with no video to open it from');
for (const bad of ['https://www.youtube.com/watch?v=ybfyLfI5Ml0', 'https://evil.com/playlist?list=PLabc', 'https://www.youtube.com/playlist?list=PL%22x', 'nope']) {
  assert.equal(P.playlistIdFromUrl(bad), null, bad);
}
assert.ok(P.isBarePlaylistUrl(LIST), 'bare list');
assert.ok(!P.isBarePlaylistUrl('https://www.youtube.com/watch?v=ybfyLfI5Ml0&list=PLabc'), 'a video in a list is a video');
assert.ok(!P.isBarePlaylistUrl('https://www.youtube.com/@EasySpanish'), 'a channel is not a list');

// 2. Which record is which video.
const rec = (id, extra) => ({ id, displayName: id, videoFileName: '', dateAdded: 1, ...extra });
assert.equal(P.ytIdOfRecord(rec('a', { importJob: { stage: 'download', source: 'https://www.youtube.com/watch?v=ybfyLfI5Ml0' } })), 'ybfyLfI5Ml0');
assert.equal(P.ytIdOfRecord(rec('b', { videoFileName: 'How Do You Start Your Day？ ｜ Easy Spanish 342 [ybfyLfI5Ml0].mp4' })), 'ybfyLfI5Ml0');
for (const src of ['https://www.youtube.com/shorts/ybfyLfI5Ml0', 'https://www.youtube.com/live/ybfyLfI5Ml0', 'https://www.youtube.com/embed/ybfyLfI5Ml0', 'https://www.youtube.com/v/ybfyLfI5Ml0']) {
  assert.equal(P.ytIdOfRecord(rec('s', { importJob: { stage: 'download', source: src } })), 'ybfyLfI5Ml0', `same parser as importing: ${src}`);
}
assert.equal(P.ytIdOfRecord(rec('c', { videoFileName: 'holiday.mp4', videoPath: '/Users/x/Movies/LinguaClip/holiday.mp4' })), null);
const map = P.recordsByYtId([
  rec('failed', { dateAdded: 5, importJob: { stage: 'download', error: 'x', source: 'https://youtu.be/ybfyLfI5Ml0' } }),
  rec('done', { dateAdded: 1, videoFileName: 't [ybfyLfI5Ml0].mp4' }),
  rec('running', { dateAdded: 9, importJob: { stage: 'download', source: 'https://www.youtube.com/watch?v=fcYeXCacyrk' } }),
]);
assert.equal(map.get('ybfyLfI5Ml0').id, 'done', 'a finished import beats a failed retry card');
assert.equal(map.get('fcYeXCacyrk').id, 'running');
assert.equal(P.formatDuration(722), '12:02');
assert.equal(P.formatDuration(3723), '1:02:03');
assert.equal(P.formatDuration(null), '');

// 3. Remembered lists.
const info = (id, ids, title = 'Spanish B1') => ({ id, title, channel: 'Easy Spanish', count: ids.length, mix: false, truncated: false, videos: ids.map(v => ({ id: v, title: v, duration: 60, channel: null })) });
P.rememberPlaylist(info('PL1', ['aaaaaaaaaaa', 'bbbbbbbbbbb']), 'https://www.youtube.com/playlist?list=PL1', 'es');
P.rememberPlaylist(info('PL2', ['ccccccccccc'], 'Other'), 'https://www.youtube.com/playlist?list=PL2', 'en');
assert.deepEqual(P.loadSaved().map(p => p.id), ['PL2', 'PL1'], 'newest remembered first');
assert.equal(P.totalNew(P.loadSaved()), 0, 'everything read when remembering counts as seen');
P.updateSaved(info('PL1', ['ddddddddddd', 'aaaaaaaaaaa', 'bbbbbbbbbbb']));
assert.deepEqual(P.newIds(P.findSaved('PL1')), ['ddddddddddd'], 'a video added later is new');
assert.equal(P.findSaved('PL1').count, 3);
P.markSeen('PL1', P.findSaved('PL1').ids);
assert.equal(P.newIds(P.findSaved('PL1')).length, 0, 'opened = seen');
P.setSavedLang('PL1', 'ja');
assert.equal(P.findSaved('PL1').lang, 'ja');
const gone = P.forgetPlaylist('PL2');
assert.deepEqual(P.loadSaved().map(p => p.id), ['PL1']);
P.restorePlaylist(gone);
assert.deepEqual(P.loadSaved().map(p => p.id), ['PL2', 'PL1'], 'undo puts it back in its place');
assert.equal(JSON.parse(store[P.PLAYLISTS_KEY]).length, 2, 'stored');
assert.equal(P.forgetPlaylist('nope'), null);
// Undo after the same list was remembered again (another language): the new one stays.
const gone2 = P.forgetPlaylist('PL1');
P.rememberPlaylist(info('PL1', ['aaaaaaaaaaa']), 'https://www.youtube.com/playlist?list=PL1', 'fr');
P.restorePlaylist(gone2);
assert.equal(P.findSaved('PL1').lang, 'fr', 'a late undo does not overwrite a list remembered again');
assert.equal(P.loadSaved().filter(p => p.id === 'PL1').length, 1);

// 4. Backups: carried, but desktop-only (read as text: backup.ts pulls in the Tauri shell).
const src = readFileSync('utils/backup.ts', 'utf8');
const listOf = name => src.slice(src.indexOf(name), src.indexOf('];', src.indexOf(name)));
assert.ok(listOf('export const DEVICE_ONLY').includes(`'${P.PLAYLISTS_KEY}'`), 'desktop only');
assert.ok(!listOf('const LOCAL_ONLY').includes(`'${P.PLAYLISTS_KEY}'`), 'in backups');

console.log('test-yt-playlist: ok');
