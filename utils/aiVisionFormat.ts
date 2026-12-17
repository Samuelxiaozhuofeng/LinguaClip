// 多模态识图协议请求组装与响应解析辅助（Gemini 原生与 Anthropic 原生；OpenAI 兼容分支保留在 aiClient.ts）。
import { normalizeBaseUrl } from './aiConfig';
import { getLang } from './i18n';
import type { AiErrorCode, AiErrorKind, ChatContent, ChatMessage, VisionEndpoint } from './aiClient';

// Explicit language first, else the UI language as the switch left it in memory (utils/i18n.ts),
// which is right even when saving the choice to localStorage failed.
export function visionUiLang(explicit?: 'zh' | 'en'): 'zh' | 'en' {
  if (explicit === 'zh' || explicit === 'en') return explicit;
  return getLang();
}

export function visionErrorMeta(
  kind: AiErrorKind,
  lang: 'zh' | 'en',
  opts?: { status?: number; detail?: string },
): { code: AiErrorCode; message: string; status?: number; detail?: string } {
  const status = opts?.status;
  const detail = opts?.detail?.trim() || undefined;
  const zh = lang === 'zh';
  const withDetail = (base: string) => (detail ? `${base}${zh ? '：' : ': '}${detail}` : base);

  switch (kind) {
    case 'vision_no_config':
      return {
        code: 'no_config',
        message: zh
          ? '请先在设置 → AI → 看图学词中配置识图接口与密钥'
          : 'Configure vision in Settings → AI → Picture Words first',
      };
    case 'no_config':
      return {
        code: 'no_config',
        message: zh ? '请先在设置中配置 AI 地址与密钥' : 'Configure AI base URL and API key in Settings first',
      };
    case 'daily_cap':
      return {
        code: 'daily_cap',
        message: zh ? '已达到今日 AI 用量上限' : 'Daily AI usage limit reached',
      };
    case 'aborted':
      return { code: 'aborted', message: zh ? 'AI 请求已取消' : 'AI request cancelled' };
    case 'timeout':
      return {
        code: 'timeout',
        message: zh ? 'AI 响应超时，请稍后重试' : 'AI request timed out — please try again',
      };
    case 'bad_json':
      return {
        code: 'empty',
        message: zh ? 'AI 返回内容无法解析，请稍后重试' : 'Could not parse AI response — please try again',
      };
    case 'empty':
      return { code: 'empty', message: zh ? 'AI 返回了空内容' : 'AI returned an empty response' };
    case 'network':
      return {
        code: 'network',
        detail,
        message: detail
          ? withDetail(zh ? '网络请求失败' : 'Network request failed')
          : (zh ? '网络请求失败，请检查网络或代理设置' : 'Network request failed — check your connection or proxy'),
      };
    case 'stream_interrupted':
      return {
        code: 'http',
        message: zh
          ? '流式响应中断，已保留已接收内容'
          : 'Stream interrupted — received text was kept',
      };
    case 'http': {
      if (status === undefined) {
        return {
          code: 'http',
          detail,
          message: detail
            ? withDetail(zh ? 'AI 请求失败' : 'AI request failed')
            : (zh ? 'AI 请求失败，请稍后重试' : 'AI request failed — please try again'),
        };
      }
      const effectiveDetail = detail && detail !== `HTTP ${status}` ? detail : undefined;
      let base: string;
      if (status === 401 || status === 403) {
        base = zh ? `AI 认证失败（HTTP ${status}），请检查 API Key 或权限` : `AI authentication failed (HTTP ${status}) — check your API key or permissions`;
      } else if (status === 404) {
        base = zh ? `AI 接口或模型不存在（HTTP ${status}），请检查地址和模型名` : `AI endpoint or model not found (HTTP ${status}) — check the URL and model name`;
      } else if (status === 429) {
        base = zh ? `AI 请求过于频繁或额度不足（HTTP ${status}），请稍后重试` : `AI rate limit or quota exceeded (HTTP ${status}) — please try again later`;
      } else if (status >= 500) {
        base = zh ? `AI 服务暂时不可用（HTTP ${status}），请稍后重试` : `AI service temporarily unavailable (HTTP ${status}) — please try again later`;
      } else {
        base = zh ? `AI 请求失败（HTTP ${status}）` : `AI request failed (HTTP ${status})`;
      }
      return {
        code: 'http',
        status,
        detail: effectiveDetail,
        message: effectiveDetail ? `${base}${zh ? '：' : ': '}${effectiveDetail}` : base,
      };
    }
  }
}

export type RawVisionUsage = {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
};

export type BuiltVisionReq = {
  url: string;
  headers: Record<string, string>;
  body: string;
  sentThinking?: boolean; // body carries reasoning_effort: a 400 resends once without it (docs/ai-providers.md)
  parse: (raw: unknown) => { content: string; model: string; usage?: RawVisionUsage };
};

export function messageText(content: ChatContent): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p): p is { type: 'text'; text: string } => !!p && p.type === 'text' && typeof p.text === 'string')
    .map(p => p.text)
    .join('\n');
}

/** Gemini native base URL: strips `/openai` from the OpenAI-compat preset so generateContent never appends after `/openai`. */
export const geminiNativeBaseUrl = (baseUrl: string): string => {
  const clean = normalizeBaseUrl(baseUrl).replace(/\/openai$/i, '');
  return clean || 'https://generativelanguage.googleapis.com/v1beta';
};

/** Gemini native thinking parameter by model family (docs/picture.md §2.1). */
export const geminiThinkingConfig = (model: string): Record<string, unknown> | undefined => {
  const bare = model.trim().replace(/^models\//i, '').toLowerCase();
  if (/gemini-2\.5-pro/i.test(bare)) return undefined;
  if (/gemini-2\.5-flash/i.test(bare)) return { thinkingBudget: 0 };
  if (/gemini-3(?:[.\-]|$)/i.test(bare)) return { thinkingLevel: 'LOW' };
  return undefined;
};

export const redactSecret = (text: string, secret: string): string => {
  if (!text || !secret) return text;
  let out = text.split(secret).join('[REDACTED]');
  const enc = encodeURIComponent(secret);
  if (enc && enc !== secret) out = out.split(enc).join('[REDACTED]');
  return out;
};

export const toOpenAiMessages = (messages: ChatMessage[]) => messages.map(m => {
  if (typeof m.content === 'string') return { role: m.role, content: m.content };
  return {
    role: m.role,
    content: m.content.map(p => (
      p.type === 'text'
        ? { type: 'text', text: p.text }
        : { type: 'image_url', image_url: { url: `data:${p.mimeType};base64,${p.data}` } }
    )),
  };
});

export const readOpenAiContent = (val: unknown): string => {
  if (typeof val === 'string') return val;
  if (!Array.isArray(val)) return '';
  return val
    .map(p => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
    .join('');
};

export function buildGeminiVisionRequest(
  ep: VisionEndpoint,
  messages: ChatMessage[],
  opts: { json?: boolean; responseSchema?: Record<string, unknown>; temperature?: number },
): BuiltVisionReq {
  const cleanModel = ep.model.trim().replace(/^models\//i, '');
  const url = `${geminiNativeBaseUrl(ep.baseUrl)}/models/${encodeURIComponent(cleanModel)}:generateContent`;
  const sysText = messages.filter(m => m.role === 'system').map(m => messageText(m.content)).filter(Boolean).join('\n');
  const contents = messages.filter(m => m.role !== 'system').map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: typeof m.content === 'string'
      ? [{ text: m.content }]
      : m.content.map(p => (p.type === 'text' ? { text: p.text } : { inlineData: { mimeType: p.mimeType, data: p.data } })),
  }));
  const thinkingConfig = geminiThinkingConfig(cleanModel);
  const generationConfig: Record<string, unknown> = {
    ...(typeof opts.temperature === 'number' && Number.isFinite(opts.temperature) ? { temperature: opts.temperature } : {}),
    ...(opts.json ? { responseMimeType: 'application/json' } : {}),
    ...(opts.json && opts.responseSchema ? { responseSchema: opts.responseSchema } : {}),
    ...(thinkingConfig ? { thinkingConfig } : {}),
  };
  const payload: Record<string, unknown> = {
    contents,
    ...(sysText ? { systemInstruction: { parts: [{ text: sysText }] } } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };
  return {
    url,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': ep.apiKey },
    body: JSON.stringify(payload),
    parse: (raw: unknown) => {
      const g = raw as {
        modelVersion?: unknown;
        candidates?: { content?: { parts?: { text?: unknown; thought?: unknown }[] } }[];
        usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown };
      };
      const parts = g?.candidates?.[0]?.content?.parts ?? [];
      const content = parts
        .filter(p => !p?.thought && typeof p?.text === 'string')
        .map(p => p.text as string)
        .join('');
      const um = g?.usageMetadata;
      const usage = um ? { input_tokens: um.promptTokenCount, output_tokens: um.candidatesTokenCount } : undefined;
      return { content, model: typeof g?.modelVersion === 'string' && g.modelVersion.trim() ? g.modelVersion : cleanModel, usage };
    },
  };
}

export function buildAnthropicVisionRequest(
  ep: VisionEndpoint,
  messages: ChatMessage[],
): BuiltVisionReq {
  const model = ep.model.trim();
  const base = normalizeBaseUrl(ep.baseUrl).replace(/\/messages$/i, '') || 'https://api.anthropic.com/v1';
  const sysText = messages.filter(m => m.role === 'system').map(m => messageText(m.content)).filter(Boolean).join('\n');
  const outMessages = messages.filter(m => m.role !== 'system').map(m => ({
    role: m.role,
    content: typeof m.content === 'string'
      ? m.content
      : m.content.map(p => (
        p.type === 'text'
          ? { type: 'text', text: p.text }
          : { type: 'image', source: { type: 'base64', media_type: p.mimeType, data: p.data } }
      )),
  }));
  const payload: Record<string, unknown> = {
    model,
    max_tokens: 8192,
    ...(sysText ? { system: sysText } : {}),
    messages: outMessages,
  };
  return {
    url: `${base}/messages`,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ep.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify(payload),
    parse: (raw: unknown) => {
      const a = raw as { model?: unknown; content?: { type?: unknown; text?: unknown }[]; usage?: RawVisionUsage };
      const content = Array.isArray(a?.content)
        ? a.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text as string).join('')
        : '';
      return { content, model: typeof a?.model === 'string' && a.model.trim() ? a.model : model, usage: a?.usage };
    },
  };
}
