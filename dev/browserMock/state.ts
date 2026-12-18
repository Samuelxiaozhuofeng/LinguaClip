// Central window.__MOCK__ state object shared across browser dev mock handlers.
import { emit } from '@tauri-apps/api/event';
import { Args, Zip, setZips, storeProxy, zips } from './helpers';
import { syncMock } from './sync';

export const mock = {
  pick: null as string | string[] | null,
  // set to (args) => ArrayBuffer to fake Edge TTS; unset = null = system voice
  tts: null as ((args: Args) => unknown) | null,
  calls: [] as { cmd: string; args: unknown }[],
  // what import_tools reports; default = a stranger's Mac with nothing installed
  tools: { whisper: false, youtube: false },
  jaDict: false,
  convertTool: false,
  // youtube_tool_status: yt-dlp + deno + ffmpeg downloaded (docs/youtube.md)
  youtubeTool: false,
  // open_youtube_window: what the main window handed over (the window itself only exists in the app)
  youtubeWindow: null as Args | null,
  // youtube_playlist: set to make every playlist read fail with this text (e.g. 'playlist:ERROR: …')
  playlistFail: null as string | null,
  // youtube_pick_done: the main window's answers to "youtube-pick" ({ id, ok })
  youtubePicksDone: [] as Args[],
  // list_gpus: the cards a Windows PC would report
  gpus: [] as { name: string; discrete: boolean }[],
  // device_info: set another id to act as a second computer (license seats)
  device: { id: 'browser-dev-device-0001', name: 'Browser (dev)' },
  clipFail: null as string | null, // set to make cut_clip fail with this message
  // keep_audio_* (dev/browserMock/keepAudio.ts): fail = next cut / verify / commit fails with this text; tracks / size / dur override the probe
  // damaged = kept-audio names whose bytes went bad (hash / decode fail: backup and restore checks)
  // trash = keep_audio_trash answer: null = moved (the path joins `gone`), 'fail' = the Trash refuses, 'replaced' = the file changed (keep:ident)
  // where = keep_audio_where overrides per path ({ inOwn, nlink, canon, ino }); free = bytes free (null = unknown)
  // grantTtlMs = how long a keep_audio_authorize grant lives (0 = already expired; dev/browserMock/keepRelease.ts); grants are used once
  // trashDelayMs = keep_audio_trash takes this long (to click 取消 while a batch is confirming)
  // presence = keep_audio_presence overrides per path ('present' | 'absent' | 'unknown'; default: `gone` → absent, else present)
  keepAudio: {
    fail: null as string | null, tracks: null as unknown[] | null, size: null as number | null, dur: null as number | null, damaged: null as string[] | null,
    trash: null as null | 'fail' | 'replaced', where: {} as Record<string, Record<string, unknown>>, free: 100e9 as number | null,
    grantTtlMs: 30 * 60_000, presence: {} as Record<string, 'present' | 'absent' | 'unknown'>, trashDelayMs: 0,
    video: null as boolean | null, // probe's picture track (null = has one); false = sound-only source, keep_visual_make refuses
  },
  // paths that act as moved away (an original file gone: docs/keep-audio.md §5); fs exists says false for them
  gone: [] as string[],
  probe: { duration: 19, video: 'h264', audio: 'ac3', subtitles: [] as unknown[] },
  update: null as null | 'fail' | { version: string; body: string },
  updateFail: null as null | 'download' | 'install',
  localDicts: [] as Args[],
  dictFail: null as string | null,
  dictFreq: {} as Record<string, Record<string, unknown[] | number>>,
  putBackup: (path: string, zip: Zip) => setZips({ ...zips(), [path]: zip }),
  failUnpack: (msg: string | null) => (msg ? sessionStorage.setItem('__mock_unpack_fail', msg) : sessionStorage.removeItem('__mock_unpack_fail')),
  // set to (args, send, signal) => Promise<void> | void to fake AI SSE streaming in browser tests
  aiStream: null as ((args: Args, send: (ev: unknown) => void, signal: AbortSignal) => Promise<void> | void) | null,
  // set to fake tts_article or fetch_article_html in browser dev/e2e tests
  ttsArticle: null as ((args: Args, send: (p: { done: number; total: number }) => void) => Promise<unknown> | unknown) | null,
  fetchArticleHtml: null as ((url: string) => Promise<{ finalUrl: string; html: string } | string> | { finalUrl: string; html: string } | string) | null,
  // set to (args, signal) => { text, words } to fake blind-ASR shadowing / speak-drill in browser dev
  shadowTranscribe: null as ((args: Args, signal?: AbortSignal) => unknown) | null,
  // speak_base_model_status: false = not installed, true = base installed, or 'turbo' | 'small' | 'base'
  speakBaseModel: false as boolean | 'turbo' | 'small' | 'base',
  speakBaseModelFail: null as string | null,
  // default fixed transcript returned by shadow_transcribe in browser mode
  speakAsrText: 'Could I have a cup of coffee, please?',
  // set to (args) => EpubBook to customize EPUB parsing in browser dev/e2e
  epubBook: null as ((args: Args) => unknown) | null,
  // picture_import_* / picture_file / picture_b64 mock state (sessionStorage-backed)
  pictureFiles: storeProxy<Record<string, string | null>>('__mock_pictures'),
  pictureImport: null as ((cmd: string, args: Args) => unknown) | null,
  // tts_cache_get / tts_cache_put in-memory store for browser dev/e2e
  ttsCache: new Map<string, { ext: string; b64: string }>(),
  sync: syncMock,
  emit,
};
