// Client-side Canvas image normalization for phone-captured photos: EXIF orientation,
// white background flattening, long edge <= 1600 JPEG <= 5 MB + <= 1024 vision base64.
import { sha256HexBytes } from '../../utils/picture/syncCodec';

export const PICTURE_MAX_STORE_EDGE = 1600;
export const PICTURE_MAX_VISION_EDGE = 1024;
export const PICTURE_MAX_BYTES = 5 * 1024 * 1024;

export interface NormalizedPicture {
  imageName: string;
  jpegBlob: Blob;
  visionB64: string;
  imgW: number;
  imgH: number;
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x2000) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x2000)));
  }
  return btoa(parts.join(''));
}

async function decodeImageSource(blob: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      if (bmp.width > 0 && bmp.height > 0) {
        return { source: bmp, width: bmp.width, height: bmp.height, release: () => bmp.close() };
      }
      bmp.close();
    } catch { /* fall through to HTMLImageElement */ }
  }
  const url = URL.createObjectURL(blob);
  return new Promise<DecodedImage>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w <= 0 || h <= 0) {
        URL.revokeObjectURL(url);
        reject(new Error('picture:bad_image'));
        return;
      }
      resolve({ source: img, width: w, height: h, release: () => URL.revokeObjectURL(url) });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('picture:bad_image'));
    };
    img.src = url;
  });
}

async function renderResizedJpeg(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  maxEdge: number,
  quality: number,
): Promise<{ blob: Blob; width: number; height: number }> {
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('picture:canvas_unavailable');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      out => (out && out.size > 0 ? resolve(out) : reject(new Error('picture:encode_failed'))),
      'image/jpeg',
      quality,
    );
  });
  return { blob, width, height };
}

export async function normalizeCapturedImage(blob: Blob): Promise<NormalizedPicture> {
  if (!blob || blob.size === 0) throw new Error('picture:empty_image');
  const decoded = await decodeImageSource(blob);
  try {
    let store = await renderResizedJpeg(decoded.source, decoded.width, decoded.height, PICTURE_MAX_STORE_EDGE, 0.85);
    if (store.blob.size > PICTURE_MAX_BYTES) {
      store = await renderResizedJpeg(decoded.source, decoded.width, decoded.height, PICTURE_MAX_STORE_EDGE, 0.72);
    }
    if (store.blob.size > PICTURE_MAX_BYTES) throw new Error('picture:too_large');
    const storeBytes = new Uint8Array(await store.blob.arrayBuffer());
    if (storeBytes.byteLength === 0 || storeBytes.byteLength > PICTURE_MAX_BYTES) {
      throw new Error('picture:too_large');
    }
    const imageName = `${sha256HexBytes(storeBytes).slice(0, 32)}.jpg`;
    const vision = await renderResizedJpeg(decoded.source, decoded.width, decoded.height, PICTURE_MAX_VISION_EDGE, 0.82);
    const visionBytes = new Uint8Array(await vision.blob.arrayBuffer());
    return {
      imageName,
      jpegBlob: store.blob,
      visionB64: bytesToBase64(visionBytes),
      imgW: vision.width,
      imgH: vision.height,
    };
  } finally {
    decoded.release();
  }
}
