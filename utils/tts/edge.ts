// Edge 神经语音适配器（免费默认）：包装现有 Rust tts 命令与内置 VOICES 表。
import * as Desktop from '../desktop';
import { EDGE_VOICES, normLang } from './common';
import { TtsError, type TtsAdapter } from './types';

export const edgeAdapter: TtsAdapter = {
  id: 'edge',
  supportsVoiceList: false,
  defaultVoice: (lang) => EDGE_VOICES[normLang(lang)] ?? null,
  endpointKey: () => 'edge',
  async synthesize(text, lang, voice, _speed, ctx) {
    const v = voice.trim() || EDGE_VOICES[normLang(lang)];
    if (!v) throw new TtsError('unsupported_lang', '当前语言暂无可用朗读声音');
    const fn = ctx.edgeSynthesize ?? Desktop.synthesizeSpeech;
    const bytes = await fn(text, v);
    if (!bytes || bytes.byteLength === 0) {
      throw new TtsError('network', 'Edge 朗读服务暂时不可用');
    }
    return { bytes, mime: 'audio/mpeg', ext: 'mp3' };
  },
  async listVoices(lang) {
    const v = EDGE_VOICES[normLang(lang)];
    return v ? [{ id: v, label: v, lang: normLang(lang) }] : [];
  },
};
