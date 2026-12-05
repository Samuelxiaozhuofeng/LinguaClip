// ElevenLabs 适配器：POST /v1/text-to-speech/{voice_id} 与 GET /v1/voices。
import { clampSpeed, normalizeBaseUrl, readAudioResponse, ttsFetch } from './common';
import { TtsError, type TtsAdapter, type TtsVoiceOption } from './types';

const DEFAULT_BASE = 'https://api.elevenlabs.io';
const DEFAULT_VOICE = 'EXAVITQu4vr4xnSDxMaL'; // Sarah (multilingual)

function rootOf(rawBase: string): string {
  return normalizeBaseUrl(rawBase || DEFAULT_BASE).replace(/\/v1$/i, '');
}

export const elevenlabsAdapter: TtsAdapter = {
  id: 'elevenlabs',
  supportsVoiceList: true,
  defaultModel: 'eleven_multilingual_v2',
  defaultBaseUrl: DEFAULT_BASE,
  defaultVoice: () => DEFAULT_VOICE,
  endpointKey: (cfg) => rootOf(cfg.baseUrl),
  async synthesize(text, _lang, voice, speed, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请填写 ElevenLabs API Key');
    const voiceId = voice.trim() || DEFAULT_VOICE;
    const url = `${rootOf(ctx.config.baseUrl)}/v1/text-to-speech/${encodeURIComponent(voiceId)}`;
    const clamped = clampSpeed(speed, 0.7, 1.2);
    const payload: Record<string, unknown> = {
      text,
      model_id: ctx.config.model.trim() || 'eleven_multilingual_v2',
    };
    if (clamped !== 1) payload.voice_settings = { speed: clamped };
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify(payload),
    }, ctx);
    return readAudioResponse(res, 'audio/mpeg', 'mp3');
  },
  async listVoices(_lang, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请先填写 ElevenLabs API Key');
    const url = `${rootOf(ctx.config.baseUrl)}/v1/voices`;
    const res = await ttsFetch(url, { method: 'GET', headers: { 'xi-api-key': key } }, ctx);
    const data = await res.json().catch(() => null) as { voices?: { voice_id?: string; name?: string }[] } | null;
    const out: TtsVoiceOption[] = [];
    for (const v of data?.voices ?? []) {
      if (v?.voice_id) out.push({ id: v.voice_id, label: v.name ? `${v.name} (${v.voice_id.slice(0, 6)})` : v.voice_id });
    }
    return out;
  },
};
