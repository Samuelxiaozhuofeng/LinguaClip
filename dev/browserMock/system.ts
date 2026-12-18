// Browser dev mock for dialog, fs, path, opener, window, app, updater, tools, clips, Anki, and Android IPC commands.
import { emit } from '@tauri-apps/api/event';
import {
  Args,
  DEV_HOME,
  FIXTURE,
  MOCK_PIC_URL,
  OWN,
  SYNC_CLIPS_KEY,
  SYNC_MEDIA_KEY,
  SYNC_PACKS_KEY,
  SyncPack,
  UNHANDLED,
  cache,
  fsUrl,
  loadObj,
  proxyFetch as fetch,
  saveObj,
} from './helpers';
import { mock } from './state';
import { keptAudioMockExists } from './keepAudio';

export async function handleSystem(cmd: string, args: Args): Promise<unknown> {
  switch (cmd) {
    case 'plugin:dialog|save': {
      const pick = (Array.isArray(mock.pick) ? mock.pick[0] : mock.pick) ?? `${DEV_HOME}/Desktop/${args.options?.defaultPath}`;
      mock.pick = null;
      const key = args.options?.filters?.[0]?.name === 'LinguaClip Sync' ? '__mock_last_sync_pack' : '__mock_last_saved';
      sessionStorage.setItem(key, pick);
      return pick;
    }
    case 'plugin:dialog|open': {
      const filter = args.options?.filters?.[0];
      const exts: string[] = filter?.extensions ?? [];
      if (filter?.name === 'LinguaClip') { // a backup (utils/desktop.ts pickBackupFile)
        const pick = mock.pick ?? sessionStorage.getItem('__mock_last_saved');
        mock.pick = null;
        return pick;
      }
      if (filter?.name === 'LinguaClip Sync') { // a sync merge pack (utils/desktop.ts pickSyncPackFile)
        const pick = mock.pick ?? sessionStorage.getItem('__mock_last_sync_pack');
        mock.pick = null;
        return pick;
      }
      if (exts.includes('epub')) {
        const pick = mock.pick ?? `${OWN}/sample-book.epub`;
        mock.pick = null;
        return pick;
      }
      if (exts.includes('jpg') || exts.includes('png')) {
        const raw = mock.pick;
        mock.pick = null;
        if (args.options?.multiple) {
          if (Array.isArray(raw)) return raw;
          if (typeof raw === 'string') return [raw];
          return [MOCK_PIC_URL];
        }
        return Array.isArray(raw) ? (raw[0] ?? null) : (raw ?? MOCK_PIC_URL);
      }
      const pick = mock.pick ?? (exts.includes('srt') ? `${FIXTURE}.srt` : exts.includes('mp3') && !exts.includes('mp4') ? `${FIXTURE}.mp3` : `${FIXTURE}.mp4`);
      mock.pick = null;
      return pick;
    }
    case 'plugin:fs|exists': {
      if (mock.gone.includes(args.path)) return false;
      const kept = keptAudioMockExists(String(args.path));
      if (kept !== null) return kept;
      if (cache.has(args.path)) return true;
      const clipPrefix = `${OWN}/clips/`;
      if (typeof args.path === 'string' && args.path.startsWith(clipPrefix) && args.path.slice(clipPrefix.length) in loadObj(SYNC_CLIPS_KEY)) return true;
      if (typeof args.path === 'string' && args.path in loadObj(SYNC_MEDIA_KEY)) return true;
      return (await fetch(fsUrl(args.path), { method: 'HEAD' })).ok;
    }
    case 'plugin:fs|read_file': {
      // anki_* = a batch's cuts for Anki (utils/ankiExport.ts); cut_clip makes no file here, so hand back a few bytes.
      if (/\/clips\/anki_[^/]+$/.test(args.path)) return new Uint8Array([1, 2, 3, 4]).buffer;
      const clipPrefix = `${OWN}/clips/`;
      if (typeof args.path === 'string' && args.path.startsWith(clipPrefix)) {
        const clipBody = loadObj<Record<string, string>>(SYNC_CLIPS_KEY)[args.path.slice(clipPrefix.length)];
        if (clipBody != null) return new TextEncoder().encode(clipBody).buffer;
      }
      if (typeof args.path === 'string') {
        const jsonPack = loadObj<Record<string, string>>('__mock_sync_json_packs')[args.path];
        if (jsonPack != null) return new TextEncoder().encode(jsonPack).buffer;
      }
      const ja = /^\/__ja-dict\/([\w.]+)$/.exec(args.path);
      const res = await fetch(ja ? `/node_modules/kuromoji/dict/${ja[1]}` : fsUrl(args.path));
      if (!res.ok) throw new Error(`mock fs: ${res.status} ${args.path}`);
      const buf = await res.arrayBuffer();
      // vite sends .gz files with Content-Encoding: gzip, so the browser has
      // already unpacked them; pack again to hand over what is on disk.
      if (!ja || new Uint8Array(buf)[0] === 0x1f) return buf;
      return new Response(new Blob([buf]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    }
    case 'plugin:fs|read_text_file': {
      const hit = cache.get(args.path);
      if (hit != null) return new TextEncoder().encode(hit).buffer;
      const packHit = loadObj<Record<string, SyncPack>>(SYNC_PACKS_KEY)[args.path];
      if (packHit && typeof packHit.snapshotJson === 'string') return new TextEncoder().encode(packHit.snapshotJson).buffer;
      const res = await fetch(fsUrl(args.path));
      if (!res.ok) throw new Error(`mock fs: ${res.status} ${args.path}`);
      return res.arrayBuffer();
    }
    case 'plugin:path|resolve_directory':
      return DEV_HOME; // only homeDir() is used
    case 'plugin:path|join':
      return (args.paths as string[]).join('/').replace(/\/+/g, '/');
    case 'write_cache':
      cache.set(`${DEV_HOME}/Movies/LinguaClip/${args.id}.${args.kind}.json`, args.text);
      return null;
    case 'remove_cache':
      cache.delete(`${DEV_HOME}/Movies/LinguaClip/${args.id}.${args.kind}.json`);
      return null;
    case 'plugin:opener|open_url':
      window.open(args.url, '_blank');
      return null;
    case 'plugin:opener|reveal_item_in_dir':
      return null; // recorded in __MOCK__.calls
    case 'ja_dict_status':
      return { installed: mock.jaDict, dir: '/__ja-dict', bytes: 18_792_000 };
    case 'install_ja_dict':
      for (let pct = 0; pct < 100; pct += 20) {
        await emit('ja-dict-progress', pct);
        await new Promise(r => setTimeout(r, 300));
      }
      mock.jaDict = true;
      return null;
    case 'remove_ja_dict':
      mock.jaDict = false;
      return null;
    case 'convert_tool_status': {
      const dir = `${DEV_HOME}/Library/Application Support/com.linguaclip.app/convert`;
      return { path: mock.convertTool ? `${dir}/ffmpeg` : null, dir, bytes: 28_395_699 };
    }
    case 'install_convert_tool':
      for (let pct = 0; pct < 100; pct += 20) {
        await emit('convert-tool-progress', pct);
        await new Promise(r => setTimeout(r, 300));
      }
      mock.convertTool = true;
      return null;
    case 'youtube_tool_status': {
      const dir = `${DEV_HOME}/Library/Application Support/com.linguaclip.app/youtube`;
      return { ready: mock.youtubeTool, path: mock.youtubeTool ? `${dir}/yt-dlp` : null, dir, bytes: mock.youtubeTool ? 0 : 104_644_070 };
    }
    case 'install_youtube_tool':
      for (let pct = 0; pct < 100; pct += 20) {
        await emit('youtube-tool-progress', pct);
        await new Promise(r => setTimeout(r, 300));
      }
      mock.youtubeTool = true;
      return null;
    case 'open_youtube_window':
      mock.youtubeWindow = args;
      return null;
    // A playlist's videos (docs/youtube.md「播放清单」): the parts must be "downloaded"; `playlistFail`
    // makes every read fail with that text; the videos come from a real list, renamed to the asked id.
    case 'youtube_playlist': {
      if (!mock.youtubeTool) throw 'missing:yt-dlp';
      if (mock.playlistFail) throw mock.playlistFail;
      const list = new URL(String(args.url)).searchParams.get('list') ?? '';
      const info = await (await fetch('/dev/fixtures/youtube-playlist.json')).json();
      return { ...info, id: list, title: list === info.id ? info.title : `${info.title} (${list})` };
    }
    case 'youtube_pick_done':
      mock.youtubePicksDone.push(args);
      return null;
    case 'youtube_pick_error':
      return null; // recorded in __MOCK__.calls
    case 'probe_video':
      if (!mock.convertTool) throw 'missing:ffmpeg';
      return mock.probe;
    // Nothing is cut here: files named like the real ones can be made by hand in ~/Movies/LinguaClip/clips.
    case 'cut_clip': {
      if (mock.clipFail) throw mock.clipFail;
      const res = args.kind === 'video' ? { file: `${args.name}.mp4`, image: null } : { file: `${args.name}.m4a`, image: `${args.name}.jpg` };
      const clips = loadObj<Record<string, string>>(SYNC_CLIPS_KEY);
      clips[res.file] = `mock-clip:${res.file}`;
      if (res.image) clips[res.image] = `mock-clip:${res.image}`;
      saveObj(SYNC_CLIPS_KEY, clips);
      return res;
    }
    case 'sweep_clips':
      return 0;
    case 'clips_info':
      return { dir: `${DEV_HOME}/Movies/LinguaClip/clips`, bytes: 1_234_567 };
    case 'transcribe_location': {
      const dir = `${DEV_HOME}/Library/Application Support/com.linguaclip.app/whisper`;
      const file = args.model === 'light' ? 'ggml-small-q5_1.bin' : 'ggml-large-v3-turbo-q5_0.bin';
      return { dir, model: mock.tools.whisper ? `${dir}/${file}` : null };
    }
    case 'list_gpus':
      return mock.gpus;
    case 'device_info':
      return mock.device;
    case 'trash_file':
      return null; // recorded in __MOCK__.calls; real files untouched
    case 'anki_request': {
      const res = await fetch(args.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: args.body });
      const text = await res.text();
      if (!res.ok) throw `HTTP ${res.status}: ${text.slice(0, 120) || '(empty body)'}`;
      return text;
    }
    case 'import_tools':
      return mock.tools;
    case 'plugin:window|is_fullscreen':
      return !!document.fullscreenElement;
    case 'plugin:window|set_fullscreen':
      // Headless browsers refuse page fullscreen; the call is still in __MOCK__.calls.
      await (args.value ? document.documentElement.requestFullscreen() : document.exitFullscreen()).catch(() => {});
      return null;
    case 'probe_import_sizes':
      return { '1080': null, '720': null, '480': null };
    case 'plugin:app|version':
      return '0.2.1';
    case 'plugin:updater|check': {
      await new Promise(r => setTimeout(r, 600));
      if (mock.update === 'fail') throw new Error('network');
      return mock.update && { rid: 1, currentVersion: '0.2.1', version: mock.update.version, body: mock.update.body, rawJson: {} };
    }
    case 'plugin:updater|download': {
      const send = (m: unknown) => args.onEvent?.onmessage?.(m);
      const total = 7_000_000;
      send({ event: 'Started', data: { contentLength: total } });
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 150));
        if (mock.updateFail === 'download' && i === 8) throw new Error('connection reset');
        send({ event: 'Progress', data: { chunkLength: total / 20 } });
      }
      send({ event: 'Finished' });
      return 2;
    }
    case 'plugin:updater|install':
      if (mock.updateFail === 'install') throw new Error('install failed');
      return null;
    case 'plugin:process|restart':
      location.reload();
      return null;
    case 'android_paths':
      return { ownDir: OWN, mediaDir: `${OWN}/media`, clipsDir: `${OWN}/clips`, tmpDir: `${OWN}/tmp` };
    case 'plan_wav_cuts':
      return [{ index: 0, fromSample: 0, toSample: 16000, offsetMs: 0 }];
    case 'transcribe_prepared_pieces':
    case 'transcribe_finalize':
      return { subtitleText: '1\n00:00:00,000 --> 00:00:01,000\nMock line\n', words: [] };
    case 'transcribe_plan':
      return { planId: 'mock-plan', lang: args.lang ?? 'en', pieceSecs: 3600, wavSamples: 16000, pieces: [{ index: 0, fromSample: 0, toSample: 16000, offsetMs: 0 }], doneIndices: [] };
    case 'transcribe_piece':
      return true;
    case 'download_podcast_audio':
    case 'download_podcast_audio_stream':
      return `${OWN}/media/${args.id ?? 'mock'}.mp3`;
    case 'android_cancel_job':
      return null;
    case 'android_purge_files':
    case 'android_sweep_orphans':
      return 0;
    default:
      return UNHANDLED;
  }
}
