// A word's sound when Settings says "dictionary voice": the dictionary's recording, else routed TTS
// (Edge by default, or user's custom TTS on desktop), in its video's language (docs/word-audio.md, docs/tts-providers.md).
import { getVideoRecord } from './videoStorage';
import { videoLang } from './deckLang';
import { dictVoice, type Got } from './dictVoice';
import { barePictureWord } from './picture/article';
import { langFromPictureId } from './picture/ids';
import { bytesToBase64, isTextWithinLimit } from './tts/common';
import { onTtsSettingsChanged, ttsConfigSignature } from './tts/config';
import { isCustomTtsActive, synthesizeTts, wordVoiceWaitMs } from './tts/route';
import type { TtsAudio } from './tts/types';

type Fetch = (word: string, lang: string) => Promise<Got>;
export type AudioGot = TtsAudio | 'none' | 'error';
export type AudioFetch = (word: string, lang: string) => Promise<AudioGot>;

const OFFLINE_MS = 60_000;
const DICT_HEAD_START_MS = 1000;

// Standalone helper kept compatible with Android (mobile/platform/wordPlatform.android.ts) and legacy tests:
// dictionary first, then read aloud in parallel; 'none' remembered for the run, 'error' retried.
export const createVoices = (dict: Fetch, tts: Fetch, now = () => performance.now()) => {
  const caches = [new Map<string, Promise<Got>>(), new Map<string, Promise<Got>>()];
  let offlineAt: number | null = null;
  const ask = (i: number, f: Fetch, word: string, lang: string) => {
    const key = `${lang}|${word}`;
    let p = caches[i].get(key);
    if (!p) {
      p = f(word, lang).catch((): Got => 'error');
      caches[i].set(key, p);
      p.then(g => { if (g === 'error') caches[i].delete(key); });
    }
    return p;
  };
  return (word: string, lang: string, waitMs: number): Promise<ArrayBuffer | null> => {
    if (offlineAt !== null && now() - offlineAt < OFFLINE_MS) return Promise.resolve(null);
    const d = ask(0, dict, word, lang), t = ask(1, tts, word, lang);
    Promise.all([d, t]).then(([a, b]) => { if (a === 'error' && b === 'error') offlineAt = now(); });
    return new Promise(res => {
      let dv: Got | undefined, tv: Got | undefined;
      const bytes = (g?: Got) => (g instanceof ArrayBuffer ? g : null);
      const done = (v: ArrayBuffer | null) => { clearTimeout(timer); res(v); };
      const settle = () => {
        if (bytes(dv)) done(bytes(dv));
        else if (dv !== undefined && tv !== undefined) done(bytes(tv));
      };
      const timer = setTimeout(() => done(bytes(dv) ?? bytes(tv)), waitMs);
      d.then(v => { dv = v; settle(); });
      t.then(v => { tv = v; settle(); });
    });
  };
};

export interface RoutedVoicesOpts {
  now?: () => number;
  isPaid?: () => boolean;
  dictHeadStartMs?: number;
  configSig?: () => string;
  onConfigChange?: (cb: () => void) => () => void;
}

// Desktop routed word voice (docs/tts-providers.md §3):
// - Outer cache holds ONLY dictionary recordings (synthesis caching lives in utils/tts/route.ts).
// - Edge mode: dictionary + Edge in parallel.
// - Paid mode: dictionary first; paid TTS fires only if dictionary returns 'none'/'error' or after 1s.
// - Changing TTS settings immediately clears the 1-minute offline cooldown.
export const createRoutedVoices = (dict: Fetch, tts: AudioFetch, opts: RoutedVoicesOpts = {}) => {
  const now = opts.now ?? (() => performance.now());
  const isPaid = opts.isPaid ?? (() => isCustomTtsActive());
  const headStartMs = opts.dictHeadStartMs ?? DICT_HEAD_START_MS;
  const configSig = opts.configSig ?? (() => ttsConfigSignature());

  const dictCache = new Map<string, Promise<Got>>();
  let offlineAt: number | null = null;
  let lastSig = configSig();

  const clearCooldown = () => { offlineAt = null; };
  opts.onConfigChange?.(clearCooldown);

  const askDict = (word: string, lang: string) => {
    const key = `${lang}|${word}`;
    let p = dictCache.get(key);
    if (!p) {
      p = dict(word, lang).catch((): Got => 'error');
      dictCache.set(key, p);
      p.then(g => { if (g === 'error') dictCache.delete(key); });
    }
    return p;
  };

  const toDictAudio = (g?: Got): TtsAudio | null =>
    g instanceof ArrayBuffer ? { bytes: g, mime: 'audio/mpeg', ext: 'mp3' } : null;
  const toTtsAudio = (g?: AudioGot): TtsAudio | null =>
    g && typeof g === 'object' && 'bytes' in g ? g : null;

  const pick = (word: string, lang: string, waitMs: number): Promise<TtsAudio | null> => {
    const sig = configSig();
    if (sig !== lastSig) {
      lastSig = sig;
      offlineAt = null;
    }
    if (!isTextWithinLimit(word)) return Promise.resolve(null);
    if (offlineAt !== null && now() - offlineAt < OFFLINE_MS) return Promise.resolve(null);

    const paid = isPaid();
    const d = askDict(word, lang);

    return new Promise(res => {
      let finished = false;
      let dv: Got | undefined;
      let tv: AudioGot | undefined;
      let ttsStarted = false;
      let headTimer: ReturnType<typeof setTimeout> | null = null;
      const done = (v: TtsAudio | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (headTimer !== null) clearTimeout(headTimer);
        res(v);
      };

      const startTts = () => {
        if (ttsStarted) return;
        ttsStarted = true;
        if (headTimer !== null) { clearTimeout(headTimer); headTimer = null; }
        const t = tts(word, lang).catch((): AudioGot => 'error');
        Promise.all([d, t]).then(([a, b]) => {
          if (a === 'error' && b === 'error') offlineAt = now();
        });
        t.then(v => {
          tv = v;
          if (toDictAudio(dv)) done(toDictAudio(dv));
          else if (dv !== undefined) done(toTtsAudio(tv));
        });
      };

      const timer = setTimeout(() => {
        done(toDictAudio(dv) ?? toTtsAudio(tv));
      }, waitMs);

      if (!paid) {
        startTts();
      } else {
        headTimer = setTimeout(() => {
          headTimer = null;
          if (dv === undefined) startTts();
        }, headStartMs);
      }

      d.then(v => {
        dv = v;
        const da = toDictAudio(v);
        if (da) {
          done(da);
          return;
        }
        if (!ttsStarted) startTts();
        else if (tv !== undefined) done(toTtsAudio(tv));
      });
    });
  };

  // Background prewarm (docs/picture.md「找出物品后提前准备发音」): dictionary first, TTS only when it has
  // no recording — never pays for a word the dictionary covers. Resolves after the TTS request settles so the
  // caller's concurrency slot spans the whole request. Never touches the foreground cooldown (`offlineAt`).
  const prewarm = async (word: string, lang: string): Promise<boolean> => {
    if (!isTextWithinLimit(word)) return false;
    if (toDictAudio(await askDict(word, lang))) return true;
    return !!toTtsAudio(await tts(word, lang).catch((): AudioGot => 'error'));
  };

  return Object.assign(pick, { clearCooldown, prewarm });
};

const readRouted: AudioFetch = async (word, lang) => {
  const res = await synthesizeTts(word, lang);
  if (res.audio) return res.audio;
  if (res.reason === 'unsupported_lang' || res.reason === 'too_long') return 'none';
  return 'error';
};

const voiceFor = createRoutedVoices(dictVoice, readRouted, {
  onConfigChange: onTtsSettingsChanged,
});

const forVideo = async (word: string, videoId: string, waitMs: number) => {
  if (!isTextWithinLimit(word)) return null;
  const r = await getVideoRecord(videoId).catch(() => null);
  const lang = r ? videoLang(r) : langFromPictureId(videoId);
  if (!lang) return null;
  return { lang, data: await voiceFor(barePictureWord(word, videoId, lang), lang, waitMs) };
};

// Blob URLs are kept, never revoked — one small audio clip per recording played this session.
// Keyed by the bytes, not the word: a read-aloud used once is not kept over the recording that came later.
const urls = new WeakMap<ArrayBuffer, string>();

// null = no sound / failed / not back within waitMs (caller falls back to video clip or system speech).
export const wordVoiceUrl = async (word: string, videoId: string, waitMs?: number): Promise<string | null> => {
  const limit = waitMs ?? wordVoiceWaitMs();
  const v = await forVideo(word, videoId, limit).catch(() => null);
  if (!v?.data) return null;
  if (!urls.has(v.data.bytes)) {
    urls.set(v.data.bytes, URL.createObjectURL(new Blob([v.data.bytes], { type: v.data.mime })));
  }
  return urls.get(v.data.bytes)!;
};

// Direct language entry (e.g. picture words or callers that already know the language).
export const wordVoiceUrlForLang = async (word: string, lang: string, waitMs?: number): Promise<string | null> => {
  if (!isTextWithinLimit(word)) return null;
  const limit = waitMs ?? wordVoiceWaitMs();
  const data = await voiceFor(word, lang, limit).catch(() => null);
  if (!data) return null;
  if (!urls.has(data.bytes)) {
    urls.set(data.bytes, URL.createObjectURL(new Blob([data.bytes], { type: data.mime })));
  }
  return urls.get(data.bytes)!;
};

// Warm the same caches 「听这个词」 reads (same lang lookup as forVideo). No blob URL is made. docs/picture.md「找出物品后提前准备发音」.
export const prewarmWordVoice = async (word: string, videoId: string): Promise<boolean> => {
  const r = await getVideoRecord(videoId).catch(() => null);
  const lang = r ? videoLang(r) : langFromPictureId(videoId);
  if (!lang) return false;
  return voiceFor.prewarm(barePictureWord(word.trim(), videoId, lang), lang).catch(() => false);
};

// For Anki: base64 audio + file extension; undefined on failure, >300 chars, or after 5 s.
export const wordVoiceB64 = async (
  word: string,
  videoId: string,
  waitMs = 5000,
): Promise<{ b64: string; ext: string } | undefined> => {
  try {
    if (!isTextWithinLimit(word)) return undefined;
    const d = (await forVideo(word, videoId, waitMs))?.data;
    if (!d) return undefined;
    return { b64: bytesToBase64(d.bytes), ext: d.ext };
  } catch {
    return undefined;
  }
};
