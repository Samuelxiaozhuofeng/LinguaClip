// 发音服务本地配置（linguaclip_tts_config）：服务商预设、分服务商存档、失败记录与变更通知。
import type { CustomTtsProvider, TtsErrorCode, TtsMode, TtsProviderConfig } from './types';

export const TTS_CONFIG_KEY = 'linguaclip_tts_config';
export const TTS_LANGS = ['en', 'ja', 'es', 'fr', 'de', 'no'] as const;

export interface TtsLastError {
  at: number;
  code: TtsErrorCode;
  message: string;
}

export interface TtsProviderProfile {
  apiKey?: string;
  baseUrl?: string;
  region?: string;
  appId?: string;
  cluster?: string;
  model?: string;
  voices?: Record<string, string>;
  speed?: number;
}

export interface TtsConfig {
  mode: TtsMode;
  provider: CustomTtsProvider;
  apiKey: string;
  baseUrl: string;
  region: string;
  appId: string;
  cluster: string;
  model: string;
  voices: Record<string, string>;
  speed: number;
  profiles?: Partial<Record<CustomTtsProvider, TtsProviderProfile>>;
  lastError?: TtsLastError | null;
}

export interface TtsPreset {
  id: CustomTtsProvider;
  labelZh: string;
  labelEn: string;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultRegion?: string;
  defaultCluster?: string;
  needsBaseUrl?: boolean;
  optionalBaseUrl?: boolean;
  needsRegion?: boolean;
  needsAppId?: boolean;
  needsModel?: boolean;
  optionalKey?: boolean;
  supportsVoiceList: boolean;
  supportsSpeed?: boolean;
  voiceHint?: string;
  /** 模型下拉的候选（第一项最推荐）；没有就只给手填框。 */
  modelOptions?: string[];
}

export const TTS_PRESETS: Record<CustomTtsProvider, TtsPreset> = {
  fish: {
    id: 'fish',
    labelZh: 'Fish Audio',
    labelEn: 'Fish Audio',
    defaultBaseUrl: 'https://api.fish.audio',
    defaultModel: 's3-pro-free',
    modelOptions: ['s3-pro-free', 's2.1-pro-free', 's3-pro', 's2.1-pro', 's1'],
    optionalBaseUrl: true,
    needsModel: true,
    supportsVoiceList: true,
  },
  elevenlabs: {
    id: 'elevenlabs',
    labelZh: 'ElevenLabs',
    labelEn: 'ElevenLabs',
    defaultBaseUrl: 'https://api.elevenlabs.io',
    defaultModel: 'eleven_multilingual_v2',
    modelOptions: ['eleven_multilingual_v2', 'eleven_flash_v2_5', 'eleven_v3'],
    optionalBaseUrl: true,
    needsModel: true,
    supportsVoiceList: true,
  },
  minimax: {
    id: 'minimax',
    labelZh: 'MiniMax（海螺）',
    labelEn: 'MiniMax',
    defaultBaseUrl: 'https://api.minimaxi.com',
    defaultModel: 'speech-02-hd',
    modelOptions: ['speech-02-hd', 'speech-02-turbo'],
    needsBaseUrl: true,
    needsModel: true,
    supportsVoiceList: true,
  },
  azure: {
    id: 'azure',
    labelZh: 'Azure Speech',
    labelEn: 'Azure Speech',
    defaultBaseUrl: '',
    defaultModel: '',
    defaultRegion: 'eastus',
    needsRegion: true,
    supportsVoiceList: true,
  },
  volc: {
    id: 'volc',
    labelZh: '火山引擎 / 豆包语音',
    labelEn: 'Volcengine / Doubao',
    defaultBaseUrl: 'https://openspeech.bytedance.com',
    defaultModel: '',
    defaultCluster: 'volcano_tts',
    optionalBaseUrl: true,
    needsAppId: true,
    supportsVoiceList: false,
    voiceHint: 'BV700_streaming',
  },
  gemini: {
    id: 'gemini',
    labelZh: 'Google Gemini TTS',
    labelEn: 'Google Gemini TTS',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-3.8-flash-tts',
    modelOptions: ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'],
    optionalBaseUrl: true,
    needsModel: true,
    supportsVoiceList: true,
    supportsSpeed: false,
  },
  google: {
    id: 'google',
    labelZh: 'Google Cloud TTS',
    labelEn: 'Google Cloud TTS',
    defaultBaseUrl: 'https://texttospeech.googleapis.com',
    defaultModel: '',
    optionalBaseUrl: true,
    supportsVoiceList: true,
  },
  cartesia: {
    id: 'cartesia',
    labelZh: 'Cartesia',
    labelEn: 'Cartesia',
    defaultBaseUrl: 'https://api.cartesia.ai',
    defaultModel: 'sonic-2',
    optionalBaseUrl: true,
    needsModel: true,
    supportsVoiceList: true,
  },
  openai: {
    id: 'openai',
    labelZh: 'OpenAI 兼容接口',
    labelEn: 'OpenAI-compatible',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'tts-1',
    modelOptions: ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts'],
    needsBaseUrl: true,
    needsModel: true,
    optionalKey: true,
    supportsVoiceList: false,
    voiceHint: 'alloy',
  },
};

export const TTS_PROVIDER_ORDER: CustomTtsProvider[] = [
  'fish',
  'elevenlabs',
  'minimax',
  'azure',
  'volc',
  'gemini',
  'google',
  'cartesia',
  'openai',
];

export const DEFAULT_TTS_CONFIG: TtsConfig = {
  mode: 'edge',
  provider: 'fish',
  apiKey: '',
  baseUrl: TTS_PRESETS.fish.defaultBaseUrl,
  region: '',
  appId: '',
  cluster: '',
  model: TTS_PRESETS.fish.defaultModel,
  voices: {},
  speed: 1,
  profiles: {},
  lastError: null,
};

const isProvider = (v: unknown): v is CustomTtsProvider =>
  typeof v === 'string' && v in TTS_PRESETS;

function cleanVoices(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
}

function cleanLastError(raw: unknown): TtsLastError | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.at !== 'number' || !Number.isFinite(r.at) || typeof r.message !== 'string' || !r.message) return null;
  return {
    at: r.at,
    code: typeof r.code === 'string' ? (r.code as TtsErrorCode) : 'server',
    message: r.message,
  };
}

// Gemini's old default (2.5 flash preview) takes 10–30 s even for one word and reads questions as prompts (HTTP 400):
// a config still on it moves to the current default on read. Other models the user picked stay as they are.
const GEMINI_RETIRED_DEFAULT = 'gemini-2.5-flash-preview-tts';
function migrateModel(provider: CustomTtsProvider, model: string): string {
  return provider === 'gemini' && model.trim() === GEMINI_RETIRED_DEFAULT ? TTS_PRESETS.gemini.defaultModel : model;
}

export function parseTtsConfig(raw: string | null): TtsConfig {
  if (!raw) return { ...DEFAULT_TTS_CONFIG, voices: {}, profiles: {} };
  try {
    const p = JSON.parse(raw) as Partial<TtsConfig> | null;
    if (!p || typeof p !== 'object') return { ...DEFAULT_TTS_CONFIG, voices: {}, profiles: {} };
    const provider: CustomTtsProvider = isProvider(p.provider) ? p.provider : 'fish';
    const preset = TTS_PRESETS[provider];
    const mode: TtsMode = p.mode === 'custom' ? 'custom' : 'edge';
    const speed = typeof p.speed === 'number' && Number.isFinite(p.speed) && p.speed >= 0.5 && p.speed <= 2.0 ? p.speed : 1;
    const profiles: Partial<Record<CustomTtsProvider, TtsProviderProfile>> = {};
    if (p.profiles && typeof p.profiles === 'object') {
      for (const [k, v] of Object.entries(p.profiles)) {
        if (isProvider(k) && v && typeof v === 'object') {
          profiles[k] = {
            apiKey: typeof v.apiKey === 'string' ? v.apiKey : '',
            baseUrl: typeof v.baseUrl === 'string' ? v.baseUrl : '',
            region: typeof v.region === 'string' ? v.region : '',
            appId: typeof v.appId === 'string' ? v.appId : '',
            cluster: typeof v.cluster === 'string' ? v.cluster : '',
            model: typeof v.model === 'string' ? migrateModel(k, v.model) : '',
            voices: cleanVoices(v.voices),
            speed: typeof v.speed === 'number' && Number.isFinite(v.speed) ? v.speed : 1,
          };
        }
      }
    }
    return {
      mode,
      provider,
      apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
      baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : preset.defaultBaseUrl,
      region: typeof p.region === 'string' ? p.region : (preset.defaultRegion ?? ''),
      appId: typeof p.appId === 'string' ? p.appId : '',
      cluster: typeof p.cluster === 'string' ? p.cluster : (preset.defaultCluster ?? ''),
      model: typeof p.model === 'string' ? migrateModel(provider, p.model) : preset.defaultModel,
      voices: cleanVoices(p.voices),
      speed,
      profiles,
      lastError: cleanLastError(p.lastError),
    };
  } catch {
    return { ...DEFAULT_TTS_CONFIG, voices: {}, profiles: {} };
  }
}

export function getTtsConfig(): TtsConfig {
  try {
    return parseTtsConfig(typeof localStorage !== 'undefined' ? localStorage.getItem(TTS_CONFIG_KEY) : null);
  } catch {
    return { ...DEFAULT_TTS_CONFIG, voices: {}, profiles: {} };
  }
}

export function toProviderConfig(cfg: TtsConfig): TtsProviderConfig {
  const preset = TTS_PRESETS[cfg.provider];
  return {
    apiKey: cfg.apiKey.trim(),
    baseUrl: cfg.baseUrl.trim() || preset.defaultBaseUrl,
    region: cfg.region.trim() || (preset.defaultRegion ?? ''),
    appId: cfg.appId.trim(),
    cluster: cfg.cluster.trim() || (preset.defaultCluster ?? ''),
    model: cfg.model.trim() || preset.defaultModel,
  };
}

// Excludes lastError so error recording does not look like a user settings change.
export function ttsConfigSignature(cfg = getTtsConfig()): string {
  const supportsSpeed = TTS_PRESETS[cfg.provider].supportsSpeed !== false;
  return JSON.stringify({
    m: cfg.mode,
    p: cfg.provider,
    k: cfg.apiKey.trim(),
    u: cfg.baseUrl.trim(),
    r: cfg.region.trim(),
    a: cfg.appId.trim(),
    c: cfg.cluster.trim(),
    md: cfg.model.trim(),
    v: cfg.voices,
    s: supportsSpeed ? Number(cfg.speed.toFixed(2)) : 1,
  });
}

const listeners = new Set<() => void>();
const settingListeners = new Set<() => void>();

export function subscribeTtsConfig(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function onTtsSettingsChanged(fn: () => void): () => void {
  settingListeners.add(fn);
  return () => { settingListeners.delete(fn); };
}

function writeRaw(cfg: TtsConfig, settingsChanged: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(TTS_CONFIG_KEY, JSON.stringify(cfg));
  } catch { /* ignore storage quota errors */ }
  listeners.forEach(fn => fn());
  if (settingsChanged) settingListeners.forEach(fn => fn());
}

export function saveTtsConfig(next: TtsConfig): void {
  const prevSig = ttsConfigSignature(getTtsConfig());
  const nextSig = ttsConfigSignature(next);
  writeRaw(next, prevSig !== nextSig);
}

export function switchTtsProvider(cfg: TtsConfig, nextProvider: CustomTtsProvider): TtsConfig {
  if (cfg.provider === nextProvider) return cfg;
  const profiles: Partial<Record<CustomTtsProvider, TtsProviderProfile>> = {
    ...cfg.profiles,
    [cfg.provider]: {
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      region: cfg.region,
      appId: cfg.appId,
      cluster: cfg.cluster,
      model: cfg.model,
      voices: { ...cfg.voices },
      speed: cfg.speed,
    },
  };
  const saved = profiles[nextProvider];
  const preset = TTS_PRESETS[nextProvider];
  return {
    ...cfg,
    provider: nextProvider,
    apiKey: saved?.apiKey ?? '',
    baseUrl: saved?.baseUrl ?? preset.defaultBaseUrl,
    region: saved?.region ?? (preset.defaultRegion ?? ''),
    appId: saved?.appId ?? '',
    cluster: saved?.cluster ?? (preset.defaultCluster ?? ''),
    model: saved?.model ?? preset.defaultModel,
    voices: saved?.voices ? { ...saved.voices } : {},
    speed: saved?.speed ?? cfg.speed,
    profiles,
    lastError: null,
  };
}

export function recordTtsError(code: TtsErrorCode, message: string, now = Date.now()): void {
  const cur = getTtsConfig();
  writeRaw({ ...cur, lastError: { at: now, code, message } }, false);
}

export function clearTtsError(): void {
  const cur = getTtsConfig();
  if (!cur.lastError) return;
  writeRaw({ ...cur, lastError: null }, false);
}
