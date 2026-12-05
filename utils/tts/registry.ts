// 10 个发音适配器注册表（Edge + 9 家自带 Key 协议）。
import { azureAdapter } from './azure';
import { cartesiaAdapter } from './cartesia';
import { edgeAdapter } from './edge';
import { elevenlabsAdapter } from './elevenlabs';
import { fishAdapter } from './fish';
import { geminiAdapter } from './gemini';
import { googleAdapter } from './google';
import { minimaxAdapter } from './minimax';
import { openaiAdapter } from './openai';
import { volcAdapter } from './volc';
import type { TtsAdapter, TtsProviderId } from './types';

export const TTS_ADAPTERS: Record<TtsProviderId, TtsAdapter> = {
  edge: edgeAdapter,
  openai: openaiAdapter,
  elevenlabs: elevenlabsAdapter,
  fish: fishAdapter,
  azure: azureAdapter,
  minimax: minimaxAdapter,
  volc: volcAdapter,
  gemini: geminiAdapter,
  google: googleAdapter,
  cartesia: cartesiaAdapter,
};

export function getTtsAdapter(id: TtsProviderId): TtsAdapter {
  return TTS_ADAPTERS[id];
}
