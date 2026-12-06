// Anki 图片词卡合成图（原图 + 四周轻压暗 + 朱红主色高亮框，长边 ≤ 1024 JPEG），避开 canvas 跨源污染。
import type { PictureBox, VideoRecord } from '../../types';
import { pictureB64 } from '../desktop';
import type { ReviewCard } from '../reviewSchedule';
import { validBox } from './boxes';
import { findPictureItemForCard } from './crossModule';

const DEFAULT_MAX_SIDE = 1024;
const DEFAULT_JPEG_QUALITY = 0.85;
export const DEFAULT_ACCENT_COLOR = '#E8492B';

export interface HighlightLayout {
  width: number;
  height: number;
  rect: { x: number; y: number; w: number; h: number; lineWidth: number } | null;
}

/** Read `--c-accent` from document theme tokens when running in a browser, falling back to `#E8492B`. */
export function resolveAccentColor(): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return DEFAULT_ACCENT_COLOR;
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--c-accent').trim();
    const parts = raw.match(/\d+/g);
    if (parts && parts.length >= 3) return `rgb(${parts[0]}, ${parts[1]}, ${parts[2]})`;
  } catch { /* fall back */ }
  return DEFAULT_ACCENT_COLOR;
}

/** Scale target dimensions to maxSide and convert `[ymin, xmin, ymax, xmax]` (0-1000) to canvas pixel coords. */
export function computeHighlightLayout(
  natW: number,
  natH: number,
  box: PictureBox | null | undefined,
  maxSide = DEFAULT_MAX_SIDE,
): HighlightLayout {
  const scale = natW > 0 && natH > 0 && Math.max(natW, natH) > maxSide
    ? maxSide / Math.max(natW, natH)
    : 1;
  const width = Math.max(1, Math.round(natW * scale));
  const height = Math.max(1, Math.round(natH * scale));
  if (!validBox(box)) return { width, height, rect: null };

  const [ymin, xmin, ymax, xmax] = box;
  const x = (xmin / 1000) * width;
  const y = (ymin / 1000) * height;
  const w = Math.max(2, ((xmax - xmin) / 1000) * width);
  const h = Math.max(2, ((ymax - ymin) / 1000) * height);
  const lineWidth = Math.max(3, Math.round(Math.min(width, height) * 0.006));
  return { width, height, rect: { x, y, w, h, lineWidth } };
}

/** Paint the original image, dim the exterior around `layout.rect`, and stroke the highlight box. */
export function drawHighlightedPicture(
  ctx: CanvasRenderingContext2D,
  img: CanvasImageSource,
  layout: HighlightLayout,
  accentColor: string,
): void {
  const { width, height, rect } = layout;
  ctx.drawImage(img, 0, 0, width, height);
  if (!rect) return;

  const x0 = Math.max(0, Math.min(width, rect.x));
  const y0 = Math.max(0, Math.min(height, rect.y));
  const x1 = Math.max(x0, Math.min(width, rect.x + rect.w));
  const y1 = Math.max(y0, Math.min(height, rect.y + rect.h));

  ctx.save();
  ctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
  if (y0 > 0) ctx.fillRect(0, 0, width, y0);
  if (y1 < height) ctx.fillRect(0, y1, width, height - y1);
  if (x0 > 0 && y1 > y0) ctx.fillRect(0, y0, x0, y1 - y0);
  if (x1 < width && y1 > y0) ctx.fillRect(x1, y0, width - x1, y1 - y0);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
  ctx.lineWidth = rect.lineWidth + 2;
  ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);

  ctx.strokeStyle = accentColor;
  ctx.lineWidth = rect.lineWidth;
  ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
  ctx.restore();
}

/** Load an image URL with `crossOrigin = 'anonymous'`, draw scene + highlight box, and return raw JPEG base64. */
export async function compositePictureToJpegBase64(
  src: string,
  box: PictureBox | null | undefined,
  opts: { maxSide?: number; quality?: number } = {},
): Promise<string | null> {
  if (!src || typeof document === 'undefined' || typeof Image === 'undefined') return null;
  const maxSide = opts.maxSide ?? DEFAULT_MAX_SIDE;
  const quality = opts.quality ?? DEFAULT_JPEG_QUALITY;

  const img = await new Promise<HTMLImageElement | null>(resolve => {
    const el = new Image();
    el.crossOrigin = 'anonymous';
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = src;
  });
  if (!img) return null;

  const natW = img.naturalWidth || img.width;
  const natH = img.naturalHeight || img.height;
  if (!natW || !natH) return null;

  const canvas = document.createElement('canvas');
  const layout = computeHighlightLayout(natW, natH, box, maxSide);
  canvas.width = layout.width;
  canvas.height = layout.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  try {
    drawHighlightedPicture(ctx, img, layout, resolveAccentColor());
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const comma = dataUrl.indexOf(',');
    return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  } catch {
    return null;
  }
}

/** Desktop helper: read scene image via `utils/desktop.ts` `pictureB64` (CORS-safe) and composite item highlight box. */
export async function desktopPictureAnkiBase64(
  rec: VideoRecord | undefined | null,
  card: Pick<ReviewCard, 'start' | 'word'> & { text?: string },
  deps: {
    readB64?: (name: string, maxSide?: number) => Promise<string>;
    composite?: typeof compositePictureToJpegBase64;
  } = {},
): Promise<string | undefined> {
  if (!rec || rec.mediaKind !== 'image' || !rec.picture?.image) return undefined;
  const item = findPictureItemForCard(rec, card);
  if (!item || !validBox(item.box)) return undefined;
  try {
    const raw = await (deps.readB64 ?? pictureB64)(rec.picture.image, DEFAULT_MAX_SIDE);
    if (!raw) return undefined;
    const dataUrl = raw.startsWith('data:') ? raw : `data:image/jpeg;base64,${raw}`;
    const b64 = await (deps.composite ?? compositePictureToJpegBase64)(dataUrl, item.box);
    return b64 || undefined;
  } catch {
    return undefined;
  }
}
