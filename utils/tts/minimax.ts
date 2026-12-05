// MiniMax（海螺）适配器：POST /v1/t2a_v2（返回 data.audio 十六进制解包）与 POST /v1/get_voice。
import { clampSpeed, hexToBytes, normalizeBaseUrl, redactSecret, ttsFetch } from './common';
import { TtsError, type TtsAdapter, type TtsVoiceOption } from './types';

const DEFAULT_BASE = 'https://api.minimaxi.com';
const DEFAULT_VOICE = 'English_Graceful_Lady';

function rootOf(rawBase: string): string {
  return normalizeBaseUrl(rawBase || DEFAULT_BASE).replace(/\/v1$/i, '');
}

export const minimaxAdapter: TtsAdapter = {
  id: 'minimax',
  supportsVoiceList: true,
  defaultModel: 'speech-02-hd',
  defaultBaseUrl: DEFAULT_BASE,
  defaultVoice: () => DEFAULT_VOICE,
  endpointKey: (cfg) => rootOf(cfg.baseUrl),
  async synthesize(text, _lang, voice, speed, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请填写 MiniMax API Key');
    const url = `${rootOf(ctx.config.baseUrl)}/v1/t2a_v2`;
    const payload = {
      model: ctx.config.model.trim() || 'speech-02-hd',
      text,
      voice_setting: {
        voice_id: voice.trim() || DEFAULT_VOICE,
        speed: clampSpeed(speed, 0.5, 2.0),
      },
      audio_setting: {
        format: 'mp3',
      },
    };
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }, ctx);
    const json = await res.json().catch(() => null) as {
      base_resp?: { status_code?: number; status_msg?: string };
      data?: { audio?: string };
    } | null;
    const statusCode = json?.base_resp?.status_code;
    if (typeof statusCode === 'number' && statusCode !== 0) {
      const msg = redactSecret(json?.base_resp?.status_msg || `MiniMax error ${statusCode}`, key);
      if (statusCode === 1004 || statusCode === 2049) throw new TtsError('auth', msg);
      if (statusCode === 1008 || statusCode === 1002) throw new TtsError('quota', msg);
      throw new TtsError('server', msg);
    }
    const hex = json?.data?.audio;
    if (typeof hex !== 'string' || !hex.trim()) {
      throw new TtsError('bad_response', 'MiniMax 未返回音频数据');
    }
    return { bytes: hexToBytes(hex), mime: 'audio/mpeg', ext: 'mp3' };
  },
  async listVoices(_lang, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请先填写 MiniMax API Key');
    const url = `${rootOf(ctx.config.baseUrl)}/v1/get_voice`;
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ voice_type: 'all' }),
    }, ctx);
    const json = await res.json().catch(() => null) as {
      system_voice?: { voice_id?: string; voice_name?: string }[];
      voice_cloning?: { voice_id?: string; voice_name?: string }[];
      voice_generation?: { voice_id?: string; voice_name?: string }[];
    } | null;
    const out: TtsVoiceOption[] = [];
    const seen = new Set<string>();
    for (const bucket of [json?.system_voice, json?.voice_cloning, json?.voice_generation]) {
      for (const v of bucket ?? []) {
        if (!v?.voice_id || seen.has(v.voice_id)) continue;
        seen.add(v.voice_id);
        out.push({ id: v.voice_id, label: v.voice_name ? `${v.voice_name} (${v.voice_id})` : v.voice_id });
      }
    }
    return out;
  },
};
