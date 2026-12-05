// Cartesia 适配器：POST /tts/bytes（X-API-Key + Cartesia-Version）与 GET /voices。
import { clampSpeed, normLang, normalizeBaseUrl, readAudioResponse, ttsFetch } from './common';
import { TtsError, type TtsAdapter, type TtsVoiceOption } from './types';

const DEFAULT_BASE = 'https://api.cartesia.ai';
const DEFAULT_MODEL = 'sonic-2';
const DEFAULT_VOICE = 'a0e99841-438c-4a64-b679-ae501e7d6091';
export const CARTESIA_VERSION = '2025-04-16';

const CARTESIA_LANGS = new Set(['en', 'es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'zh', 'nl', 'pl', 'ru', 'sv', 'tr', 'hi']);

function rootOf(rawBase: string): string {
  return normalizeBaseUrl(rawBase || DEFAULT_BASE);
}

export const cartesiaAdapter: TtsAdapter = {
  id: 'cartesia',
  supportsVoiceList: true,
  defaultModel: DEFAULT_MODEL,
  defaultBaseUrl: DEFAULT_BASE,
  defaultVoice: (lang) => (CARTESIA_LANGS.has(normLang(lang)) ? DEFAULT_VOICE : null),
  endpointKey: (cfg) => rootOf(cfg.baseUrl),
  async synthesize(text, lang, voice, speed, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请填写 Cartesia API Key');
    const code = normLang(lang);
    if (code && !CARTESIA_LANGS.has(code) && !voice.trim()) {
      throw new TtsError('unsupported_lang', 'Cartesia 暂不支持当前语言');
    }
    const voiceId = voice.trim() || DEFAULT_VOICE;
    const url = `${rootOf(ctx.config.baseUrl)}/tts/bytes`;
    const clamped = clampSpeed(speed, 0.6, 1.5);
    const payload: Record<string, unknown> = {
      model_id: ctx.config.model.trim() || DEFAULT_MODEL,
      transcript: text,
      voice: { mode: 'id', id: voiceId },
      ...(CARTESIA_LANGS.has(code) ? { language: code } : {}),
      output_format: {
        container: 'mp3',
        bit_rate: 128000,
        sample_rate: 44100,
      },
    };
    if (clamped !== 1) payload.generation_config = { speed: clamped };
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: {
        'X-API-Key': key,
        'Cartesia-Version': CARTESIA_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }, ctx);
    return readAudioResponse(res, 'audio/mpeg', 'mp3');
  },
  async listVoices(lang, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请先填写 Cartesia API Key');
    const url = `${rootOf(ctx.config.baseUrl)}/voices`;
    const res = await ttsFetch(url, {
      method: 'GET',
      headers: {
        'X-API-Key': key,
        'Cartesia-Version': CARTESIA_VERSION,
      },
    }, ctx);
    const json = await res.json().catch(() => null) as
      | { id?: string; name?: string; language?: string }[]
      | { data?: { id?: string; name?: string; language?: string }[] }
      | null;
    const list = Array.isArray(json) ? json : (json?.data ?? []);
    const code = normLang(lang);
    const out: TtsVoiceOption[] = [];
    for (const v of list) {
      if (!v?.id) continue;
      if (code && v.language && normLang(v.language) !== code) continue;
      out.push({ id: v.id, label: v.name || v.id, lang: v.language ? normLang(v.language) : undefined });
    }
    return out;
  },
};
