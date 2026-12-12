// 设置里「拉取声音列表 / 拉取声音和模型」按钮背后的拉取（docs/tts-providers.md 设置一节）：
// 每门语言的声音 + 能列模型的服务商（Gemini）的模型；错误不吞，交给界面显示原因。
import { TTS_LANGS, type TtsConfig } from './config';
import { getTtsAdapter } from './registry';
import { TtsError, type TtsVoiceOption } from './types';

export interface TtsListApi {
  listVoices: (lang: string, cfg?: TtsConfig) => Promise<TtsVoiceOption[]>;
  listModels: (cfg?: TtsConfig) => Promise<string[]>;
}

export interface TtsListsResult {
  /** null = voices could not be fetched (keep what the UI shows). */
  voices: Record<string, TtsVoiceOption[]> | null;
  /** null = this provider has no model list, or it failed. */
  models: string[] | null;
  error: TtsError | null;
}

// Providers whose voice list is the same for every language: one request fills all.
const SAME_FOR_ALL_LANGS = new Set(['elevenlabs', 'minimax', 'gemini']);

const asTtsError = (e: unknown): TtsError =>
  e instanceof TtsError ? e : new TtsError('network', e instanceof Error ? e.message : String(e));

export async function fetchTtsLists(cfg: TtsConfig, api: TtsListApi, withModels = !!getTtsAdapter(cfg.provider).listModels): Promise<TtsListsResult> {
  let voices: Record<string, TtsVoiceOption[]> | null = null;
  let error: TtsError | null = null;
  try {
    const map: Record<string, TtsVoiceOption[]> = {};
    if (SAME_FOR_ALL_LANGS.has(cfg.provider)) {
      const list = await api.listVoices('en', cfg);
      for (const l of TTS_LANGS) map[l] = list;
    } else {
      const entries = await Promise.all(TTS_LANGS.map(async l => [l, await api.listVoices(l, cfg)] as const));
      for (const [l, list] of entries) map[l] = list;
    }
    voices = map;
  } catch (e) {
    error = asTtsError(e);
  }
  let models: string[] | null = null;
  if (withModels && !error) {
    try {
      models = await api.listModels(cfg);
    } catch (e) {
      error = asTtsError(e);
    }
  }
  return { voices, models, error };
}
