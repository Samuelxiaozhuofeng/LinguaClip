// Browser dev mock for AI SSE streaming, speak/shadow ASR, TTS, article/EPUB, and picture IPC commands.
import { emit } from '@tauri-apps/api/event';
import {
  Args,
  DEV_HOME,
  MOCK_PIC_NAME,
  OWN,
  SYNC_MEDIA_KEY,
  UNHANDLED,
  VALID_PACK_ID,
  loadObj,
  mockPicUrlOf,
  mockSha256Hex,
  proxyFetch as fetch,
  saveMockPic,
  saveObj,
} from './helpers';
import { mock } from './state';

const activeAiStreams = new Map<string, AbortController>();
const activeShadowJobs = new Map<string, AbortController>();
const activeBaseInstalls = new Map<string, AbortController>();

export async function handleAiAndMedia(cmd: string, args: Args): Promise<unknown> {
  switch (cmd) {
    case 'tts':
      return mock.tts ? mock.tts(args) : null;
    case 'tts_article': {
      const send = (p: { done: number; total: number }) => args.onProgress?.onmessage?.(p);
      const validVoice = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v);
      if (!validVoice(args.voice)) throw 'invalid voice';
      if (args.voices != null) {
        if (!Array.isArray(args.voices) || !args.voices.every(validVoice)) throw 'invalid voice';
      }
      if (mock.ttsArticle) return await mock.ttsArticle(args, send);
      const id = String(args.id ?? 'article');
      const lines = Array.isArray(args.lines) ? (args.lines as string[]) : [];
      const pad2 = (n: number) => String(n).padStart(2, '0');
      const fmt = (sec: number) => {
        const ms = Math.round(sec * 1000);
        const h = Math.floor(ms / 3600000);
        const m = Math.floor((ms % 3600000) / 60000);
        const s = Math.floor((ms % 60000) / 1000);
        return `${pad2(h)}:${pad2(m)}:${pad2(s)},${String(ms % 1000).padStart(3, '0')}`;
      };
      let cursor = 0;
      const blocks: string[] = [];
      const words: { word: string; start: number; end: number; line: number }[] = [];
      for (let i = 0; i < lines.length; i++) {
        const text = String(lines[i] ?? '').trim();
        const dur = 2.5;
        blocks.push(`${i + 1}\n${fmt(cursor)} --> ${fmt(cursor + dur)}\n${text}`);
        const toks = text.split(/\s+/).filter(Boolean);
        const step = toks.length ? dur / toks.length : 0;
        toks.forEach((word, k) => {
          words.push({ word, start: cursor + k * step, end: cursor + (k + 1) * step, line: i });
        });
        cursor += dur;
        send({ done: i + 1, total: lines.length });
      }
      const audioPath = `${OWN}/${id}.mp3`;
      const media = loadObj<Record<string, { sha256: string; bytes: number }>>(SYNC_MEDIA_KEY);
      media[audioPath] = { sha256: mockSha256Hex(audioPath), bytes: 1024 };
      saveObj(SYNC_MEDIA_KEY, media);
      return { audioPath, srt: blocks.join('\n\n') + (blocks.length ? '\n' : ''), words };
    }
    case 'fetch_article_html': {
      const url = String(args.url ?? '');
      if (mock.fetchArticleHtml) {
        const out = await mock.fetchArticleHtml(url);
        return typeof out === 'string' ? { finalUrl: url, html: out } : { finalUrl: out?.finalUrl || url, html: out?.html ?? '' };
      }
      const res = await fetch(url);
      if (!res.ok) throw `HTTP ${res.status}`;
      return { finalUrl: res.url || url, html: await res.text() };
    }
    case 'ai_chat_abort': {
      const id = String(args.requestId ?? '');
      const ac = activeAiStreams.get(id);
      if (ac) {
        activeAiStreams.delete(id);
        ac.abort();
      }
      return null;
    }
    case 'ai_chat_stream': {
      const id = String(args.requestId ?? '');
      const prev = activeAiStreams.get(id);
      if (prev) prev.abort();
      const ac = new AbortController();
      activeAiStreams.set(id, ac);
      const send = (ev: unknown) => args.onEvent?.onmessage?.(ev);
      try {
        if (mock.aiStream) {
          await mock.aiStream(args, send, ac.signal);
          return null;
        }
        const url = String(args.url ?? '');
        const rawHeaders = (args.headers && typeof args.headers === 'object' ? args.headers : {}) as Record<string, string>;
        const headers: Record<string, string> = Object.keys(rawHeaders).some(k => k.toLowerCase() === 'accept')
          ? { ...rawHeaders }
          : { Accept: 'text/event-stream, application/json', ...rawHeaders };
        const res = await fetch(url, { method: 'POST', headers, body: String(args.body ?? ''), signal: ac.signal });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const code = res.status === 400 || res.status === 405 || res.status === 501 ? 'http_fallback' : 'http';
          send({ type: 'error', code, status: res.status, message: text.trim().slice(0, 200) || `HTTP ${res.status}` });
          return null;
        }
        const { createSseParser } = await import('../../utils/aiStream');
        const parser = createSseParser(send);
        if (!res.body) {
          parser.feed(await res.text());
          parser.finish();
          return null;
        }
        const reader = res.body.getReader();
        const cancelReader = () => { void reader.cancel().catch(() => {}); };
        ac.signal.addEventListener('abort', cancelReader, { once: true });
        const decoder = new TextDecoder('utf-8');
        try {
          if (ac.signal.aborted) {
            cancelReader();
            send({ type: 'error', code: 'aborted', message: 'aborted' });
            return null;
          }
          while (true) {
            const { done, value } = await reader.read();
            if (ac.signal.aborted) {
              send({ type: 'error', code: 'aborted', message: 'aborted' });
              return null;
            }
            if (done) break;
            if (value && value.byteLength > 0) {
              const chunk = decoder.decode(value, { stream: true });
              if (chunk) parser.feed(chunk);
              if (parser.isDone()) {
                await reader.cancel().catch(() => {});
                break;
              }
            }
          }
          const tail = decoder.decode();
          if (tail) parser.feed(tail);
          parser.finish();
        } finally {
          ac.signal.removeEventListener('abort', cancelReader);
          reader.releaseLock();
        }
      } catch (err) {
        if (ac.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          send({ type: 'error', code: 'aborted', message: 'aborted' });
        } else {
          send({ type: 'error', code: 'network', message: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        if (activeAiStreams.get(id) === ac) activeAiStreams.delete(id);
        args.onEvent?.cleanupCallback?.();
      }
      return null;
    }
    case 'shadow_cancel': {
      const id = String(args.jobId ?? '');
      const ac = activeShadowJobs.get(id);
      if (ac) {
        activeShadowJobs.delete(id);
        ac.abort();
      }
      return null;
    }
    case 'shadow_transcribe': {
      const id = String(args.jobId ?? `mock-shadow-${Date.now()}`);
      const prev = activeShadowJobs.get(id);
      if (prev) prev.abort();
      const ac = new AbortController();
      activeShadowJobs.set(id, ac);
      try {
        if (mock.shadowTranscribe) return await mock.shadowTranscribe(args, ac.signal);
        const bytes = Array.isArray(args.wavBytes) ? args.wavBytes : [];
        if (bytes.length < 44 || bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) {
          throw 'shadow:bad_wav';
        }
        if (ac.signal.aborted) throw 'cancelled';
        const text = String(mock.speakAsrText ?? '').trim();
        const words = text
          ? text.split(/\s+/).map((word, idx) => ({ word, start: idx * 0.25, end: (idx + 1) * 0.25 }))
          : [];
        return { text, words };
      } finally {
        if (activeShadowJobs.get(id) === ac) activeShadowJobs.delete(id);
      }
    }
    case 'speak_base_model_status': {
      const dir = `${DEV_HOME}/Library/Application Support/com.linguaclip.app/whisper`;
      const sw = mock.speakBaseModel;
      if (typeof sw === 'string') {
        return { ready: true, activeModel: sw, baseInstalled: sw === 'base', binaryInstalled: true, dir, bytes: 0 };
      }
      if (mock.tools.whisper) {
        const activeModel = args.preferred === 'light' ? 'small' : 'turbo';
        return { ready: true, activeModel, baseInstalled: !!sw, binaryInstalled: true, dir, bytes: sw ? 0 : 59_707_625 };
      }
      if (sw) {
        return { ready: true, activeModel: 'base', baseInstalled: true, binaryInstalled: true, dir, bytes: 0 };
      }
      return { ready: false, activeModel: null, baseInstalled: false, binaryInstalled: false, dir, bytes: 59_707_625 };
    }
    case 'cancel_speak_base_model_install': {
      const id = typeof args.jobId === 'string' && args.jobId ? args.jobId : null;
      if (id) {
        const ac = activeBaseInstalls.get(id);
        if (ac) {
          activeBaseInstalls.delete(id);
          ac.abort();
        }
      } else {
        for (const ac of activeBaseInstalls.values()) ac.abort();
        activeBaseInstalls.clear();
      }
      return null;
    }
    case 'install_speak_base_model': {
      const id = String(args.jobId ?? `mock-base-${Date.now()}`);
      const ac = new AbortController();
      activeBaseInstalls.set(id, ac);
      try {
        for (let pct = 0; pct < 100; pct += 20) {
          if (ac.signal.aborted) throw 'cancelled';
          await emit('speak-base-model-progress', pct);
          await new Promise(r => setTimeout(r, 150));
        }
        if (ac.signal.aborted) throw 'cancelled';
        const fail = mock.speakBaseModelFail;
        mock.speakBaseModelFail = null;
        if (fail) throw fail;
        mock.speakBaseModel = true;
        await emit('speak-base-model-progress', 100);
        return null;
      } finally {
        if (activeBaseInstalls.get(id) === ac) activeBaseInstalls.delete(id);
      }
    }
    case 'parse_epub': {
      if (mock.epubBook) return await mock.epubBook(args);
      return {
        title: 'The Little Journey',
        author: 'Sample Author',
        lang: 'en',
        coverPath: null,
        chapters: [
          {
            title: 'Chapter 1: Morning Light',
            paragraphs: [
              'The morning train arrived quietly at the small coastal station.',
              'Elena adjusted her scarf and stepped onto the wooden platform, breathing in the crisp ocean air.',
              'Everything felt unfamiliar yet strangely welcoming.',
            ],
          },
          {
            title: 'Chapter 2: The Old Bookshop',
            paragraphs: [
              'Down a narrow lane lined with cedar trees stood a bookshop with brass bells above the door.',
              'Inside, shelves reached the ceiling and smelled faintly of paper and roasted coffee.',
              'The shopkeeper looked up over his glasses and offered a warm greeting.',
            ],
          },
          {
            title: 'Chapter 3: Evening Harbor',
            paragraphs: [
              'By dusk the fishing boats had returned and amber lanterns shimmered across the dark water.',
              'She opened her notebook on the pier and wrote down the three new expressions she had heard that afternoon.',
            ],
          },
        ],
      };
    }
    case 'whisper_daemon_status':
    case 'whisper_daemon_stop':
      return { available: false, running: false, endpoint: null, model: null, serverPath: null, idleTimeoutSecs: 300 };
    case 'whisper_daemon_start':
      throw 'missing:whisper-server';
    case 'picture_import_path':
    case 'picture_import_bytes': {
      if (mock.pictureImport) return await mock.pictureImport(cmd, args);
      saveMockPic(MOCK_PIC_NAME);
      return { name: MOCK_PIC_NAME, w: 64, h: 48 };
    }
    case 'picture_pack_import': {
      const packId = String(args.packId ?? '');
      if (!VALID_PACK_ID.test(packId)) throw 'picture:invalid_pack_id';
      if (mock.pictureImport) return await mock.pictureImport(cmd, args);
      const url = `/picture-packs/${packId}.jpg`;
      let hex = mockSha256Hex(`pack:${packId}`).slice(0, 32);
      try {
        const res = await fetch(url);
        if (res.ok && crypto?.subtle) {
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await res.arrayBuffer()));
          hex = Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
        }
      } catch { /* fallback to deterministic mock hex */ }
      const name = `${hex}.jpg`;
      saveMockPic(name, url);
      return { name, w: 1024, h: 682 };
    }
    case 'picture_file':
      return mockPicUrlOf(String(args.name ?? ''));
    case 'picture_b64': {
      const url = mockPicUrlOf(String(args.name ?? ''));
      if (!url) throw 'picture:missing';
      const res = await fetch(url);
      if (!res.ok) throw `picture:io:${res.status}`;
      const bytes = new Uint8Array(await res.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    }
    case 'tts_cache_get': {
      const key = String(args.key ?? '');
      if (!/^[0-9a-f]{64}$/.test(key)) throw 'tts_cache:invalid_key';
      const hit = mock.ttsCache.get(key);
      if (!hit) return null;
      if (args.ext && hit.ext !== args.ext) return null;
      return hit;
    }
    case 'tts_cache_put': {
      const key = String(args.key ?? '');
      const ext = String(args.ext ?? '');
      const b64 = String(args.b64 ?? '');
      if (!/^[0-9a-f]{64}$/.test(key)) throw 'tts_cache:invalid_key';
      if (!/^(mp3|wav|ogg|m4a|aac|flac|opus|webm)$/.test(ext)) throw 'tts_cache:invalid_ext';
      mock.ttsCache.set(key, { ext, b64 });
      return null;
    }
    default:
      return UNHANDLED;
  }
}
