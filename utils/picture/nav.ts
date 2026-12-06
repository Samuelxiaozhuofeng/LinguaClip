// 看图学词键盘选框导航、改框面积叠放序与听音点图键盘判对纯函数（零 React 依赖）。
import type { PictureItem } from '../../types';
import { validBox } from './boxes';
import { hitTarget } from './judge';

/**
 * Order active (non-gone) items in visual reading order (top-to-bottom bands, left-to-right).
 * Bands of 200 units prevent tiny vertical jitters from scrambling left-to-right tab order.
 */
export function orderPictureNavSlots(items: readonly PictureItem[]): number[] {
  return items
    .filter(it => !it.gone)
    .slice()
    .sort((a, b) => {
      const ay = Math.floor(((a.box[0] + a.box[2]) / 2) / 200);
      const by = Math.floor(((b.box[0] + b.box[2]) / 2) / 200);
      if (ay !== by) return ay - by;
      const ax = (a.box[1] + a.box[3]) / 2;
      const bx = (b.box[1] + b.box[3]) / 2;
      if (ax !== bx) return ax - bx;
      return a.slot - b.slot;
    })
    .map(it => it.slot);
}

/** Step circularly through active boxes in visual reading order. */
export function stepPictureNavSlot(
  items: readonly PictureItem[],
  currentSlot: number | null,
  dir: 1 | -1,
): number | null {
  const ordered = orderPictureNavSlots(items);
  if (ordered.length === 0) return null;
  if (currentSlot === null) return dir === 1 ? ordered[0] : ordered[ordered.length - 1];
  const idx = ordered.indexOf(currentSlot);
  if (idx < 0) return dir === 1 ? ordered[0] : ordered[ordered.length - 1];
  return ordered[(idx + dir + ordered.length) % ordered.length];
}

/**
 * Step non-circularly for Tab / Shift+Tab so keyboard focus enters from cards/buttons
 * and exits cleanly back to page controls instead of trapping inside the box loop.
 */
export function stepPictureNavSlotTab(
  items: readonly PictureItem[],
  currentSlot: number | null,
  dir: 1 | -1,
): number | null {
  const ordered = orderPictureNavSlots(items);
  if (ordered.length === 0) return null;
  if (currentSlot === null) return dir === 1 ? ordered[0] : null;
  const idx = ordered.indexOf(currentSlot);
  if (idx < 0) return dir === 1 ? ordered[0] : null;
  const nextIdx = idx + dir;
  return nextIdx >= 0 && nextIdx < ordered.length ? ordered[nextIdx] : null;
}

/**
 * Assign strictly increasing stacking ranks (0..n-1) from largest box area to smallest,
 * so any smaller box inside a larger one always receives a higher z-index even when the larger box is selected.
 */
export function boxAreaRanks(items: readonly PictureItem[]): Map<number, number> {
  const sorted = items
    .slice()
    .sort((a, b) => {
      const areaA = Math.max(0, a.box[2] - a.box[0]) * Math.max(0, a.box[3] - a.box[1]);
      const areaB = Math.max(0, b.box[2] - b.box[0]) * Math.max(0, b.box[3] - b.box[1]);
      if (areaB !== areaA) return areaB - areaA;
      return a.slot - b.slot;
    });
  const ranks = new Map<number, number>();
  sorted.forEach((it, i) => ranks.set(it.slot, i));
  return ranks;
}

/**
 * Evaluate keyboard confirmation in Listen & Tap mode. Same rule as a mouse click ("anywhere inside the target
 * box counts"): choosing a box whose centre lies inside the target box (e.g. the pillow on the bed) is correct.
 */
export function confirmTapSlot(
  targetSlot: number | null,
  chosenSlot: number | null,
  items: readonly Pick<PictureItem, 'slot' | 'box'>[] = [],
): 'correct' | 'wrong' | 'ignore' {
  if (targetSlot === null || chosenSlot === null) return 'ignore';
  if (targetSlot === chosenSlot) return 'correct';
  const target = items.find(it => it.slot === targetSlot);
  const chosen = items.find(it => it.slot === chosenSlot);
  if (target && chosen && validBox(target.box) && validBox(chosen.box)) {
    const cy = (chosen.box[0] + chosen.box[2]) / 2;
    const cx = (chosen.box[1] + chosen.box[3]) / 2;
    if (hitTarget(target, cx, cy)) return 'correct';
  }
  return 'wrong';
}
