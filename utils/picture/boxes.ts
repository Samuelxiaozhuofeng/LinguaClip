// 看图学词框坐标四种格式换算与边界合法性校验（统一为 [ymin,xmin,ymax,xmax] 0–1000，零 Tauri 依赖）。
import type { PictureBox } from '../../types';

export type BoxFormat = 'yxyx-1000' | 'xyxy-1000' | 'xyxy-px' | 'xyxy-01';

export function validBox(b: unknown): b is PictureBox {
  if (!Array.isArray(b) || b.length !== 4) return false;
  const [ymin, xmin, ymax, xmax] = b;
  if (
    typeof ymin !== 'number' || !Number.isFinite(ymin)
    || typeof xmin !== 'number' || !Number.isFinite(xmin)
    || typeof ymax !== 'number' || !Number.isFinite(ymax)
    || typeof xmax !== 'number' || !Number.isFinite(xmax)
  ) {
    return false;
  }
  return ymin >= 0 && ymax <= 1000 && ymin < ymax
    && xmin >= 0 && xmax <= 1000 && xmin < xmax;
}

export function toYxyx1000(
  raw: unknown,
  fmt: BoxFormat,
  imgW: number,
  imgH: number,
): PictureBox | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const [a, b, c, d] = raw;
  if (
    typeof a !== 'number' || !Number.isFinite(a)
    || typeof b !== 'number' || !Number.isFinite(b)
    || typeof c !== 'number' || !Number.isFinite(c)
    || typeof d !== 'number' || !Number.isFinite(d)
  ) {
    return null;
  }

  let ymin: number;
  let xmin: number;
  let ymax: number;
  let xmax: number;

  switch (fmt) {
    case 'yxyx-1000':
      [ymin, xmin, ymax, xmax] = [a, b, c, d];
      break;
    case 'xyxy-1000':
      [xmin, ymin, xmax, ymax] = [a, b, c, d];
      break;
    case 'xyxy-px':
      if (!Number.isFinite(imgW) || !Number.isFinite(imgH) || imgW <= 0 || imgH <= 0) {
        return null;
      }
      xmin = (a / imgW) * 1000;
      ymin = (b / imgH) * 1000;
      xmax = (c / imgW) * 1000;
      ymax = (d / imgH) * 1000;
      break;
    case 'xyxy-01':
      xmin = a * 1000;
      ymin = b * 1000;
      xmax = c * 1000;
      ymax = d * 1000;
      break;
    default:
      return null;
  }

  const rawBox: PictureBox = [ymin, xmin, ymax, xmax];
  if (!validBox(rawBox)) return null;

  const rounded: PictureBox = [
    Math.round(ymin),
    Math.round(xmin),
    Math.round(ymax),
    Math.round(xmax),
  ];
  return validBox(rounded) ? rounded : null;
}
