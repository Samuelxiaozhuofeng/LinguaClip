/**
 * Browser-only stand-in for the Tauri shell, so `npm run dev` can be clicked
 * through in a normal browser. Never loaded inside Tauri or in a release build.
 *
 * - Local files are served by vite's /@fs route (allow-list in vite.config.ts).
 * - File dialogs return `window.__MOCK__.pick` if set, else a fixture clip.
 * - `window.__MOCK__.tools` sets what import_tools reports (both false by default).
 * - `window.__MOCK__.gpus` = the graphics cards list_gpus reports (empty by default;
 *   the GPU settings only show with a Windows user agent).
 * - `window.__MOCK__.convertTool`: is the video converter "downloaded" (false by
 *   default); `window.__MOCK__.probe` = what probe_video reports for any file.
 * - `window.__MOCK__.jaDict`: is the Japanese dictionary "downloaded" (false by
 *   default); its files are served from node_modules/kuromoji/dict.
 * - `window.__MOCK__.update = { version, body }` fakes a newer release (null = up to
 *   date, 'fail' = no connection); `updateFail = 'download' | 'install'` fakes that step failing.
 * - Local dictionaries (docs/yomitan.md): `window.__MOCK__.localDicts` is the
 *   installed list (empty by default). Importing / downloading adds a book from
 *   dev/fixtures/dict-sample.json (rows cut from the real ones; a picked path
 *   containing "nolang" adds one whose language is unknown); `dictFail = 'net'`
 *   etc. makes the next import / download fail with that code.
 * - Backups (docs/backup.md): zips are plain objects kept in sessionStorage, so they outlive
 *   the reload a restore does. The save dialog returns `pick` or ~/Desktop/<suggested name>;
 *   the open dialog for a zip returns `pick` or the last one saved. `__MOCK__.putBackup(path,
 *   { manifest, data })` plants one (a bad backup); `__MOCK__.failUnpack('msg')` makes every
 *   backup_unpack fail (survives reloads; `failUnpack(null)` stops it).
 * - YouTube playlists: `youtube_playlist` answers from dev/fixtures/youtube-playlist.json once
 *   `youtubeTool` is true; `playlistFail = 'playlist:…'` makes reads fail.
 * - Kept original sound (docs/keep-audio.md): keep_audio_* cut real, playable WAV blobs from the source;
 *   `window.__MOCK__.keepAudio` injects failures / probe answers (dev/browserMock/keepAudio.ts).
 *   keep_audio_where / keep_audio_trash: a "moved" original joins `__MOCK__.gone` (no real file is touched); `keepAudio.trash` / `where` / `free` inject refusals.
 * - Rust commands are logged to `window.__MOCK__.calls`; fake import progress
 *   with `window.__MOCK__.emit('import-progress', {...})`.
 * - vite aliases @tauri-apps/plugin-http to this file, hence the `fetch` export;
 *   cross-origin calls (AI endpoints, AnkiConnect) are relayed by vite.
 */
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { handleAiAndMedia } from './browserMock/aiAndMedia';
import { handleBackup } from './browserMock/backup';
import { handleDict } from './browserMock/dict';
import { handleKeepAudio, keptAudioMockUrl, warmKeptAudio } from './browserMock/keepAudio';
import { handleKeepRelease } from './browserMock/keepRelease';
import { Args, UNHANDLED, fsUrl, proxyFetch } from './browserMock/helpers';
import { mock } from './browserMock/state';
import { handleSyncWebdav } from './browserMock/sync';
import { handleSyncPack } from './browserMock/syncPack';
import { handleSystem } from './browserMock/system';

(window as any).__MOCK__ = mock;

const handlers: ((cmd: string, args: Args) => Promise<unknown>)[] = [
  handleDict,
  handleBackup,
  handleSystem,
  (cmd, args) => handleSyncWebdav(cmd, args, mock.sync.fail),
  handleSyncPack,
  handleAiAndMedia,
  handleKeepAudio,
  handleKeepRelease,
];

async function handle(cmd: string, args: Args): Promise<unknown> {
  // Start every handler in the same tick (only one owns cmd; the rest return UNHANDLED
  // at once), so the owner reads __MOCK__ at call time, as the single switch did.
  const pending = handlers.map(run => run(cmd, args));
  for (const p of pending) {
    const res = await p;
    if (res !== UNHANDLED) return res;
  }
  // start_import, open_youtube_login, window chrome… nothing to do in a browser
  return null;
}

mockWindows('main');
mockIPC(
  (cmd, args) => {
    mock.calls.push({ cmd, args });
    return handle(cmd, (args ?? {}) as Args);
  },
  { shouldMockEvents: true },
);
(window as any).__TAURI_INTERNALS__.convertFileSrc = (path: string) =>
  keptAudioMockUrl(path) ??
  (path.startsWith('/picture-mock') || path.startsWith('/picture-packs/') || path.startsWith('data:') || path.startsWith('blob:') ? path : fsUrl(path));
warmKeptAudio();

export const fetch: typeof window.fetch = proxyFetch;
