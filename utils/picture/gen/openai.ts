// 看图学词 OpenAI 兼容生图适配器（含服务商怪癖表：Seedream、硅基流动、xAI）与模型列表拉取。
import {
  DEFAULT_LIST_TIMEOUT_MS,
  normalizeGenBaseUrl,
  requestJson,
  resolveImagePayload,
  validateConfigBasic,
  validateGenUrl,
} from './http';
import { GenError, type GenCallOptions, type GenConfig, type GenImageResult } from './types';

export const DEFAULT_OPENAI_IMAGE_BASE = 'https://api.openai.com/v1';

export interface OpenAiImageQuirk {
  id: 'volcengine' | 'siliconflow' | 'xai' | 'default';
  sizeField: 'size' | 'image_size';
  omitSize?: boolean;
  extraBody?: Record<string, unknown>;
}

const QUIRK_TABLE: Record<OpenAiImageQuirk['id'], OpenAiImageQuirk> = {
  volcengine: { id: 'volcengine', sizeField: 'size', extraBody: { watermark: false } },
  siliconflow: { id: 'siliconflow', sizeField: 'image_size' },
  xai: { id: 'xai', sizeField: 'size', omitSize: true },
  default: { id: 'default', sizeField: 'size' },
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 根据服务商预设、接口地址或模型前缀匹配 OpenAI 兼容生图怪癖。 */
export function resolveOpenAiImageQuirks(
  baseUrl?: string,
  preset?: string,
  model?: string,
): OpenAiImageQuirk {
  const p = (preset ?? '').trim().toLowerCase();
  const host = hostOf(normalizeGenBaseUrl(baseUrl));
  const m = (model ?? '').trim().toLowerCase();

  if (
    p === 'volcengine' || p === 'seedream' || p === 'ark'
    || /(?:^|\.)volces\.com$|(?:^|\.)volcengine\.com$/i.test(host)
    || m.startsWith('ep-')
    || m.includes('seedream')
  ) {
    return QUIRK_TABLE.volcengine;
  }
  if (p === 'siliconflow' || /(?:^|\.)siliconflow\.(?:cn|com)$/i.test(host)) {
    return QUIRK_TABLE.siliconflow;
  }
  if (p === 'xai' || /(?:^|\.)x\.ai$/i.test(host)) {
    return QUIRK_TABLE.xai;
  }
  return QUIRK_TABLE.default;
}

export function resolveOpenAiImageUrl(baseUrl?: string): string {
  const base = normalizeGenBaseUrl(baseUrl) || DEFAULT_OPENAI_IMAGE_BASE;
  return base.endsWith('/images/generations') ? base : `${base}/images/generations`;
}

export function buildOpenAiImageRequest(config: GenConfig, prompt: string): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  validateConfigBasic(config, true);
  if (!prompt.trim()) {
    throw new GenError('rejected', 'gen_need_prompt');
  }
  const url = validateGenUrl(resolveOpenAiImageUrl(config.baseUrl), config.apiKey);
  const model = config.model.trim();
  const quirk = resolveOpenAiImageQuirks(url, config.preset, model);

  const body: Record<string, unknown> = {
    model,
    prompt,
    n: 1,
    ...quirk.extraBody,
  };

  const size = config.size?.trim();
  if (size && !quirk.omitSize) {
    body[quirk.sizeField] = size;
  }
  if (config.sendResponseFormat === true) {
    body.response_format = 'b64_json';
  }

  return {
    url,
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body,
  };
}

interface RawOpenAiImageItem {
  b64_json?: unknown;
  url?: unknown;
}

interface RawOpenAiImageResponse {
  data?: RawOpenAiImageItem[];
  images?: RawOpenAiImageItem[];
}

export async function generateOpenAiImage(
  config: GenConfig,
  prompt: string,
  opts: GenCallOptions = {},
): Promise<GenImageResult> {
  const req = buildOpenAiImageRequest(config, prompt);
  const json = await requestJson<RawOpenAiImageResponse>(
    req.url,
    { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) },
    { ...opts, apiKey: config.apiKey },
  );

  const item = json?.data?.[0] ?? json?.images?.[0];
  const b64 = typeof item?.b64_json === 'string' ? item.b64_json : undefined;
  const url = typeof item?.url === 'string' ? item.url : undefined;

  return resolveImagePayload({ b64, url }, { ...opts, apiKey: config.apiKey });
}

interface RawModelsResponse {
  data?: { id?: unknown }[];
}

/** 拉取 OpenAI 兼容服务商的完整模型列表（不过滤生图模型）。 */
export async function listOpenAiModels(
  config: Pick<GenConfig, 'baseUrl' | 'apiKey'>,
  opts: GenCallOptions = {},
): Promise<string[]> {
  validateConfigBasic({ apiKey: config.apiKey, model: '' }, false);
  const rawBase = normalizeGenBaseUrl(config.baseUrl) || DEFAULT_OPENAI_IMAGE_BASE;
  const base = rawBase.replace(/\/images\/generations$/, '');
  const url = `${base}/models`;
  const json = await requestJson<RawModelsResponse>(
    url,
    { method: 'GET', headers: { Authorization: `Bearer ${config.apiKey}` } },
    { ...opts, apiKey: config.apiKey, defaultTimeoutMs: opts.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS },
  );
  const ids = (json?.data ?? [])
    .map(m => (typeof m?.id === 'string' ? m.id.trim().replace(/^models\//, '') : ''))
    .filter(Boolean);
  return [...new Set(ids)].sort();
}
