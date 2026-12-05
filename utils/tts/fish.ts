// Fish Audio 适配器：POST /v1/tts（头 model + Bearer）与 GET /model 按语言筛声音。
import { clampSpeed, normLang, normalizeBaseUrl, readAudioResponse, ttsFetch } from './common';
import { TtsError, type TtsAdapter, type TtsVoiceOption } from './types';

const DEFAULT_BASE = 'https://api.fish.audio';

function rootOf(rawBase: string): string {
  return normalizeBaseUrl(rawBase || DEFAULT_BASE).replace(/\/v1$/i, '');
}

export const fishAdapter: TtsAdapter = {
  id: 'fish',
  supportsVoiceList: true,
  defaultModel: 's3-pro-free',
  defaultBaseUrl: DEFAULT_BASE,
  defaultVoice: () => '',
  endpointKey: (cfg) => rootOf(cfg.baseUrl),
  async synthesize(text, _lang, voice, speed, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请填写 Fish Audio API Key');
    const url = `${rootOf(ctx.config.baseUrl)}/v1/tts`;
    const clamped = clampSpeed(speed, 0.5, 2.0);
    const payload: Record<string, unknown> = {
      text,
      format: 'mp3',
    };
    if (voice.trim()) payload.reference_id = voice.trim();
    if (clamped !== 1) payload.prosody = { speed: clamped };
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        model: ctx.config.model.trim() || 's3-pro-free',
      },
      body: JSON.stringify(payload),
    }, ctx);
    return readAudioResponse(res, 'audio/mpeg', 'mp3');
  },
  async listVoices(lang, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请先填写 Fish Audio API Key');
    const code = normLang(lang);
    const qs = code ? `?language=${encodeURIComponent(code)}&page_size=50` : '?page_size=50';
    const url = `${rootOf(ctx.config.baseUrl)}/model${qs}`;
    const res = await ttsFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${key}` } }, ctx);
    const data = await res.json().catch(() => null) as { items?: { _id?: string; title?: string; languages?: string[] }[] } | null;
    const items = Array.isArray(data) ? data : (data?.items ?? []);
    const out: TtsVoiceOption[] = [];
    for (const item of items) {
      const id = (item as { _id?: string; id?: string })?._id ?? (item as { id?: string })?.id;
      if (id) out.push({ id, label: (item as { title?: string })?.title || id, lang: code || undefined });
    }
    return out;
  },
};
