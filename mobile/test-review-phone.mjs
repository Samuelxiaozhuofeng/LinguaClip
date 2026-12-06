/**
 * Pure-logic checks for phone review & card library (mobile/review/cardFilter.ts, utils/review.ts,
 * utils/reviewDefer.ts, utils/deckLang.ts): language deck pills, search & filter, queue delete
 * & finished count, defer-to-back ordering, AnkiDroid status classification & export summary.
 * Run with: node mobile/test-review-phone.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `mobile-review-phone-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './mobile/review/cardFilter';",
      "export * from './mobile/review/reviewBatch';",
      "export { DEVICE_ONLY, planLocalStorage } from './utils/backup';",
      "export { checkDictation } from './mobile/dictation';",
      "export { filterPairedNearExtras, groupGradedPieces } from './mobile/gradedPieces';",
      "export { cardLangs } from './utils/deckLang';",
      "export { dueQueue, newCard } from './utils/review';",
      "export { deferCard, readDeferred } from './utils/reviewDefer';",
    ].join('\n'),
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
});

// Minimal localStorage stub for reviewDefer.ts
const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
};

const {
  buildLangPills,
  resolveLangFilter,
  filterLibraryCards,
  unsentAnkiCount,
  removeCardFromQueue,
  shouldDeferCard,
  finishedCardCount,
  roundSummaryCounts,
  pickContinueRecord,
  classifyAnkiStatus,
  buildExportSummary,
  cardScheduleLabel,
  stripHtmlPlain,
  REVIEW_LANG_KEY,
  REVIEW_BATCH_KEY,
  REVIEW_LISTEN_ONLY_KEY,
  getReviewLangPref,
  setReviewLangPref,
  getReviewBatchPref,
  setReviewBatchPref,
  getReviewListenOnlyPref,
  setReviewListenOnlyPref,
  batchLimitOf,
  allDueOrdered,
  buildDueLangPills,
  shouldShowLangChips,
  resolveReviewLang,
  filterDueByLang,
  sliceReviewBatch,
  planReviewQueue,
  planNextBatch,
  DEVICE_ONLY,
  planLocalStorage,
  checkDictation,
  filterPairedNearExtras,
  groupGradedPieces,
  cardLangs,
  dueQueue,
  newCard,
  deferCard,
  readDeferred,
} = await import(out);

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

const mk = (id, more = {}) => ({
  ...newCard(
    {
      id,
      deck: 'line',
      videoId: 'v-en',
      videoName: 'English Pod',
      text: 'Hello world today',
      start: 10,
      end: 13,
      ...more,
    },
    'saved',
    NOW - DAY,
  ),
  ...more,
});

const records = [
  { id: 'v-en', lang: 'en' },
  { id: 'v-ja', lang: 'ja' },
  { id: 'v-other' },
];

const cEn1 = mk('c-en-1', { videoId: 'v-en', videoName: 'Daily English', text: 'I love coffee in the morning.', fsrs: { ...mk('t').fsrs, due: NOW - 5000 } });
const cEn2 = mk('c-en-2', { videoId: 'v-en', videoName: 'Daily English', text: 'Take a rain check.', ankiAt: NOW - 1000, fsrs: { ...mk('t').fsrs, due: NOW + 2 * DAY } });
const cJa1 = mk('c-ja-1', { videoId: 'v-ja', videoName: 'NHK News', text: '今日はいい天気ですね。', fsrs: { ...mk('t').fsrs, due: NOW - 2000 } });
const cOther = mk('c-other', { videoId: 'v-other', videoName: 'Misc', text: '12345 67890', fsrs: { ...mk('t').fsrs, due: NOW - 1000 } });
const cWordJa = mk('w-ja-1', {
  deck: 'word',
  videoId: 'v-ja',
  videoName: 'NHK News',
  word: '天気',
  text: '今日はいい天気ですね。',
  definition: '<b>weather</b>',
  fsrs: { ...mk('t').fsrs, due: NOW - 3000 },
});
const cSilent = mk('c-silent', { videoId: '', videoName: 'Old Bookmark', start: -1, end: -1, text: 'Legacy bookmark' });

const all = [cEn1, cEn2, cJa1, cOther, cWordJa, cSilent];
const langs = cardLangs(all, records);

// 1. Language deck pills & fallback when switching deck
const linePills = buildLangPills(all, langs, 'line');
assert.deepEqual(
  linePills,
  [
    { lang: 'all', count: 5 },
    { lang: 'ja', count: 1 },
    { lang: 'en', count: 2 }, // cEn1, cEn2
    { lang: 'other', count: 2 }, // cOther ('12345 67890') + cSilent (short text with no video)
  ],
);
const wordPills = buildLangPills(all, langs, 'word');
assert.deepEqual(wordPills, [{ lang: 'all', count: 1 }, { lang: 'ja', count: 1 }]);
assert.equal(resolveLangFilter('en', wordPills), 'all', 'falls back to all when picked lang absent in deck');
assert.equal(resolveLangFilter('ja', wordPills), 'ja');

// 2. Filter by deck, language, search query (sentence / word / videoName) and sort (audio first, then due)
const allLines = filterLibraryCards(all, { deck: 'line', lang: 'all', langs, query: '' });
assert.equal(allLines[allLines.length - 1].id, 'c-silent', 'silent card sorted last');
const enLines = filterLibraryCards(all, { deck: 'line', lang: 'en', langs, query: '' });
assert.deepEqual(enLines.map(c => c.id), ['c-en-1', 'c-en-2']);
const searchedLine = filterLibraryCards(all, { deck: 'line', lang: 'all', langs, query: 'COFFEE' });
assert.deepEqual(searchedLine.map(c => c.id), ['c-en-1']);
const searchedWord = filterLibraryCards(all, { deck: 'word', lang: 'all', langs, query: '天気' });
assert.deepEqual(searchedWord.map(c => c.id), ['w-ja-1']);
assert.equal(unsentAnkiCount(enLines), 1, 'cEn1 unsent; cEn2 already sent');

// 3. Delete in review: removes later in-round repeats and excludes deleted card from finished count
const queue = [cEn1, cJa1, cEn1, cOther];
const afterDel = removeCardFromQueue(queue, 0, 'c-en-1');
assert.deepEqual(afterDel.map(c => c.id), ['c-en-1', 'c-ja-1', 'c-other'], 'later repeat of c-en-1 removed');
assert.equal(finishedCardCount(afterDel, new Set(['c-en-1'])), 2);
assert.equal(finishedCardCount(afterDel, new Set()), 3, 'restoring brings count back to 3');

// 4. Defer on skip / mid-session exit + dueQueue ordering
assert.equal(shouldDeferCard(cEn1, false, new Set()), true);
assert.equal(shouldDeferCard(cEn1, false, new Set(['c-en-1'])), false, 'already graded Again this round is not deferred');
assert.equal(shouldDeferCard(cEn1, true, new Set()), false, 'done screen does not defer');

deferCard('c-en-1', NOW + 10);
deferCard('c-ja-1', NOW + 20);
const ordered = dueQueue([cEn1, cJa1, cOther], 'line', NOW, 15, readDeferred());
assert.deepEqual(
  ordered.map(c => c.id),
  ['c-other', 'c-en-1', 'c-ja-1'],
  'non-deferred first, then deferred in defer order',
);

// Grading a deferred card invalidates its older defer timestamp
const gradedEn1 = { ...cEn1, fsrs: { ...cEn1.fsrs, due: NOW - 6000, last_review: NOW + 100 } };
const orderedAfterGrade = dueQueue([gradedEn1, cJa1, cOther], 'line', NOW, 15, readDeferred());
assert.deepEqual(orderedAfterGrade.map(c => c.id), ['c-en-1', 'c-other', 'c-ja-1']);

// 5. AnkiDroid status classification (including installed + permitted but uninitialized)
assert.equal(classifyAnkiStatus(null), 'loading');
assert.equal(classifyAnkiStatus({ installed: false, permitted: false, apiAvailable: false }), 'not_installed');
assert.equal(classifyAnkiStatus({ installed: true, permitted: false, apiAvailable: false }), 'no_permission');
assert.equal(classifyAnkiStatus({ installed: true, permitted: true, apiAvailable: false }), 'not_initialized');
assert.equal(classifyAnkiStatus({ installed: true, permitted: true, apiAvailable: true, version: '2.19.0' }), 'ready');

// 6. Export summary formatting
const summary = buildExportSummary({
  sent: ['a', 'b'],
  skipped: 1,
  silent: 1,
  refused: 2,
  unmarked: 1,
  stopped: { why: 'anki', error: 'anki:api_unavailable' },
});
assert.equal(summary.headlineKey, 'm.ankiSentSummary');
assert.equal(summary.sentCount, 2);
assert.deepEqual(summary.notes.map(n => [n.key, n.n]), [
  ['m.ankiNoteSkipped', 1],
  ['m.ankiNoteSilent', 1],
  ['m.ankiNoteRefused', 2],
  ['m.ankiNoteUnmarked', 1],
]);
assert.equal(summary.stopped?.key, 'm.ankiStoppedAnki');

const emptySummary = buildExportSummary({ sent: [], skipped: 3, silent: 0, refused: 0, unmarked: 0 });
assert.equal(emptySummary.headlineKey, 'm.ankiSentNone');
assert.equal(emptySummary.stopped, undefined);

// 7. Schedule labels & plain HTML stripping
assert.equal(cardScheduleLabel(cSilent, NOW).kind, 'noAudio');
assert.equal(cardScheduleLabel({ ...cEn1, mastered: NOW }, NOW).kind, 'mastered');
assert.equal(cardScheduleLabel(cEn1, NOW).kind, 'dueNow');
{
  const midday = new Date(2026, 5, 15, 10, 0, 0).getTime();
  assert.equal(cardScheduleLabel({ ...cEn1, fsrs: { ...cEn1.fsrs, due: midday + 2 * 3600_000 } }, midday).kind, 'laterToday');
  assert.equal(cardScheduleLabel({ ...cEn1, fsrs: { ...cEn1.fsrs, due: midday + DAY } }, midday).kind, 'tomorrow');
}
assert.equal(cardScheduleLabel({ ...cEn1, fsrs: { ...cEn1.fsrs, due: NOW + DAY } }, NOW).kind, 'tomorrow');
assert.equal(cardScheduleLabel(cEn2, NOW).kind, 'inDays');
assert.equal(stripHtmlPlain('<b>weather</b> <i>noun</i>'), 'weather noun');

// 7b. Picture word cards stay playable in library sort even when recordById is passed (A5-6)
{
  const picWord = mk('w-pic-1', {
    deck: 'word',
    videoId: 'img-en-kitchen',
    videoName: 'Kitchen',
    word: 'kettle',
    text: 'The kettle is boiling.',
    start: 0,
    end: 0,
    fsrs: { ...mk('t').fsrs, due: NOW - 5000 },
  });
  const vidWord = mk('w-vid-1', {
    deck: 'word',
    videoId: 'v-en',
    videoPath: '/ep.mp4',
    videoName: 'Daily English',
    word: 'coffee',
    text: 'I love coffee.',
    start: 10,
    end: 13,
    fsrs: { ...mk('t').fsrs, due: NOW - 1000 },
  });
  const silentSpeakWord = mk('w-silent-speak', {
    deck: 'word',
    videoId: 'v-en',
    videoPath: '/ep.mp4',
    videoName: 'Daily English',
    word: 'phrase',
    text: 'Made up sentence.',
    start: 0,
    end: 0,
    fsrs: { ...mk('t').fsrs, due: NOW - 9000 },
  });
  const recMap = new Map([['v-en', { id: 'v-en', mediaKind: 'video', videoPath: '/ep.mp4' }]]);
  const sortedWords = filterLibraryCards([vidWord, silentSpeakWord, picWord], {
    deck: 'word',
    lang: 'all',
    langs: null,
    query: '',
    recordById: recMap,
  });
  assert.deepEqual(sortedWords.map(c => c.id), ['w-pic-1', 'w-vid-1', 'w-silent-speak']);
}

// 8. Accurate round summary counts (only graded or mastered count; skipped & deleted count as unfinished)
assert.deepEqual(
  roundSummaryCounts([cEn1, cJa1, cOther], new Set(['c-en-1', 'c-ja-1']), new Set()),
  { completed: 2, unfinished: 1 },
  '1 skipped card counted in unfinished',
);
assert.deepEqual(
  roundSummaryCounts([cEn1, cJa1, cEn1, cOther], new Set(['c-en-1']), new Set(['c-en-1', 'c-other'])),
  { completed: 0, unfinished: 3 },
  'deleted card never counts as completed even if graded Again earlier',
);
assert.deepEqual(
  roundSummaryCounts([cEn1, cJa1], new Set(['c-en-1', 'c-ja-1']), new Set()),
  { completed: 2, unfinished: 0 },
  'all graded -> 0 unfinished',
);

// 9. Review-done "Continue" record selection (most recent playable record)
const recsForContinue = [
  { id: 'r-old', displayName: 'Old Ep', videoPath: 'https://example.com/old.mp3', lastPracticed: 100 },
  { id: 'r-job', displayName: 'Importing', videoPath: 'https://example.com/j.mp3', lastPracticed: 999, importJob: { stage: 'cloud', source: 'x' } },
  { id: 'r-missing-blob', displayName: 'Missing Blob', videoPath: 'blob:gone', lastPracticed: 800 },
  { id: 'r-latest', displayName: 'Latest Ep', videoPath: 'https://example.com/new.mp3', lastPracticed: 500 },
  { id: 'r-no-audio', displayName: 'No Audio', videoPath: '', lastPracticed: 700 },
];
assert.equal(pickContinueRecord(recsForContinue, { haveBlobs: new Set(['present']) })?.id, 'r-latest');
assert.equal(pickContinueRecord(recsForContinue, { haveBlobs: new Set(['gone']) })?.id, 'r-missing-blob');
assert.equal(pickContinueRecord(recsForContinue, { android: true })?.id, 'r-latest', 'android skips blob: paths');
assert.equal(pickContinueRecord(recsForContinue, { android: true, missingAndroid: new Set(['r-latest']) })?.id, 'r-old');
assert.equal(pickContinueRecord([]), null);

// 10. Review-done "Continue" includes subtitle-only desktop records when no playable audio exists (matches Home.tsx)
const subOnlyRecs = [
  { id: 'desk-empty', displayName: 'Empty Sub', videoPath: '', subtitleText: '   ', lastPracticed: 950 },
  { id: 'desk-job', displayName: 'Importing Sub', videoPath: '', subtitleText: '1\n00:00:00,000 --> 00:00:02,000\nHi', lastPracticed: 900, importJob: { stage: 'cloud', source: 'x' } },
  { id: 'desk-no-path', displayName: 'No Path Sub', videoPath: '', subtitleText: '1\n00:00:00,000 --> 00:00:02,000\nHello', lastPracticed: 600 },
  { id: 'desk-local', displayName: 'Desktop Path', videoPath: '/Users/alice/ep.mp4', subtitleText: '1\n00:00:00,000 --> 00:00:02,000\nWorld', lastPracticed: 800 },
];
assert.equal(pickContinueRecord(subOnlyRecs)?.id, 'desk-local', 'web falls back to most recent subtitle-only record');
assert.equal(
  pickContinueRecord(subOnlyRecs, { android: true, missingAndroid: new Set(['desk-local']) })?.id,
  'desk-local',
  'android falls back to subtitle-only record when all local audio files are missing',
);
assert.equal(
  pickContinueRecord([...subOnlyRecs, { id: 'playable', displayName: 'Playable', videoPath: 'https://example.com/a.mp3', lastPracticed: 100 }])?.id,
  'playable',
  'playable audio still takes precedence over newer subtitle-only records',
);
assert.equal(pickContinueRecord([subOnlyRecs[0], subOnlyRecs[1]]), null, 'blank subtitle or active import job ignored');

// 11. Review dictation near-miss display: paired near-miss input is never double-marked as extra
const nearSimple = checkDictation('I walked home', 'I walk home', true);
const filteredSimple = filterPairedNearExtras(nearSimple.pieces);
assert.equal(filteredSimple.filter(p => p.kind === 'extra').length, 0, 'paired walk is not shown as struck-through extra');
assert.equal(filteredSimple.filter(p => p.kind === 'miss' && p.near).length, 1, 'walked stays marked as near');
assert.equal(filteredSimple.map(p => p.s).join(''), 'I walked home', 'spacing remains exact after suppressing paired extra');

const nearWithTrueExtra = checkDictation('I walked home', 'I very walk home', true);
const filteredWithExtra = filterPairedNearExtras(nearWithTrueExtra.pieces);
assert.deepEqual(filteredWithExtra.filter(p => p.kind === 'extra').map(p => p.s), ['very'], 'genuinely extra word stays struck through');
assert.equal(filteredWithExtra.filter(p => p.kind === 'miss' && p.near).length, 1);

const nearDupTyped = checkDictation('I walked home', 'I walk walk home', true);
const filteredDup = filterPairedNearExtras(nearDupTyped.pieces);
assert.deepEqual(filteredDup.filter(p => p.kind === 'extra').map(p => p.s), ['walk'], 'only one copy of duplicated typed word is consumed by near pairing');

const nearTwo = checkDictation('walked talked', 'walk talk', true);
const filteredTwo = filterPairedNearExtras(nearTwo.pieces);
assert.equal(filteredTwo.filter(p => p.kind === 'extra').length, 0);
assert.equal(filteredTwo.map(p => p.s).join(''), 'walked talked');
assert.equal(groupGradedPieces(nearSimple.pieces).filter(g => g.piece?.kind === 'extra').length, 0);

// 12. Phone fragmented review: language chips (>=2 due langs), fallback to all, >15 cards unfiltered before lang slice, batching 10/20/all
{
  const manyRecs = [
    { id: 'v-en', lang: 'en' },
    { id: 'v-ja', lang: 'ja' },
  ];
  // 16 earlier-due English lines + 12 later-due Japanese lines + 2 Japanese words = 30 due cards
  // Ensures desktop SESSION_SIZE=15 never truncates Japanese cards before language filtering.
  const manyCards = [
    ...Array.from({ length: 16 }, (_, i) => mk(`en-l-${i}`, {
      videoId: 'v-en',
      text: `English sentence number ${i}`,
      fsrs: { ...mk('t').fsrs, due: NOW - 100_000 + i * 100 },
    })),
    ...Array.from({ length: 12 }, (_, i) => mk(`ja-l-${i}`, {
      videoId: 'v-ja',
      text: `日本語の例文その${i}です。`,
      fsrs: { ...mk('t').fsrs, due: NOW - 50_000 + i * 100 },
    })),
    ...Array.from({ length: 2 }, (_, i) => mk(`ja-w-${i}`, {
      deck: 'word',
      videoId: 'v-ja',
      word: `単語${i}`,
      text: `日本語の例文その${i}です。`,
      fsrs: { ...mk('t').fsrs, due: NOW - 60_000 + i * 100 },
    })),
    // Not due yet: must be excluded from pills and queue
    mk('ja-future', {
      videoId: 'v-ja',
      text: '明日のカード',
      fsrs: { ...mk('t').fsrs, due: NOW + 2 * DAY },
    }),
  ];
  const manyLangs = cardLangs(manyCards, manyRecs);

  // Skipped (deferred) line cards go after every other due card, words included (docs/review.md「没打分的卡排到后面」).
  {
    const ten = Array.from({ length: 10 }, (_, i) => mk(`skip-${i}`, { fsrs: { ...mk('t').fsrs, due: NOW - DAY } }));
    const word = mk('skip-word', { deck: 'word', word: 'hello', fsrs: { ...mk('t').fsrs, due: NOW - DAY } });
    const deferred = Object.fromEntries(ten.map((c, i) => [c.id, NOW - 1000 + i]));
    const next = planNextBatch([...ten, word], cardLangs([...ten, word], manyRecs), 'all', '10', NOW, deferred);
    assert.equal(next.nextBatch[0]?.id, 'skip-word', 'after skipping a whole batch of lines, the unseen word card comes first');
  }
  // A 10-card round still reaches word cards when sentence cards pile up (≤15 + ≤15 per old session).
  {
    const lines = Array.from({ length: 40 }, (_, i) => mk(`pile-l-${i}`, { fsrs: { ...mk('t').fsrs, due: NOW - DAY + i } }));
    const words = Array.from({ length: 5 }, (_, i) => mk(`pile-w-${i}`, { deck: 'word', word: 'w' + i, fsrs: { ...mk('t').fsrs, due: NOW - DAY + i } }));
    const all = [...lines, ...words];
    const first = planReviewQueue(all, cardLangs(all, manyRecs), 'all', '10', NOW, {});
    assert.equal(first.batch.length, 10);
    assert.equal(first.remaining, 35);
    const second = sliceReviewBatch(first.filtered.filter(c => !first.batch.includes(c)), '10', {});
    assert.ok(second.batch.some(c => c.deck === 'word'), 'second round of 10 includes word cards');
  }
  const orderedAll = allDueOrdered(manyCards, NOW, {});
  assert.equal(orderedAll.length, 30, 'allDueOrdered keeps all 30 due cards without 15-card truncation');
  assert.deepEqual(
    orderedAll.slice(-2).map(c => c.id),
    ['ja-w-0', 'ja-w-1'],
    'word cards still follow all sentence cards in original dueQueue order',
  );

  // Pick Japanese with default batch 10
  const jaPlan10 = planReviewQueue(manyCards, manyLangs, 'ja', '10', NOW, {});
  assert.equal(jaPlan10.showLangChips, true, '2 due languages show chips');
  assert.deepEqual(jaPlan10.pills, [
    { lang: 'all', count: 30 },
    { lang: 'ja', count: 14 },
    { lang: 'en', count: 16 },
  ]);
  assert.equal(jaPlan10.lang, 'ja');
  assert.equal(jaPlan10.batch.length, 10);
  assert.equal(jaPlan10.remaining, 4);
  assert.deepEqual(jaPlan10.batch.map(c => c.id), [...Array.from({ length: 8 }, (_, i) => `ja-l-${i}`), 'ja-w-0', 'ja-w-1'], 'word cards get their share of a 10-card round');

  // Batch 20 & all
  const allPlan20 = planReviewQueue(manyCards, manyLangs, 'all', '20', NOW, {});
  assert.equal(allPlan20.batch.length, 20);
  assert.equal(allPlan20.remaining, 10);
  const allPlanInf = planReviewQueue(manyCards, manyLangs, 'all', 'all', NOW, {});
  assert.equal(allPlanInf.batch.length, 30);
  assert.equal(allPlanInf.remaining, 0);
  assert.equal(batchLimitOf('10'), 10);
  assert.equal(batchLimitOf('20'), 20);
  assert.equal(batchLimitOf('all'), Infinity);
  assert.deepEqual(sliceReviewBatch(orderedAll.slice(0, 5), '10'), { batch: orderedAll.slice(0, 5), remaining: 0 });

  // Picked language absent today -> falls back to 'all'
  const fallbackPlan = planReviewQueue(manyCards, manyLangs, 'es', '10', NOW, {});
  assert.equal(fallbackPlan.lang, 'all', 'saved Spanish with 0 due cards falls back to all');
  assert.equal(fallbackPlan.batch.length, 10);
  assert.equal(fallbackPlan.batch[0].id, 'en-l-0');

  // Only 1 due language -> chips hidden, picked absent lang still falls back to 'all'
  const onlyEn = manyCards.filter(c => c.videoId === 'v-en');
  const onlyEnLangs = cardLangs(onlyEn, manyRecs);
  const singleLangPlan = planReviewQueue(onlyEn, onlyEnLangs, 'ja', '10', NOW, {});
  assert.equal(singleLangPlan.showLangChips, false, 'single due language hides language chips');
  assert.equal(shouldShowLangChips(buildDueLangPills([], onlyEnLangs)), false);
  assert.equal(resolveReviewLang('ja', singleLangPlan.pills), 'all');
  assert.equal(singleLangPlan.lang, 'all');
  assert.equal(singleLangPlan.batch.length, 10);
  assert.equal(singleLangPlan.remaining, 6);

  // planNextBatch: stays in Japanese while Japanese cards remain
  const afterFirst10Ja = manyCards.filter(c => !jaPlan10.batch.some(b => b.id === c.id));
  const nextJa = planNextBatch(afterFirst10Ja, manyLangs, 'ja', '10', NOW, {});
  assert.equal(nextJa.nextLang, 'ja');
  assert.equal(nextJa.switchedToAll, false);
  assert.equal(nextJa.totalRemaining, 4);
  assert.deepEqual(nextJa.nextBatch.map(c => c.id), ['ja-l-8', 'ja-l-9', 'ja-l-10', 'ja-l-11']);

  // planNextBatch: Japanese finished, English remains -> switches to all
  const onlyEnLeft = manyCards.filter(c => c.videoId === 'v-en');
  const nextOther = planNextBatch(onlyEnLeft, manyLangs, 'ja', '10', NOW, {});
  assert.equal(nextOther.nextLang, 'all');
  assert.equal(nextOther.switchedToAll, true);
  assert.equal(nextOther.totalRemaining, 16);
  assert.equal(nextOther.nextBatch.length, 10);
  assert.equal(nextOther.showLangChips, false);

  // planNextBatch: nothing due left
  const nextNone = planNextBatch([], manyLangs, 'ja', '10', NOW, {});
  assert.equal(nextNone.totalRemaining, 0);
  assert.equal(nextNone.nextBatch.length, 0);

  // filterDueByLang direct check
  assert.equal(filterDueByLang(orderedAll, 'ja', manyLangs).length, 14);
  assert.equal(filterDueByLang(orderedAll, 'all', manyLangs).length, 30);
}

// 13. Phone review localStorage prefs & DEVICE_ONLY isolation
{
  ls.clear();
  assert.equal(getReviewLangPref(), 'all');
  assert.equal(getReviewBatchPref(), '10');
  assert.equal(getReviewListenOnlyPref(), false);

  setReviewLangPref('ja');
  setReviewBatchPref('20');
  setReviewListenOnlyPref(true);
  assert.equal(ls.get(REVIEW_LANG_KEY), 'ja');
  assert.equal(ls.get(REVIEW_BATCH_KEY), '20');
  assert.equal(ls.get(REVIEW_LISTEN_ONLY_KEY), '1');
  assert.equal(getReviewLangPref(), 'ja');
  assert.equal(getReviewBatchPref(), '20');
  assert.equal(getReviewListenOnlyPref(), true);

  setReviewBatchPref('all');
  setReviewListenOnlyPref(false);
  assert.equal(getReviewBatchPref(), 'all');
  assert.equal(getReviewListenOnlyPref(), false);

  // Corrupt values safely fall back to defaults
  ls.set(REVIEW_LANG_KEY, 'xx-invalid');
  ls.set(REVIEW_BATCH_KEY, '999');
  assert.equal(getReviewLangPref(), 'all');
  assert.equal(getReviewBatchPref(), '10');

  // All 3 keys live in DEVICE_ONLY and are skipped in cross-platform restore
  for (const k of [REVIEW_LANG_KEY, REVIEW_BATCH_KEY, REVIEW_LISTEN_ONLY_KEY]) {
    assert.ok(DEVICE_ONLY.includes(k), `${k} must be in DEVICE_ONLY`);
  }
  const crossPlan = planLocalStorage(
    { [REVIEW_LANG_KEY]: 'ja', [REVIEW_BATCH_KEY]: '20', [REVIEW_LISTEN_ONLY_KEY]: '1' },
    { linguaclip_lang: 'zh', [REVIEW_LANG_KEY]: 'en', [REVIEW_BATCH_KEY]: 'all', [REVIEW_LISTEN_ONLY_KEY]: '0' },
    { crossPlatform: true, target: 'desktop' },
  );
  const setKeys = crossPlan.set.map(([k]) => k);
  assert.equal(setKeys.includes(REVIEW_LANG_KEY), false);
  assert.equal(setKeys.includes(REVIEW_BATCH_KEY), false);
  assert.equal(setKeys.includes(REVIEW_LISTEN_ONLY_KEY), false);
  assert.deepEqual(crossPlan.remove, []);
}

console.log('mobile review phone ok');
