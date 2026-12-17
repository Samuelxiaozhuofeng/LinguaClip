// 发音路由核心（docs/tts-providers.md）：按设置与平台选适配器、300 字上限、在途去重、内存与磁盘缓存；付费模式只用所选服务（网络类错误重试，失败不退 Edge），记录最近错误。
import * as Desktop from '../desktop';
import {
  base64ToBytes, bytesToBase64, EDGE_VOICES, isTextWithinLimit, mimeForExt,
  normalizeTtsText, normLang, redactSecret,
} from './common';
import {
  clearTtsError, getTtsConfig, recordTtsError, toProviderConfig,
  type TtsConfig,
} from './config';
import { getTtsAdapter } from './registry';
import { PAID_ATTEMPT_TIMEOUT_MS, PAID_TTS_BUDGET_MS, withAttemptTimeout, withTtsRetry } from './retry';
import {
  TtsError,
  type CustomTtsProvider,
  type TtsAudio,
  type TtsFetcher,
  type TtsProviderConfig,
  type TtsProviderId,
  type TtsVoiceOption,
} from './types';

export const WAIT_MS_EDGE = 2000;
// Paid mode waits through every retry (docs/tts-providers.md §3): never shorter than the attempts' own deadlines.
export const WAIT_MS_PAID = PAID_TTS_BUDGET_MS;
const MEM_CACHE_MAX = 120;

export interface TtsRouteDeps {
  supported?: () => boolean;
  getConfig?: () => TtsConfig;
  fetcher?: TtsFetcher;
  edgeSynthesize?: (text: string, voice: string) => Promise<ArrayBuffer | null>;
  diskGet?: (key: string, ext?: string) => Promise<{ ext: string; b64: string } | null>;
  diskPut?: (key: string, ext: string, b64: string) => Promise<void>;
  recordError?: (code: TtsError['code'], msg: string) => void;
  clearError?: () => void;
  sleep?: (ms: number) => Promise<void>;
  attemptTimeoutMs?: number;
}

export interface TtsRouteResult {
  audio: TtsAudio | null;
  source: 'custom' | 'edge' | 'none';
  reason?: 'too_long' | 'unsupported_lang' | 'error';
  error?: TtsError;
  /** Paid mode failed: callers stay silent — no Edge, no system speech (docs/tts-providers.md §3). */
  strict?: boolean;
}

export interface CacheKeyParts {
  provider: TtsProviderId;
  endpoint: string;
  model: string;
  voice: string;
  lang: string;
  speed: number;
  text: string;
}

export function buildCacheKeyString(parts: CacheKeyParts): string {
  return JSON.stringify([
    parts.provider,
    parts.endpoint,
    parts.model,
    parts.voice,
    normLang(parts.lang),
    Number(parts.speed.toFixed(2)),
    normalizeTtsText(parts.text),
  ]);
}

export async function ttsCacheHash(keyString: string): Promise<string> {
  const bytes = new TextEncoder().encode(keyString);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export function isDesktopTtsSupported(): boolean {
  return typeof Desktop.ttsCustomSupported === 'function' ? Desktop.ttsCustomSupported() : false;
}

export function isCustomTtsActive(cfg = getTtsConfig(), supported = isDesktopTtsSupported()): boolean {
  return supported && cfg.mode === 'custom';
}

export function wordVoiceWaitMs(cfg = getTtsConfig(), supported = isDesktopTtsSupported()): number {
  return isCustomTtsActive(cfg, supported) ? WAIT_MS_PAID : WAIT_MS_EDGE;
}

export function resolveCustomVoice(cfg: TtsConfig, lang: string): string | null {
  const code = normLang(lang);
  const explicit = cfg.voices[code]?.trim();
  if (explicit) return explicit;
  const adapter = getTtsAdapter(cfg.provider);
  return adapter.defaultVoice(code);
}

export function isLangSupportedByProvider(provider: CustomTtsProvider, voices: Record<string, string>, lang: string): boolean {
  const code = normLang(lang);
  if (voices[code]?.trim()) return true;
  return getTtsAdapter(provider).defaultVoice(code) !== null;
}

const defaultDiskGet = (key: string, ext?: string) =>
  typeof Desktop.ttsCacheGet === 'function' ? Desktop.ttsCacheGet(key, ext) : Promise.resolve(null);

const defaultDiskPut = (key: string, ext: string, b64: string) =>
  typeof Desktop.ttsCachePut === 'function' ? Desktop.ttsCachePut(key, ext, b64) : Promise.resolve();

export function createTtsRouter(deps: TtsRouteDeps = {}) {
  const memCache = new Map<string, TtsAudio>();
  const inFlight = new Map<string, Promise<TtsAudio>>();

  const supported = deps.supported ?? isDesktopTtsSupported;
  const readCfg = deps.getConfig ?? getTtsConfig;
  const diskGet = deps.diskGet ?? defaultDiskGet;
  const diskPut = deps.diskPut ?? defaultDiskPut;
  const onErr = deps.recordError ?? ((code, msg) => recordTtsError(code, msg));
  const onClearErr = deps.clearError ?? clearTtsError;

  const setMem = (hash: string, audio: TtsAudio) => {
    if (memCache.has(hash)) memCache.delete(hash);
    memCache.set(hash, audio);
    if (memCache.size > MEM_CACHE_MAX) {
      const oldest = memCache.keys().next().value;
      if (oldest !== undefined) memCache.delete(oldest);
    }
  };

  async function runCached(
    provider: TtsProviderId,
    providerCfg: TtsProviderConfig,
    text: string,
    lang: string,
    voice: string,
    speed: number,
    useDisk: boolean,
  ): Promise<TtsAudio> {
    const adapter = getTtsAdapter(provider);
    const effectiveSpeed = adapter.supportsSpeed === false ? 1 : speed;
    const keyStr = buildCacheKeyString({
      provider,
      endpoint: adapter.endpointKey(providerCfg),
      model: providerCfg.model || adapter.defaultModel || '',
      voice,
      lang,
      speed: effectiveSpeed,
      text,
    });
    const hash = await ttsCacheHash(keyStr);

    const memHit = memCache.get(hash);
    if (memHit) return memHit;

    const pending = inFlight.get(hash);
    if (pending) return pending;

    const work = (async (): Promise<TtsAudio> => {
      if (useDisk) {
        const hit = await diskGet(hash).catch(() => null);
        if (hit && hit.b64) {
          try {
            const audio: TtsAudio = {
              bytes: base64ToBytes(hit.b64),
              mime: mimeForExt(hit.ext),
              ext: hit.ext,
            };
            if (audio.bytes.byteLength > 0) {
              setMem(hash, audio);
              return audio;
            }
          } catch { /* corrupt disk entry; re-fetch */ }
        }
      }
      // Retries live inside the shared in-flight work, so a click that joins a background prewarm gets the retried result.
      const once = (signal?: AbortSignal, timeoutMs?: number) => adapter.synthesize(text, lang, voice, effectiveSpeed, {
        config: providerCfg,
        fetcher: deps.fetcher,
        edgeSynthesize: deps.edgeSynthesize,
        signal,
        timeoutMs,
      });
      // Paid: each attempt's deadline covers reading the audio body too, so a stalled proxy is cut off and retried.
      const limit = deps.attemptTimeoutMs ?? adapter.attemptTimeoutMs ?? PAID_ATTEMPT_TIMEOUT_MS;
      const audio = provider === 'edge'
        ? await once()
        : await withTtsRetry(() => withAttemptTimeout(signal => once(signal, limit), limit), deps.sleep, adapter.retryOnTimeout !== false);
      setMem(hash, audio);
      if (useDisk) {
        void diskPut(hash, audio.ext, bytesToBase64(audio.bytes)).catch(() => {});
      }
      return audio;
    })();

    inFlight.set(hash, work);
    try {
      return await work;
    } finally {
      if (inFlight.get(hash) === work) inFlight.delete(hash);
    }
  }

  async function runEdge(text: string, lang: string): Promise<TtsRouteResult> {
    const code = normLang(lang);
    const voice = EDGE_VOICES[code];
    if (!voice) return { audio: null, source: 'none', reason: 'unsupported_lang' };
    try {
      const audio = await runCached(
        'edge',
        { apiKey: '', baseUrl: '', region: '', appId: '', cluster: '', model: '' },
        text,
        code,
        voice,
        1,
        true, // Edge too: mark prep (utils/markPrepVoice.ts) readies block sounds that must survive a restart / go offline
      );
      return { audio, source: 'edge' };
    } catch (e) {
      const err = e instanceof TtsError ? e : new TtsError('network', String(e));
      return { audio: null, source: 'none', reason: 'error', error: err };
    }
  }

  async function synthesize(rawText: string, rawLang: string): Promise<TtsRouteResult> {
    const text = normalizeTtsText(rawText);
    if (!isTextWithinLimit(text)) {
      return { audio: null, source: 'none', reason: 'too_long' };
    }
    const lang = normLang(rawLang);
    const cfg = readCfg();
    if (!isCustomTtsActive(cfg, supported())) {
      return runEdge(text, lang);
    }

    const voice = resolveCustomVoice(cfg, lang);
    if (voice === null) {
      // Language unsupported by this provider → silently fall back to Edge.
      return runEdge(text, lang);
    }

    const providerCfg = toProviderConfig(cfg);
    try {
      const audio = await runCached(cfg.provider, providerCfg, text, lang, voice, cfg.speed, true);
      onClearErr();
      return { audio, source: 'custom' };
    } catch (e) {
      const err = e instanceof TtsError
        ? e
        : new TtsError('network', redactSecret(e instanceof Error ? e.message : String(e), providerCfg.apiKey));
      if (err.code !== 'unsupported_lang') {
        onErr(err.code, redactSecret(err.message, providerCfg.apiKey));
      }
      // Paid mode never falls back to another voice: the user picked this one (docs/tts-providers.md §3).
      return { audio: null, source: 'none', reason: 'error', error: err, strict: true };
    }
  }

  // Direct preview for Settings "试听": no silent fallback to Edge so config errors surface immediately.
  async function testCustom(rawText: string, rawLang: string, cfg = readCfg()): Promise<TtsAudio> {
    const text = normalizeTtsText(rawText);
    if (!isTextWithinLimit(text)) throw new TtsError('too_long', '试听文本过长');
    const lang = normLang(rawLang);
    const voice = resolveCustomVoice(cfg, lang);
    if (voice === null) throw new TtsError('unsupported_lang', '当前语言没有可用声音，将自动使用 Edge');
    const providerCfg = toProviderConfig(cfg);
    const adapter = getTtsAdapter(cfg.provider);
    try {
      const effectiveSpeed = adapter.supportsSpeed === false ? 1 : cfg.speed;
      const audio = await adapter.synthesize(text, lang, voice, effectiveSpeed, {
        config: providerCfg,
        fetcher: deps.fetcher,
      });
      onClearErr();
      return audio;
    } catch (e) {
      const err = e instanceof TtsError
        ? e
        : new TtsError('network', redactSecret(e instanceof Error ? e.message : String(e), providerCfg.apiKey));
      onErr(err.code, redactSecret(err.message, providerCfg.apiKey));
      throw err;
    }
  }

  async function listModels(cfg = readCfg()): Promise<string[]> {
    const adapter = getTtsAdapter(cfg.provider);
    if (!adapter.listModels) return [];
    return adapter.listModels({ config: toProviderConfig(cfg), fetcher: deps.fetcher });
  }

  async function listVoices(lang: string, cfg = readCfg()): Promise<TtsVoiceOption[]> {
    const adapter = getTtsAdapter(cfg.provider);
    if (!adapter.supportsVoiceList || !adapter.listVoices) return [];
    const providerCfg = toProviderConfig(cfg);
    return adapter.listVoices(normLang(lang), { config: providerCfg, fetcher: deps.fetcher });
  }

  function clearMemoryCache(): void {
    memCache.clear();
  }

  return { synthesize, testCustom, listVoices, listModels, clearMemoryCache };
}

const defaultRouter = createTtsRouter();

export const synthesizeTts = (text: string, lang: string): Promise<TtsRouteResult> =>
  defaultRouter.synthesize(text, lang);

export const testCustomTts = (text: string, lang: string, cfg?: TtsConfig): Promise<TtsAudio> =>
  defaultRouter.testCustom(text, lang, cfg);

export const listCustomVoices = (lang: string, cfg?: TtsConfig): Promise<TtsVoiceOption[]> =>
  defaultRouter.listVoices(lang, cfg);

export const listCustomModels = (cfg?: TtsConfig): Promise<string[]> =>
  defaultRouter.listModels(cfg);

/** Provider whose Settings button also lists models (and checks the key that way). */
export const providerListsModels = (provider: CustomTtsProvider): boolean =>
  !!getTtsAdapter(provider).listModels;
