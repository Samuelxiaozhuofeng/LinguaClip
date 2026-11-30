// App-icon shortcut launch intent tests (mobile/launchIntent.ts):
// - Parsing `?go=` / Android intent payload (`continue`, `review`, invalid/empty)
// - Stripping `?go=` from URLs while preserving other query params and hash
// - Picking the "continue listening" target (recent playable first, subtitle-only fallback,
//   skipping importing jobs, returning null on empty / unopenable library)
// Run with: node mobile/test-launch-intent.mjs
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `launch-intent-${process.pid}.mjs`);
await build({
  entryPoints: ['mobile/launchIntent.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
});

const {
  parseLaunchGo,
  parseLaunchFromSearch,
  stripGoParam,
  isAndroidLocalPath,
  pickContinueRecord,
  findContinueRecord,
} = await import(out);

// 1. parseLaunchGo
assert.equal(parseLaunchGo('continue'), 'continue');
assert.equal(parseLaunchGo('review'), 'review');
assert.equal(parseLaunchGo('  CONTINUE  '), 'continue');
assert.equal(parseLaunchGo('Review'), 'review');
assert.equal(parseLaunchGo('settings'), null);
assert.equal(parseLaunchGo(''), null);
assert.equal(parseLaunchGo(null), null);
assert.equal(parseLaunchGo(undefined), null);
assert.equal(parseLaunchGo(42), null);

// 2. parseLaunchFromSearch
assert.equal(parseLaunchFromSearch('?go=continue'), 'continue');
assert.equal(parseLaunchFromSearch('?go=review'), 'review');
assert.equal(parseLaunchFromSearch('go=review'), 'review');
assert.equal(parseLaunchFromSearch('?foo=1&go=continue&bar=2'), 'continue');
assert.equal(parseLaunchFromSearch('?go=unknown'), null);
assert.equal(parseLaunchFromSearch('?foo=1'), null);
assert.equal(parseLaunchFromSearch(''), null);

// 3. stripGoParam
assert.equal(stripGoParam('/app/?go=continue'), '/app/');
assert.equal(stripGoParam('/app/?go=review'), '/app/');
assert.equal(stripGoParam('https://linguaclipapp.com/app/?go=continue'), '/app/');
assert.equal(stripGoParam('https://linguaclipapp.com/app/?foo=1&go=review&bar=2#top'), '/app/?foo=1&bar=2#top');
assert.equal(stripGoParam('/app/?go=continue&go=review'), '/app/');
assert.equal(stripGoParam('/app/?go=continue#sec'), '/app/#sec');
assert.equal(stripGoParam('/app/'), null);
assert.equal(stripGoParam('/app/?foo=1'), null);
assert.equal(stripGoParam('https://linguaclipapp.com/app/#top'), null);
assert.equal(stripGoParam(''), null);

// 4. isAndroidLocalPath
assert.equal(isAndroidLocalPath('/data/user/0/com.linguaclip.app/files/media/a.m4a'), true);
assert.equal(isAndroidLocalPath('https://cdn.example.com/ep.mp3'), false);
assert.equal(isAndroidLocalPath('http://example.com/ep.mp3'), false);
assert.equal(isAndroidLocalPath('blob:rec-1'), false);
assert.equal(isAndroidLocalPath('content://media/123'), false);
assert.equal(isAndroidLocalPath(''), false);
assert.equal(isAndroidLocalPath(undefined), false);

const rec = (id, lastPracticed, extra = {}) => ({
  id,
  displayName: id,
  videoFileName: id,
  subtitleFileName: `${id}.srt`,
  subtitleText: '1\n00:00:00,000 --> 00:00:02,000\nHello\n',
  currentSubtitleIndex: 0,
  currentSectionIndex: 0,
  totalSubtitles: 1,
  completionRate: 0,
  dateAdded: lastPracticed,
  lastPracticed,
  totalPracticeTime: 0,
  videoPath: `https://example.com/${id}.mp3`,
  ...extra,
});

// 5. pickContinueRecord — empty or unopenable falls back to null (Home)
assert.equal(pickContinueRecord([]), null);
assert.equal(
  pickContinueRecord([rec('importing', 500, { importJob: { stage: 'transcribing', source: 'x' } })]),
  null,
  'in-progress import is not opened',
);
assert.equal(
  pickContinueRecord([rec('empty-missing', 500, { videoPath: '', subtitleText: '   ' })], () => true),
  null,
  'missing audio with blank subtitles returns null',
);

// 6. pickContinueRecord — most recently practiced finished record wins (even if array unsorted)
const list = [
  rec('older', 100),
  rec('importing', 900, { importJob: { stage: 'transcribing', source: 'x' } }),
  rec('newest', 500),
];
assert.equal(pickContinueRecord(list)?.id, 'newest');

// 7. pickContinueRecord — skips missing audio in favor of playable, falls back to subtitle-only
const desktopOnly = rec('desktop', 800, { videoPath: '/Users/a/v.mp4' });
const playable = rec('podcast', 400, { videoPath: 'https://example.com/p.mp3' });
assert.equal(
  pickContinueRecord([desktopOnly, playable], r => r.id === 'desktop')?.id,
  'podcast',
  'prefers playable audio over newer missing-audio record',
);
assert.equal(
  pickContinueRecord([desktopOnly], r => r.id === 'desktop')?.id,
  'desktop',
  'falls back to newest record with subtitles when all audio is missing',
);

// 8. findContinueRecord — lazy async probe stops as soon as first playable is found
const probed = [];
const found = await findContinueRecord(
  [
    rec('importing', 999, { importJob: { stage: 'transcribing', source: 'x' } }),
    rec('missing-local', 800, { videoPath: '/data/missing.m4a' }),
    rec('good-local', 600, { videoPath: '/data/good.m4a' }),
    rec('untouched', 100, { videoPath: '/data/old.m4a' }),
  ],
  async r => {
    probed.push(r.id);
    return r.id === 'missing-local';
  },
);
assert.equal(found?.id, 'good-local');
assert.deepEqual(probed, ['missing-local', 'good-local'], 'does not probe older records after finding target');

// Async fallback to subtitle-only when all audio missing
const fallback = await findContinueRecord([desktopOnly], async () => true);
assert.equal(fallback?.id, 'desktop');

// Async empty returns null
assert.equal(await findContinueRecord([], async () => false), null);

console.log('mobile/test-launch-intent.mjs ok');
