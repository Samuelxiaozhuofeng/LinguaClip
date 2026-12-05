// 看图学词 AI 生图适配器的统一类型、错误分类与协议契约。

export type GenProtocol = 'openai' | 'gemini' | 'chat' | 'dashscope' | 'flux' | 'minimax';

export type GenLevel = 'daily' | 'advanced';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GenConfig {
  protocol: GenProtocol;
  baseUrl?: string;
  apiKey: string;
  model: string;
  size?: string;
  /** OpenAI 兼容口是否显式传 response_format；默认 false（避免 gpt-image 等新模型 400）。 */
  sendResponseFormat?: boolean;
  /** 服务商预设标识，用于匹配怪癖表（如 volcengine / seedream / siliconflow / xai）。 */
  preset?: string;
  /** 通义万相强制走异步或同步（未设时按模型名自动识别）。 */
  dashscopeAsync?: boolean;
}

export interface GenImageResult {
  bytes: Uint8Array;
  mime: string;
}

export interface GenTaskRef {
  taskId?: string;
  pollUrl?: string;
}

export type GenSubmitResult =
  | ({ done: true } & GenImageResult)
  | ({ done: false } & GenTaskRef);

export type GenPollResult =
  | { done: false }
  | ({ done: true } & GenImageResult);

/**
 * 生图错误两分法（docs/picture.md §2.3）：
 * - rejected：提交即被拒（本地校验失败、HTTP 4xx、内容审核拒绝），可安全删记录不提示计费
 * - unknown：受理情况未知（网络错、超时、HTTP 5xx、取图失败），绝不自动重发以免重复扣费
 */
export type GenErrorKind = 'rejected' | 'unknown';

export type GenErrorCode =
  | 'gen_need_url'
  | 'gen_invalid_url'
  | 'gen_url_no_host'
  | 'gen_lan_unsupported'
  | 'gen_https_required'
  | 'gen_bad_protocol'
  | 'gen_need_key'
  | 'gen_bad_key'
  | 'gen_need_model'
  | 'gen_need_prompt'
  | 'gen_cancelled_before_send'
  | 'gen_aborted'
  | 'gen_timeout'
  | 'gen_network'
  | 'gen_http'
  | 'gen_bad_json'
  | 'gen_missing_url'
  | 'gen_download_http'
  | 'gen_empty_image'
  | 'gen_non_image'
  | 'gen_invalid_base64'
  | 'gen_no_image'
  | 'gen_gemini_safety'
  | 'gen_async_no_task'
  | 'gen_async_missing_poll'
  | 'gen_provider_rejected'
  | 'gen_poll_timeout'
  | 'gen_unsupported_protocol'
  | 'gen_poll_unsupported';

export const GEN_ERR_PREFIX = 'pic_err:';

export function formatGenErrorCode(
  code: GenErrorCode,
  opts?: { status?: number; detail?: string },
): string {
  const detail = opts?.detail?.trim();
  if (opts?.status !== undefined) {
    return detail ? `${GEN_ERR_PREFIX}${code}:${opts.status}:${detail}` : `${GEN_ERR_PREFIX}${code}:${opts.status}`;
  }
  return detail ? `${GEN_ERR_PREFIX}${code}:${detail}` : `${GEN_ERR_PREFIX}${code}`;
}

export class GenError extends Error {
  readonly kind: GenErrorKind;
  readonly code: GenErrorCode;
  readonly status?: number;
  readonly detail?: string;

  constructor(
    kind: GenErrorKind,
    code: GenErrorCode,
    opts?: { status?: number; detail?: string },
  ) {
    super(formatGenErrorCode(code, opts));
    this.name = 'GenError';
    this.kind = kind;
    this.code = code;
    if (opts?.status !== undefined) this.status = opts.status;
    if (opts?.detail?.trim()) this.detail = opts.detail.trim();
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface GenCallOptions {
  fetch?: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface GenPollOptions extends GenCallOptions {
  pollIntervalMs?: number;
  maxPolls?: number;
}

export interface GenProtocolMeta {
  protocol: GenProtocol;
  defaultBaseUrl: string;
  supportsModels: boolean;
  isAsync: boolean;
}
