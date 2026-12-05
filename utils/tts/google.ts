// Google Cloud TTS 适配器：POST /v1/text:synthesize?key=（返回 audioContent base64）与 GET /v1/voices。
import { base64ToBytes, clampSpeed, localeFor, normLang, normalizeBaseUrl, ttsFetch } from './common';
import { TtsError, type TtsAdapter, type TtsVoiceOption } from './types';

const DEFAULT_BASE = 'https://texttospeech.googleapis.com';

function rootOf(rawBase: string): string {
  return normalizeBaseUrl(rawBase || DEFAULT_BASE).replace(/\/v1$/i, '');
}

function languageCodeOf(voice: string, lang: string): string {
  const m = /^([a-z]{2,3}-[A-Z]{2})-/i.exec(voice.trim());
  return m ? m[1] : localeFor(lang);
}

export const googleAdapter: TtsAdapter = {
  id: 'google',
  supportsVoiceList: true,
  defaultBaseUrl: DEFAULT_BASE,
  defaultVoice: () => '',
  endpointKey: (cfg) => rootOf(cfg.baseUrl),
  async synthesize(text, lang, voice, speed, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请填写 Google Cloud TTS API Key');
    const v = voice.trim();
    const url = `${rootOf(ctx.config.baseUrl)}/v1/text:synthesize?key=${encodeURIComponent(key)}`;
    const payload = {
      input: { text },
      voice: {
        languageCode: languageCodeOf(v, lang),
        ...(v ? { name: v } : {}),
      },
      audioConfig: {
        audioEncoding: 'MP3',
        speakingRate: clampSpeed(speed, 0.25, 4.0),
      },
    };
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, ctx);
    const json = await res.json().catch(() => null) as { audioContent?: string } | null;
    if (typeof json?.audioContent !== 'string' || !json.audioContent.trim()) {
      throw new TtsError('bad_response', 'Google Cloud TTS 未返回音频数据');
    }
    return { bytes: base64ToBytes(json.audioContent), mime: 'audio/mpeg', ext: 'mp3' };
  },
  async listVoices(lang, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请先填写 Google Cloud TTS API Key');
    const code = localeFor(lang);
    const qs = lang ? `&languageCode=${encodeURIComponent(code)}` : '';
    const url = `${rootOf(ctx.config.baseUrl)}/v1/voices?key=${encodeURIComponent(key)}${qs}`;
    const res = await ttsFetch(url, { method: 'GET' }, ctx);
    const json = await res.json().catch(() => null) as {
      voices?: { name?: string; ssmlGender?: string; languageCodes?: string[] }[];
    } | null;
    const out: TtsVoiceOption[] = [];
    for (const v of json?.voices ?? []) {
      if (!v?.name) continue;
      const g = v.ssmlGender ? ` · ${v.ssmlGender.toLowerCase()}` : '';
      out.push({ id: v.name, label: `${v.name}${g}`, lang: normLang(lang) || undefined });
    }
    return out;
  },
};
