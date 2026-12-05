// 双栈 AI 流式对话与 SSE 解析器：经 desktop.ts 统一走桌面/安卓 Rust 通道或 PWA ReadableStream，首字前失败静默回退非流式。
import { aiRouter, getAIConfig, providerOf, sendsTemperature } from './aiConfig';
import { AiError, chat, chatCompletionsUrl, type ChatOptions, type ChatResult } from './aiClient';
import { messageText } from './aiVisionFormat';
import { estimateTokens, isOverDailyCap, recordUsage } from './aiUsage';
import { abortAiChat, streamAiChat, type AiStreamEvent } from './desktop';

export type StreamChatOptions = ChatOptions & { onDelta?: (text: string) => void };
export interface SseParser {
  feed(chunk: string | Uint8Array): void;
  finish(): void;
  isDone(): boolean;
}

const TRAILING_DONE_RE = /\s*data:\s*\[DONE\]\s*$/;
const ANTHROPIC_URL_RE = /^https:\/\/api\.anthropic\.com(\/|$)/;
const CLAUDE_EVENTS = new Set([
  'message_start', 'message_delta', 'message_stop',
  'content_block_start', 'content_block_delta', 'content_block_stop', 'ping',
]);
const FALLBACK_STATUSES = new Set([400, 405, 501]);
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;

// Splits single, multi-line, or glued JSON objects/arrays (`{...}{...}`) while respecting strings.
export function extractJsonObjects(raw: string): { items: unknown[]; ok: boolean; incomplete: boolean } {
  const s = raw.replace(TRAILING_DONE_RE, '');
  const items: unknown[] = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\n')) i++;
    if (i >= n) break;
    if (s[i] !== '{' && s[i] !== '[') return { items, ok: false, incomplete: false };
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = i; j < n; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{' || ch === '[') {
        depth++;
      } else if (ch === '}' || ch === ']') {
        if (--depth === 0) { end = j; break; }
        if (depth < 0) return { items, ok: false, incomplete: false };
      }
    }
    if (end < 0) return { items, ok: false, incomplete: true };
    try { items.push(JSON.parse(s.slice(i, end + 1))); } catch { return { items, ok: false, incomplete: false }; }
    i = end + 1;
  }
  return { items, ok: true, incomplete: false };
}

const textFromContent = (val: unknown): string => {
  if (typeof val === 'string') return val;
  if (!Array.isArray(val)) return '';
  return val.map(p => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('');
};

const readNum = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

export function createSseParser(onEvent: (event: AiStreamEvent) => void): SseParser {
  let decoder: TextDecoder | null = null;
  let lineBuf = '', dataBuf = '', plainBuf = '';
  // hadParseError = a JSON-looking frame failed to parse (corruption: stop right there).
  // sawUnknown = non-JSON payload / unrecognised JSON (heartbeats, vendor frames): harmless once
  // text has arrived, but with no text at all it still means "fall back to non-streaming".
  let firstLine = true, seenSse = false, done = false, emittedText = false, hadParseError = false, sawUnknown = false, plainFailed = false;
  let usageIn = 0, usageOut = 0;

  const finalize = () => {
    if (done) return;
    done = true;
    if (hadParseError || (sawUnknown && !emittedText)) {
      onEvent({
        type: 'error',
        code: 'http_fallback',
        message: emittedText ? '流式响应中断，已保留已接收内容' : 'AI 返回内容无法解析，请稍后重试',
      });
    } else {
      onEvent({ type: 'done' });
    }
  };

  const updateUsage = (inp: number | null, out: number | null): boolean => {
    let changed = false;
    if (inp !== null) { usageIn = inp; changed = true; }
    if (out !== null) { usageOut = out; changed = true; }
    if (changed) {
      onEvent({ type: 'usage', input: usageIn, output: usageOut });
    }
    return changed;
  };

  const applyObject = (raw: unknown): boolean => {
    if (done) return true;
    if (Array.isArray(raw)) return raw.reduce<boolean>((acc, item) => applyObject(item) || acc, false);
    if (!raw || typeof raw !== 'object') return false;
    const o = raw as Record<string, unknown>;
    let recognized = false;
    let emittedDelta = false;
    const pushDelta = (text: string) => {
      if (!text) return;
      recognized = true; emittedText = true; emittedDelta = true;
      onEvent({ type: 'delta', text });
    };

    // OpenAI SSE & plain JSON (`choices[0].delta.content` / `choices[0].message.content`)
    if (Array.isArray(o.choices)) {
      recognized = true;
      const c0 = o.choices[0] as Record<string, unknown> | undefined;
      if (c0 && typeof c0 === 'object') {
        pushDelta(textFromContent((c0.delta as Record<string, unknown> | undefined)?.content));
        if (!emittedDelta) pushDelta(textFromContent((c0.message as Record<string, unknown> | undefined)?.content));
        if (!emittedDelta && typeof c0.text === 'string') pushDelta(c0.text);
      }
    }
    // Claude SSE (`content_block_delta` / `message_start` / `message_delta` / `message_stop`)
    if (typeof o.type === 'string' && CLAUDE_EVENTS.has(o.type)) {
      recognized = true;
      if (o.type === 'content_block_delta' && o.delta && typeof o.delta === 'object') {
        const txt = (o.delta as Record<string, unknown>).text;
        if (typeof txt === 'string') pushDelta(txt);
      } else if (o.type === 'content_block_start' && o.content_block && typeof o.content_block === 'object') {
        const txt = (o.content_block as Record<string, unknown>).text;
        if (typeof txt === 'string') pushDelta(txt);
      } else if (o.type === 'message_start' && o.message && typeof o.message === 'object') {
        const u = (o.message as Record<string, unknown>).usage as Record<string, unknown> | undefined;
        if (u && typeof u === 'object') updateUsage(readNum(u.input_tokens), readNum(u.output_tokens));
      }
    }
    // Claude plain JSON (`content: [{ type: "text", text }]`)
    if (Array.isArray(o.content)) { recognized = true; pushDelta(textFromContent(o.content)); }
    // Gemini SSE & plain JSON (`candidates[0].content.parts[*].text`)
    if (Array.isArray(o.candidates)) {
      recognized = true;
      const parts = ((o.candidates[0] as Record<string, unknown> | undefined)?.content as Record<string, unknown> | undefined)?.parts;
      if (Array.isArray(parts)) pushDelta(textFromContent(parts));
    }
    // Usage blocks (OpenAI `usage`, Claude `message_delta.usage`, Gemini `usageMetadata`)
    if (o.usage && typeof o.usage === 'object') {
      const u = o.usage as Record<string, unknown>;
      if (updateUsage(readNum(u.prompt_tokens) ?? readNum(u.input_tokens), readNum(u.completion_tokens) ?? readNum(u.output_tokens))) recognized = true;
    }
    if (o.usageMetadata && typeof o.usageMetadata === 'object') {
      const u = o.usageMetadata as Record<string, unknown>;
      if (updateUsage(readNum(u.promptTokenCount), readNum(u.candidatesTokenCount))) recognized = true;
    }
    // Explicit provider error frame (`{"error": ...}`)
    if (!emittedDelta && o.error != null) {
      const errObj = o.error as Record<string, unknown>;
      const msg = typeof o.error === 'string' ? o.error : typeof errObj?.message === 'string' ? errObj.message : JSON.stringify(o.error);
      done = true;
      onEvent({ type: 'error', code: 'http', message: msg });
      return true;
    }
    return recognized;
  };

  const applyParsed = (items: unknown[]) => {
    for (const item of items) {
      if (done) return;
      if (!applyObject(item)) sawUnknown = true;
    }
  };
  const looksJson = (s: string) => /^\s*[{[]/.test(s);
  // A broken JSON frame ends the stream at once, so the caller decides by what was shown so far.
  const badPayload = (s: string) => {
    if (looksJson(s)) { hadParseError = true; finalize(); } else sawUnknown = true;
  };

  const flushDataBuf = (finalFlush: boolean) => {
    const trimmed = dataBuf.trim();
    dataBuf = '';
    if (!trimmed || done) return;
    if (trimmed === '[DONE]') { finalize(); return; }
    const parsed = extractJsonObjects(trimmed);
    if (parsed.ok && parsed.items.length > 0) applyParsed(parsed.items);
    else if (!finalFlush && parsed.incomplete) dataBuf = trimmed;
    else badPayload(trimmed);
  };

  const processLine = (rawLine: string) => {
    if (done) return;
    let line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (firstLine) {
      firstLine = false;
      if (line.startsWith('\uFEFF')) line = line.slice(1);
    }
    if (line === '') { if (dataBuf) flushDataBuf(false); return; }
    if (line.startsWith(':')) { seenSse = true; return; }
    if (line.startsWith('data:')) {
      seenSse = true;
      const val = line.length > 5 && line[5] === ' ' ? line.slice(6) : line.slice(5);
      if (val.trim() === '[DONE]') {
        if (dataBuf) flushDataBuf(true);
        finalize();
        return;
      }
      if (!val.trim() && !dataBuf) return;
      dataBuf = dataBuf ? `${dataBuf}\n${val}` : val;
      const parsed = extractJsonObjects(dataBuf);
      if (parsed.ok && parsed.items.length > 0) { dataBuf = ''; applyParsed(parsed.items); }
      else if (!parsed.incomplete) { const bad = dataBuf; dataBuf = ''; badPayload(bad); }
      return;
    }
    if (line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:')) {
      seenSse = true;
      if (line.startsWith('event:') && dataBuf) flushDataBuf(true);
      return;
    }
    if (seenSse) {
      if (dataBuf) { dataBuf = `${dataBuf}\n${line}`; flushDataBuf(false); }
      else if (looksJson(line)) {
        const parsed = extractJsonObjects(line);
        if (parsed.ok && parsed.items.length > 0) applyParsed(parsed.items);
        else badPayload(line);
      } // else: an unknown SSE field (`x-trace-id: …`) — ignored, as the SSE spec says
      return;
    }
    if (plainFailed) return;
    plainBuf = plainBuf ? `${plainBuf}\n${line}` : line;
    const parsed = extractJsonObjects(plainBuf);
    if (parsed.ok && parsed.items.length > 0) { plainBuf = ''; applyParsed(parsed.items); }
    else if (!parsed.incomplete) { const bad = plainBuf; plainBuf = ''; plainFailed = true; badPayload(bad); }
  };

  return {
    feed(chunk: string | Uint8Array) {
      if (done) return;
      const text = typeof chunk === 'string'
        ? chunk
        : (decoder ??= new TextDecoder('utf-8')).decode(chunk, { stream: true });
      if (!text) return;
      lineBuf += text;
      for (let nl = lineBuf.indexOf('\n'); nl >= 0; nl = lineBuf.indexOf('\n')) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        processLine(line);
        if (done) return;
      }
    },
    finish() {
      if (done) return;
      if (decoder) lineBuf += decoder.decode();
      if (lineBuf) { const rem = lineBuf; lineBuf = ''; processLine(rem); }
      if (dataBuf && !done) flushDataBuf(true);
      if (plainBuf.trim() && !done) {
        const rem = plainBuf; plainBuf = '';
        const parsed = extractJsonObjects(rem);
        if (parsed.ok && parsed.items.length > 0) applyParsed(parsed.items);
        else badPayload(rem);
      }
      if (done) return;
      finalize();
    },
    isDone: () => done,
  };
}

let reqSeq = 0;
const nextRequestId = (): string =>
  `ai_${Date.now().toString(36)}_${++reqSeq}_${Math.random().toString(36).slice(2, 8)}`;

function formatStreamHttpError(status: number | undefined, detail: string): string {
  const clean = detail.trim();
  if (status === undefined) return clean ? `AI 请求失败：${clean}` : 'AI 请求失败，请稍后重试';
  let base: string;
  if (status === 401 || status === 403) base = `AI 认证失败（HTTP ${status}），请检查 API Key 或权限`;
  else if (status === 404) base = 'AI 接口或模型不存在（HTTP 404），请检查地址和模型名';
  else if (status === 429) base = 'AI 请求过于频繁或额度不足（HTTP 429），请稍后重试';
  else if (status >= 500) base = `AI 服务暂时不可用（HTTP ${status}），请稍后重试`;
  else base = `AI 请求失败（HTTP ${status}）`;
  return clean && clean !== `HTTP ${status}` ? `${base}：${clean}` : base;
}

export async function streamChat(opts: StreamChatOptions): Promise<ChatResult> {
  if (opts.signal?.aborted) throw new AiError('aborted', 'AI 请求已取消');
  const router = aiRouter(opts.feature);
  if (!router) throw new AiError('no_config', '请先在设置中配置 AI 地址与密钥');

  const cfg = getAIConfig();
  if (opts.background && isOverDailyCap(cfg)) throw new AiError('daily_cap', '已达到今日 AI 用量上限');

  const isClaude = providerOf({ baseUrl: router.baseUrl, provider: cfg.provider }) === 'claude'
    || ANTHROPIC_URL_RE.test(router.baseUrl);
  const bodyObj: Record<string, unknown> = { ...router.extra, model: router.model, messages: opts.messages, stream: true };
  if (!isClaude) bodyObj.stream_options = { include_usage: true };
  const temp = opts.temperature ?? cfg.temperature;
  if (typeof temp === 'number' && Number.isFinite(temp) && sendsTemperature(router.baseUrl, router.model)) bodyObj.temperature = temp;
  if (opts.json) bodyObj.response_format = { type: 'json_object' };

  const requestId = nextRequestId();
  const streamAc = new AbortController();
  let content = '', firstTokenSeen = false, aborted = false, timedOut = false;
  let reportedUsage: { input: number; output: number } | null = null;
  let streamError: { code: string; status?: number; message: string } | null = null;
  const idleTimeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearIdleTimer = () => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  };
  const armIdleTimer = () => {
    if (idleTimeoutMs <= 0 || aborted || timedOut) return;
    clearIdleTimer();
    timer = setTimeout(() => { timedOut = true; streamAc.abort(); void abortAiChat(requestId).catch(() => {}); }, idleTimeoutMs);
  };

  const onAbort = () => { aborted = true; clearIdleTimer(); streamAc.abort(); void abortAiChat(requestId).catch(() => {}); };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  armIdleTimer();

  try {
    await streamAiChat(
      { requestId, url: chatCompletionsUrl(router.baseUrl), headers: router.headers, body: JSON.stringify(bodyObj), signal: streamAc.signal },
      (ev) => {
        if (aborted || timedOut || streamAc.signal.aborted || opts.signal?.aborted) return;
        if (ev.type === 'delta' && ev.text) {
          armIdleTimer();
          firstTokenSeen = true;
          content += ev.text;
          opts.onDelta?.(ev.text);
        } else if (ev.type === 'activity') {
          armIdleTimer(); // bytes still arriving (reasoning / heartbeats): not idle
        } else if (ev.type === 'usage') {
          armIdleTimer();
          reportedUsage = { input: ev.input, output: ev.output };
        } else if (ev.type === 'error') {
          clearIdleTimer();
          streamError = { code: ev.code, status: ev.status, message: ev.message };
        } else if (ev.type === 'done') {
          clearIdleTimer();
        }
      },
    );
  } catch (err) {
    if (!aborted && !opts.signal?.aborted && !timedOut && !streamError) {
      streamError = { code: 'network', message: err instanceof Error ? err.message : String(err) };
    }
  } finally {
    clearIdleTimer();
    opts.signal?.removeEventListener('abort', onAbort);
  }

  if (aborted || opts.signal?.aborted) {
    throw new AiError('aborted', 'AI 请求已取消');
  }
  if (timedOut || streamError?.code === 'timeout') {
    throw new AiError('timeout', 'AI 响应超时，请稍后重试');
  }
  if (streamError?.code === 'aborted') {
    throw new AiError('aborted', 'AI 请求已取消');
  }
  if (streamError) {
    const canFallback = !firstTokenSeen && (
      streamError.code === 'http_fallback'
      || (streamError.status !== undefined && FALLBACK_STATUSES.has(streamError.status))
    );
    if (canFallback) {
      const fallbackRes = await chat(opts);
      if (fallbackRes.content && !opts.signal?.aborted) opts.onDelta?.(fallbackRes.content);
      return fallbackRes;
    }
    const code = streamError.code === 'http' || streamError.code === 'http_fallback' ? 'http' : 'network';
    const detail = firstTokenSeen && streamError.code === 'http_fallback' && streamError.status === undefined
      ? '流式响应中断，已保留已接收内容'
      : streamError.message;
    const msg = code === 'http'
      ? formatStreamHttpError(streamError.status, detail)
      : (streamError.message ? `网络请求失败：${streamError.message}` : '网络请求失败，请检查网络或代理设置');
    throw new AiError(code, msg, streamError.status);
  }
  if (!content) throw new AiError('empty', 'AI 返回了空内容');

  const promptText = opts.messages.map(m => messageText(m.content)).join('\n');
  const hasReal = reportedUsage !== null && (reportedUsage.input > 0 || reportedUsage.output > 0);
  const usage = hasReal
    ? {
        input: reportedUsage!.input > 0 ? reportedUsage!.input : estimateTokens(promptText),
        output: reportedUsage!.output > 0 ? reportedUsage!.output : estimateTokens(content),
        est: reportedUsage!.input <= 0 || reportedUsage!.output <= 0,
      }
    : { input: estimateTokens(promptText), output: estimateTokens(content), est: true };
  recordUsage(opts.feature, usage);
  return { content, model: router.model, usage };
}
