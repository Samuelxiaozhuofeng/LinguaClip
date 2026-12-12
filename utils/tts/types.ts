// 发音服务适配器统一契约（docs/tts-providers.md）：入参 (text, lang, voice, speed) → {bytes, mime, ext}。
export type CustomTtsProvider =
  | 'fish'
  | 'elevenlabs'
  | 'minimax'
  | 'azure'
  | 'volc'
  | 'gemini'
  | 'google'
  | 'cartesia'
  | 'openai';

export type TtsProviderId = 'edge' | CustomTtsProvider;
export type TtsMode = 'edge' | 'custom';

export interface TtsAudio {
  bytes: ArrayBuffer;
  mime: string;
  ext: string;
}

export interface TtsVoiceOption {
  id: string;
  label: string;
  lang?: string;
}

export type TtsErrorCode =
  | 'auth'
  | 'quota'
  | 'not_found'
  | 'server'
  | 'network'
  | 'timeout'
  | 'lan_http'
  | 'invalid_url'
  | 'unsupported_lang'
  | 'missing_config'
  | 'too_long'
  | 'bad_response';

export class TtsError extends Error {
  readonly code: TtsErrorCode;
  readonly status?: number;

  constructor(code: TtsErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'TtsError';
    this.code = code;
    if (status !== undefined) this.status = status;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface TtsProviderConfig {
  apiKey: string;
  baseUrl: string;
  region: string;
  appId: string;
  cluster: string;
  model: string;
}

export type TtsFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface TtsRequestCtx {
  config: TtsProviderConfig;
  fetcher?: TtsFetcher;
  signal?: AbortSignal;
  timeoutMs?: number;
  edgeSynthesize?: (text: string, voice: string) => Promise<ArrayBuffer | null>;
}

export interface TtsAdapter {
  id: TtsProviderId;
  supportsVoiceList: boolean;
  supportsSpeed?: boolean;
  defaultVoice: (lang: string) => string | null;
  defaultModel?: string;
  defaultBaseUrl?: string;
  endpointKey: (config: TtsProviderConfig) => string;
  /** Paid attempt deadline for this provider; unset = the shared PAID_ATTEMPT_TIMEOUT_MS. */
  attemptTimeoutMs?: number;
  /** false = a timed-out attempt is not retried (slow generators that may bill an aborted call). */
  retryOnTimeout?: boolean;
  synthesize: (
    text: string,
    lang: string,
    voice: string,
    speed: number,
    ctx: TtsRequestCtx,
  ) => Promise<TtsAudio>;
  listVoices?: (lang: string, ctx: TtsRequestCtx) => Promise<TtsVoiceOption[]>;
  /** Models this key can use for TTS (Settings「拉取」button; also checks the key). */
  listModels?: (ctx: TtsRequestCtx) => Promise<string[]>;
}
