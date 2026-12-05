// 看图学词 MiniMax image_generation 生图适配器（固定 response_format: base64）。
import {
  normalizeGenBaseUrl,
  redactKey,
  requestJson,
  resolveImagePayload,
  validateConfigBasic,
  validateGenUrl,
} from './http';
import { GenError, type GenCallOptions, type GenConfig, type GenImageResult } from './types';

export const DEFAULT_MINIMAX_BASE = 'https://api.minimaxi.com/v1';

interface RawMinimaxResponse {
  data?:
    | { image_base64?: unknown; image_urls?: unknown }
    | { b64_json?: unknown; image_base64?: unknown; url?: unknown }[];
  base_resp?: { status_code?: unknown; status_msg?: unknown };
}

function parseMinimaxSize(size?: string): Record<string, unknown> {
  const s = size?.trim();
  if (!s) return {};
  if (/^\d+:\d+$/.test(s)) return { aspect_ratio: s };
  const wh = /^(\d+)\s*[x*]\s*(\d+)$/i.exec(s);
  if (wh) return { width: Number(wh[1]), height: Number(wh[2]) };
  return {};
}

export function buildMinimaxImageRequest(config: GenConfig, prompt: string): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  validateConfigBasic(config, true);
  if (!prompt.trim()) {
    throw new GenError('rejected', 'gen_need_prompt');
  }
  const base = normalizeGenBaseUrl(config.baseUrl) || DEFAULT_MINIMAX_BASE;
  const rawUrl = base.endsWith('/image_generation') ? base : `${base}/image_generation`;
  const url = validateGenUrl(rawUrl, config.apiKey);

  return {
    url,
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: {
      model: config.model.trim(),
      prompt,
      response_format: 'base64',
      n: 1,
      ...parseMinimaxSize(config.size),
    },
  };
}

export async function generateMinimaxImage(
  config: GenConfig,
  prompt: string,
  opts: GenCallOptions = {},
): Promise<GenImageResult> {
  const req = buildMinimaxImageRequest(config, prompt);
  const json = await requestJson<RawMinimaxResponse>(
    req.url,
    { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) },
    { ...opts, apiKey: config.apiKey },
  );

  const code = json?.base_resp?.status_code;
  if (typeof code === 'number' && code !== 0) {
    const rawMsg = typeof json.base_resp?.status_msg === 'string' ? json.base_resp.status_msg : '';
    const msg = redactKey(rawMsg, config.apiKey);
    const detail = msg ? `MiniMax (${code}: ${msg})` : `MiniMax (${code})`;
    throw new GenError('rejected', 'gen_provider_rejected', { detail });
  }

  const data = json?.data;
  if (Array.isArray(data)) {
    const first = data[0];
    const b64 = typeof first?.b64_json === 'string'
      ? first.b64_json
      : (typeof first?.image_base64 === 'string' ? first.image_base64 : undefined);
    const url = typeof first?.url === 'string' ? first.url : undefined;
    return resolveImagePayload({ b64, url }, { ...opts, apiKey: config.apiKey });
  }

  const b64Arr = Array.isArray(data?.image_base64) ? data.image_base64 : undefined;
  const urlArr = Array.isArray(data?.image_urls) ? data.image_urls : undefined;
  const b64 = typeof b64Arr?.[0] === 'string' ? b64Arr[0] : undefined;
  const url = typeof urlArr?.[0] === 'string' ? urlArr[0] : undefined;
  return resolveImagePayload({ b64, url }, { ...opts, apiKey: config.apiKey });
}
