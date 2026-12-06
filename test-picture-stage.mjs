/**
 * Behavioral tests for Picture-Word stage navigation, area-based box stacking,
 * mastery progress union, and finished-picture lead selection (docs/picture.md §1 & §6).
 *
 * Run with: node test-picture-stage.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `picture-stage-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/nav.ts';",
      "export * from './utils/picture/progress.ts';",
      "export { hitItem } from './utils/picture/judge.ts';",
      "export { splitShelfLead } from './components/HomeShelfHelpers.ts';",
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

const mkPic = (id, over = {}) => ({
  id,
  displayName: id,
  videoFileName: '',
  subtitleFileName: '',
  videoPath: '',
  subtitleText: '',
  currentSubtitleIndex: 0,
  currentSectionIndex: 0,
  totalSubtitles: 0,
  completionRate: 0,
  dateAdded: 1000,
  lastPracticed: 1000,
  totalPracticeTime: 0,
  lang: 'en',
  mediaKind: 'image',
  picture: {
    image: 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg',
    items: [],
    nextSlot: 0,
    rev: 0,
    level: 'daily',
  },
  ...over,
});

// --- Item 3: boxAreaRanks ensures smaller box always stacks above larger box ---
test('boxAreaRanks orders strictly by descending area so small nested boxes stay clickable above selected parent', () => {
  const bed = { slot: 0, word: 'bed', meaning: '床', box: [200, 100, 800, 900] }; // area = 480000
  const blanket = { slot: 1, word: 'blanket', meaning: '毯子', box: [350, 200, 750, 750] }; // area = 220000
  const pillow = { slot: 2, word: 'pillow', meaning: '枕头', box: [240, 160, 380, 340] }; // area = 25200
  const items = [pillow, bed, blanket];

  const ranks = M.boxAreaRanks(items);
  assert.ok(ranks.get(pillow.slot) > ranks.get(blanket.slot));
  assert.ok(ranks.get(blanket.slot) > ranks.get(bed.slot));
  // Even at overlapping center of pillow, hitItem picks pillow
  assert.equal(M.hitItem(items, 250, 310)?.slot, pillow.slot);
  assert.equal(M.hitItem(items, 450, 500)?.slot, blanket.slot);
  assert.equal(M.hitItem(items, 820, 220)?.slot, bed.slot);
});

// --- Item 4: Keyboard box navigation & tap confirmation ---
test('orderPictureNavSlots & stepPictureNavSlot step cleanly across active boxes and skip gone items', () => {
  const items = [
    { slot: 0, word: 'lamp', meaning: '灯', box: [600, 700, 800, 900] },
    { slot: 1, word: 'clock', meaning: '钟', box: [50, 500, 150, 620] },
    { slot: 2, word: 'mirror', meaning: '镜子', box: [80, 100, 200, 280] },
    { slot: 3, word: 'goneItem', meaning: '已消失', box: [50, 50, 100, 100], gone: true },
    { slot: 4, word: 'sink', meaning: '洗手池', box: [450, 100, 580, 300] },
  ];

  // Top row (band 0): mirror (x=190), clock (x=560); middle (band 2): sink; bottom (band 3): lamp
  assert.deepEqual(M.orderPictureNavSlots(items), [2, 1, 4, 0]);
  assert.equal(M.stepPictureNavSlot(items, null, 1), 2);
  assert.equal(M.stepPictureNavSlot(items, null, -1), 0);
  assert.equal(M.stepPictureNavSlot(items, 2, 1), 1);
  assert.equal(M.stepPictureNavSlot(items, 0, 1), 2, 'wraps forward from last to first');
  assert.equal(M.stepPictureNavSlot(items, 2, -1), 0, 'wraps backward from first to last');
  assert.equal(M.stepPictureNavSlot(items, 999, 1), 2, 'unknown current resets to first');
  assert.equal(M.stepPictureNavSlot([], null, 1), null);
  assert.equal(M.stepPictureNavSlot([items[3]], null, 1), null, 'only gone item -> null');
});

test('confirmTapSlot handles correct, wrong, and missing selection', () => {
  assert.equal(M.confirmTapSlot(null, 1), 'ignore');
  assert.equal(M.confirmTapSlot(1, null), 'ignore');
  assert.equal(M.confirmTapSlot(2, 2), 'correct');
  assert.equal(M.confirmTapSlot(2, 5), 'wrong');
  // 和鼠标一致：选中目标框里面的小框（床上的枕头）也算对；中心在目标框外仍算错。
  const items = [{ slot: 2, box: [100, 100, 600, 900] }, { slot: 5, box: [150, 200, 250, 350] }, { slot: 7, box: [700, 100, 900, 300] }];
  assert.equal(M.confirmTapSlot(2, 5, items), 'correct');
  assert.equal(M.confirmTapSlot(2, 7, items), 'wrong');
});

test('stepPictureNavSlotTab steps sequentially across boxes and releases to null at boundaries', () => {
  const items = [
    { slot: 0, word: 'mirror', meaning: '镜子', box: [80, 100, 200, 280] },
    { slot: 1, word: 'clock', meaning: '钟', box: [50, 500, 150, 620] },
  ];
  assert.equal(M.stepPictureNavSlotTab(items, null, 1), 0);
  assert.equal(M.stepPictureNavSlotTab(items, 0, 1), 1);
  assert.equal(M.stepPictureNavSlotTab(items, 1, 1), null, 'Tab past last box exits loop');
  assert.equal(M.stepPictureNavSlotTab(items, null, -1), null, 'Shift+Tab when unentered stays free');
  assert.equal(M.stepPictureNavSlotTab(items, 1, -1), 0);
  assert.equal(M.stepPictureNavSlotTab(items, 0, -1), null, 'Shift+Tab before first box exits loop');
});

// --- Item 5: Mastery progress union & finished lead skipping ---
test('calcPictureProgress takes union of doneSlots and cardSlots, ignores gone slots, and handles empty/pending states', () => {
  const items = [
    { slot: 0, word: 'a', meaning: 'A', box: [10, 10, 50, 50] },
    { slot: 1, word: 'b', meaning: 'B', box: [60, 60, 100, 100] },
    { slot: 2, word: 'c', meaning: 'C', box: [110, 110, 150, 150] },
    { slot: 3, word: 'd', meaning: 'D', box: [160, 160, 200, 200] },
    { slot: 9, word: 'gone', meaning: 'G', box: [210, 210, 250, 250], gone: true },
  ];

  // 2 answered right (slots 0, 1) + 2 in review (slots 1, 2) + stale gone slot 9 -> union is {0, 1, 2} = 3 / 4 = 75%
  const recPartial = mkPic('img-en-1', {
    picture: { image: 'a.jpg', items, doneSlots: [0, 1, 9], nextSlot: 10, rev: 0, level: 'daily' },
  });
  assert.deepEqual(M.calcPictureProgress(recPartial, new Set([1, 2, 9])), {
    total: 4,
    done: 3,
    inReview: 3,
    pct: 75,
    finished: false,
  });

  // All 4 mastered (3 answered + 1 in review, 0 overlap) -> 100%, finished=true
  const recDone = mkPic('img-en-2', {
    picture: { image: 'a.jpg', items, doneSlots: [0, 2, 3], nextSlot: 10, rev: 0, level: 'daily' },
  });
  assert.deepEqual(M.calcPictureProgress(recDone, new Set([1])), {
    total: 4,
    done: 4,
    inReview: 1,
    pct: 100,
    finished: true,
  });

  // Empty active items is never finished
  const recEmpty = mkPic('img-en-3', {
    picture: { image: 'a.jpg', items: [items[4]], doneSlots: [9], nextSlot: 10, rev: 0, level: 'daily' },
  });
  assert.deepEqual(M.calcPictureProgress(recEmpty, new Set()), {
    total: 0,
    done: 0,
    inReview: 0,
    pct: 0,
    finished: false,
  });

  // Pending generation image returns 0%
  const recPending = mkPic('img-en-4', {
    picture: { items: [], nextSlot: 0, rev: 0, level: 'daily', gen: { proto: 'openai', prompt: 'x', at: 1, state: 'polling' } },
  });
  assert.deepEqual(M.calcPictureProgress(recPending, new Set()), {
    total: 0,
    done: 0,
    inReview: 0,
    pct: 0,
    finished: false,
  });

  // Unlabelled / blank-word boxes are excluded from progress denominator so finished pics can reach 100%
  const recWithBlank = mkPic('img-en-5', {
    picture: {
      image: 'a.jpg',
      items: [items[0], { slot: 5, word: '   ', meaning: '', box: [300, 300, 400, 400] }],
      doneSlots: [0],
      nextSlot: 6,
      rev: 0,
      level: 'daily',
    },
  });
  assert.deepEqual(M.calcPictureProgress(recWithBlank, new Set()), {
    total: 1,
    done: 1,
    inReview: 0,
    pct: 100,
    finished: true,
  });
});

test('splitShelfLead skips finished picture for unfinished entry, never skips finished video, and falls back', () => {
  const items = [
    { slot: 0, word: 'a', meaning: 'A', box: [10, 10, 50, 50] },
    { slot: 1, word: 'b', meaning: 'B', box: [60, 60, 100, 100] },
  ];
  const picDone = mkPic('img-en-done', {
    lastPracticed: 9000,
    picture: { image: 'a.jpg', items, doneSlots: [0, 1], nextSlot: 2, rev: 0, level: 'daily' },
  });
  const picTodo = mkPic('img-en-todo', {
    lastPracticed: 5000,
    picture: { image: 'b.jpg', items, doneSlots: [0], nextSlot: 2, rev: 0, level: 'daily' },
  });
  const vidTodo = {
    id: 'vid-1',
    displayName: 'Zoo',
    videoFileName: 'zoo.mp4',
    subtitleFileName: 'zoo.srt',
    subtitleText: '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 10,
    completionRate: 20,
    dateAdded: 1000,
    lastPracticed: 7000,
    totalPracticeTime: 0,
  };
  const vidDone = { ...vidTodo, id: 'vid-done', lastPracticed: 9500, completionRate: 100 };

  const entries = [
    { kind: 'single', record: picDone, lastPracticed: 9000 },
    { kind: 'single', record: vidTodo, lastPracticed: 7000 },
    { kind: 'single', record: picTodo, lastPracticed: 5000 },
  ];
  const isFinPicOnly = (e) => e.kind === 'single' && e.record.mediaKind === 'image'
    ? M.calcPictureProgress(e.record).finished
    : false;

  const res = M.splitShelfLead(entries, isFinPicOnly);
  assert.equal(res.leadEntry?.record.id, 'vid-1', 'finished picture must not hog hero card');
  assert.deepEqual(res.restEntries.map(e => e.record.id), ['img-en-done', 'img-en-todo']);

  // Completed video remains unaffected by picture-only skip predicate
  const vidLeadRes = M.splitShelfLead([
    { kind: 'single', record: vidDone, lastPracticed: 9500 },
    { kind: 'single', record: picTodo, lastPracticed: 5000 },
  ], isFinPicOnly);
  assert.equal(vidLeadRes.leadEntry?.record.id, 'vid-done');

  // All finished -> fall back to first ready entry
  const allDone = [
    { kind: 'single', record: picDone, lastPracticed: 9000 },
    { kind: 'single', record: mkPic('img-en-done-2', { lastPracticed: 4000, picture: { image: 'c.jpg', items, doneSlots: [0, 1], nextSlot: 2, rev: 0, level: 'daily' } }), lastPracticed: 4000 },
  ];
  const resAll = M.splitShelfLead(allDone, isFinPicOnly);
  assert.equal(resAll.leadEntry?.record.id, 'img-en-done');

  // Calling without isFinished remains backward compatible
  const compat = M.splitShelfLead(entries);
  assert.equal(compat.leadEntry?.record.id, 'img-en-done');
});

console.log(`picture-stage ok (${passed} tests)`);
