/**
 * Picture-word core pure logic tests (utils/picture/* & utils/mediaKind.ts).
 * Run with: node test-picture.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `picture-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/ids.ts';",
      "export * from './utils/picture/boxes.ts';",
      "export * from './utils/picture/article.ts';",
      "export * from './utils/picture/judge.ts';",
      "export * from './utils/picture/store.ts';",
      "export * from './utils/picture/cards.ts';",
      "export * from './utils/picture/crossModule.ts';",
      "export { mediaKindOf, isImage, isTextOnly, cardHasAudio } from './utils/mediaKind.ts';",
      "export { hasAudio, inReview } from './utils/reviewSchedule.ts';",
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

// --- 1. ID helpers: newPictureId / isPictureId / langFromPictureId ---
test('newPictureId produces img-<lang>-<uuid> and round-trips through isPictureId & langFromPictureId', () => {
  for (const lang of ['en', 'ja', 'fr', 'de', 'es', 'no']) {
    const id = M.newPictureId(lang);
    assert.match(id, new RegExp(`^img-${lang}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`));
    assert.equal(M.isPictureId(id), true);
    assert.equal(M.langFromPictureId(id), lang);
  }
  assert.notEqual(M.newPictureId('en'), M.newPictureId('en'), 'ids must be unique');
});

test('isPictureId & langFromPictureId handle invalid and unknown-language prefixes safely', () => {
  assert.equal(M.isPictureId(''), false);
  assert.equal(M.isPictureId('img-'), false);
  assert.equal(M.isPictureId('img-en-'), false);
  assert.equal(M.isPictureId('video-123'), false);
  assert.equal(M.isPictureId('image-en-123'), false);
  assert.equal(M.isPictureId('img-en-abc'), true);
  assert.equal(M.langFromPictureId('img-en-abc'), 'en');
  // Unknown future language still recognized as picture id, lang returns undefined
  assert.equal(M.isPictureId('img-ko-1234'), true);
  assert.equal(M.langFromPictureId('img-ko-1234'), undefined);
  assert.equal(M.langFromPictureId('regular-video-id'), undefined);
});

// --- 2. Box coordinate conversion (4 formats) & validation ---
test('toYxyx1000 converts all four coordinate formats to [ymin,xmin,ymax,xmax] 0-1000', () => {
  assert.deepEqual(M.toYxyx1000([100, 200, 400, 700], 'yxyx-1000', 1000, 800), [100, 200, 400, 700]);
  assert.deepEqual(M.toYxyx1000([200, 100, 700, 400], 'xyxy-1000', 1000, 800), [100, 200, 400, 700]);
  assert.deepEqual(M.toYxyx1000([160, 120, 640, 480], 'xyxy-px', 800, 600), [200, 200, 800, 800]);
  assert.deepEqual(M.toYxyx1000([0.2, 0.1, 0.7, 0.4], 'xyxy-01', 800, 600), [100, 200, 400, 700]);
  assert.deepEqual(M.toYxyx1000([0, 0, 1, 1], 'xyxy-01', 100, 100), [0, 0, 1000, 1000]);
});

test('validBox & toYxyx1000 reject out-of-range, inverted, zero-area, NaN, and malformed boxes', () => {
  assert.equal(M.validBox([10, 20, 30, 40]), true);
  assert.equal(M.validBox([0, 0, 1000, 1000]), true);
  for (const bad of [
    null,
    undefined,
    [],
    [10, 20, 30],
    [10, 20, 30, 40, 50],
    [-1, 0, 100, 100],
    [0, -0.1, 100, 100],
    [0, 0, 1001, 100],
    [0, 0, 100, 1000.1],
    [200, 100, 200, 300], // zero height
    [100, 300, 200, 300], // zero width
    [500, 100, 200, 300], // inverted y
    [100, 600, 200, 300], // inverted x
    [NaN, 0, 100, 100],
    [0, 0, Infinity, 100],
    ['0', 0, 100, 100],
  ]) {
    assert.equal(M.validBox(bad), false, `validBox should reject ${JSON.stringify(bad)}`);
    assert.equal(M.toYxyx1000(bad, 'yxyx-1000', 800, 600), null);
  }
  // Wrong format scale: 1000-scale passed to xyxy-01 must fail
  assert.equal(M.toYxyx1000([100, 200, 500, 800], 'xyxy-01', 800, 600), null);
  // Pixel box exceeding image dimensions must fail
  assert.equal(M.toYxyx1000([0, 0, 900, 600], 'xyxy-px', 800, 600), null);
  // Invalid image dimensions for xyxy-px must fail
  assert.equal(M.toYxyx1000([10, 10, 50, 50], 'xyxy-px', 0, 600), null);
  assert.equal(M.toYxyx1000([10, 10, 50, 50], 'xyxy-px', 800, -10), null);
  assert.equal(M.toYxyx1000([10, 10, 50, 50], 'xyxy-px', NaN, 600), null);
});

// --- 3. Judging answers ---
test('isCorrect ignores articles per language, case, punctuation, and +s/+es plurals', () => {
  const kettle = { word: 'kettle', alts: ['tea kettle'] };
  assert.equal(M.isCorrect('kettle', kettle, 'en'), true);
  assert.equal(M.isCorrect('  THE Kettle! ', kettle, 'en'), true);
  assert.equal(M.isCorrect('a Kettles', kettle, 'en'), true);
  assert.equal(M.isCorrect('an tea kettle.', kettle, 'en'), true);
  assert.equal(M.isCorrect('teapot', kettle, 'en'), false);
  assert.equal(M.isCorrect('', kettle, 'en'), false);
  assert.equal(M.isCorrect('   !!! ', kettle, 'en'), false);

  // +es bidirectional singular/plural
  assert.equal(M.isCorrect('boxes', { word: 'box' }, 'en'), true);
  assert.equal(M.isCorrect('glass', { word: 'glasses' }, 'en'), true);
  assert.equal(M.isCorrect('dish', { word: 'dishes' }, 'en'), true);

  // French articles including l' and curly apostrophe
  assert.equal(M.isCorrect("l'eau", { word: 'eau' }, 'fr'), true);
  assert.equal(M.isCorrect('l’eau', { word: 'eau' }, 'fr'), true);
  assert.equal(M.isCorrect('une tasse', { word: 'tasse' }, 'fr'), true);
  assert.equal(M.isCorrect('les tasses', { word: 'tasse' }, 'fr'), true);

  // German & Spanish & Norwegian articles
  assert.equal(M.isCorrect('der Tisch', { word: 'Tisch' }, 'de'), true);
  assert.equal(M.isCorrect('eine Lampe', { word: 'Lampe' }, 'de'), true);
  assert.equal(M.isCorrect('¿el gato?', { word: 'gato' }, 'es'), true);
  assert.equal(M.isCorrect('unas sillas', { word: 'silla' }, 'es'), true);
  assert.equal(M.isCorrect('et bord', { word: 'bord' }, 'no'), true);
});

test('isCorrect supports Japanese hiragana readings in alts, NFC normalization, and Japanese punctuation', () => {
  const jaItem = { word: '薬缶', alts: ['やかん', 'ケトル'] };
  assert.equal(M.isCorrect('薬缶', jaItem, 'ja'), true);
  assert.equal(M.isCorrect('やかん', jaItem, 'ja'), true);
  assert.equal(M.isCorrect('「やかん」。', jaItem, 'ja'), true);
  assert.equal(M.isCorrect('ケトル', jaItem, 'ja'), true);
  // Japanese does not accept ASCII +s suffix
  assert.equal(M.isCorrect('やかんs', jaItem, 'ja'), false);

  // Katakana prolonged sound mark preserved
  assert.equal(M.isCorrect('コーヒー', { word: 'コーヒー' }, 'ja'), true);

  // NFC vs NFD accents match
  const nfdCafe = 'cafe\u0301';
  const nfcCafe = 'caf\u00e9';
  assert.equal(M.isCorrect(nfdCafe, { word: nfcCafe }, 'fr'), true);
  assert.equal(M.isCorrect(nfcCafe, { word: nfdCafe }, 'fr'), true);
  assert.equal(M.normalizeAnswer(nfdCafe, 'fr'), nfcCafe);
});

test('Bug #1/#2 red-green: hyphen=space, accent near miss, and Japanese phonetic kana equivalence', () => {
  // Hyphen and space treated identically
  assert.equal(M.isCorrect('porte manteau', { word: 'porte-manteau' }, 'fr'), true);
  assert.equal(M.isCorrect('porte-manteau', { word: 'porte manteau' }, 'fr'), true);

  // Accent-only difference is NOT right; judgePictureAnswer returns near with accentMarks
  assert.equal(M.isCorrect('reveil', { word: 'réveil' }, 'fr'), false);
  assert.equal(typeof M.judgePictureAnswer, 'function');
  const nearAccent = M.judgePictureAnswer('reveil', { word: 'réveil', article: 'le' }, 'fr');
  assert.equal(nearAccent.verdict, 'near');
  assert.equal(nearAccent.reason, 'accent');
  assert.deepEqual(nearAccent.accentMarks, [false, true, false, false, false, false]);

  // Japanese phonetic (without alts) and hiragana <-> katakana <-> half-width katakana equivalence
  const manualJa = { word: '鉛筆', phonetic: 'えんぴつ' };
  assert.equal(M.isCorrect('えんぴつ', manualJa, 'ja'), true);
  assert.equal(M.isCorrect('エンピツ', manualJa, 'ja'), true);
  assert.equal(M.isCorrect('べっど', { word: 'ベッド' }, 'ja'), true);
  assert.equal(M.isCorrect('ﾍﾞｯﾄﾞ', { word: 'ベッド' }, 'ja'), true);
  assert.equal(M.isCorrect('ヤカン', { word: 'やかん' }, 'ja'), true);

  // English IPA phonetic must NEVER be accepted as answer
  assert.equal(M.isCorrect('/ˈketl/', { word: 'kettle', phonetic: '/ˈketl/' }, 'en'), false);
  assert.equal(M.isCorrect('ˈketl', { word: 'kettle', phonetic: '/ˈketl/' }, 'en'), false);
});

// --- 4. Hit detection ---
test('hitItem returns smallest overlapping box and hitTarget accepts any point inside target box', () => {
  const bed = { slot: 0, word: 'bed', meaning: '床', box: [200, 100, 800, 900] };
  const pillow = { slot: 1, word: 'pillow', meaning: '枕头', box: [250, 150, 400, 350] };
  const lamp = { slot: 2, word: 'lamp', meaning: '灯', box: [100, 50, 250, 150] };
  const items = [bed, pillow, lamp];

  // Point inside both bed and pillow -> hitItem picks smaller pillow
  assert.equal(M.hitItem(items, 250, 300)?.word, 'pillow');
  // Point inside bed only -> picks bed
  assert.equal(M.hitItem(items, 700, 700)?.word, 'bed');
  // Point outside all boxes -> null
  assert.equal(M.hitItem(items, 10, 10), null);

  // Listening-tap mode: tapping on pillow (inside bed) counts as hitting bed
  assert.equal(M.hitTarget(bed, 250, 300), true);
  // Boundary edges are inclusive
  assert.equal(M.hitTarget(bed, 100, 200), true);
  assert.equal(M.hitTarget(bed, 900, 800), true);
  // Outside target
  assert.equal(M.hitTarget(bed, 99, 200), false);
  assert.equal(M.hitTarget(bed, NaN, 200), false);
});

// --- 5. mergeDetected & withEdit ---
test('mergeDetected preserves slots by word, assigns new slots, marks only card-linked missing items gone, and detects stale rev', () => {
  const old = {
    image: 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg',
    level: 'daily',
    rev: 3,
    nextSlot: 4,
    detect: { error: 'previous error' },
    items: [
      { slot: 0, word: 'kettle', meaning: '水壶', box: [100, 100, 200, 200] },
      { slot: 1, word: 'mug', meaning: '马克杯', box: [200, 200, 300, 300] },
      { slot: 2, word: 'spoon', meaning: '勺子', box: [300, 300, 400, 400] },
      { slot: 3, word: 'fork', meaning: '叉子', box: [400, 400, 500, 500], gone: true },
    ],
  };

  // Stale rev must return 'stale' without modifying anything
  assert.equal(M.mergeDetected(old, [], 2, new Set([1])), 'stale');

  // Re-detect finds kettle (updated box), fork (was gone -> revived!), and new toaster.
  // mug (in cardSlots) must be kept with gone: true; spoon (not in cardSlots) must be dropped.
  const found = [
    { word: 'Kettle', meaning: '电水壶', box: [110, 110, 210, 210] },
    { word: 'fork', meaning: '餐叉', box: [410, 410, 510, 510] },
    { word: 'toaster', meaning: '烤面包机', box: [500, 500, 650, 650] },
  ];
  const merged = M.mergeDetected(old, found, 3, new Set([1]));
  assert.notEqual(merged, 'stale');
  assert.equal(merged.rev, 3, 'mergeDetected does not bump user edit rev');
  assert.equal(merged.nextSlot, 5, 'new item toaster allocated slot 4 -> nextSlot becomes 5');
  assert.equal(merged.detect, undefined, 'previous detect error cleared');

  const bySlot = new Map(merged.items.map(it => [it.slot, it]));
  assert.equal(bySlot.size, 4);
  assert.deepEqual(bySlot.get(0)?.box, [110, 110, 210, 210]);
  assert.equal(bySlot.get(0)?.meaning, '电水壶');
  assert.equal(bySlot.get(0)?.gone, undefined);

  // slot 1 (mug) had a review card -> preserved with gone: true
  assert.equal(bySlot.get(1)?.word, 'mug');
  assert.equal(bySlot.get(1)?.gone, true);

  // slot 2 (spoon) had no review card -> deleted
  assert.equal(bySlot.has(2), false);

  // slot 3 (fork) was gone, re-found -> revived with same slot and gone removed
  assert.equal(bySlot.get(3)?.word, 'fork');
  assert.equal(bySlot.get(3)?.gone, undefined);

  // slot 4 (toaster) is newly allocated
  assert.equal(bySlot.get(4)?.word, 'toaster');
  assert.equal(bySlot.get(4)?.gone, undefined);
});

test('withEdit increments rev and never lets nextSlot decrease', () => {
  const base = {
    image: 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg',
    level: 'daily',
    rev: 1,
    nextSlot: 2,
    items: [{ slot: 0, word: 'kettle', meaning: '水壶', box: [10, 10, 50, 50] }],
  };
  const edited1 = M.withEdit(base, {
    items: [{ slot: 0, word: 'teapot', meaning: '茶壶', box: [10, 10, 50, 50] }],
  });
  assert.equal(edited1.rev, 2);
  assert.equal(edited1.nextSlot, 2);
  assert.equal(base.rev, 1, 'original object not mutated');

  const edited2 = M.withEdit(edited1, cur => ({
    ...cur,
    items: [...cur.items, { slot: cur.nextSlot, word: 'cup', meaning: '杯子', box: [60, 60, 90, 90] }],
    nextSlot: cur.nextSlot + 1,
  }));
  assert.equal(edited2.rev, 3);
  assert.equal(edited2.nextSlot, 3);
  assert.equal(edited2.items.length, 2);
});

// --- 6. cardForSlot & mediaKind / reviewSchedule boundaries ---
test('cardForSlot matches word card by (videoId, slot) even after word rename', () => {
  const vid = M.newPictureId('en');
  const cards = [
    { id: `${vid}|0.00`, deck: 'line', videoId: vid, start: 0, end: 0 },
    { id: `${vid}|0.00|w|kettle`, deck: 'word', videoId: vid, start: 0, end: 0, word: 'kettle' },
    { id: `${vid}|2.00|w|mug`, deck: 'word', videoId: vid, start: 2, end: 2, word: 'mug' },
  ];
  assert.equal(M.cardForSlot(cards, vid, 0)?.word, 'kettle');
  assert.equal(M.cardForSlot(cards, vid, 2)?.word, 'mug');
  assert.equal(M.cardForSlot(cards, vid, 1), undefined);
  assert.equal(M.cardForSlot(cards, 'img-en-other', 0), undefined);
});

test('mediaKindOf, isImage, isTextOnly, cardHasAudio, and reviewSchedule.hasAudio respect boundaries', () => {
  const imgRec = { mediaKind: 'image', videoFileName: '', videoPath: '' };
  const artRec = { mediaKind: 'article', videoFileName: '', videoPath: '' };
  const vidRec = { mediaKind: 'video', videoFileName: 'a.mp4', videoPath: '/a.mp4' };

  assert.equal(M.mediaKindOf(imgRec), 'image');
  assert.equal(M.isImage(imgRec), true);
  assert.equal(M.isImage(artRec), false);
  assert.equal(M.isImage(vidRec), false);

  // Red line: isTextOnly MUST stay false for images (otherwise routes to Reader)
  assert.equal(M.isTextOnly(imgRec), false);
  assert.equal(M.isTextOnly(artRec), true);

  // cardHasAudio returns false for image record OR img- prefixed card
  const picCard = { videoId: 'img-en-123', start: 0, end: 0, deck: 'word' };
  const picCardWithClipLike = { videoId: 'img-en-123', start: 1, end: 5, videoPath: '/x.mp4', deck: 'word' };
  assert.equal(M.cardHasAudio(picCard, imgRec), false);
  assert.equal(M.cardHasAudio(picCard, null), false);
  assert.equal(M.cardHasAudio(picCardWithClipLike, null), false);
  assert.equal(M.cardHasAudio({ videoId: 'plain-id', start: 1, end: 5, videoPath: '/x.mp4' }, imgRec), false);
  assert.equal(M.cardHasAudio({ videoId: 'plain-id', start: 1, end: 5, videoPath: '/x.mp4' }, vidRec), true);

  // Red line: reviewSchedule.hasAudio & inReview remain true for picture cards (start >= 0 && videoId)
  assert.equal(M.hasAudio(picCard), true);
  assert.equal(M.inReview(picCard), true);
});

// --- 7. Article helpers & full judgePictureAnswer matrix (Phase 2) ---
test('article helpers: usesArticle, cleanArticle, formatPictureWord, stripPictureArticle, barePictureWord, articlePromptSpec', () => {
  for (const l of ['de', 'fr', 'es', 'no']) assert.equal(M.usesArticle(l), true);
  for (const l of ['en', 'ja', 'ko', '', null, undefined]) assert.equal(M.usesArticle(l), false);

  assert.equal(M.cleanArticle('DER', 'de'), 'der');
  assert.equal(M.cleanArticle(" L’ ", 'fr'), "l'");
  assert.equal(M.cleanArticle('ei', 'no'), 'ei');
  assert.equal(M.cleanArticle('bad', 'de'), undefined);
  assert.equal(M.cleanArticle('the', 'en'), undefined);
  assert.equal(M.cleanArticle('la', 'ja'), undefined);

  assert.equal(M.stripDuplicateArticle('der Tisch', 'der'), 'Tisch');
  assert.equal(M.stripDuplicateArticle("L’armoire", "l'"), 'armoire');
  assert.equal(M.formatPictureWord({ word: 'Tisch', article: 'der' }, 'de'), 'der Tisch');
  assert.equal(M.formatPictureWord({ word: 'der Tisch', article: 'der' }, 'de'), 'der Tisch');
  assert.equal(M.formatPictureWord({ word: 'armoire', article: "l'" }, 'fr'), "l'armoire");
  assert.equal(M.formatPictureWord({ word: 'stol', article: 'en' }, 'no'), 'en stol');
  assert.equal(M.formatPictureWord({ word: 'table', article: 'the' }, 'en'), 'table');
  assert.equal(M.formatPictureWord({ word: '椅子', article: 'la' }, 'ja'), '椅子');

  assert.equal(M.stripPictureArticle('der Tisch', 'de'), 'Tisch');
  assert.equal(M.stripPictureArticle("l'armoire", 'fr'), 'armoire');
  assert.equal(M.stripPictureArticle('ei seng', 'no'), 'seng');
  assert.equal(M.stripPictureArticle('the table', 'en'), 'the table');

  const deId = M.newPictureId('de');
  assert.equal(M.barePictureWord('der Tisch', deId, 'de'), 'Tisch');
  assert.equal(M.barePictureWord('der Tisch', 'regular-video-1', 'de'), 'der Tisch');

  assert.ok(M.articlePromptSpec('de'));
  assert.ok(M.articlePromptSpec('no'));
  assert.equal(M.articlePromptSpec('en'), null);
  assert.equal(M.articlePromptSpec('ja'), null);
});

test('judgePictureAnswer handles article optionality, gender/plural agreement, near-miss reasons, alts, and Japanese kana', () => {
  // Omitting article -> right; matching definite or same-gender indefinite -> right; wrong article -> near
  const deTisch = { word: 'Tisch', article: 'der', pos: 'n.m.' };
  assert.equal(M.judgePictureAnswer('Tisch', deTisch, 'de').verdict, 'right');
  assert.equal(M.judgePictureAnswer('der Tisch', deTisch, 'de').verdict, 'right');
  // 挪威语阴性名词也可以用 en：期望 ei 时 en 算对；期望 en 时 ei 仍算差一点；et 写错仍差一点。
  const noSengEi = { word: 'seng', article: 'ei' };
  assert.equal(M.judgePictureAnswer('ei seng', noSengEi, 'no').verdict, 'right');
  assert.equal(M.judgePictureAnswer('en seng', noSengEi, 'no').verdict, 'right');
  assert.equal(M.judgePictureAnswer('et seng', noSengEi, 'no').verdict, 'near');
  assert.equal(M.judgePictureAnswer('ei stol', { word: 'stol', article: 'en' }, 'no').verdict, 'near');
  assert.equal(M.judgePictureAnswer('ein Tisch', deTisch, 'de').verdict, 'right');
  assert.deepEqual(
    M.judgePictureAnswer('die Tisch', deTisch, 'de'),
    { verdict: 'near', reason: 'article', expectedArticle: 'der', targetWord: 'Tisch' },
  );

  // French l' + gender pos
  const frArmoire = { word: 'armoire', article: "l'", pos: 'n.f.' };
  assert.equal(M.judgePictureAnswer("l'armoire", frArmoire, 'fr').verdict, 'right');
  assert.equal(M.judgePictureAnswer('une armoire', frArmoire, 'fr').verdict, 'right');
  assert.equal(M.judgePictureAnswer('armoire', frArmoire, 'fr').verdict, 'right');
  assert.equal(M.judgePictureAnswer('un armoire', frArmoire, 'fr').verdict, 'near');

  // Plurals (de / fr / es) and Norwegian en/ei/et
  const esGafas = { word: 'tijeras', article: 'las', pos: 'n.f.pl.' };
  assert.equal(M.judgePictureAnswer('las tijeras', esGafas, 'es').verdict, 'right');
  assert.equal(M.judgePictureAnswer('unas tijeras', esGafas, 'es').verdict, 'right');
  assert.equal(M.judgePictureAnswer('los tijeras', esGafas, 'es').verdict, 'near');

  const noSeng = { word: 'seng', article: 'ei', pos: 'n.' };
  assert.equal(M.judgePictureAnswer('seng', noSengEi, 'no').verdict, 'right');
  assert.equal(M.judgePictureAnswer('ei seng', noSengEi, 'no').verdict, 'right');
  assert.deepEqual(
    M.judgePictureAnswer('et seng', noSengEi, 'no'),
    { verdict: 'near', reason: 'article', expectedArticle: 'ei', targetWord: 'seng' },
  );

  // Accent + wrong article simultaneously -> reason 'both' with both accentMarks & expectedArticle
  const esLampara = { word: 'lámpara', article: 'la', pos: 'n.f.' };
  const both = M.judgePictureAnswer('el lampara', esLampara, 'es');
  assert.equal(both.verdict, 'near');
  assert.equal(both.reason, 'both');
  assert.equal(both.expectedArticle, 'la');
  assert.deepEqual(both.accentMarks, [false, true, false, false, false, false, false]);

  // Alts not constrained by primary article gender; accent near-miss on alt marks isAlt: true
  const altItem = { word: 'Bett', article: 'das', pos: 'n.n.', alts: ['Kästchen'] };
  assert.equal(M.judgePictureAnswer('der Kästchen', altItem, 'de').verdict, 'right');
  const altNear = M.judgePictureAnswer('Kastchen', altItem, 'de');
  assert.equal(altNear.verdict, 'near');
  assert.equal(altNear.reason, 'accent');
  assert.equal(altNear.isAlt, true);
  assert.equal(altNear.targetWord, 'Kästchen');

  // Legacy data without article keeps allowing any valid article
  assert.equal(M.judgePictureAnswer('le café', { word: 'café' }, 'fr').verdict, 'right');
  assert.equal(M.judgePictureAnswer('der table', { word: 'Tisch' }, 'de').verdict, 'wrong');

  // Japanese never produces near
  assert.equal(M.judgePictureAnswer('まくら', { word: '枕' }, 'ja').verdict, 'wrong');
  assert.equal(M.judgePictureAnswer('エンピツ', { word: '鉛筆', phonetic: 'えんぴつ' }, 'ja').verdict, 'right');
});

test('mergeDetected preserves existing article when omitted and updates when detected', () => {
  const cur = {
    image: 'a1b2c3d4e5f60718293a4b5c6d7e8f90.jpg',
    level: 'daily',
    rev: 1,
    nextSlot: 2,
    items: [
      { slot: 0, word: 'Tisch', article: 'der', meaning: '桌子', box: [100, 100, 300, 300] },
      { slot: 1, word: 'Stuhl', meaning: '椅子', box: [400, 400, 600, 600] },
    ],
  };
  const merged = M.mergeDetected(cur, [
    { word: 'Tisch', meaning: '餐桌', box: [110, 110, 310, 310] },
    { word: 'Stuhl', article: 'der', meaning: '木椅', box: [410, 410, 610, 610] },
    { word: 'Lampe', article: 'die', meaning: '台灯', box: [50, 50, 150, 150] },
  ], 1, new Set());
  assert.notEqual(merged, 'stale');
  const bySlot = new Map(merged.items.map(it => [it.slot, it]));
  assert.equal(bySlot.get(0)?.article, 'der', 'existing article kept if re-detect omits it');
  assert.equal(bySlot.get(1)?.article, 'der', 'newly detected article attached to existing slot');
  assert.equal(bySlot.get(2)?.article, 'die', 'new item gets detected article');
});

// --- 7. Cross-module rules (Items 4, 5, 8) ---
test('isWordTtsMode ignores global clip setting for picture records', () => {
  assert.equal(M.isWordTtsMode('img-en-abc', 'clip'), true);
  assert.equal(M.isWordTtsMode('img-ja-xyz', 'clip'), true);
  assert.equal(M.isWordTtsMode('img-en-abc', 'tts'), true);
  assert.equal(M.isWordTtsMode('vid-123', 'clip'), false);
  assert.equal(M.isWordTtsMode('vid-123', 'tts'), true);
  assert.equal(M.isWordTtsMode(undefined, 'clip'), false);
});

test('shouldAutoPlayWordOnFlip enables auto voice on desktop flip for picture word cards without source', () => {
  assert.equal(M.shouldAutoPlayWordOnFlip({ isPic: true, isWord: true, hasSource: false }), true);
  assert.equal(M.shouldAutoPlayWordOnFlip({ isPic: true, isWord: false, hasSource: false }), false);
  assert.equal(M.shouldAutoPlayWordOnFlip({ isPic: false, isWord: true, hasSource: false }), false);
  assert.equal(M.shouldAutoPlayWordOnFlip({ isPic: false, isWord: true, hasSource: true }), false);
});

test('isCardListPlayable & pictureCardSceneName handle CardsPage word list picture rows without mutating cardHasAudio', () => {
  const picWord = { id: '1', deck: 'word', videoId: 'img-en-1', videoName: 'Old Kitchen', word: 'kettle', start: 0, end: 0 };
  const picWordBlank = { id: '2', deck: 'word', videoId: 'img-en-1', videoName: 'Old Kitchen', word: '  ', start: 0, end: 0 };
  const artLine = { id: '3', deck: 'line', videoId: 'art-1', videoName: 'Article', start: 1, end: 2 };
  const vidLine = { id: '4', deck: 'line', videoId: 'vid-1', videoName: 'Vid', videoPath: '/v.mp4', start: 1, end: 2 };

  assert.equal(M.cardHasAudio(picWord, null), false, 'cardHasAudio must stay false for picture cards');
  assert.equal(M.isCardListPlayable(picWord, null), true);
  assert.equal(M.isCardListPlayable(picWordBlank, null), false);
  assert.equal(M.isCardListPlayable(artLine, { mediaKind: 'article', videoPath: '' }), false);
  assert.equal(M.isCardListPlayable(vidLine, { mediaKind: 'video', videoPath: '/v.mp4' }), true);

  assert.equal(M.pictureCardSceneName(picWord, { displayName: 'Renamed Kitchen' }), 'Renamed Kitchen');
  assert.equal(M.pictureCardSceneName(picWord, null), 'Old Kitchen');
});

test('Desktop wiring guards: DefinitionPanel, ReviewSession (without modifying ReviewPicture), CardsPage', () => {
  const defSrc = readFileSync('components/DefinitionPanel.tsx', 'utf8');
  assert.ok(defSrc.includes('isWordTtsMode('), 'DefinitionPanel must use isWordTtsMode');

  const revSrc = readFileSync('components/ReviewSession.tsx', 'utf8');
  assert.ok(revSrc.includes('shouldAutoPlayWordOnFlip('), 'ReviewSession turn() must auto-play picture word cards on flip');
  assert.ok(/say=\{card\s*&&\s*\(source\s*\|\|\s*isPic\)/.test(revSrc), 'ReviewSession must pass say for picture cards in DefinitionPanel');

  const cardsSrc = readFileSync('components/CardsPage.tsx', 'utf8');
  assert.ok(cardsSrc.includes('isCardListPlayable('), 'CardsPage must allow listening to picture word cards');
  assert.ok(cardsSrc.includes('pictureCardSceneName('), 'CardsPage must resolve scene name for picture word cards');
  assert.ok(cardsSrc.includes('CardsPictureThumb'), 'CardsPage must render scene thumbnail for picture word cards');
  assert.ok(cardsSrc.includes('wordVoiceUrl('), 'CardsPage must pronounce picture word cards via wordVoiceUrl');
});

console.log(`picture ok (${passed} tests)`);
