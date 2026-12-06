// 剪贴板图片提取、截图命名与转编码辅助（零 Tauri / DOM 强依赖，供首页与新建面板粘贴及单测复用）。
import type { Lang } from '../i18n';

export const MAX_PASTE_IMAGE_BYTES = 50 * 1024 * 1024;
const PICTURE_EXT_RE = /\.(jpe?g|png|webp|heic|heif)$/i;
const HEIC_RE = /\.(heic|heif)$/i;
const GENERIC_PASTE_NAME_RE = /^(?:image|blob|paste(?:d[-_ ]?image)?|screenshot)(?:\.[^.]+)?$/i;
const DIRECT_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
]);

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown; getAttribute?: (k: string) => string | null };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true';
}

export function isClipboardImageFile(file: Pick<File, 'type' | 'name'>): boolean {
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  return !!file.name && PICTURE_EXT_RE.test(file.name);
}

export function isHeicBlob(file: Pick<Blob, 'type'> & { name?: string }): boolean {
  const type = (file.type || '').toLowerCase();
  if (type.includes('heic') || type.includes('heif')) return true;
  return !!file.name && HEIC_RE.test(file.name);
}

/** Extract pasted image File(s) from ClipboardEvent.clipboardData; non-image data yields []. */
export function extractClipboardImages(data: Pick<DataTransfer, 'items' | 'files'> | null | undefined): File[] {
  if (!data) return [];
  const fromItems: File[] = [];
  if (data.items) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (!item || item.kind !== 'file') continue;
      const file = item.getAsFile?.();
      if (file && (item.type?.toLowerCase().startsWith('image/') || isClipboardImageFile(file))) {
        fromItems.push(file);
      }
    }
  }
  if (fromItems.length > 0) return fromItems;
  const fromFiles: File[] = [];
  if (data.files) {
    for (let i = 0; i < data.files.length; i++) {
      const file = data.files[i];
      if (file && isClipboardImageFile(file)) fromFiles.push(file);
    }
  }
  return fromFiles;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export function pastedPictureTitle(
  file: { name?: string },
  now: Date,
  uiLang: Lang,
  index = 0,
  total = 1,
): string {
  const rawName = (file.name ?? '').trim();
  const base = rawName.replace(/\.[^./\\]+$/, '').trim();
  if (base && !GENERIC_PASTE_NAME_RE.test(rawName) && !GENERIC_PASTE_NAME_RE.test(base)) {
    return base;
  }
  const stamp = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
  const prefix = uiLang === 'zh' ? '截图' : 'Screenshot';
  const suffix = total > 1 ? ` (${index + 1})` : '';
  return `${prefix} ${stamp}${suffix}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }
  const Buf = (globalThis as { Buffer?: { from(v: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (Buf) return Buf.from(bytes).toString('base64');
  throw new Error('picture:no_base64');
}

async function rasterizeToPngDataUrl(blob: Blob): Promise<string | null> {
  if (typeof document === 'undefined') return null;
  const maxSide = 1600;
  try {
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(blob);
      try {
        const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height, 1));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(bmp.width * scale));
        c.height = Math.max(1, Math.round(bmp.height * scale));
        const g = c.getContext('2d');
        if (!g) return null;
        g.drawImage(bmp, 0, 0, c.width, c.height);
        return c.toDataURL('image/png');
      } finally {
        bmp.close?.();
      }
    }
  } catch { /* fallback to Image */ }

  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('picture:decode'));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    const g = c.getContext('2d');
    if (!g) return null;
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/png');
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Convert a pasted Blob/File to base64 (or PNG data URL for exotic image MIMEs) for `pictureImportBytes`. */
export async function blobToImportBase64(blob: Blob): Promise<string> {
  if (blob.size === 0) throw new Error('picture:empty');
  if (blob.size > MAX_PASTE_IMAGE_BYTES) throw new Error('picture:too_large');
  const mime = (blob.type || '').toLowerCase();
  const name = (blob as { name?: string }).name || '';
  if (DIRECT_MIMES.has(mime) || (!mime && PICTURE_EXT_RE.test(name)) || typeof document === 'undefined') {
    const buf = new Uint8Array(await blob.arrayBuffer());
    return bytesToBase64(buf);
  }
  const pngUrl = await rasterizeToPngDataUrl(blob);
  if (pngUrl) return pngUrl;
  const buf = new Uint8Array(await blob.arrayBuffer());
  return bytesToBase64(buf);
}
