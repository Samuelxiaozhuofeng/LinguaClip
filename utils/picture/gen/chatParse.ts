// 看图学词对话出图纯解析器：识别 images[]、内嵌 data:image 与 markdown 图片链接（供 aiClient 接入调用）。
import { decodeBase64Bytes, detectImageMime, downloadImageUrl, parseDataImageUrl } from './http';
import { GenError, type GenCallOptions, type GenImageResult } from './types';

export type ParsedChatImage =
  | { kind: 'bytes'; bytes: Uint8Array; mime: string }
  | { kind: 'url'; url: string };

const DATA_IMAGE_RE = /data:(image\/[a-zA-Z0-9.+-]+)(?:;[a-zA-Z0-9.=+-]+)*;base64,([A-Za-z0-9+/=_\-]+)/i;
const MD_IMAGE_RE = /!\[[^\]]*\]\(\s*<?(https?:\/\/[^>\s)]+)>?(?:\s+["'][^"']*["'])?\s*\)/i;
const HTML_IMG_RE = /<img[^>]+src=["'](https?:\/\/[^"']+)["']/i;

function fromUrlOrData(raw: unknown): ParsedChatImage | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const data = parseDataImageUrl(s);
  if (data) return { kind: 'bytes', ...data };
  if (/^https?:\/\//i.test(s)) return { kind: 'url', url: s };
  return null;
}

function fromImageEntry(entry: unknown): ParsedChatImage | null {
  if (typeof entry === 'string') return fromUrlOrData(entry);
  if (!entry || typeof entry !== 'object') return null;
  const rec = entry as Record<string, unknown>;

  if (typeof rec.b64_json === 'string' && rec.b64_json.trim()) {
    try {
      const bytes = decodeBase64Bytes(rec.b64_json);
      if (bytes.byteLength > 0) return { kind: 'bytes', bytes, mime: detectImageMime(bytes) };
    } catch { /* ignore */ }
  }
  const direct = fromUrlOrData(rec.url);
  if (direct) return direct;

  if (typeof rec.image_url === 'string') {
    const u = fromUrlOrData(rec.image_url);
    if (u) return u;
  } else if (rec.image_url && typeof rec.image_url === 'object') {
    const u = fromUrlOrData((rec.image_url as Record<string, unknown>).url);
    if (u) return u;
  }

  if (rec.source && typeof rec.source === 'object') {
    const src = rec.source as Record<string, unknown>;
    if (typeof src.data === 'string' && src.data.trim()) {
      try {
        const bytes = decodeBase64Bytes(src.data);
        const fallback = typeof src.media_type === 'string' ? src.media_type : 'image/png';
        if (bytes.byteLength > 0) return { kind: 'bytes', bytes, mime: detectImageMime(bytes, fallback) };
      } catch { /* ignore */ }
    }
  }
  return null;
}

function fromTextContent(text: string): ParsedChatImage | null {
  const dataMatch = DATA_IMAGE_RE.exec(text);
  if (dataMatch) {
    const parsed = parseDataImageUrl(dataMatch[0]);
    if (parsed) return { kind: 'bytes', ...parsed };
  }
  const mdMatch = MD_IMAGE_RE.exec(text);
  if (mdMatch?.[1]) return { kind: 'url', url: mdMatch[1] };

  const htmlMatch = HTML_IMG_RE.exec(text);
  if (htmlMatch?.[1]) return { kind: 'url', url: htmlMatch[1] };

  return null;
}

/**
 * 从对话接口 JSON 回复中提取图片（纯函数，不发网络请求）：
 * 1) choices[0].message.images[]（OpenRouter / 常见兼容格式）
 * 2) choices[0].message.content 中的 data:image/… Base64
 * 3) choices[0].message.content 中的 markdown 图片链接
 */
export function parseChatImageReply(json: unknown): ParsedChatImage | null {
  if (!json || typeof json !== 'object') return null;
  const msg = (json as { choices?: { message?: Record<string, unknown> }[] })?.choices?.[0]?.message;
  if (!msg || typeof msg !== 'object') return null;

  if (Array.isArray(msg.images)) {
    for (const img of msg.images) {
      const hit = fromImageEntry(img);
      if (hit) return hit;
    }
  }

  const content = msg.content;
  if (typeof content === 'string') {
    return fromTextContent(content);
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      const hit = fromImageEntry(part);
      if (hit) return hit;
      if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
        const textHit = fromTextContent((part as Record<string, unknown>).text as string);
        if (textHit) return textHit;
      }
    }
  }
  return null;
}

/** 解析对话生图回复；若是图片 URL 则立即下载成字节。 */
export async function resolveChatImageReply(
  json: unknown,
  opts: GenCallOptions & { apiKey?: string } = {},
): Promise<GenImageResult> {
  const parsed = parseChatImageReply(json);
  if (!parsed) {
    throw new GenError('unknown', 'gen_no_image');
  }
  if (parsed.kind === 'bytes') {
    return { bytes: parsed.bytes, mime: parsed.mime };
  }
  return downloadImageUrl(parsed.url, opts);
}
