// OpenAI 兼容 audio/speech 适配器：适配 OpenAI、硅基流动、中转站与本机 Kokoro / openedai-speech / LocalAI。
import { clampSpeed, normalizeBaseUrl, readAudioResponse, ttsFetch } from './common';
import { TtsError, type TtsAdapter } from './types';

const DEFAULT_BASE = 'https://api.openai.com/v1';

function speechUrl(rawBase: string): string {
  const base = normalizeBaseUrl(rawBase || DEFAULT_BASE);
  if (!base) throw new TtsError('missing_config', '请填写接口地址');
  return /\/audio\/speech$/i.test(base) ? base : `${base}/audio/speech`;
}

export const openaiAdapter: TtsAdapter = {
  id: 'openai',
  supportsVoiceList: false,
  defaultModel: 'tts-1',
  defaultBaseUrl: DEFAULT_BASE,
  defaultVoice: () => 'alloy',
  endpointKey: (cfg) => normalizeBaseUrl(cfg.baseUrl || DEFAULT_BASE),
  async synthesize(text, _lang, voice, speed, ctx) {
    const url = speechUrl(ctx.config.baseUrl);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (ctx.config.apiKey.trim()) headers.Authorization = `Bearer ${ctx.config.apiKey.trim()}`;
    const body = JSON.stringify({
      model: ctx.config.model.trim() || 'tts-1',
      input: text,
      voice: voice.trim() || 'alloy',
      response_format: 'mp3',
      speed: clampSpeed(speed, 0.25, 4.0),
    });
    const res = await ttsFetch(url, { method: 'POST', headers, body }, ctx);
    return readAudioResponse(res, 'audio/mpeg', 'mp3');
  },
};
