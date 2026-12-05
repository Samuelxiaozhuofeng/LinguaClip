// 火山引擎 / 豆包语音适配器：Authorization Bearer;{token}（分号）与 base64 音频解码。
import { base64ToBytes, clampSpeed, normLang, normalizeBaseUrl, redactSecret, ttsFetch } from './common';
import { TtsError, type TtsAdapter } from './types';

const DEFAULT_BASE = 'https://openspeech.bytedance.com';

const DEFAULT_VOLC_VOICES: Record<string, string> = {
  en: 'BV503_streaming',
  ja: 'BV524_streaming',
  es: 'BV065_streaming',
  fr: 'BV078_streaming',
  de: 'BV079_streaming',
  zh: 'BV700_streaming',
};

function endpointOf(rawBase: string): string {
  const base = normalizeBaseUrl(rawBase || DEFAULT_BASE);
  return /\/api\/v1\/tts$/i.test(base) ? base : `${base}/api/v1/tts`;
}

function makeReqId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `lc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const volcAdapter: TtsAdapter = {
  id: 'volc',
  supportsVoiceList: false,
  defaultBaseUrl: DEFAULT_BASE,
  defaultVoice: (lang) => DEFAULT_VOLC_VOICES[normLang(lang)] ?? null,
  endpointKey: (cfg) => `${normalizeBaseUrl(cfg.baseUrl || DEFAULT_BASE)}|${cfg.appId.trim()}|${cfg.cluster.trim() || 'volcano_tts'}`,
  async synthesize(text, lang, voice, speed, ctx) {
    const token = ctx.config.apiKey.trim();
    const appid = ctx.config.appId.trim();
    if (!token || !appid) throw new TtsError('missing_config', '请填写火山引擎 AppID 与 Access Token');
    const voiceType = voice.trim() || DEFAULT_VOLC_VOICES[normLang(lang)];
    if (!voiceType) throw new TtsError('unsupported_lang', '火山语音暂不支持当前语言，请填写声音 ID 或使用 Edge');
    const cluster = ctx.config.cluster.trim() || ctx.config.model.trim() || 'volcano_tts';
    const url = endpointOf(ctx.config.baseUrl);
    const payload = {
      app: { appid, token, cluster },
      user: { uid: 'linguaclip' },
      audio: {
        voice_type: voiceType,
        encoding: 'mp3',
        speed_ratio: clampSpeed(speed, 0.2, 3.0),
      },
      request: {
        reqid: makeReqId(),
        text,
        operation: 'query',
      },
    };
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer;${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }, ctx);
    const json = await res.json().catch(() => null) as {
      code?: number;
      message?: string;
      data?: string;
    } | null;
    if (typeof json?.code === 'number' && json.code !== 3000) {
      const msg = redactSecret(json.message || `Volcengine error ${json.code}`, token);
      if (json.code === 3001 || json.code === 3003 || json.code === 3005 || json.code === 3006) {
        throw new TtsError('auth', msg);
      }
      if (json.code === 3010 || json.code === 3011) throw new TtsError('quota', msg);
      throw new TtsError('server', msg);
    }
    if (typeof json?.data !== 'string' || !json.data.trim()) {
      throw new TtsError('bad_response', '火山语音未返回音频数据');
    }
    return { bytes: base64ToBytes(json.data), mime: 'audio/mpeg', ext: 'mp3' };
  },
};
