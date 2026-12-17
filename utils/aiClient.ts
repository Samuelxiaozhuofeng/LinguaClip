// 统一 AI 对话客户端：收口 chat/completions 请求、三档路由、超时取消、429/5xx 退避重试与用量记账。
import { fetch } from '@tauri-apps/plugin-http';
import {
  aiHeaders,
  aiRouter,
  chatExtras,
  getAIConfig,
  isBadKey,
  normalizeBaseUrl,
  readJsonBody,
  sendsTemperature,
  type AiAnyFeature,
} from './aiConfig';
import { estimateTokens, isOverDailyCap, recordUsage } from './aiUsage';
import { bodyWithoutThinking } from './aiThinking';
import {
  buildAnthropicVisionRequest,
  buildGeminiVisionRequest,
  geminiNativeBaseUrl,
  geminiThinkingConfig,
  messageText,
  readOpenAiContent,
  redactSecret,
  toOpenAiMessages,
  visionErrorMeta,
  visionUiLang,
  type BuiltVisionReq,
  type RawVisionUsage,
} from './aiVisionFormat';
import { resolveChatImageReply } from './picture/gen/chatParse';
import { normalizeGenBaseUrl, requestJson, validateConfigBasic, validateGenUrl } from './picture/gen/http';
import { GenError, type FetchLike, type GenImageResult } from './picture/gen/types';

export { geminiNativeBaseUrl, geminiThinkingConfig, messageText };

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

export type ChatContent = string | ChatContentPart[];

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: ChatContent;
};

export type VisionProtocol = 'openai' | 'gemini' | 'anthropic';

export type VisionEndpoint = {
  protocol: VisionProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
};

export type VisionChatOptions = {
  endpoint: VisionEndpoint;
  messages: ChatMessage[];
  json?: boolean;
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  retries?: number;
  feature?: AiAnyFeature;
  background?: boolean;
  uiLang?: 'zh' | 'en';
};

export type ChatOptions = {
  feature: AiAnyFeature;
  messages: ChatMessage[];
  json?: boolean;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  background?: boolean;
  retries?: number;
  uiLang?: 'zh' | 'en';
};

export type ChatResult = {
  content: string;
  model: string;
  usage: { input: number; output: number; est: boolean };
};

export type AiErrorCode =
  | 'no_config'
  | 'daily_cap'
  | 'http'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'empty';

export type AiErrorKind =
  | 'no_config'
  | 'vision_no_config'
  | 'daily_cap'
  | 'http'
  | 'stream_interrupted'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'empty'
  | 'bad_json';

export class AiError extends Error {
  code: AiErrorCode;
  status?: number;
  kind?: AiErrorKind;
  detail?: string;

  constructor(code: AiErrorCode, message?: string, status?: number, kind?: AiErrorKind, detail?: string) {
    super(message ?? code);
    this.name = 'AiError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (kind !== undefined) this.kind = kind;
    if (detail !== undefined) this.detail = detail;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const makeVisionError = (
  kind: AiErrorKind,
  lang: 'zh' | 'en',
  opts?: { status?: number; detail?: string },
): AiError => {
  const meta = visionErrorMeta(kind, lang, opts);
  return new AiError(meta.code, meta.message, meta.status, kind, meta.detail);
};

const DEFAULT_TIMEOUT_MS = 60_000;
const BASE_BACKOFF_MS = 300;
const MAX_BACKOFF_MS = 10_000;

export const chatCompletionsUrl = (baseUrl: string) => `${baseUrl}/chat/completions`;

type RawUsage = {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
};

type RawChatResponse = {
  model?: unknown;
  choices?: { message?: { content?: unknown } }[];
  usage?: RawUsage;
};

const isAbortError = (err: unknown): boolean =>
  err instanceof Error && err.name === 'AbortError';

const isTimeoutError = (err: unknown): boolean =>
  err instanceof Error && err.name === 'TimeoutError';

const isRetryableStatus = (status: number): boolean =>
  status === 429 || (status >= 500 && status <= 599);

const readTokenCount = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const secs = Number(trimmed);
  if (Number.isFinite(secs)) {
    return secs >= 0 ? Math.min(Math.round(secs * 1000), MAX_BACKOFF_MS) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(dateMs - Date.now(), MAX_BACKOFF_MS));
  }
  return null;
}

const makeChatError = (kind: AiErrorKind, extra?: { status?: number; detail?: string }, lang?: 'zh' | 'en'): AiError =>
  makeVisionError(kind, visionUiLang(lang), extra);

function sleepWithSignal(
  ms: number,
  signal: AbortSignal | undefined,
  makeError: (kind: AiErrorKind) => AiError,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeError('aborted'));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeError('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  isTimedOut: () => boolean,
  isExternalAborted: () => boolean,
  makeError: (kind: AiErrorKind) => AiError,
): Promise<T> {
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (isExternalAborted()) reject(makeError('aborted'));
      else if (isTimedOut()) reject(makeError('timeout'));
      else reject(makeError('aborted'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

function extractUsage(
  raw: RawUsage | undefined,
  messages: ChatMessage[],
  content: string,
): { input: number; output: number; est: boolean } {
  const rawIn = readTokenCount(raw?.prompt_tokens ?? raw?.input_tokens);
  const rawOut = readTokenCount(raw?.completion_tokens ?? raw?.output_tokens);
  if (rawIn !== null && rawOut !== null) {
    return { input: rawIn, output: rawOut, est: false };
  }
  const promptText = messages.map(m => messageText(m.content)).join('\n');
  return {
    input: rawIn ?? estimateTokens(promptText),
    output: rawOut ?? estimateTokens(content),
    est: true,
  };
}

async function runAiRequestLoop(params: {
  messages: ChatMessage[];
  feature: AiAnyFeature;
  background?: boolean;
  timeoutMs?: number;
  retries?: number;
  signal?: AbortSignal;
  redactKey?: string;
  initialAllowJson?: boolean;
  makeError: (kind: AiErrorKind, extra?: { status?: number; detail?: string }) => AiError;
  buildRequest: (allowJson: boolean, allowThinking: boolean) => BuiltVisionReq;
  canDropJson?: (status: number, detail: string) => boolean;
}): Promise<ChatResult> {
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.floor(params.retries ?? 0));
  let allowJson = !!params.initialAllowJson;
  let droppedJsonOnce = false;
  let allowThinking = true;
  let sends = 0; // every request after the first (backoff retry or a resend without a field) rechecks the daily cap

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (params.signal?.aborted) throw params.makeError('aborted');
    if (sends++ > 0 && params.background && isOverDailyCap(getAIConfig())) {
      throw params.makeError('daily_cap');
    }

    const req = params.buildRequest(allowJson, allowThinking);
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = timeoutMs > 0
      ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs)
      : null;

    let retryDelayMs: number | null = null;
    try {
      const res = await raceAbort(
        fetch(req.url, { method: 'POST', headers: req.headers, body: req.body, signal: controller.signal }),
        controller.signal,
        () => timedOut,
        () => !!params.signal?.aborted,
        params.makeError,
      );

      if (!res.ok) {
        const rawDetail = (await raceAbort(
          res.text().catch(() => ''),
          controller.signal,
          () => timedOut,
          () => !!params.signal?.aborted,
          params.makeError,
        )).trim().slice(0, 200);
        const detail = params.redactKey ? redactSecret(rawDetail, params.redactKey) : rawDetail;
        if (allowThinking && req.sentThinking && res.status === 400) {
          allowThinking = false;
          attempt--;
          continue;
        }
        if (allowJson && !droppedJsonOnce && params.canDropJson?.(res.status, detail)) {
          allowJson = false;
          droppedJsonOnce = true;
          attempt--;
          continue;
        }
        if (isRetryableStatus(res.status) && attempt < maxRetries) {
          const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'));
          retryDelayMs = retryAfter ?? Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
        } else {
          throw params.makeError('http', { status: res.status, detail });
        }
      } else {
        let parsed: unknown;
        try {
          parsed = await raceAbort(
            readJsonBody<unknown>(res),
            controller.signal,
            () => timedOut,
            () => !!params.signal?.aborted,
            params.makeError,
          );
        } catch (err) {
          if (err instanceof AiError) throw err;
          if (params.signal?.aborted) throw params.makeError('aborted');
          if (timedOut || isTimeoutError(err)) throw params.makeError('timeout');
          if (isAbortError(err)) throw params.makeError('aborted');
          throw params.makeError('bad_json');
        }
        const out = req.parse(parsed);
        if (!out.content.trim()) throw params.makeError('empty');
        const usage = extractUsage(out.usage, params.messages, out.content);
        recordUsage(params.feature, usage);
        return { content: out.content, model: out.model, usage };
      }
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (params.signal?.aborted) throw params.makeError('aborted');
      if (timedOut || isTimeoutError(err)) throw params.makeError('timeout');
      if (isAbortError(err)) throw params.makeError('aborted');
      const raw = err instanceof Error ? err.message : String(err);
      const detail = params.redactKey ? redactSecret(raw, params.redactKey) : raw;
      throw params.makeError('network', { detail });
    } finally {
      if (timer !== null) clearTimeout(timer);
      params.signal?.removeEventListener('abort', onExternalAbort);
    }

    if (retryDelayMs !== null) {
      await sleepWithSignal(retryDelayMs, params.signal, params.makeError);
    }
  }
  throw params.makeError('http');
}

export async function chat(opts: ChatOptions): Promise<ChatResult> {
  const lang = visionUiLang(opts.uiLang);
  const chatErr = (kind: AiErrorKind, extra?: { status?: number; detail?: string }) => makeChatError(kind, extra, lang);
  if (opts.signal?.aborted) throw chatErr('aborted');
  const r = aiRouter(opts.feature);
  if (!r) throw chatErr('no_config');
  if (opts.background && isOverDailyCap(getAIConfig())) throw chatErr('daily_cap');

  const payload: Record<string, unknown> = {
    model: r.model,
    messages: toOpenAiMessages(opts.messages),
    ...(typeof opts.temperature === 'number' && Number.isFinite(opts.temperature) && sendsTemperature(r.baseUrl, r.model)
      ? { temperature: opts.temperature }
      : {}),
    ...r.extra,
    ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
  };
  const body = JSON.stringify(payload);
  const plainBody = bodyWithoutThinking(payload); // null = no reasoning_effort in the body
  const headers = aiHeaders(r.baseUrl, r.apiKey);
  const url = chatCompletionsUrl(r.baseUrl);

  return runAiRequestLoop({
    messages: opts.messages,
    feature: opts.feature,
    background: opts.background,
    timeoutMs: opts.timeoutMs,
    retries: opts.retries,
    signal: opts.signal,
    makeError: chatErr,
    buildRequest: (_json, allowThinking) => ({
      url,
      headers,
      body: allowThinking ? body : plainBody ?? body,
      sentThinking: allowThinking && plainBody !== null,
      parse: (raw: unknown) => {
        const parsed = raw as RawChatResponse;
        const content = parsed?.choices?.[0]?.message?.content;
        return {
          content: typeof content === 'string' ? content : '',
          model: typeof parsed?.model === 'string' && parsed.model.trim() ? parsed.model : r.model,
          usage: parsed?.usage,
        };
      },
    }),
  });
}

function buildVisionRequest(opts: VisionChatOptions, allowJsonFormat: boolean): BuiltVisionReq {
  const ep = opts.endpoint;
  if (ep.protocol === 'gemini') return buildGeminiVisionRequest(ep, opts.messages, opts);
  if (ep.protocol === 'anthropic') return buildAnthropicVisionRequest(ep, opts.messages);
  const model = ep.model.trim();
  const base = normalizeBaseUrl(ep.baseUrl);
  const payload: Record<string, unknown> = {
    model,
    messages: toOpenAiMessages(opts.messages),
    ...(typeof opts.temperature === 'number' && Number.isFinite(opts.temperature) && sendsTemperature(base, model)
      ? { temperature: opts.temperature }
      : {}),
    ...chatExtras(base),
    ...(opts.json && allowJsonFormat ? { response_format: { type: 'json_object' } } : {}),
  };
  return {
    url: chatCompletionsUrl(base),
    headers: aiHeaders(base, ep.apiKey),
    body: JSON.stringify(payload),
    parse: (raw: unknown) => {
      const o = raw as RawChatResponse;
      const content = readOpenAiContent(o?.choices?.[0]?.message?.content);
      return { content, model: typeof o?.model === 'string' && o.model.trim() ? o.model : model, usage: o?.usage as RawVisionUsage | undefined };
    },
  };
}

/** Multimodal / multi-protocol chat (OpenAI-compat, Gemini native, Anthropic native) for vision tasks. */
export async function visionChat(opts: VisionChatOptions): Promise<ChatResult> {
  const lang = visionUiLang(opts.uiLang);
  if (opts.signal?.aborted) throw makeVisionError('aborted', lang);
  const ep = opts.endpoint;
  const apiKey = ep.apiKey?.trim() ?? '';
  const model = ep.model?.trim() ?? '';
  const baseUrl = normalizeBaseUrl(ep.baseUrl);
  if (!apiKey || isBadKey(apiKey) || !model || (ep.protocol === 'openai' && !baseUrl)) {
    throw makeVisionError('vision_no_config', lang);
  }
  if (opts.background && isOverDailyCap(getAIConfig())) {
    throw makeVisionError('daily_cap', lang);
  }

  const normalizedEp = { ...ep, apiKey, model, baseUrl };
  return runAiRequestLoop({
    messages: opts.messages,
    feature: opts.feature ?? 'picture',
    background: opts.background,
    timeoutMs: opts.timeoutMs,
    retries: opts.retries,
    signal: opts.signal,
    redactKey: apiKey,
    initialAllowJson: !!opts.json,
    makeError: (kind, extra) => makeVisionError(kind, lang, extra),
    buildRequest: (allowJson) => buildVisionRequest({ ...opts, endpoint: normalizedEp }, allowJson),
    canDropJson: (status, detail) =>
      ep.protocol === 'openai'
      && (status === 400 || status === 422)
      && !/api[_ -]?key|unauthoriz|forbidden|quota|billing/i.test(detail),
  });
}

export type ChatImageOptions = {
  baseUrl?: string;
  apiKey: string;
  model: string;
  prompt: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: FetchLike;
};

/** Send an image-generation request via chat/completions (modalities: ['image', 'text']), tolerating image-only replies. */
export async function chatImage(opts: ChatImageOptions): Promise<GenImageResult> {
  validateConfigBasic({ apiKey: opts.apiKey, model: opts.model }, true);
  if (!opts.prompt.trim()) throw new GenError('rejected', 'gen_need_prompt');
  const rawBase = normalizeGenBaseUrl(opts.baseUrl) || 'https://api.openai.com/v1';
  const rawUrl = rawBase.endsWith('/chat/completions') ? rawBase : chatCompletionsUrl(rawBase);
  const url = validateGenUrl(rawUrl, opts.apiKey);
  const base = rawUrl.replace(/\/chat\/completions$/, '');
  const payload = {
    model: opts.model.trim(),
    modalities: ['image', 'text'],
    messages: [{ role: 'user', content: opts.prompt }],
  };
  const json = await requestJson<unknown>(
    url,
    { method: 'POST', headers: aiHeaders(base, opts.apiKey), body: JSON.stringify(payload) },
    { fetch: opts.fetch, signal: opts.signal, timeoutMs: opts.timeoutMs, apiKey: opts.apiKey },
  );
  return resolveChatImageReply(json, { fetch: opts.fetch, signal: opts.signal, timeoutMs: opts.timeoutMs, apiKey: opts.apiKey });
}
