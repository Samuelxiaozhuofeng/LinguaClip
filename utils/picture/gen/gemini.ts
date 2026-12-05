// 看图学词 Gemini 原生生图适配器（generateContent + IMAGE 模态）与模型列表拉取。
import {
  DEFAULT_LIST_TIMEOUT_MS,
  normalizeGenBaseUrl,
  requestJson,
  resolveImagePayload,
  validateConfigBasic,
  validateGenUrl,
} from './http';
import { GenError, type GenCallOptions, type GenConfig, type GenImageResult } from './types';

export const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export function resolveGeminiBaseUrl(baseUrl?: string): string {
  const base = normalizeGenBaseUrl(baseUrl) || DEFAULT_GEMINI_BASE;
  return base.replace(/\/openai$/, '');
}

interface RawGeminiPart {
  inlineData?: { data?: unknown; mimeType?: unknown };
  inline_data?: { data?: unknown; mime_type?: unknown };
}

interface RawGeminiResponse {
  promptFeedback?: { blockReason?: unknown };
  candidates?: {
    finishReason?: unknown;
    content?: { parts?: RawGeminiPart[] };
  }[];
}

export function buildGeminiImageRequest(config: GenConfig, prompt: string): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  validateConfigBasic(config, true);
  if (!prompt.trim()) {
    throw new GenError('rejected', 'gen_need_prompt');
  }
  const base = resolveGeminiBaseUrl(config.baseUrl);
  const model = config.model.trim().replace(/^models\//, '');
  const url = validateGenUrl(`${base}/models/${encodeURIComponent(model)}:generateContent`, config.apiKey);

  const generationConfig: Record<string, unknown> = {
    responseModalities: ['IMAGE', 'TEXT'],
  };
  const size = config.size?.trim();
  if (size && /^\d+:\d+$/.test(size)) {
    generationConfig.imageConfig = { aspectRatio: size };
  }

  return {
    url,
    headers: {
      'x-goog-api-key': config.apiKey,
      'Content-Type': 'application/json',
    },
    body: {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig,
    },
  };
}

export async function generateGeminiImage(
  config: GenConfig,
  prompt: string,
  opts: GenCallOptions = {},
): Promise<GenImageResult> {
  const req = buildGeminiImageRequest(config, prompt);
  const json = await requestJson<RawGeminiResponse>(
    req.url,
    { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) },
    { ...opts, apiKey: config.apiKey },
  );

  for (const cand of json?.candidates ?? []) {
    for (const part of cand?.content?.parts ?? []) {
      const inline = part?.inlineData ?? part?.inline_data;
      const data = typeof inline?.data === 'string' ? inline.data : '';
      if (!data.trim()) continue;
      const mimeRaw = (part?.inlineData?.mimeType ?? part?.inline_data?.mime_type);
      const mime = typeof mimeRaw === 'string' && mimeRaw.trim() ? mimeRaw.trim() : 'image/png';
      return resolveImagePayload({ b64: data, mime }, { ...opts, apiKey: config.apiKey });
    }
  }

  const blocked = json?.promptFeedback?.blockReason
    || json?.candidates?.some(c => c?.finishReason === 'SAFETY' || c?.finishReason === 'IMAGE_SAFETY');
  if (blocked) {
    throw new GenError('rejected', 'gen_gemini_safety');
  }
  throw new GenError('unknown', 'gen_no_image');
}

interface RawGeminiModelsResponse {
  models?: { name?: unknown }[];
}

/** 拉取 Gemini 原生模型列表（不过滤生图模型）。 */
export async function listGeminiModels(
  config: Pick<GenConfig, 'baseUrl' | 'apiKey'>,
  opts: GenCallOptions = {},
): Promise<string[]> {
  validateConfigBasic({ apiKey: config.apiKey, model: '' }, false);
  const base = resolveGeminiBaseUrl(config.baseUrl);
  const json = await requestJson<RawGeminiModelsResponse>(
    `${base}/models`,
    { method: 'GET', headers: { 'x-goog-api-key': config.apiKey } },
    { ...opts, apiKey: config.apiKey, defaultTimeoutMs: opts.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS },
  );
  const ids = (json?.models ?? [])
    .map(m => (typeof m?.name === 'string' ? m.name.trim().replace(/^models\//, '') : ''))
    .filter(Boolean);
  return [...new Set(ids)].sort();
}
