/**
 * Pure math and coordinate round-trip tests for Picture-Word small-object close-up
 * and Explore/Edit free zoom & pan (utils/picture/zoom.ts, docs/picture.md §1 & §6).
 *
 * Run with: node test-picture-zoom.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `picture-zoom-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/zoom.ts';",
      "export { hitItem } from './utils/picture/judge.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
});

const M = await import(out);
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
}

const approx = (a, b, eps = 0.05) => {
  assert.ok(Math.abs(a - b) <= eps, `expected ${a} ≈ ${b} (eps=${eps})`);
};

test('clampView normalizes identity and prevents exposed viewport edges', () => {
  assert.deepEqual(M.clampView({ scale: 0.5, tx: -0.2, ty: -0.2 }), M.IDENTITY_VIEW);
  assert.deepEqual(M.clampView({ scale: 1.0005, tx: -0.1, ty: 0.1 }), M.IDENTITY_VIEW);
  const clamped = M.clampView({ scale: 3, tx: 0.5, ty: -2.8 });
  assert.equal(clamped.scale, 3);
  assert.equal(clamped.tx, 0);
  assert.equal(clamped.ty, -2); // 1 - scale
  assert.equal(M.clampView({ scale: 9, tx: 0, ty: 0 }).scale, M.MAX_FREE_ZOOM);
});

test('zoomAtPoint preserves image point under cursor and round-trips through clientToImage1000', () => {
  const rect = { left: 100, top: 50, width: 800, height: 600 };
  const vx = 0.35;
  const vy = 0.62;
  const clientX = rect.left + vx * rect.width;
  const clientY = rect.top + vy * rect.height;

  const before = M.clientToImage1000(clientX, clientY, rect, M.IDENTITY_VIEW);
  assert.ok(before);
  approx(before[0], 350);
  approx(before[1], 620);

  // Zoom to 2.5x then 3.8x around the same viewport anchor: image coordinate under cursor stays invariant.
  const z1 = M.zoomAtPoint(M.IDENTITY_VIEW, 2.5, vx, vy);
  const atZ1 = M.clientToImage1000(clientX, clientY, rect, z1);
  assert.ok(atZ1);
  approx(atZ1[0], 350);
  approx(atZ1[1], 620);

  const z2 = M.zoomAtPoint(z1, 3.8, vx, vy);
  const atZ2 = M.clientToImage1000(clientX, clientY, rect, z2);
  assert.ok(atZ2);
  approx(atZ2[0], 350);
  approx(atZ2[1], 620);

  // Pan view and verify hitItem finds tiny nested box using transformed screen coordinates.
  const panned = M.panView(z2, -120, 80, rect);
  const tiny = { slot: 7, word: 'toothbrush', meaning: '牙刷', box: [400, 300, 430, 325] };
  const big = { slot: 1, word: 'cup', meaning: '杯子', box: [380, 280, 500, 380] };
  const cx1000 = 312;
  const cy1000 = 415;
  // Project (cx1000, cy1000) forward to screen client coordinates under `panned`
  const screenX = rect.left + (panned.scale * (cx1000 / 1000) + panned.tx) * rect.width;
  const screenY = rect.top + (panned.scale * (cy1000 / 1000) + panned.ty) * rect.height;
  const back = M.clientToImage1000(screenX, screenY, rect, panned);
  assert.ok(back);
  approx(back[0], cx1000, 0.2);
  approx(back[1], cy1000, 0.2);
  assert.equal(M.hitItem([big, tiny], back[0], back[1])?.slot, tiny.slot);
});

test('applyBoxDrag and drawBoxFromClients stay accurate at 3x zoom + pan', () => {
  const rect = { left: 40, top: 20, width: 1000, height: 500 };
  const view = M.zoomAtPoint(M.IDENTITY_VIEW, 3, 0.5, 0.5); // scale=3, tx=-1, ty=-1

  // Moving box by +300px screen X (= +100 image units at 3x on width=1000) and +150px screen Y (= +100 image units at 3x on height=500)
  const moved = M.applyBoxDrag([200, 300, 260, 380], 'move', 300, 150, rect, view);
  assert.deepEqual(moved, [300, 400, 360, 480]);

  const resized = M.applyBoxDrag([200, 300, 260, 380], 'resize', 60, 30, rect, view);
  assert.deepEqual(resized, [200, 300, 280, 400]);

  // Draw new box around (450..520 x, 420..490 y) using client coordinates projected under view
  const toScreen = (x1000, y1000) => ({
    x: rect.left + (view.scale * (x1000 / 1000) + view.tx) * rect.width,
    y: rect.top + (view.scale * (y1000 / 1000) + view.ty) * rect.height,
  });
  const drawn = M.drawBoxFromClients(toScreen(520, 490), toScreen(450, 420), rect, view);
  assert.deepEqual(drawn, [420, 450, 490, 520]);
});

test('computeAutoCloseup zooms small and slender objects without clipping, and skips large or full-span hairlines', () => {
  // Large object (bed: 40% x 40%) -> no closeup
  assert.equal(M.computeAutoCloseup([200, 100, 600, 500]), null);
  // Slender pack-style small objects (area < 0.025): still get 1.6x closeup without clipping the box
  const pencil = M.computeAutoCloseup([328, 604, 808, 636]); // 0.48 x 0.032, area 0.0154
  assert.ok(pencil);
  approx(pencil.scale, 1.6);
  const visPencil = M.visibleBoxOf(pencil);
  assert.ok(visPencil[0] <= 328 && visPencil[1] <= 604 && visPencil[2] >= 808 && visPencil[3] >= 636);

  const knife = M.computeAutoCloseup([366, 444, 414, 936]); // 0.048 x 0.492, area 0.0236
  assert.ok(knife);
  approx(knife.scale, 1.6);
  const visKnife = M.visibleBoxOf(knife);
  assert.ok(visKnife[0] <= 366 && visKnife[1] <= 444 && visKnife[2] >= 414 && visKnife[3] >= 936);

  // Extreme full-span hairline (> 70% frame span) -> skipped so box isn't clipped
  assert.equal(M.computeAutoCloseup([100, 50, 118, 950]), null);

  // Tiny center object (0.04 x 0.05) -> 4x closeup centered
  const tinyCenter = M.computeAutoCloseup([480, 480, 520, 530]);
  assert.ok(tinyCenter);
  assert.equal(tinyCenter.scale, M.AUTO_CLOSEUP_MAX_SCALE);
  const visCenter = M.visibleBoxOf(tinyCenter);
  assert.ok(visCenter[0] <= 480 && visCenter[1] <= 480 && visCenter[2] >= 520 && visCenter[3] >= 530);

  // Tiny corner object (top-left [10, 15, 55, 50]) -> clamped cleanly without negative edges, whole box visible
  const tinyCorner = M.computeAutoCloseup([10, 15, 55, 50]);
  assert.ok(tinyCorner);
  assert.equal(tinyCorner.tx, 0);
  assert.equal(tinyCorner.ty, 0);
  const visCorner = M.visibleBoxOf(tinyCorner);
  assert.ok(visCorner[0] <= 10 && visCorner[1] <= 15 && visCorner[2] >= 55 && visCorner[3] >= 50);

  // Tiny bottom-right corner object ([930, 940, 985, 990]) -> minimap moves to bottom-left
  const tinyBR = M.computeAutoCloseup([930, 940, 985, 990]);
  assert.ok(tinyBR);
  const visBR = M.visibleBoxOf(tinyBR);
  assert.ok(visBR[0] <= 930 && visBR[1] <= 940 && visBR[2] >= 985 && visBR[3] >= 990);
  assert.equal(M.minimapCornerForBox([930, 940, 985, 990]), 'bottom-left');
  assert.equal(M.minimapCornerForBox([100, 100, 150, 150]), 'bottom-right');
});

test('wheelDeltaToScale & viewToCssTransform produce expected outputs', () => {
  assert.equal(M.viewToCssTransform(M.IDENTITY_VIEW), undefined);
  const css = M.viewToCssTransform({ scale: 2, tx: -0.25, ty: -0.5 });
  assert.equal(css, 'translate(-25.0000%, -50.0000%) scale(2.0000)');
  assert.ok(M.wheelDeltaToScale(1, -100, false) > 1);
  assert.equal(M.wheelDeltaToScale(1.01, 100, false), 1);
  assert.ok(M.wheelDeltaToScale(2, -10, true) > 2);
});

console.log(`picture-zoom ok (${passed} tests)`);
