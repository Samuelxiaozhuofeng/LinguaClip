/**
 * Pure boundary state machine, loop/drill transitions, section-end stops, and lockscreen
 * mark sync tests for mobile/listenBoundaries.ts (M1.1).
 * Run with: node mobile/test-listen.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `mobile-listen-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './mobile/listenBoundaries';",
      "export * from './mobile/listenTimeline';",
      "export { isMissedLineCard, missedLineIdsFromCards, canRemoveUnmarkedCard, planUnmarkCard, planSummaryRemoveCard, lineRefOf } from './mobile/listenMissed';",
      "export { newCard, schedule } from './utils/review';",
      "export { SPEEDS as LISTEN_SPEEDS, readListenSpeed, writeListenSpeed } from './mobile/useListen';",
      "export { READER_SPEEDS, readReaderSpeed, writeReaderSpeed } from './mobile/reader/useReaderPlayer';",
      "export { readLinePlayerSpeed, writeLinePlayerSpeed } from './mobile/ways/useLinePlayer';",
      "export { getWatchPrefs, saveWatchPrefs } from './utils/storage';",
    ].join('\n'),
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-react',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        loader: 'js',
        contents: 'export default { createElement: () => null }; export const createElement = () => null, useCallback = f => f, useEffect = () => {}, useMemo = f => f(), useRef = v => ({ current: v }), useState = v => [typeof v === "function" ? v() : v, () => {}], useSyncExternalStore = (_s, g) => g();',
      }));
    },
  }],
});

const {
  sectionEndOf,
  buildSectionStops,
  lineStopTime,
  evaluateWebBoundary,
  drillProgressFromLoops,
  resolveBgMarkLineId,
  mergeBgMarks,
  sectionEndOutcome,
  episodeEndOutcome,
  episodeDuration,
  snapTimeToLineStart,
  sectionTicks,
  isSectionHeard,
  sectionPreview,
  formatTimelineTime,
  isMissedLineCard,
  missedLineIdsFromCards,
  canRemoveUnmarkedCard,
  planUnmarkCard,
  planSummaryRemoveCard,
  lineRefOf,
  newCard,
  schedule,
  LISTEN_SPEEDS,
  readListenSpeed,
  writeListenSpeed,
  READER_SPEEDS,
  readReaderSpeed,
  writeReaderSpeed,
  readLinePlayerSpeed,
  writeLinePlayerSpeed,
  getWatchPrefs,
  saveWatchPrefs,
} = await import(out);

const lines = [
  { id: 1, startTime: 0.0, endTime: 2.0, text: 'First sentence.' },
  { id: 2, startTime: 2.2, endTime: 4.5, text: 'Second sentence.' },
  { id: 3, startTime: 4.5, endTime: 7.0, text: 'Third sentence (section 2 start).' },
  { id: 4, startTime: 7.5, endTime: 10.0, text: 'Fourth sentence.' },
];

const sections = [
  { id: 1, label: 'Section 1', startTime: 0, endTime: 4.5, subtitleIndices: [], subtitles: [lines[0], lines[1]] },
  { id: 2, label: 'Section 2', startTime: 4.5, endTime: 10.0, subtitleIndices: [], subtitles: [lines[2], lines[3]] },
];
const sectionOf = new Map(sections.flatMap((s, i) => s.subtitles.map(l => [l.id, i])));

// 1. Section boundaries and stops
assert.equal(sectionEndOf(sections, 0), 4.5);
assert.equal(sectionEndOf(sections, 1), 10.0);
assert.deepEqual(buildSectionStops(sections), [4.5, 10.0]);
assert.equal(lineStopTime(lines[1], sections, sectionOf), 4.5);

// Overlapping last line of section 0 is clamped to section 1's startTime
const overlapSections = [
  { id: 1, label: 'S1', startTime: 0, endTime: 5, subtitleIndices: [], subtitles: [{ id: 10, startTime: 0, endTime: 5.2, text: 'A' }] },
  { id: 2, label: 'S2', startTime: 5, endTime: 10, subtitleIndices: [], subtitles: [{ id: 11, startTime: 5.0, endTime: 9.0, text: 'B' }] },
];
assert.equal(sectionEndOf(overlapSections, 0), 5.0);
assert.deepEqual(buildSectionStops(overlapSections), [5.0, 9.0]);

// 2. Edge-triggered section-end stop (no infinite loop after pullback)
const base = {
  lines,
  paused: false,
  holdTo: null,
  loop: null,
  stops: [4.5, 10.0],
  autoPause: false,
  heldBoundary: null,
};

// Before crossing: no trigger
assert.equal(evaluateWebBoundary({ ...base, before: 4.3, now: 4.49 }).kind, 'none');
// Already past boundary: edge-triggered, does NOT fire
assert.equal(evaluateWebBoundary({ ...base, before: 4.55, now: 4.7 }).kind, 'none');
// Paused: does NOT fire
assert.equal(evaluateWebBoundary({ ...base, paused: true, before: 4.45, now: 4.55 }).kind, 'none');

// Crossing 4.5s: triggers sectionEnd and pulls back 20ms to 4.48s (still inside section 0!)
const secHit = evaluateWebBoundary({ ...base, before: 4.46, now: 4.52 });
assert.equal(secHit.kind, 'sectionEnd');
assert.equal(secHit.stopTime, 4.5);
assert.ok(Math.abs(secHit.pullBack - 4.48) < 1e-6);

// Resuming from 4.48s with heldBoundary = 4.5s does NOT re-trigger sectionEnd (prevents infinite stop loop)
assert.equal(evaluateWebBoundary({ ...base, before: 4.48, now: 4.53, heldBoundary: 4.5 }).kind, 'none');

// Free through mode (stops = []): never triggers sectionEnd
assert.equal(evaluateWebBoundary({ ...base, stops: [], before: 4.46, now: 4.55 }).kind, 'none');

// 3. holdAt ("listen again" in peek) takes precedence over loop & stops
const holdHit = evaluateWebBoundary({
  ...base,
  holdTo: 2.0,
  loop: { start: 0, end: 2.0, remaining: 2, completedLoops: 0, gapMs: 1000 },
  before: 1.95,
  now: 2.03,
});
assert.equal(holdHit.kind, 'holdEnd');
assert.ok(Math.abs(holdHit.pullBack - 1.98) < 1e-6);

// 4. Loop boundary (3-pass drill + infinite loop + EOF forceEnded)
const loop1 = evaluateWebBoundary({
  ...base,
  stops: [],
  loop: { start: 0, end: 2.0, remaining: 3, completedLoops: 0, gapMs: 1000 },
  before: 1.96,
  now: 2.02,
});
assert.equal(loop1.kind, 'loopEnd');
assert.equal(loop1.done, false);
assert.equal(loop1.completedLoops, 1);
assert.equal(loop1.nextRemaining, 2);
assert.ok(Math.abs(loop1.pullBack - 1.98) < 1e-6);

// Final pass (remaining === 0) finishes loop
const loopDone = evaluateWebBoundary({
  ...base,
  stops: [],
  loop: { start: 0, end: 2.0, remaining: 0, completedLoops: 3, gapMs: 1000 },
  before: 1.96,
  now: 2.01,
});
assert.equal(loopDone.kind, 'loopEnd');
assert.equal(loopDone.done, true);
assert.equal(loopDone.completedLoops, 4);

// Infinite loop (remaining === -1) stays -1 forever
const loopInf = evaluateWebBoundary({
  ...base,
  stops: [],
  loop: { start: 2.2, end: 4.5, remaining: -1, completedLoops: 7, gapMs: 1000 },
  before: 4.47,
  now: 4.51,
});
assert.equal(loopInf.kind, 'loopEnd');
assert.equal(loopInf.done, false);
assert.equal(loopInf.nextRemaining, -1);
assert.equal(loopInf.completedLoops, 8);

// EOF-aligned last line loop via forceEnded (even when paused / ended slightly before end)
const eofLoop = evaluateWebBoundary({
  ...base,
  stops: [],
  paused: true,
  forceEnded: true,
  loop: { start: 7.5, end: 10.0, remaining: 1, completedLoops: 2, gapMs: 1000 },
  before: 9.95,
  now: 9.98,
});
assert.equal(eofLoop.kind, 'loopEnd');
assert.equal(eofLoop.done, false);
assert.equal(eofLoop.completedLoops, 3);
assert.ok(Math.abs(eofLoop.pullBack - 9.96) < 1e-6);

// 5. Auto-pause (free mode sentence-end pause)
const ap1 = evaluateWebBoundary({
  ...base,
  stops: [],
  autoPause: true,
  before: 1.97,
  now: 2.02,
});
assert.equal(ap1.kind, 'sentencePause');
assert.equal(ap1.lineIndex, 0);
assert.equal(ap1.lineId, 1);
assert.ok(Math.abs(ap1.pullBack - 1.98) < 1e-6);

// Resuming after auto-pause with heldBoundary = 2.0 does not re-pause on line 0
assert.equal(
  evaluateWebBoundary({ ...base, stops: [], autoPause: true, heldBoundary: 2.0, before: 1.98, now: 2.03 }).kind,
  'none',
);

// 6. Drill progress mapping (tries = 3 -> armed with count = 4: 3 blind passes + 1 revealed pass)
assert.deepEqual(drillProgressFromLoops(0, 3), { play: 1, shown: false });
assert.deepEqual(drillProgressFromLoops(1, 3), { play: 2, shown: false });
assert.deepEqual(drillProgressFromLoops(2, 3), { play: 3, shown: false });
assert.deepEqual(drillProgressFromLoops(3, 3), { play: 3, shown: true });
assert.deepEqual(drillProgressFromLoops(4, 3), { play: 3, shown: true });

// 7. Lockscreen bg-mark resolution & merge into in-memory marks
// Exact lineId match
assert.equal(resolveBgMarkLineId(lines, { lineId: 3, startMs: 4500, text: 'Third sentence (section 2 start).' }), 3);
// Fallback to startMs when lineId is -1 (legacy event)
assert.equal(resolveBgMarkLineId(lines, { lineId: -1, startMs: 2210, text: 'Second sentence.' }), 2);
// Fallback to positionMs in gap between line 1 (end 2.0) and line 2 (start 2.2) -> resolves to line 1
assert.equal(resolveBgMarkLineId(lines, { startMs: 99999, positionMs: 2100 }), 1);

// mergeBgMarks adds new marks as 'open', preserves existing 'ok'/'more', avoids unnecessary copy
const initial = new Map([[1, 'ok'], [2, 'more']]);
const merged = mergeBgMarks(initial, [1, 2, 3]);
assert.equal(merged.get(1), 'ok');
assert.equal(merged.get(2), 'more');
assert.equal(merged.get(3), 'open');
assert.equal(mergeBgMarks(merged, [3]), merged, 'no-op merge returns identical Map reference');

// 8. Immediate missed-line review helpers (mobile/listenMissed.ts)
const mkCard = (start, reason, more = {}) => ({
  ...newCard(
    { id: `ep1|${start.toFixed(2)}`, deck: 'line', videoId: 'ep1', videoName: 'Ep 1', text: 'line', start, end: start + 2 },
    reason,
    1_700_000_000_000,
  ),
  ...more,
});

const cMissedFresh = mkCard(0.0, 'missed');
const cMissedMastered = mkCard(2.2, 'missed', { mastered: 1_700_000_001_000 });
const cSavedOnly = mkCard(4.5, 'saved');
const cSavedAndMissed = mkCard(7.5, 'saved', { reasons: ['saved', 'missed'], saved: true });
const cReviewedMissed = schedule(cMissedFresh, 3, 1_700_000_005_000);
const cWrongAndMissed = mkCard(0.0, 'wrong', { reasons: ['wrong', 'missed'] });
const cWordMissed = mkCard(0.0, 'missed', { deck: 'word', word: 'First' });

// Hydrate only unmastered line cards whose reasons include 'missed'
assert.equal(isMissedLineCard(cMissedFresh), true);
assert.equal(isMissedLineCard(cMissedMastered), false, 'mastered card is not shown as hard');
assert.equal(isMissedLineCard(cSavedOnly), false, 'saved-only card is not shown as hard');
assert.equal(isMissedLineCard(cSavedAndMissed), true);
assert.equal(isMissedLineCard(cWordMissed), false, 'word card ignored');
assert.deepEqual(
  missedLineIdsFromCards(lines, [cMissedFresh, cMissedMastered, cSavedOnly, cSavedAndMissed, cWordMissed]),
  [1, 4],
);

// Unmarking deletes ONLY fresh (State.New), non-saved, missed-only cards
assert.equal(canRemoveUnmarkedCard(null), false);
assert.equal(canRemoveUnmarkedCard(cMissedFresh), true);
assert.equal(canRemoveUnmarkedCard(cReviewedMissed), false, 'already reviewed card stays');
assert.equal(canRemoveUnmarkedCard(cSavedAndMissed), false, 'bookmarked card stays');
assert.equal(canRemoveUnmarkedCard(cWrongAndMissed), false, 'dictation-wrong card stays');

// In-listening unmark requires session creation; re-entering and unmarking an old card must NOT delete it
assert.equal(planUnmarkCard(null, true), 'noop');
assert.equal(planUnmarkCard(cMissedFresh, true), 'delete', 'same-session fresh missed-only card is deleted');
assert.equal(planUnmarkCard(cMissedFresh, false), 'strip', 'previous-session card is never deleted on unmark');
assert.equal(planUnmarkCard(cSavedAndMissed, true), 'strip', 'bookmarked card strips missed only');
assert.equal(planUnmarkCard(cReviewedMissed, true), 'strip', 'reviewed card strips missed only');
assert.equal(planUnmarkCard(cWrongAndMissed, true), 'strip', 'multi-reason card strips missed only');
assert.equal(planUnmarkCard(cSavedOnly, false), 'noop', 'card without missed reason is untouched');

// Summary "remove from review": deletes fresh missed-only; strips missed only on saved/reviewed/multi-reason cards
assert.equal(planSummaryRemoveCard(null), 'noop');
assert.equal(planSummaryRemoveCard(cMissedFresh), 'delete', 'summary deletes fresh missed-only card');
assert.equal(planSummaryRemoveCard(cSavedAndMissed), 'strip', 'summary keeps bookmarked card and strips missed only');
assert.equal(planSummaryRemoveCard(cReviewedMissed), 'strip', 'summary keeps reviewed card and strips missed only');
assert.equal(planSummaryRemoveCard(cWrongAndMissed), 'strip', 'summary keeps dictation-wrong card and strips missed only');
assert.equal(planSummaryRemoveCard(cSavedOnly), 'noop', 'summary ignores card without missed reason');

const ref = lineRefOf({ id: 'ep1', displayName: 'Ep 1', videoFileName: 'ep1.mp3', videoPath: '/a/ep1.mp3' }, lines[1]);
assert.deepEqual(ref, {
  videoId: 'ep1',
  videoName: 'ep1.mp3',
  videoPath: '/a/ep1.mp3',
  text: 'Second sentence.',
  start: 2.2,
  end: 4.5,
});

// 9. Speed persistence across mobile Listen (0.75-1.5x), Reader (0.75-2x), and LinePlayer (0.75/1x)
{
  const store = new Map();
  globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
  };

  assert.deepEqual(LISTEN_SPEEDS, [0.75, 0.9, 1, 1.25, 1.5]);
  assert.deepEqual(READER_SPEEDS, [0.75, 0.9, 1, 1.25, 1.5, 2]);

  // Missing legacy keys fall back to 1x
  assert.equal(readListenSpeed(), 1);
  assert.equal(readReaderSpeed(), 1);
  assert.equal(readLinePlayerSpeed(), 1);

  // Save & read back (including new 1.5x in Listen and 2x in Reader)
  assert.equal(writeListenSpeed(1.5), 1.5);
  assert.equal(store.get('linguaclip_speed_listen'), '1.5');
  assert.equal(readListenSpeed(), 1.5);

  assert.equal(writeReaderSpeed(2), 2);
  assert.equal(store.get('linguaclip_speed_watch'), '2');
  assert.equal(readReaderSpeed(), 2);
  assert.equal(readListenSpeed(), 1.5, 'reader speed does not overwrite listen speed');

  assert.equal(writeLinePlayerSpeed(0.75), 0.75);
  assert.equal(store.get('linguaclip_speed_dictation'), '0.75');
  assert.equal(readLinePlayerSpeed(), 0.75);

  // Invalid values & unsupported cross-device speeds safely fall back to 1x
  for (const bad of ['', 'fast', 'NaN', '0', '-1', '3', '2']) {
    store.set('linguaclip_speed_listen', bad);
    assert.equal(readListenSpeed(), 1, `listen invalid/unsupported "${bad}" falls back to 1x`);
  }
  for (const bad of ['', 'fast', '0.5', '3']) {
    store.set('linguaclip_speed_watch', bad);
    assert.equal(readReaderSpeed(), 1, `reader invalid "${bad}" falls back to 1x`);
  }
  for (const bad of ['', 'fast', '0.5', '1.25', '1.5', '2']) {
    store.set('linguaclip_speed_dictation', bad);
    assert.equal(readLinePlayerSpeed(), 1, `line player non-0.75 "${bad}" falls back to 1x`);
  }
  // Blur offers 1.25×, so it restores it; dictation's two-step toggle still does not.
  store.set('linguaclip_speed_dictation', '1.25');
  assert.equal(readLinePlayerSpeed([1, 0.75, 1.25]), 1.25);
  assert.equal(readLinePlayerSpeed(), 1);

  // getWatchPrefs / saveWatchPrefs whitelist round-trip stays intact alongside speed keys
  saveWatchPrefs({ listenSubs: 'show', listenThrough: true, listenTries: 4, kana: false, phraseMarks: true });
  writeListenSpeed(1.25);
  saveWatchPrefs({ listenThrough: false });
  const prefs = getWatchPrefs();
  assert.equal(prefs.listenSubs, 'show');
  assert.equal(prefs.listenThrough, false);
  assert.equal(prefs.listenTries, 4);
  assert.equal(prefs.kana, false);
  assert.equal(prefs.phraseMarks, true);
  assert.equal(readListenSpeed(), 1.25);

  // localStorage errors fall back safely without throwing
  globalThis.localStorage = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('denied'); },
    removeItem: () => { throw new Error('denied'); },
  };
  assert.equal(readListenSpeed(), 1);
  assert.equal(readReaderSpeed(), 1);
  assert.equal(readLinePlayerSpeed(), 1);
  assert.equal(writeListenSpeed(1.5), 1.5);
}

// 10. Section-end & episode-end outcomes (play-through never pops mid-episode cards/summary)
{
  assert.equal(sectionEndOutcome({ free: true, pass: 1, through: true }), 'continue');
  assert.equal(sectionEndOutcome({ free: true, pass: 2, through: true }), 'continue');
  assert.equal(sectionEndOutcome({ free: true, pass: 1, through: false }), 'summary');
  assert.equal(sectionEndOutcome({ free: false, pass: 1, through: false }), 'pass');
  assert.equal(sectionEndOutcome({ free: false, pass: 2, through: false }), 'summary');

  assert.equal(episodeEndOutcome({ free: true, pass: 1, alreadySummed: false }), 'summary');
  assert.equal(episodeEndOutcome({ free: false, pass: 1, alreadySummed: false }), 'pass');
  assert.equal(episodeEndOutcome({ free: false, pass: 1, alreadySummed: true }), 'summary');
  assert.equal(episodeEndOutcome({ free: false, pass: 2, alreadySummed: false }), 'summary');
}

// 11. Whole-episode timeline & section picker pure logic (mobile/listenTimeline.ts)
{
  const epLines = [
    { id: 1, startTime: 5.0, endTime: 10.0, text: 'Welcome back to the daily English podcast show today.' },
    { id: 2, startTime: 10.0, endTime: 18.0, text: 'Second sentence in section one.' },
    { id: 3, startTime: 120.0, endTime: 126.0, text: 'Now we move on to the second section of our discussion.' },
    { id: 4, startTime: 130.0, endTime: 138.0, text: 'Another line inside section two.' },
    { id: 5, startTime: 240.0, endTime: 246.0, text: '今日は東京の天気について少しお話ししたいと思いますのでよろしくお願いします。' },
    { id: 6, startTime: 250.0, endTime: 260.0, text: 'Final line of the episode.' },
  ];
  const epSections = [
    { id: 1, label: 'Section 1', startTime: 0, endTime: 120, subtitleIndices: [], subtitles: [epLines[0], epLines[1]] },
    { id: 2, label: 'Section 2', startTime: 120, endTime: 240, subtitleIndices: [], subtitles: [epLines[2], epLines[3]] },
    { id: 3, label: 'Section 3', startTime: 240, endTime: 360, subtitleIndices: [], subtitles: [epLines[4], epLines[5]] },
  ];

  // episodeDuration
  assert.equal(episodeDuration(300, epLines), 300);
  assert.equal(episodeDuration(0, epLines), 260, 'falls back to last subtitle end before metadata loads');
  assert.equal(episodeDuration(200, epLines), 260, 'never shorter than last subtitle end');
  assert.equal(episodeDuration(0, []), 0);

  // snapTimeToLineStart
  assert.deepEqual(snapTimeToLineStart([], 12.5), { index: -1, time: 12.5 });
  assert.deepEqual(snapTimeToLineStart(epLines, 0), { index: 0, time: 5.0 }, 'before first line snaps to line 0');
  assert.deepEqual(snapTimeToLineStart(epLines, 6.2), { index: 0, time: 5.0 }, 'closer to line 0 start');
  assert.deepEqual(snapTimeToLineStart(epLines, 7.5), { index: 0, time: 5.0 }, 'exact midpoint prefers earlier line');
  assert.deepEqual(snapTimeToLineStart(epLines, 8.1), { index: 1, time: 10.0 }, 'closer to line 1 start');
  assert.deepEqual(snapTimeToLineStart(epLines, 100.0), { index: 2, time: 120.0 }, 'long gap closer to section 2 start');
  assert.deepEqual(snapTimeToLineStart(epLines, 50.0), { index: 1, time: 10.0 }, 'long gap closer to line 1');
  assert.deepEqual(snapTimeToLineStart(epLines, 299.0), { index: 5, time: 250.0 }, 'past last line snaps to last line start');
  assert.deepEqual(snapTimeToLineStart(epLines, -5), { index: 0, time: 5.0 }, 'negative time clamps to 0 -> line 0');

  // sectionTicks
  assert.deepEqual(sectionTicks([epSections[0]], 300), [], 'single section has no divider ticks');
  assert.deepEqual(sectionTicks(epSections, 0), [], 'zero duration has no ticks');
  const ticks = sectionTicks(epSections, 300);
  assert.equal(ticks.length, 2);
  assert.equal(ticks[0].index, 1);
  assert.equal(ticks[0].startSec, 120);
  assert.ok(Math.abs(ticks[0].ratio - 0.4) < 1e-6);
  assert.equal(ticks[1].index, 2);
  assert.equal(ticks[1].startSec, 240);
  assert.ok(Math.abs(ticks[1].ratio - 0.8) < 1e-6);

  // isSectionHeard
  assert.equal(isSectionHeard(epSections, 0, {}), false);
  assert.equal(isSectionHeard(epSections, 0, { doneSections: new Set([2]) }), false, 'jumping to a later section never ticks earlier unheard ones');
  assert.equal(isSectionHeard(epSections, 1, { doneSections: new Set([1]) }), true, 'explicit doneSections marks heard');
  assert.equal(isSectionHeard(epSections, 2, { episodeDone: true }), true, 'episodeDone marks all sections heard');
  assert.equal(isSectionHeard(epSections, -1, { episodeDone: true }), false);
  assert.equal(isSectionHeard(epSections, 9, { episodeDone: true }), false);

  // sectionPreview
  assert.equal(sectionPreview(epSections[0], 6, 42), 'Welcome back to the daily English…');
  assert.equal(sectionPreview({ ...epSections[0], subtitles: [{ id: 1, startTime: 0, endTime: 2, text: 'Hello world.' }] }), 'Hello world.');
  const jaPrev = sectionPreview(epSections[2]);
  assert.ok(jaPrev.endsWith('…') && Array.from(jaPrev).length === 23, `CJK preview trims cleanly: ${jaPrev}`);
  assert.equal(sectionPreview({ id: 9, label: 'Empty', startTime: 0, endTime: 10, subtitleIndices: [], subtitles: [] }), '');

  // formatTimelineTime
  assert.equal(formatTimelineTime(0), '00:00');
  assert.equal(formatTimelineTime(-3), '00:00');
  assert.equal(formatTimelineTime(65.9), '01:05');
  assert.equal(formatTimelineTime(2400), '40:00');
  assert.equal(formatTimelineTime(3665), '1:01:05');
}

// 12. A7-3: mobile/Listen.tsx honors manual record.lang via resolveDictLang instead of only detectLang
{
  const prevLS = globalThis.localStorage;
  const ls = new Map();
  globalThis.localStorage = {
    getItem: k => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => { ls.set(k, String(v)); },
    removeItem: k => { ls.delete(k); },
  };
  globalThis.__mlLookupLangs = [];

  const listenLangOut = join(tmpdir(), `mobile-listen-lang-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `export { Listen } from './mobile/Listen.tsx';`,
      resolveDir: '.',
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    outfile: listenLangOut,
    logLevel: 'error',
    plugins: [{
      name: 'stub-mobile-listen-lang',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'shim' }));
        b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx-runtime', namespace: 'shim' }));
        b.onLoad({ filter: /^react$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
            export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
            export const Fragment = Symbol.for('react.fragment');
            export const useCallback = f => f;
            export const useEffect = () => {};
            export const useMemo = f => f();
            export const useRef = v => ({ current: v });
            export const useState = v => [typeof v === 'function' ? v() : v, () => {}];
            export const useSyncExternalStore = (_s, g) => g();
            export default { createElement, Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore };
          `,
        }));
        b.onLoad({ filter: /^jsx-runtime$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `import { createElement, Fragment } from 'react'; export { Fragment }; export const jsx = (t, p) => createElement(t, p, p?.children); export const jsxs = jsx; export const jsxDEV = jsx;`,
        }));
        b.onResolve({ filter: /\/useWordLookup$/ }, () => ({ path: 'wlookup', namespace: 'stub' }));
        b.onLoad({ filter: /^wlookup$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            export const useWordLookup = (lang) => {
              globalThis.__mlLookupLangs.push(lang);
              return { def: null, lookup: async () => {}, explain: undefined, close: () => {}, keep: async () => 'saved' };
            };
            export const cardWordForFirst = () => undefined;
            export const firstFields = () => null;
            export const saveWordCard = async () => 'saved';
          `,
        }));
        b.onResolve({ filter: /\/useListen$/ }, () => ({ path: 'ulisten', namespace: 'stub' }));
        b.onLoad({ filter: /^ulisten$/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            export const useListen = () => ({
              lines: [
                { id: 1, startTime: 0, endTime: 2, text: 'The quick brown fox is in the house and with a friend.' },
                { id: 2, startTime: 2, endTime: 4, text: 'That was for you and we have to go to the park.' },
              ],
              sections: [{ id: 1, label: 'S1', startTime: 0, endTime: 4, subtitleIndices: [0, 1], subtitles: [] }],
              section: { id: 1, label: 'S1', startTime: 0, endTime: 4, subtitleIndices: [0, 1], subtitles: [] },
              cur: { id: 1, startTime: 0, endTime: 2, text: 'The quick brown fox is in the house and with a friend.' },
              sec: 0, errorCode: '', leavePage: () => {}, pausedRef: { current: { paused: true } },
              free: false, mode: 'hide', queue: null, shown: false, pass: 1, playing: false,
              indexOf: new Map([[1, 0], [2, 1]]), holdFor: () => {}, release: () => {},
              peek: null, inDrill: false, summary: null, duration: 4, marks: new Map(),
              say: () => {}, setLineMarked: () => {}, drillNext: () => {}, next: () => {},
              flipMark: () => {}, markPrevIndex: () => -1, time: 0, throughPref: false,
              loopLine: false, autoPause: false, note: null, bindAudio: () => {},
              playOn: () => {}, pauseNow: () => {}, prev: () => {}, goFree: () => {},
              setMode: () => {}, toggleThrough: () => {}, toggleLoopLine: () => {},
              toggleAutoPause: () => {}, goStep: () => {}, seek: () => {}, closePeek: () => {},
              playLine: () => {}, openPeek: () => {}, ready: true, cycleSpeed: () => {},
              speed: 1, toggle: () => {}, replay: () => {}, passCard: false, hard: false,
              said: new Map(), answer: () => {}, easy: false, lastSec: true, startPass: () => {},
              moveOn: () => {}, setPassCard: () => {}, summaryLineId: null, toggleSummaryLine: () => {},
              goSection: () => {}, closeSummary: () => {},
            });
          `,
        }));
        b.onResolve({ filter: /pro\/useListenText$|hooks\/useSavedLines$|utils\/japanese$|utils\/jaSegments$|utils\/relisten$|mobile\/platform\/audioEngine$|mobile\/listenMissed$|mobile\/mediaSession$|mobile\/ListenParts$|mobile\/ListenProgressBar$|mobile\/SectionPicker$|mobile\/LineView$|mobile\/SpeakOutputSheet$|mobile\/WordSheet$|mobile\/ui$|\.\/*(platform\/audioEngine|listenMissed|mediaSession|ListenParts|ListenProgressBar|SectionPicker|LineView|SpeakOutputSheet|WordSheet|ui)$/ }, a => ({ path: a.path, namespace: 'stub-other' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-other' }, () => ({
          loader: 'js',
          contents: `
            const N = () => null;
            export const useListenText = () => ({ scroller: { current: null }, follow: true, setFollow: () => {}, leave: () => {}, hasTrans: false, trans: null, transBusy: false, openT: new Set(), onTrans: () => {} });
            export const useSavedLines = () => ({ savedIds: new Set(), savedItems: [], toggleSave: () => {} });
            export const downloadJa = async () => {}; export const loadJa = async () => false; export const useJaState = () => ({ ready: false, installed: false, running: false, failed: false, pct: 0 });
            export const settleSplits = async () => {};
            export const persistEpisodeListenDone = async () => null;
            export const AUDIO_ENGINE_PLATFORM = 'web';
            export const removeMissedFromReview = async () => null; export const restoreMissedToReview = async () => {};
            export const useMediaSession = () => {};
            export const Blind = N, DrillBar = N, HeardAsk = N, PassSheet = N, StepBar = N, Summary = N, ListenTimeline = N, SectionPicker = N, LineCard = N, Transcript = N, SpeakOutputSheet = N, WordSheet = N, Btn = N, Card = N;
            export const btnPrimary = ''; export const errText = s => s;
          `,
        }));
      },
    }],
  });

  const { Listen } = await import(listenLangOut);
  try {
    const rec = {
      id: 'ml-lang-1', displayName: 'Manual Listen', videoFileName: 'ep.mp3', subtitleFileName: 'ep.srt',
      subtitleText: '', lang: 'no', currentSubtitleIndex: 0, currentSectionIndex: 0,
      totalSubtitles: 2, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
    };
    Listen({ record: rec, onBack: () => {} });
    assert.equal(globalThis.__mlLookupLangs.at(-1), 'no', 'A7-3 mobile Listen: manual record.lang ("no") wins over detectLang ("en")');
  } finally {
    globalThis.localStorage = prevLS;
  }
}

console.log('mobile listen ok');
