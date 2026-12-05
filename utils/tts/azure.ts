// Azure Speech 适配器：SSML（XML 转义）+ 三个必需请求头 + GET voices/list。
import { clampSpeed, EDGE_VOICES, escapeXml, localeFor, normLang, normalizeBaseUrl, readAudioResponse, ttsFetch } from './common';
import { TtsError, type TtsAdapter, type TtsProviderConfig, type TtsVoiceOption } from './types';

function azureHost(cfg: TtsProviderConfig): string {
  if (cfg.baseUrl.trim()) return normalizeBaseUrl(cfg.baseUrl);
  const region = cfg.region.trim().toLowerCase();
  if (!region || !/^[a-z0-9-]+$/.test(region)) {
    throw new TtsError('missing_config', '请填写 Azure 区域（如 eastus、eastasia）');
  }
  return `https://${region}.tts.speech.microsoft.com`;
}

function xmlLangFromVoice(voice: string, lang: string): string {
  const m = /^([a-z]{2,3}-[A-Z]{2})-/i.exec(voice);
  return m ? m[1] : localeFor(lang);
}

export function buildAzureSsml(text: string, voice: string, lang: string, speed: number): string {
  const pct = Math.round((clampSpeed(speed, 0.5, 2.0) - 1) * 100);
  const rate = pct >= 0 ? `+${pct}%` : `${pct}%`;
  const xmlLang = xmlLangFromVoice(voice, lang);
  return `<speak version='1.0' xml:lang='${escapeXml(xmlLang)}'><voice name='${escapeXml(voice)}'><prosody rate='${rate}'>${escapeXml(text)}</prosody></voice></speak>`;
}

export const azureAdapter: TtsAdapter = {
  id: 'azure',
  supportsVoiceList: true,
  defaultVoice: (lang) => EDGE_VOICES[normLang(lang)] ?? null,
  endpointKey: (cfg) => cfg.baseUrl.trim() ? normalizeBaseUrl(cfg.baseUrl) : (cfg.region.trim().toLowerCase() || 'eastus'),
  async synthesize(text, lang, voice, speed, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请填写 Azure Speech Key');
    const v = voice.trim() || EDGE_VOICES[normLang(lang)];
    if (!v) throw new TtsError('unsupported_lang', '当前语言没有可用的 Azure 声音');
    const url = `${azureHost(ctx.config)}/cognitiveservices/v1`;
    const ssml = buildAzureSsml(text, v, lang, speed);
    const res = await ttsFetch(url, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
      },
      body: ssml,
    }, ctx);
    return readAudioResponse(res, 'audio/mpeg', 'mp3');
  },
  async listVoices(lang, ctx) {
    const key = ctx.config.apiKey.trim();
    if (!key) throw new TtsError('missing_config', '请先填写 Azure Speech Key');
    const url = `${azureHost(ctx.config)}/cognitiveservices/voices/list`;
    const res = await ttsFetch(url, {
      method: 'GET',
      headers: { 'Ocp-Apim-Subscription-Key': key },
    }, ctx);
    const list = await res.json().catch(() => null) as { ShortName?: string; LocalName?: string; DisplayName?: string; Locale?: string }[] | null;
    if (!Array.isArray(list)) return [];
    const want = normLang(lang);
    const prefixes = want === 'no' ? ['nb-', 'nn-', 'no-'] : want ? [`${want}-`] : [];
    const out: TtsVoiceOption[] = [];
    for (const item of list) {
      if (!item?.ShortName) continue;
      const loc = (item.Locale ?? '').toLowerCase();
      if (prefixes.length && !prefixes.some(p => loc.startsWith(p))) continue;
      const name = item.LocalName || item.DisplayName || item.ShortName;
      out.push({ id: item.ShortName, label: `${name} (${item.ShortName})`, lang: want || undefined });
    }
    return out;
  },
};
