// 看图学词错误码编解码与本地化显示（存错误码进记录，界面按当前语言格式化，兼容老记录的中文报错原文）。
import { AiError, type AiErrorKind } from '../aiClient';
import { t, type DictKey } from '../i18n';
import { formatGenErrorCode, type GenErrorCode } from './gen/types';

export type PicErrCode =
  | GenErrorCode
  | 'gen_unknown'
  | 'gen_save_failed'
  | 'gen_need_config'
  | 'gen_need_topic'
  | 'gen_poll_need_config'
  | 'vision_no_config'
  | 'vision_bad_json'
  | 'vision_bad_boxes'
  | 'vision_empty';

const PIC_PREFIX = 'pic_err:';
const AI_PREFIX = 'ai_err:';

export function encodePicErr(code: PicErrCode, detail?: string): string {
  const clean = detail?.trim();
  return clean ? `${PIC_PREFIX}${code}:${clean}` : `${PIC_PREFIX}${code}`;
}

export function encodeAiErr(err: AiError): string {
  const kind: AiErrorKind = err.kind ?? err.code;
  const detail = err.detail?.trim() ?? '';
  if (kind === 'http') {
    if (err.status === undefined) return `${AI_PREFIX}http`;
    return detail ? `${AI_PREFIX}http:${err.status}:${detail}` : `${AI_PREFIX}http:${err.status}`;
  }
  if (kind === 'network') {
    return detail ? `${AI_PREFIX}network:${detail}` : `${AI_PREFIX}network`;
  }
  return `${AI_PREFIX}${kind}`;
}

export function encodePictureError(err: unknown): string {
  if (err instanceof AiError) return encodeAiErr(err);
  if (err && typeof err === 'object' && (err as { name?: string }).name === 'GenError') {
    const g = err as { code?: GenErrorCode; status?: number; detail?: string };
    if (g.code) return formatGenErrorCode(g.code, { status: g.status, detail: g.detail });
  }
  if (err && typeof err === 'object' && (err as { name?: string }).name === 'PictureVisionError') {
    const code = (err as { code?: string }).code;
    if (code === 'no_config' || code === 'bad_json' || code === 'bad_boxes' || code === 'empty') {
      return encodePicErr(`vision_${code}` as PicErrCode);
    }
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

type TranslateFn = (key: DictKey, vars?: Record<string, string | number>) => string;

type SimplePicErrCode = Exclude<
  PicErrCode,
  | 'gen_save_failed'
  | 'gen_invalid_url'
  | 'gen_bad_protocol'
  | 'gen_network'
  | 'gen_http'
  | 'gen_download_http'
  | 'gen_non_image'
  | 'gen_async_no_task'
  | 'gen_async_missing_poll'
  | 'gen_provider_rejected'
  | 'gen_unsupported_protocol'
  | 'gen_poll_unsupported'
>;

const PIC_KEYS: Record<SimplePicErrCode, DictKey> = {
  gen_unknown: 'picture.err.genUnknown',
  gen_poll_timeout: 'picture.err.genPollTimeout',
  gen_need_config: 'picture.err.genNeedConfig',
  gen_need_topic: 'picture.err.genNeedTopic',
  gen_poll_need_config: 'picture.err.genPollNeedConfig',
  gen_need_url: 'picture.err.genNeedUrl',
  gen_url_no_host: 'picture.err.genUrlNoHost',
  gen_lan_unsupported: 'picture.err.genLanUnsupported',
  gen_https_required: 'picture.err.genHttpsRequired',
  gen_need_key: 'picture.err.genNeedKey',
  gen_bad_key: 'picture.err.genBadKey',
  gen_need_model: 'picture.err.genNeedModel',
  gen_need_prompt: 'picture.err.genNeedPrompt',
  gen_cancelled_before_send: 'picture.err.genCancelled',
  gen_aborted: 'picture.err.genAborted',
  gen_timeout: 'picture.err.genTimeout',
  gen_bad_json: 'picture.err.genBadJson',
  gen_missing_url: 'picture.err.genMissingUrl',
  gen_empty_image: 'picture.err.genEmptyImage',
  gen_invalid_base64: 'picture.err.genInvalidBase64',
  gen_no_image: 'picture.err.genNoImage',
  gen_gemini_safety: 'picture.err.genGeminiSafety',
  vision_no_config: 'picture.err.visionNoConfig',
  vision_bad_json: 'picture.err.visionBadJson',
  vision_bad_boxes: 'picture.err.visionBadBoxes',
  vision_empty: 'picture.err.visionEmpty',
};

const PIC_DETAIL_KEYS: Partial<Record<PicErrCode, { base: DictKey; detail: DictKey }>> = {
  gen_save_failed: { base: 'picture.err.genSaveFailed', detail: 'picture.err.genSaveFailedDetail' },
  gen_invalid_url: { base: 'picture.err.genInvalidUrl', detail: 'picture.err.genInvalidUrlDetail' },
  gen_bad_protocol: { base: 'picture.err.genBadProtocol', detail: 'picture.err.genBadProtocolDetail' },
  gen_network: { base: 'picture.err.genNetwork', detail: 'picture.err.genNetworkDetail' },
  gen_non_image: { base: 'picture.err.genNonImage', detail: 'picture.err.genNonImageDetail' },
  gen_async_no_task: { base: 'picture.err.genAsyncNoTask', detail: 'picture.err.genAsyncNoTaskDetail' },
  gen_async_missing_poll: { base: 'picture.err.genAsyncMissingPoll', detail: 'picture.err.genAsyncMissingPollDetail' },
  gen_provider_rejected: { base: 'picture.err.genProviderRejected', detail: 'picture.err.genProviderRejectedDetail' },
  gen_unsupported_protocol: { base: 'picture.err.genUnsupportedProtocol', detail: 'picture.err.genUnsupportedProtocolDetail' },
  gen_poll_unsupported: { base: 'picture.err.genPollUnsupported', detail: 'picture.err.genPollUnsupportedDetail' },
};

const AI_SIMPLE_KEYS: Partial<Record<AiErrorKind, DictKey>> = {
  no_config: 'picture.err.aiNoConfig',
  vision_no_config: 'picture.err.visionNoConfig',
  daily_cap: 'picture.err.aiDailyCap',
  aborted: 'picture.err.aiAborted',
  timeout: 'picture.err.aiTimeout',
  bad_json: 'picture.err.aiBadJson',
  empty: 'picture.err.aiEmpty',
};

function formatAiHttp(rest: string, tr: TranslateFn): string {
  if (!rest) return tr('picture.err.aiHttpFallback');
  const colon = rest.indexOf(':');
  const statusStr = colon >= 0 ? rest.slice(0, colon) : rest;
  const detail = colon >= 0 ? rest.slice(colon + 1).trim() : '';
  const status = Number(statusStr);
  if (!Number.isFinite(status) || status <= 0) return tr('picture.err.aiHttpFallback');
  let base: string;
  if (status === 401 || status === 403) base = tr('picture.err.aiHttpAuth', { status });
  else if (status === 404) base = tr('picture.err.aiHttpNotFound', { status });
  else if (status === 429) base = tr('picture.err.aiHttpRate', { status });
  else if (status >= 500) base = tr('picture.err.aiHttpServer', { status });
  else base = tr('picture.err.aiHttpOther', { status });
  return detail ? tr('picture.err.withDetail', { msg: base, detail }) : base;
}

function formatGenHttp(rest: string, tr: TranslateFn): string {
  if (!rest) return tr('picture.err.genHttpFallback');
  const colon = rest.indexOf(':');
  const statusStr = colon >= 0 ? rest.slice(0, colon) : rest;
  const detail = colon >= 0 ? rest.slice(colon + 1).trim() : '';
  const status = Number(statusStr);
  if (!Number.isFinite(status) || status <= 0) return tr('picture.err.genHttpFallback');
  let base: string;
  if (status === 401 || status === 403) base = tr('picture.err.genHttpAuth', { status });
  else if (status === 404) base = tr('picture.err.genHttpNotFound', { status });
  else if (status === 429) base = tr('picture.err.genHttpRate', { status });
  else if (status >= 400 && status < 500) base = tr('picture.err.genHttpRejected', { status });
  else base = tr('picture.err.genHttpServer', { status });
  return detail ? tr('picture.err.withDetail', { msg: base, detail }) : base;
}

export function formatPictureError(raw: unknown, tr: TranslateFn = t): string {
  if (raw === null || raw === undefined) return '';
  const encoded = typeof raw === 'string' ? raw : encodePictureError(raw);
  if (!encoded) return '';

  if (encoded.startsWith(PIC_PREFIX)) {
    const body = encoded.slice(PIC_PREFIX.length);
    const colon = body.indexOf(':');
    const code = (colon >= 0 ? body.slice(0, colon) : body) as PicErrCode;
    const detail = colon >= 0 ? body.slice(colon + 1).trim() : '';
    if (code === 'gen_http') return formatGenHttp(detail, tr);
    if (code === 'gen_download_http') {
      const status = Number(detail.split(':')[0]);
      return Number.isFinite(status) && status > 0
        ? tr('picture.err.genDownloadHttp', { status })
        : tr('picture.err.genDownloadFailed');
    }
    const detailKeys = PIC_DETAIL_KEYS[code];
    if (detailKeys) {
      return detail ? tr(detailKeys.detail, { detail }) : tr(detailKeys.base);
    }
    const key = PIC_KEYS[code as SimplePicErrCode];
    if (key) return tr(key);
    return encoded;
  }

  if (encoded.startsWith(AI_PREFIX)) {
    const body = encoded.slice(AI_PREFIX.length);
    const colon = body.indexOf(':');
    const kind = (colon >= 0 ? body.slice(0, colon) : body) as AiErrorKind;
    const rest = colon >= 0 ? body.slice(colon + 1) : '';
    if (kind === 'http') return formatAiHttp(rest, tr);
    if (kind === 'network') {
      const detail = rest.trim();
      return detail
        ? tr('picture.err.aiNetworkDetail', { detail })
        : tr('picture.err.aiNetwork');
    }
    const key = AI_SIMPLE_KEYS[kind];
    if (key) return tr(key);
    return encoded;
  }

  // Raw import errors from Rust / clipboard decoding (`picture:too_large`, `picture:bad_base64:…`, …).
  if (encoded.startsWith('picture:')) {
    const code = encoded.slice('picture:'.length).split(':')[0];
    if (code === 'too_large') return tr('picture.err.importTooLarge');
    if (code === 'missing_source') return tr('picture.err.importMissing');
    if (code === 'io') return tr('picture.err.importIo');
    if (code === 'heic_unsupported') return tr('picture.heicWinErr');
    if (['bad_base64', 'no_base64', 'decode', 'empty', 'empty_dimensions', 'heic'].includes(code)) return tr('picture.err.importBadImage');
  }

  // Legacy stored strings (e.g. old Chinese records) pass through as-is.
  return encoded;
}
