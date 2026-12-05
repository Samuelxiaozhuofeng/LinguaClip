// 看图学词生图网络请求封装：URL 白名单校验、密钥脱敏、超时与错误归类、图片字节即时下载。
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import {
  GenError,
  type FetchLike,
  type GenCallOptions,
  type GenConfig,
  type GenImageResult,
} from './types';

export const DEFAULT_GEN_TIMEOUT_MS = 180_000;
export const DEFAULT_LIST_TIMEOUT_MS = 30_000;
const BAD_KEY_RE = /[^\x21-\x7e]/;

/** 剥离异常与返回文本中的 API Key 与常见查询密钥，防止泄漏到 UI 或日志。 */
export function redactKey(text: string, apiKey?: string): string {
  let out = String(text || '');
  const k = apiKey?.trim();
  if (k) {
    out = out.split(k).join('[REDACTED]');
    const enc = encodeURIComponent(k);
    if (enc && enc !== k) out = out.split(enc).join('[REDACTED]');
  }
  out = out.replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]');
  return out;
}

export function normalizeGenBaseUrl(raw?: string): string {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

function isLanHostname(host: string): boolean {
  if (host === '0.0.0.0' || host === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  if ((host.length > 6 && host.endsWith('.local') && !host.startsWith('.'))
    || (host.length > 4 && host.endsWith('.lan') && !host.startsWith('.'))) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isAllowedHttpHost(host: string): boolean {
  if (host === '127.0.0.1' || host === 'localhost') return true;
  return host.length > 7 && host.endsWith('.ts.net') && !host.startsWith('.');
}

/**
 * 校验请求地址：仅放行 https:// 与本机 http://127.0.0.1 / localhost / *.ts.net。
 * 局域网 http 地址直接拒绝并提示「本期不支持局域网地址」。
 */
export function validateGenUrl(rawUrl: string, apiKey?: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    throw new GenError('rejected', 'gen_need_url');
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new GenError('rejected', 'gen_invalid_url', { detail: redactKey(trimmed, apiKey) });
  }
  if (!u.hostname) {
    throw new GenError('rejected', 'gen_url_no_host');
  }
  if (u.protocol === 'https:') return u.toString();
  if (u.protocol === 'http:') {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (isAllowedHttpHost(host)) return u.toString();
    if (isLanHostname(host)) {
      throw new GenError('rejected', 'gen_lan_unsupported');
    }
    throw new GenError('rejected', 'gen_https_required');
  }
  throw new GenError('rejected', 'gen_bad_protocol', { detail: u.protocol });
}

export function validateConfigBasic(
  config: Pick<GenConfig, 'apiKey' | 'model'>,
  requireModel = true,
): void {
  const key = config.apiKey ?? '';
  if (!key.trim()) {
    throw new GenError('rejected', 'gen_need_key');
  }
  if (BAD_KEY_RE.test(key)) {
    throw new GenError('rejected', 'gen_bad_key');
  }
  if (requireModel && !config.model?.trim()) {
    throw new GenError('rejected', 'gen_need_model');
  }
}

export function decodeBase64Bytes(raw: string): Uint8Array {
  let s = raw.trim();
  const comma = s.indexOf(',');
  if (s.startsWith('data:') && comma >= 0) {
    s = s.slice(comma + 1);
  }
  s = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4;
  if (pad === 2) s += '==';
  else if (pad === 3) s += '=';
  else if (pad === 1) throw new Error('invalid base64 length');

  const atobFn = (globalThis as { atob?: (v: string) => string }).atob;
  if (typeof atobFn === 'function') {
    const bin = atobFn(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  const Buf = (globalThis as { Buffer?: { from(v: string, enc: string): Uint8Array } }).Buffer;
  if (Buf) return new Uint8Array(Buf.from(s, 'base64'));
  throw new Error('no base64 decoder available');
}

export function detectImageMime(bytes: Uint8Array, fallback = 'image/png'): string {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  return fallback;
}

export function parseDataImageUrl(url: string): GenImageResult | null {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+)(?:;[a-zA-Z0-9.=+-]+)*;base64,([A-Za-z0-9+/=_\-\s]+)$/i.exec(url.trim());
  if (!m) return null;
  try {
    const bytes = decodeBase64Bytes(m[2]);
    if (bytes.byteLength === 0) return null;
    const declared = m[1].toLowerCase();
    return { bytes, mime: detectImageMime(bytes, declared) };
  } catch {
    return null;
  }
}

const isAbortErr = (err: unknown): boolean => err instanceof Error && err.name === 'AbortError';
const isTimeoutErr = (err: unknown): boolean => err instanceof Error && err.name === 'TimeoutError';

function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  isTimedOut: () => boolean,
  isExternalAborted: () => boolean,
): Promise<T> {
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (isExternalAborted()) reject(new GenError('unknown', 'gen_aborted'));
      else if (isTimedOut()) reject(new GenError('unknown', 'gen_timeout'));
      else reject(new GenError('unknown', 'gen_aborted'));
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

function extractApiErrorDetail(rawText: string, apiKey?: string): string {
  const cleaned = rawText.replace(/\s*data:\s*\[DONE\]\s*$/, '').trim();
  if (!cleaned) return '';
  try {
    const j = JSON.parse(cleaned) as Record<string, unknown>;
    const errObj = j?.error as Record<string, unknown> | string | undefined;
    const baseResp = j?.base_resp as Record<string, unknown> | undefined;
    const rawMsg =
      (typeof errObj === 'string' ? errObj : typeof errObj?.message === 'string' ? errObj.message : '')
      || (typeof j?.message === 'string' ? j.message : '')
      || (typeof baseResp?.status_msg === 'string' ? baseResp.status_msg : '');
    if (rawMsg) return redactKey(rawMsg, apiKey).slice(0, 200);
  } catch { /* fall through */ }
  return redactKey(cleaned, apiKey).slice(0, 200);
}

export async function runWithAbort<T>(
  work: (signal: AbortSignal) => Promise<T>,
  opts: GenCallOptions & { apiKey?: string; defaultTimeoutMs?: number } = {},
): Promise<T> {
  if (opts.signal?.aborted) {
    throw new GenError('rejected', 'gen_cancelled_before_send');
  }
  const timeoutMs = opts.timeoutMs ?? opts.defaultTimeoutMs ?? DEFAULT_GEN_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const onExternal = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternal, { once: true });
  const timer = timeoutMs > 0
    ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs)
    : null;
  try {
    return await raceAbort(
      work(controller.signal),
      controller.signal,
      () => timedOut,
      () => !!opts.signal?.aborted,
    );
  } catch (err) {
    if (err instanceof GenError) throw err;
    if (opts.signal?.aborted) throw new GenError('unknown', 'gen_aborted');
    if (timedOut || isTimeoutErr(err)) throw new GenError('unknown', 'gen_timeout');
    if (isAbortErr(err)) throw new GenError('unknown', 'gen_aborted');
    const detail = redactKey(err instanceof Error ? err.message : String(err), opts.apiKey);
    throw new GenError('unknown', 'gen_network', detail ? { detail } : undefined);
  } finally {
    if (timer !== null) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onExternal);
  }
}

export async function requestJson<T>(
  rawUrl: string,
  init: RequestInit,
  opts: GenCallOptions & { apiKey?: string; defaultTimeoutMs?: number } = {},
): Promise<T> {
  const url = validateGenUrl(rawUrl, opts.apiKey);
  const fetcher: FetchLike = opts.fetch ?? (tauriFetch as unknown as FetchLike);

  return runWithAbort(async (signal) => {
    const res = await fetcher(url, { ...init, signal });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const detail = extractApiErrorDetail(text, opts.apiKey);
      const kind = res.status >= 400 && res.status < 500 ? 'rejected' : 'unknown';
      throw new GenError(kind, 'gen_http', { status: res.status, ...(detail ? { detail } : {}) });
    }
    const cleaned = text.replace(/\s*data:\s*\[DONE\]\s*$/, '').trim();
    try {
      return JSON.parse(cleaned) as T;
    } catch {
      throw new GenError('unknown', 'gen_bad_json');
    }
  }, opts);
}

/** 立即将图片 URL（或 data: URL）下载成字节数组。失败统一归类为 unknown（已生图）。 */
export async function downloadImageUrl(
  rawUrl: string,
  opts: GenCallOptions & { apiKey?: string } = {},
): Promise<GenImageResult> {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    throw new GenError('unknown', 'gen_missing_url');
  }
  const inline = parseDataImageUrl(trimmed);
  if (inline) return inline;

  const url = validateGenUrl(trimmed, opts.apiKey);
  const fetcher: FetchLike = opts.fetch ?? (tauriFetch as unknown as FetchLike);

  return runWithAbort(async (signal) => {
    const res = await fetcher(url, { method: 'GET', signal });
    if (!res.ok) {
      throw new GenError('unknown', 'gen_download_http', { status: res.status });
    }
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0) {
      throw new GenError('unknown', 'gen_empty_image');
    }
    const ct = res.headers?.get?.('content-type')?.split(';')[0]?.trim().toLowerCase();
    const sniffed = detectImageMime(bytes, '');
    if (!sniffed && ct && (ct.startsWith('text/') || ct === 'application/json' || ct === 'application/xml')) {
      throw new GenError('unknown', 'gen_non_image', { detail: ct });
    }
    const validCt = ct && ct.startsWith('image/') ? ct : undefined;
    return { bytes, mime: sniffed || validCt || 'image/png' };
  }, { ...opts, defaultTimeoutMs: opts.timeoutMs ?? 60_000 });
}

export async function resolveImagePayload(
  payload: { b64?: string; url?: string; mime?: string },
  opts: GenCallOptions & { apiKey?: string } = {},
): Promise<GenImageResult> {
  if (payload.b64 && payload.b64.trim()) {
    try {
      const bytes = decodeBase64Bytes(payload.b64);
      if (bytes.byteLength > 0) {
        return { bytes, mime: detectImageMime(bytes, payload.mime || 'image/png') };
      }
    } catch {
      throw new GenError('unknown', 'gen_invalid_base64');
    }
  }
  if (payload.url && payload.url.trim()) {
    return downloadImageUrl(payload.url, opts);
  }
  throw new GenError('unknown', 'gen_no_image');
}
