// Google Gemini TTS 适配器：generateContent（AUDIO + speechConfig），裸 PCM 补 44 字节 WAV 头。
import { base64ToBytes, detectAudioFormat, normalizeBaseUrl, pcm16ToWav, ttsFetch } from './common';
import { TtsError, type TtsAdapter } from './types';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com';
const DEFAULT_MODEL = 'gemini-3.8-flash-tts';
const DEFAULT_VOICE = 'Kore';
const GEMINI_MODEL_ORDER = [DEFAULT_MODEL, 'gemini-3.8-flash-lite-tts'];
// Too slow (10–30 s a word); config.ts migrates it to the default on read, so never offer it back.
const GEMINI_RETIRED_MODEL = 'gemini-2.5-flash-preview-tts';

export const GEMINI_PREBUILT_VOICES = [
  'Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Zephyr', 'Leda', 'Orus',
  'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba',
  'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar',
  'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi',
  'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat',
] as const;

function rootOf(rawBase: string): string {
  return normalizeBaseUrl(rawBase || DEFAULT_BASE).replace(/\/v1beta$/i, '');
}

function parseSampleRate(mimeType: string | undefined): number {
  const m = /rate=(\d+)/i.exec(mimeType ?? '');
  const rate = m ? parseInt(m[1], 10) : 24000;
  return Number.isFinite(rate) && rate >= 8000 && rate <= 96000 ? rate : 24000;
}

export const geminiAdapter: TtsAdapter = {
  id: 'gemini',
  supportsVoiceList: true,
  supportsSpeed: false,
  defaultModel: DEFAULT_MODEL,
  defaultBaseUrl: DEFAULT_BASE,
  defaultVoice: () => DEFAULT_VOICE,
  endpointKey: (cfg) => rootOf(cfg.baseUrl),
  // Generation is slow (3–5 s typical, longer for 300 chars) and an aborted call may still be billed:
  // one 15 s attempt, no retry on timeout (docs/tts-providers.md §3).
  attemptTimeoutMs: 15_000,
  retryOnTimeout: false,
  async synthesize(text, _lang, voice, _speed, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请填写 Gemini API Key');
    const model = ctx.config.model.trim() || DEFAULT_MODEL;
    const voiceName = voice.trim() || DEFAULT_VOICE;
    const url = `${rootOf(ctx.config.baseUrl)}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const payload = {
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
      },
    };
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: {
        'x-goog-api-key': key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }, ctx);
    const json = await res.json().catch(() => null) as {
      candidates?: { content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } }[];
    } | null;
    const parts = json?.candidates?.[0]?.content?.parts ?? [];
    const inline = parts.find(p => typeof p?.inlineData?.data === 'string' && p.inlineData.data.length > 0)?.inlineData;
    if (!inline?.data) {
      throw new TtsError('bad_response', 'Gemini 未返回音频数据');
    }
    const raw = base64ToBytes(inline.data);
    const mimeType = (inline.mimeType ?? '').toLowerCase();
    const u = new Uint8Array(raw);
    const isRiffWav = u.length >= 12 && u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46;
    if (!mimeType || mimeType.startsWith('audio/l16') || mimeType.startsWith('audio/pcm') || (!isRiffWav && !mimeType.includes('mpeg') && !mimeType.includes('mp3') && !mimeType.includes('ogg'))) {
      const rate = parseSampleRate(inline.mimeType);
      return { bytes: pcm16ToWav(u, rate, 1, 16), mime: 'audio/wav', ext: 'wav' };
    }
    const fmt = detectAudioFormat(inline.mimeType, raw, 'audio/wav', 'wav');
    return { bytes: raw, mime: fmt.mime, ext: fmt.ext };
  },
  async listVoices() {
    return GEMINI_PREBUILT_VOICES.map(v => ({ id: v, label: v }));
  },
  // No voice-list API exists; the models list is the real request that also checks the key.
  async listModels(ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请填写 Gemini API Key');
    let res: Response;
    try {
      res = await ttsFetch(`${rootOf(ctx.config.baseUrl)}/v1beta/models?pageSize=1000`, {
        method: 'GET',
        headers: { 'x-goog-api-key': key },
      }, ctx, { readErrorBody: true });
    } catch (e) {
      // Only Google's own "bad key" answer is a key problem; any other 400 keeps the usual status mapping.
      if (e instanceof TtsError && e.status === 400 && /API_KEY_INVALID|API key not valid/i.test(e.message)) {
        throw new TtsError('auth', 'HTTP 400: API key not valid', 400);
      }
      throw e;
    }
    const json = await res.json().catch(() => null) as { models?: { name?: string; supportedGenerationMethods?: string[] }[] } | null;
    if (!json || !Array.isArray(json.models)) throw new TtsError('bad_response', 'Gemini 模型列表无法解析');
    const ids = json.models
      .filter(m => typeof m?.name === 'string' && /tts/i.test(m.name)
        && (!m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')))
      .map(m => (m.name as string).replace(/^models\//, ''))
      .filter(id => id !== GEMINI_RETIRED_MODEL);
    const rank = (id: string) => { const i = GEMINI_MODEL_ORDER.indexOf(id); return i < 0 ? GEMINI_MODEL_ORDER.length : i; };
    return [...new Set(ids)].sort((a, b) => rank(a) - rank(b));
  },
};
