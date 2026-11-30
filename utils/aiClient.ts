// 统一 AI 对话客户端：收口 chat/completions 请求、三档路由、超时取消、429/5xx 退避重试与用量记账。
import { fetch } from '@tauri-apps/plugin-http';
import {
  aiHeaders,
  aiRouter,
  chatExtras,
  getAIConfig,
  readJsonBody,
  sendsTemperature,
  type AiAnyFeature,
} from './aiConfig';
import { estimateTokens, isOverDailyCap, recordUsage } from './aiUsage';

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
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

export class AiError extends Error {
  code: AiErrorCode;
  status?: number;

  constructor(code: AiErrorCode, message?: string, status?: number) {
    super(message ?? code);
    this.name = 'AiError';
    this.code = code;
    if (status !== undefined) this.status = status;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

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

function formatHttpError(status: number, detail: string): string {
  let base: string;
  if (status === 401 || status === 403) base = `AI 认证失败（HTTP ${status}），请检查 API Key 或权限`;
  else if (status === 404) base = 'AI 接口或模型不存在（HTTP 404），请检查地址和模型名';
  else if (status === 429) base = 'AI 请求过于频繁或额度不足（HTTP 429），请稍后重试';
  else if (status >= 500) base = `AI 服务暂时不可用（HTTP ${status}），请稍后重试`;
  else base = `AI 请求失败（HTTP ${status}）`;
  return detail ? `${base}：${detail}` : base;
}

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

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new AiError('aborted', 'AI 请求已取消'));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AiError('aborted', 'AI 请求已取消'));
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
): Promise<T> {
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (isExternalAborted()) reject(new AiError('aborted', 'AI 请求已取消'));
      else if (isTimedOut()) reject(new AiError('timeout', 'AI 响应超时，请稍后重试'));
      else reject(new AiError('aborted', 'AI 请求已取消'));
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
  const promptText = messages.map(m => m.content).join('\n');
  return {
    input: rawIn ?? estimateTokens(promptText),
    output: rawOut ?? estimateTokens(content),
    est: true,
  };
}

export async function chat(opts: ChatOptions): Promise<ChatResult> {
  if (opts.signal?.aborted) {
    throw new AiError('aborted', 'AI 请求已取消');
  }
  const r = aiRouter(opts.feature);
  if (!r) {
    throw new AiError('no_config', '请先在设置中配置 AI 地址与密钥');
  }
  if (opts.background && isOverDailyCap(getAIConfig())) {
    throw new AiError('daily_cap', '已达到今日 AI 用量上限');
  }

  const payload: Record<string, unknown> = {
    model: r.model,
    messages: opts.messages,
    ...(typeof opts.temperature === 'number' && Number.isFinite(opts.temperature) && sendsTemperature(r.baseUrl, r.model)
      ? { temperature: opts.temperature }
      : {}),
    ...chatExtras(r.baseUrl),
    ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
  };
  const body = JSON.stringify(payload);
  const headers = aiHeaders(r.baseUrl, r.apiKey);
  const url = chatCompletionsUrl(r.baseUrl);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.floor(opts.retries ?? 0));

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (opts.signal?.aborted) {
      throw new AiError('aborted', 'AI 请求已取消');
    }
    if (attempt > 0 && opts.background && isOverDailyCap(getAIConfig())) {
      throw new AiError('daily_cap', '已达到今日 AI 用量上限');
    }

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) throw new AiError('aborted', 'AI 请求已取消');
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = timeoutMs > 0
      ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs)
      : null;

    let retryDelayMs: number | null = null;
    try {
      const res = await raceAbort(
        fetch(url, { method: 'POST', headers, body, signal: controller.signal }),
        controller.signal,
        () => timedOut,
        () => !!opts.signal?.aborted,
      );

      if (!res.ok) {
        const detail = (await raceAbort(
          res.text().catch(() => ''),
          controller.signal,
          () => timedOut,
          () => !!opts.signal?.aborted,
        )).trim().slice(0, 200);
        if (isRetryableStatus(res.status) && attempt < maxRetries) {
          const retryAfter = parseRetryAfter(res.headers?.get?.('retry-after'));
          retryDelayMs = retryAfter ?? Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
        } else {
          throw new AiError('http', formatHttpError(res.status, detail), res.status);
        }
      } else {
        let parsed: RawChatResponse;
        try {
          parsed = await raceAbort(
            readJsonBody<RawChatResponse>(res),
            controller.signal,
            () => timedOut,
            () => !!opts.signal?.aborted,
          );
        } catch (err) {
          if (err instanceof AiError) throw err;
          if (opts.signal?.aborted) throw new AiError('aborted', 'AI 请求已取消');
          if (timedOut || isTimeoutError(err)) throw new AiError('timeout', 'AI 响应超时，请稍后重试');
          if (isAbortError(err)) throw new AiError('aborted', 'AI 请求已取消');
          throw new AiError('empty', 'AI 返回内容无法解析，请稍后重试');
        }

        const content = parsed?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          throw new AiError('empty', 'AI 返回了空内容');
        }
        const usage = extractUsage(parsed?.usage, opts.messages, content);
        recordUsage(opts.feature, usage);
        const model = typeof parsed?.model === 'string' && parsed.model.trim() ? parsed.model : r.model;
        return { content, model, usage };
      }
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (opts.signal?.aborted) throw new AiError('aborted', 'AI 请求已取消');
      if (timedOut || isTimeoutError(err)) throw new AiError('timeout', 'AI 响应超时，请稍后重试');
      if (isAbortError(err)) throw new AiError('aborted', 'AI 请求已取消');
      const detail = err instanceof Error ? err.message : String(err);
      throw new AiError('network', detail ? `网络请求失败：${detail}` : '网络请求失败，请检查网络或代理设置');
    } finally {
      if (timer !== null) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }

    if (retryDelayMs !== null) {
      await sleepWithSignal(retryDelayMs, opts.signal);
    }
  }

  throw new AiError('http', 'AI 请求失败，请稍后重试');
}
