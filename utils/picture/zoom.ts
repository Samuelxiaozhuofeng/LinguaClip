// 看图学词小物件自动特写与自由缩放纯数学换算：特写判定、锚点缩放、平移钳制、缩放后点/拖/画框坐标换算与可视区域框（零 React/DOM 依赖）。
import type { PictureBox } from '../../types';

export interface ViewTransform {
  scale: number;
  tx: number; // normalized translation in untransformed viewport widths: [1 - scale, 0]
  ty: number; // normalized translation in untransformed viewport heights: [1 - scale, 0]
}

export interface StageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const IDENTITY_VIEW: ViewTransform = { scale: 1, tx: 0, ty: 0 };
export const MIN_FREE_ZOOM = 1;
export const MAX_FREE_ZOOM = 5;

// Calibrated on built-in packs (155 items; median area = 0.0292, p25 = 0.0134):
// items below 2.5% of image area get a close-up so tiny items are clearly visible.
export const AUTO_CLOSEUP_AREA_THRESHOLD = 0.025;
export const AUTO_CLOSEUP_TARGET_FILL = 0.42;
export const AUTO_CLOSEUP_MIN_SCALE = 1.6;
export const AUTO_CLOSEUP_MAX_SCALE = 4.0;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Clamp scale and translation so the image never pulls away from any viewport edge. */
export function clampView(view: ViewTransform, maxScale = MAX_FREE_ZOOM): ViewTransform {
  const scale = Number.isFinite(view.scale) ? clamp(view.scale, MIN_FREE_ZOOM, maxScale) : 1;
  if (scale <= 1.001) return IDENTITY_VIEW;
  const minT = 1 - scale;
  const tx = Number.isFinite(view.tx) ? clamp(view.tx, minT, 0) : 0;
  const ty = Number.isFinite(view.ty) ? clamp(view.ty, minT, 0) : 0;
  return { scale, tx, ty };
}

/** Zoom around normalized viewport anchor `(vx, vy)` in [0, 1]^2, keeping that image point fixed. */
export function zoomAtPoint(
  cur: ViewTransform,
  nextScale: number,
  vx: number,
  vy: number,
  maxScale = MAX_FREE_ZOOM,
): ViewTransform {
  const ns = clamp(nextScale, MIN_FREE_ZOOM, maxScale);
  if (ns <= 1.001) return IDENTITY_VIEW;
  const safeScale = cur.scale > 0 ? cur.scale : 1;
  const u = (vx - cur.tx) / safeScale;
  const v = (vy - cur.ty) / safeScale;
  return clampView({ scale: ns, tx: vx - ns * u, ty: vy - ns * v }, maxScale);
}

/** Pan by screen-space pixel deltas `(dxPx, dyPx)` relative to the untransformed viewport `rect`. */
export function panView(
  cur: ViewTransform,
  dxPx: number,
  dyPx: number,
  rect: Pick<StageRect, 'width' | 'height'>,
): ViewTransform {
  if (cur.scale <= 1.001 || rect.width <= 0 || rect.height <= 0) return clampView(cur);
  return clampView({
    scale: cur.scale,
    tx: cur.tx + dxPx / rect.width,
    ty: cur.ty + dyPx / rect.height,
  });
}

/** Convert wheel / trackpad pinch delta to next zoom scale. */
export function wheelDeltaToScale(curScale: number, deltaY: number, ctrlKey: boolean): number {
  const dy = clamp(deltaY, -180, 180);
  const step = ctrlKey ? 0.01 : 0.0022;
  const next = clamp(curScale * Math.exp(-dy * step), MIN_FREE_ZOOM, MAX_FREE_ZOOM);
  return next < 1.02 && dy > 0 ? 1 : next;
}

/** Convert screen client coordinates on the untransformed viewport `rect` under `view` into [0, 1000]^2 image coordinates. */
export function clientToImage1000(
  clientX: number,
  clientY: number,
  rect: StageRect,
  view: ViewTransform = IDENTITY_VIEW,
): [number, number] | null {
  if (rect.width <= 0 || rect.height <= 0 || view.scale <= 0) return null;
  const vx = (clientX - rect.left) / rect.width;
  const vy = (clientY - rect.top) / rect.height;
  const u = clamp((vx - view.tx) / view.scale, 0, 1);
  const v = clamp((vy - view.ty) / view.scale, 0, 1);
  return [u * 1000, v * 1000];
}

/** Convert screen-space drag pixel delta into [0, 1000] image-coordinate delta under `view`. */
export function deltaPxToImage1000(
  dxPx: number,
  dyPx: number,
  rect: Pick<StageRect, 'width' | 'height'>,
  view: ViewTransform = IDENTITY_VIEW,
): [number, number] {
  if (rect.width <= 0 || rect.height <= 0 || view.scale <= 0) return [0, 0];
  return [
    (dxPx / (rect.width * view.scale)) * 1000,
    (dyPx / (rect.height * view.scale)) * 1000,
  ];
}

/** Apply move or resize drag in screen pixels to `startBox` while zoomed/panned. */
export function applyBoxDrag(
  startBox: PictureBox,
  kind: 'move' | 'resize',
  dxPx: number,
  dyPx: number,
  rect: Pick<StageRect, 'width' | 'height'>,
  view: ViewTransform = IDENTITY_VIEW,
  minSize = 15,
): PictureBox {
  const [dx, dy] = deltaPxToImage1000(dxPx, dyPx, rect, view);
  if (kind === 'move') {
    const h = startBox[2] - startBox[0];
    const w = startBox[3] - startBox[1];
    const ny = clamp(startBox[0] + dy, 0, 1000 - h);
    const nx = clamp(startBox[1] + dx, 0, 1000 - w);
    return [Math.round(ny), Math.round(nx), Math.round(ny + h), Math.round(nx + w)];
  }
  const ymax = clamp(startBox[2] + dy, startBox[0] + minSize, 1000);
  const xmax = clamp(startBox[3] + dx, startBox[1] + minSize, 1000);
  return [startBox[0], startBox[1], Math.round(ymax), Math.round(xmax)];
}

/** Compute a drawn PictureBox from start and current client coordinates under `view`. */
export function drawBoxFromClients(
  startClient: { x: number; y: number },
  curClient: { x: number; y: number },
  rect: StageRect,
  view: ViewTransform = IDENTITY_VIEW,
): PictureBox | null {
  const a = clientToImage1000(startClient.x, startClient.y, rect, view);
  const b = clientToImage1000(curClient.x, curClient.y, rect, view);
  if (!a || !b) return null;
  return [
    Math.round(Math.min(a[1], b[1])),
    Math.round(Math.min(a[0], b[0])),
    Math.round(Math.max(a[1], b[1])),
    Math.round(Math.max(a[0], b[0])),
  ];
}

/** Compute automatic close-up transform for a small target box; returns null for normal/large or near-full-span items. */
export function computeAutoCloseup(box: PictureBox): ViewTransform | null {
  const h = Math.max(0, box[2] - box[0]) / 1000;
  const w = Math.max(0, box[3] - box[1]) / 1000;
  const area = w * h;
  const maxDim = Math.max(w, h);
  if (maxDim <= 0 || area >= AUTO_CLOSEUP_AREA_THRESHOLD) return null;
  // Cap zoom so even slender objects stay completely visible inside the viewport; skip only if span fills >~70%.
  const maxFitScale = Math.min(AUTO_CLOSEUP_MAX_SCALE, 0.88 / maxDim);
  if (maxFitScale < 1.25) return null;
  const scale = clamp(Math.max(AUTO_CLOSEUP_TARGET_FILL / maxDim, AUTO_CLOSEUP_MIN_SCALE), 1.25, maxFitScale);
  const cx = (box[1] + box[3]) / 2000;
  const cy = (box[0] + box[2]) / 2000;
  return clampView({ scale, tx: 0.5 - scale * cx, ty: 0.5 - scale * cy }, AUTO_CLOSEUP_MAX_SCALE);
}

/** Current visible region of the original image in [0, 1000] [ymin, xmin, ymax, xmax] coordinates. */
export function visibleBoxOf(view: ViewTransform): PictureBox {
  if (view.scale <= 1.001) return [0, 0, 1000, 1000];
  return [
    clamp(((0 - view.ty) / view.scale) * 1000, 0, 1000),
    clamp(((0 - view.tx) / view.scale) * 1000, 0, 1000),
    clamp(((1 - view.ty) / view.scale) * 1000, 0, 1000),
    clamp(((1 - view.tx) / view.scale) * 1000, 0, 1000),
  ];
}

/** CSS transform string for `transformOrigin: '0 0'`. */
export function viewToCssTransform(view: ViewTransform): string | undefined {
  if (view.scale <= 1.001) return undefined;
  return `translate(${(view.tx * 100).toFixed(4)}%, ${(view.ty * 100).toFixed(4)}%) scale(${view.scale.toFixed(4)})`;
}

/** Pick bottom-left when the target box sits in the bottom-right quadrant so the minimap never covers it. */
export function minimapCornerForBox(box: PictureBox): 'bottom-left' | 'bottom-right' {
  const cx = (box[1] + box[3]) / 2;
  const cy = (box[0] + box[2]) / 2;
  return cx > 550 && cy > 550 ? 'bottom-left' : 'bottom-right';
}
