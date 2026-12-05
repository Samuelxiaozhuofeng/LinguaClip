// Google Gemini TTS 适配器：generateContent（AUDIO + speechConfig），裸 PCM 补 44 字节 WAV 头。
import { base64ToBytes, detectAudioFormat, normalizeBaseUrl, pcm16ToWav, ttsFetch } from './common';
import { TtsError, type TtsAdapter } from './types';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com';
const DEFAULT_MODEL = 'gemini-2.5-flash-preview-tts';
const DEFAULT_VOICE = 'Kore';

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
};
