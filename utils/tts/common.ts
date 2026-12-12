// 发音适配器共用工具：URL 白名单校验、密钥脱敏、HTTP 请求、十六进制/base64 解码、PCM 转 WAV 头与 XML 转义。
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { TtsError, type TtsErrorCode, type TtsRequestCtx } from './types';

export const MAX_TTS_TEXT = 300;
const DEFAULT_TIMEOUT_MS = 15_000;

export const EDGE_VOICES: Record<string, string> = {
  en: 'en-US-JennyNeural',
  es: 'es-ES-ElviraNeural',
  fr: 'fr-FR-DeniseNeural',
  de: 'de-DE-KatjaNeural',
  it: 'it-IT-ElsaNeural',
  pt: 'pt-BR-FranciscaNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural',
  zh: 'zh-CN-XiaoxiaoNeural',
  no: 'nb-NO-PernilleNeural',
  nb: 'nb-NO-PernilleNeural',
};

export const LANG_LOCALES: Record<string, string> = {
  en: 'en-US',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  it: 'it-IT',
  pt: 'pt-BR',
  ja: 'ja-JP',
  ko: 'ko-KR',
  zh: 'zh-CN',
  no: 'nb-NO',
  nb: 'nb-NO',
};

export function normLang(lang: string): string {
  return lang.trim().toLowerCase().split(/[-_]/)[0];
}

export function localeFor(lang: string): string {
  return LANG_LOCALES[normLang(lang)] ?? 'en-US';
}

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function clampSpeed(speed: number, min: number, max: number): number {
  if (!Number.isFinite(speed) || speed <= 0) return 1;
  return Math.min(max, Math.max(min, Number(speed.toFixed(2))));
}

export function normalizeTtsText(text: string): string {
  return text.trim().normalize('NFC');
}

export function isTextWithinLimit(text: string): boolean {
  const n = normalizeTtsText(text);
  return n.length > 0 && [...n].length <= MAX_TTS_TEXT;
}

export type UrlCheck = { ok: true; url: string; code?: undefined } | { ok: false; url?: undefined; code: 'lan_http' | 'invalid_url' };

// Only allow https://, or http:// for loopback (127.0.0.1 / localhost) and Tailscale (*.ts.net).
// LAN http:// (e.g. 192.168.x.x) is not in Tauri's http allowlist and is rejected up front.
export function checkTtsUrl(raw: string): UrlCheck {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, code: 'invalid_url' };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, code: 'invalid_url' };
  }
  if (!u.hostname) return { ok: false, code: 'invalid_url' };
  if (u.protocol === 'https:') return { ok: true, url: u.toString() };
  if (u.protocol === 'http:') {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host.endsWith('.ts.net')) {
      return { ok: true, url: u.toString() };
    }
    return { ok: false, code: 'lan_http' };
  }
  return { ok: false, code: 'invalid_url' };
}

export function assertTtsUrl(raw: string): string {
  const res = checkTtsUrl(raw);
  if (res.ok) return res.url;
  if (res.code === 'lan_http') {
    throw new TtsError('lan_http', '暂不支持局域网 http:// 地址，请使用 https://、127.0.0.1 / localhost 或 ts.net');
  }
  throw new TtsError('invalid_url', '接口地址格式不对');
}

export function redactSecret(text: string, secret?: string): string {
  let out = text;
  const k = secret?.trim();
  if (k) {
    out = out.split(k).join('[REDACTED]');
    const enc = encodeURIComponent(k);
    if (enc !== k) out = out.split(enc).join('[REDACTED]');
  }
  // Scrub query-string ?key=... or &key=... defensively.
  return out.replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&apos;')
    .replace(/"/g, '&quot;');
}

export function hexToBytes(hex: string): ArrayBuffer {
  const clean = hex.replace(/\s+/g, '');
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new TtsError('bad_response', '音频十六进制数据无效');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out.buffer;
}

export function base64ToBytes(b64: string): ArrayBuffer {
  const clean = b64.replace(/\s+/g, '');
  if (!clean) throw new TtsError('bad_response', '音频数据为空');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export function bytesToBase64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

// Wraps raw signed 16-bit little-endian PCM in a standard 44-byte RIFF/WAVE header.
export function pcm16ToWav(pcm: Uint8Array, sampleRate = 24000, channels = 1, bitsPerSample = 16): ArrayBuffer {
  const dataLen = pcm.byteLength;
  const buf = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLen, true);
  new Uint8Array(buf, 44).set(pcm);
  return buf;
}

export function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'wav': return 'audio/wav';
    case 'ogg': return 'audio/ogg';
    case 'opus': return 'audio/opus';
    case 'flac': return 'audio/flac';
    case 'm4a':
    case 'aac': return 'audio/mp4';
    case 'webm': return 'audio/webm';
    default: return 'audio/mpeg';
  }
}

export function detectAudioFormat(
  contentType: string | null | undefined,
  bytes: ArrayBuffer,
  fallbackMime = 'audio/mpeg',
  fallbackExt = 'mp3',
): { mime: string; ext: string } {
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (ct === 'audio/wav' || ct === 'audio/x-wav' || ct === 'audio/wave') return { mime: 'audio/wav', ext: 'wav' };
  if (ct === 'audio/ogg' || ct === 'application/ogg') return { mime: 'audio/ogg', ext: 'ogg' };
  if (ct === 'audio/opus') return { mime: 'audio/opus', ext: 'opus' };
  if (ct === 'audio/flac' || ct === 'audio/x-flac') return { mime: 'audio/flac', ext: 'flac' };
  if (ct === 'audio/mp4' || ct === 'audio/aac' || ct === 'audio/x-m4a') return { mime: 'audio/mp4', ext: 'm4a' };
  if (ct === 'audio/webm') return { mime: 'audio/webm', ext: 'webm' };
  if (ct === 'audio/mpeg' || ct === 'audio/mp3') return { mime: 'audio/mpeg', ext: 'mp3' };

  const u = new Uint8Array(bytes);
  if (u.length >= 12 && u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 && u[8] === 0x57 && u[9] === 0x41 && u[10] === 0x56 && u[11] === 0x45) {
    return { mime: 'audio/wav', ext: 'wav' };
  }
  if (u.length >= 4 && u[0] === 0x4f && u[1] === 0x67 && u[2] === 0x67 && u[3] === 0x53) {
    return { mime: 'audio/ogg', ext: 'ogg' };
  }
  if (u.length >= 4 && u[0] === 0x66 && u[1] === 0x4c && u[2] === 0x61 && u[3] === 0x43) {
    return { mime: 'audio/flac', ext: 'flac' };
  }
  return { mime: fallbackMime, ext: fallbackExt };
}

export function httpStatusToCode(status: number): TtsErrorCode {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || status === 429) return 'quota';
  if (status === 404) return 'not_found';
  return 'server';
}

/** `readErrorBody`: also read the body of an HTTP 400 (up to 2000 chars into the message), for callers that tell errors apart by it. */
export async function ttsFetch(url: string, init: RequestInit, ctx: TtsRequestCtx, opts: { readErrorBody?: boolean } = {}): Promise<Response> {
  const safeUrl = assertTtsUrl(url);
  const fetcher = ctx.fetcher ?? (tauriFetch as unknown as NonNullable<TtsRequestCtx['fetcher']>);
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ac = new AbortController();
  let timedOut = false;
  const onAbort = () => ac.abort();
  if (ctx.signal?.aborted) throw new TtsError('network', '请求已取消');
  ctx.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs) : null;
  let ok = false;
  try {
    const res = await fetcher(safeUrl, { ...init, signal: ac.signal });
    if (!res.ok) {
      // 401 / 402 / 400…: never retried, so don't wait on an error body that may stall — cancel it and fail now.
      // Only a 400 is read when asked (Gemini tells a bad key apart by its body); other 4xx still fail at once.
      if (res.status !== 429 && res.status < 500 && !(opts.readErrorBody && res.status === 400)) {
        ac.abort();
        void res.body?.cancel().catch(() => {});
        throw new TtsError(httpStatusToCode(res.status), `HTTP ${res.status}`, res.status);
      }
      const raw = await res.text().catch(() => '');
      const clean = redactSecret(raw.trim().slice(0, opts.readErrorBody ? 2000 : 160), ctx.config.apiKey);
      const code = httpStatusToCode(res.status);
      const msg = clean ? `HTTP ${res.status}: ${clean}` : `HTTP ${res.status}`;
      throw new TtsError(code, msg, res.status);
    }
    ok = true;
    return res;
  } catch (e) {
    if (e instanceof TtsError) throw e;
    if (timedOut) throw new TtsError('timeout', '请求超时');
    const msg = redactSecret(e instanceof Error ? e.message : String(e), ctx.config.apiKey);
    throw new TtsError('network', msg || '网络请求失败');
  } finally {
    if (timer !== null) clearTimeout(timer);
    // On success the caller's signal stays wired: aborting it later also cancels reading the audio body.
    if (!ok) ctx.signal?.removeEventListener('abort', onAbort);
  }
}

export async function readAudioResponse(
  res: Response,
  fallbackMime = 'audio/mpeg',
  fallbackExt = 'mp3',
): Promise<{ bytes: ArrayBuffer; mime: string; ext: string }> {
  const bytes = await res.arrayBuffer();
  if (!bytes || bytes.byteLength === 0) {
    throw new TtsError('bad_response', '返回音频为空');
  }
  const { mime, ext } = detectAudioFormat(res.headers?.get?.('content-type'), bytes, fallbackMime, fallbackExt);
  return { bytes, mime, ext };
}
