/**
 * Comprehensive tests for B2.3 audio/video polish:
 * - Condensed playback (`nextCondensedSeek`, default OFF `getCondensedPlay`)
 * - Series collapse (`groupShelfBySeries`, `neighborSeriesEpisode`, `seriesProgress`)
 * - Shared OPML parser & subscription storage (`utils/opml.ts`)
 * - yt-dlp supported video site whitelist (`isSupportedVideoUrl` vs strict `isYouTubeUrl`)
 * - Bilingual i18n key parity (`utils/i18n.zh.ts` vs `utils/i18n.en.ts`)
 * Run with: node test-condensed-play.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
  clear: () => { store.clear(); },
};

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

class MiniDOMParser {
  parseFromString(xml) {
    if (!/<opml\b/i.test(xml) || /<bad-unclosed\b/i.test(xml)) {
      return { getElementsByTagName: tag => (tag === 'parsererror' ? [{}] : []) };
    }
    const outlines = [];
    const tagRe = /<outline\b([^>]*?)\/?\s*>/gi;
    let m;
    while ((m = tagRe.exec(xml)) !== null) {
      const attrs = new Map();
      const attrRe = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let a;
      while ((a = attrRe.exec(m[1])) !== null) {
        attrs.set(a[1], decodeXmlEntities(a[2] ?? a[3] ?? ''));
      }
      outlines.push({ getAttribute: k => (attrs.has(k) ? attrs.get(k) : null) });
    }
    return { getElementsByTagName: tag => (tag === 'outline' ? outlines : []) };
  }
}
globalThis.DOMParser = MiniDOMParser;

const out = join(tmpdir(), `condensed-play-test-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/condensedPlay.ts';
      export * from './utils/seriesGroup.ts';
      export * from './utils/opml.ts';
      export { groupBookshelf } from './utils/bookChapters.ts';
      export { composeRestShelf, composeShelf, filterCounts, splitShelfLead } from './components/HomeShelfHelpers.ts';
      export { isYouTubeUrl, isSupportedVideoUrl } from './utils/importJob.ts';
      export { getCondensedPlay, getRelistenOn, getSpeakOutput, setPracticeFlag } from './utils/storage.ts';
      export { zh } from './utils/i18n.zh.ts';
      export { en } from './utils/i18n.en.ts';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          const noop = async () => null;
          export const invoke = noop;
          export const convertFileSrc = p => p;
          export const homeDir = noop;
          export const join = async (...xs) => xs.join('/');
          export const getCurrentWebview = noop;
          export const getCurrentWindow = noop;
          export const listen = async () => () => {};
          export const open = noop;
          export const save = noop;
          export const openUrl = noop;
          export const revealItemInDir = noop;
          export const exists = async () => false;
          export const readFile = noop;
          export const readTextFile = noop;
          export const remove = noop;
          export const check = noop;
          export const relaunch = noop;
          export const getVersion = async () => '0.12.0';
          export const fetch = noop;
        `,
      }));
    },
  }],
});

const M = await import(out);

// =========================================================================
// 1. Condensed Playback (default OFF, >2s gap skip, <=2s untouched, overlaps, EOF)
// =========================================================================
{
  store.clear();
  assert.equal(M.getCondensedPlay(), false, 'condensedPlay MUST default to OFF');
  M.setPracticeFlag('condensedPlay', true);
  assert.equal(M.getCondensedPlay(), true);
  M.setPracticeFlag('condensedPlay', false);
  assert.equal(M.getCondensedPlay(), false);

  const subs = [
    { startTime: 5.0, endTime: 8.0 },   // intro silence 5.0s > 2s
    { startTime: 10.0, endTime: 12.0 }, // exact 2.0s gap (8..10) -> NOT skipped
    { startTime: 13.5, endTime: 16.0 }, // 1.5s gap (12..13.5) -> NOT skipped
    { startTime: 22.0, endTime: 25.0 }, // 6.0s gap (16..22) -> SKIPPED to 22.0
    { startTime: 24.0, endTime: 28.0 }, // overlapping with prev (22..25 & 24..28)
    { startTime: 30.05, endTime: 32.0 }, // 2.05s gap after maxEnd=28 -> SKIPPED to 30.05
  ];

  // Disabled -> always null even on 6s gap
  assert.equal(M.nextCondensedSeek(16.1, subs, 2.0, false), null, 'disabled never seeks');
  // Intro silence > 2s -> jumps to first line start
  assert.equal(M.nextCondensedSeek(0.2, subs), 5.0, 'skips >2s intro silence');
  // Inside active subtitle -> null
  assert.equal(M.nextCondensedSeek(5.0, subs), null);
  assert.equal(M.nextCondensedSeek(6.5, subs), null);
  // Exact 2.0s gap -> NOT skipped
  assert.equal(M.nextCondensedSeek(8.1, subs), null, 'exact 2.0s gap untouched');
  // 1.5s gap -> NOT skipped
  assert.equal(M.nextCondensedSeek(12.2, subs), null, '<2s gap untouched');
  // 6.0s gap -> jumps to 22.0
  assert.equal(M.nextCondensedSeek(16.05, subs), 22.0, 'skips 6s silent gap');
  // Near end of gap (<0.25s left) -> avoids micro-seek jitter
  assert.equal(M.nextCondensedSeek(21.85, subs), null, 'does not micro-seek right before next line');
  // Inside overlapping subtitles -> null
  assert.equal(M.nextCondensedSeek(24.5, subs), null, 'inside overlapping span');
  assert.equal(M.nextCondensedSeek(26.0, subs), null, 'inside second overlapping span');
  // 2.05s gap after overlapping pair -> jumps to 30.05 (even when timeupdate lands 0.2s late!)
  assert.equal(M.nextCondensedSeek(28.2, subs), 30.05, 'skips >2s gap even if tick arrives 0.2s late');
  // Past last subtitle (EOF) -> null
  assert.equal(M.nextCondensedSeek(33.0, subs), null, 'EOF returns null');
  // Unsorted input & empty/invalid cases
  assert.equal(M.nextCondensedSeek(16.1, [...subs].reverse()), 22.0, 'handles unsorted subtitles');
  assert.equal(M.nextCondensedSeek(1.0, []), null);
  assert.equal(M.nextCondensedSeek(-1, subs), null);
  assert.equal(M.nextCondensedSeek(Number.NaN, subs), null);
  // Short intro (<= 2s) untouched
  assert.equal(M.nextCondensedSeek(0.1, [{ startTime: 1.8, endTime: 4.0 }]), null);

  // Seek-loop guard: seeking=true skipped, duration boundary ignored, keyframe snap before target never loops
  const guard = M.createCondensedGuard();
  assert.equal(M.guardedCondensedSeek({ timeSec: 16.1, durationSec: 40, seeking: true, subtitles: subs, guard }), null, 'skips while seeking');
  assert.equal(M.guardedCondensedSeek({ timeSec: 16.1, durationSec: 22.05, seeking: false, subtitles: subs, guard }), null, 'ignores jump >= duration - 0.1');
  assert.equal(M.guardedCondensedSeek({ timeSec: 16.1, durationSec: 40, seeking: false, subtitles: subs, guard }), 22.0, 'first jump fires');
  // Simulate HTML5 keyframe snapping slightly before 22.0 (e.g. 21.5s, still in gap)
  assert.equal(M.guardedCondensedSeek({ timeSec: 21.5, durationSec: 40, seeking: false, subtitles: subs, guard }), null, 'suppresses repeated seek to same target');
  // Once playback crosses 22.0s, guard clears so future gaps work normally
  assert.equal(M.guardedCondensedSeek({ timeSec: 22.1, durationSec: 40, seeking: false, subtitles: subs, guard }), null);
  assert.equal(M.guardedCondensedSeek({ timeSec: 28.2, durationSec: 40, seeking: false, subtitles: subs, guard }), 30.05, 'next gap works after crossing previous target');
  M.resetCondensedGuard(guard);
  assert.equal(M.guardedCondensedSeek({ timeSec: 28.2, durationSec: 40, seeking: false, subtitles: subs, guard }), 30.05, 'manual reset re-arms guard');
}

// =========================================================================
// 2. Series Collapse (`groupShelfBySeries`, `neighborSeriesEpisode`, `seriesProgress`)
// =========================================================================
{
  const mk = (id, props = {}) => ({
    id,
    displayName: id,
    videoFileName: `${id}.mp4`,
    subtitleFileName: `${id}.srt`,
    subtitleText: '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 10,
    completionRate: 0,
    dateAdded: 1000,
    lastPracticed: 1000,
    totalPracticeTime: 0,
    ...props,
  });

  const ep3 = mk('s1-e3', { lastPracticed: 2000, completionRate: 0, series: { id: 'friends-s1', title: 'Friends S1', index: 3, total: 10 } });
  const ep1 = mk('s1-e1', { lastPracticed: 5000, completionRate: 100, series: { id: 'friends-s1', title: 'Friends S1', index: 1, total: 10 } });
  const ep2 = mk('s1-e2', { lastPracticed: 4000, completionRate: 45, series: { id: 'friends-s1', title: 'Friends S1', index: 2, total: 10 } });
  const standaloneNew = mk('solo-new', { lastPracticed: 9000 });
  const standaloneOld = mk('solo-old', { lastPracticed: 100, series: { id: '   ', title: 'blank', index: 1, total: 1 } });

  const shelf = M.groupShelfBySeries([ep3, standaloneOld, ep1, standaloneNew, ep2]);
  assert.equal(shelf.length, 3, 'collapses 3 series episodes into 1 group + 2 singles');
  assert.equal(shelf[0].kind, 'single');
  assert.equal(shelf[0].record.id, 'solo-new');
  assert.equal(shelf[1].kind, 'series');
  assert.equal(shelf[1].id, 'friends-s1');
  assert.equal(shelf[1].title, 'Friends S1');
  assert.deepEqual(shelf[1].episodes.map(e => e.id), ['s1-e1', 's1-e2', 's1-e3'], 'episodes ordered by series.index');
  assert.equal(shelf[1].activeEpisode.id, 's1-e2', 'picks latest practiced incomplete episode');
  assert.equal(shelf[1].completedCount, 1);
  assert.equal(shelf[1].totalCount, 10);
  assert.equal(shelf[1].lastPracticed, 5000);
  assert.deepEqual(M.seriesProgress(shelf[1]), { current: 2, total: 10, completed: 1 });
  assert.equal(shelf[2].kind, 'single', 'whitespace series.id stays single');

  assert.equal(M.neighborSeriesEpisode([ep3, ep1, ep2], ep2, -1)?.id, 's1-e1');
  assert.equal(M.neighborSeriesEpisode([ep3, ep1, ep2], ep2, 1)?.id, 's1-e3');
  assert.equal(M.neighborSeriesEpisode([ep3, ep1, ep2], ep1, -1), null);
  assert.equal(M.neighborSeriesEpisode([ep3, ep1, ep2], ep3, 1), null);
  assert.equal(M.neighborSeriesEpisode([ep3, ep1, ep2], standaloneNew, 1), null);

  // Composition with B2.1 BookGroup (`groupBookshelf` -> `composeRestShelf`): books stay BookGroup,
  // non-book series fold into SeriesGroup, no duplicates even if a chapter also carries `series`.
  const hero = mk('hero', { lastPracticed: 10000 });
  const ch1 = mk('b1-c1', { lastPracticed: 7000, mediaKind: 'article', book: { id: 'book-1', title: 'Novel', index: 0, total: 2 }, series: { id: 'dup', title: 'Dup', index: 1, total: 2 } });
  const ch2 = mk('b1-c2', { lastPracticed: 6000, mediaKind: 'article', book: { id: 'book-1', title: 'Novel', index: 1, total: 2 } });
  const se1 = mk('se-1', { lastPracticed: 8000, series: { id: 'drama-1', title: 'Drama', index: 1, total: 3 } });
  const se2 = mk('se-2', { lastPracticed: 4000, series: { id: 'drama-1', title: 'Drama', index: 2, total: 3 } });
  const solo = mk('solo', { lastPracticed: 5000 });
  const bookEntries = M.groupBookshelf([hero, ch1, ch2, se1, se2, solo]);
  const leadEntry = bookEntries.find(e => e.kind === 'book' || !e.record.importJob);
  assert.equal(leadEntry.kind, 'video');
  assert.equal(leadEntry.record.id, 'hero');
  const composed = M.composeRestShelf(bookEntries.filter(e => e !== leadEntry));
  assert.deepEqual(composed.map(e => e.kind), ['series', 'book', 'single'], 'ordered by recency across series, book, and single');
  assert.equal(composed[0].id, 'drama-1');
  assert.equal(composed[0].episodes.length, 2);
  assert.equal(composed[1].bookId, 'book-1');
  assert.equal(composed[1].chapters.length, 2);
  assert.equal(composed[2].record.id, 'solo');

  // Active series as leadEntry + filterCounts deduplication:
  // When Ep 2 of a 3-episode series is the most recently practiced item, filterCounts MUST count the series as 1
  // (just like books) and Home shelf MUST group series BEFORE leadEntry extraction (never splitting [ep1, ep3]).
  const sEp1 = mk('ser-1', { lastPracticed: 6000, completionRate: 100, series: { id: 'course-1', title: 'Course 1', index: 1, total: 3 } });
  const sEp2 = mk('ser-2', { lastPracticed: 12000, completionRate: 40, series: { id: 'course-1', title: 'Course 1', index: 2, total: 3 } });
  const sEp3 = mk('ser-3', { lastPracticed: 3000, completionRate: 0, series: { id: 'course-1', title: 'Course 1', index: 3, total: 3 } });
  const counts = M.filterCounts([sEp2, sEp1, sEp3, ch1, ch2, solo, standaloneOld]);
  assert.deepEqual(
    counts,
    { all: 4, video: 3, podcast: 0, article: 1, image: 0 },
    'filterCounts must deduplicate series.id exactly like book.id (whitespace series.id stays single)',
  );

  const unified = M.composeShelf(M.groupBookshelf([sEp2, sEp1, sEp3, ch1, ch2, solo]));
  const { leadEntry: serLead, restEntries: serRest } = M.splitShelfLead(unified);
  assert.equal(serLead?.kind, 'series', 'active 3-episode series becomes leadEntry intact');
  assert.equal(serLead.id, 'course-1');
  assert.equal(serLead.activeEpisode.id, 'ser-2', 'activeEpisode is Ep 2 (most recently practiced incomplete)');
  assert.deepEqual(serLead.episodes.map(e => e.id), ['ser-1', 'ser-2', 'ser-3'], 'all 3 episodes stay intact in leadEntry');
  assert.equal(serRest.some(e => e.kind === 'series' && e.id === 'course-1'), false, 'restEntries NEVER splits [ep1, ep3] into a partial series card');
  assert.equal(serRest.some(e => e.kind === 'single' && e.record.series?.id === 'course-1'), false, 'no stray series episode leaks into restEntries');
  assert.deepEqual(serRest.map(e => e.kind), ['book', 'single']);

  // Single-series library: leadEntry has all 3 episodes, restEntries is empty (no partial shelf card)
  const onlySeriesSplit = M.splitShelfLead(M.composeShelf(M.groupBookshelf([sEp2, sEp1, sEp3])));
  assert.equal(onlySeriesSplit.leadEntry?.kind, 'series');
  assert.equal(onlySeriesSplit.leadEntry.episodes.length, 3);
  assert.equal(onlySeriesSplit.restEntries.length, 0);

  // All-importing series does NOT steal leadEntry from a ready video
  const impEp1 = mk('imp-1', { lastPracticed: 20000, importJob: { stage: 'download', source: 'x' }, series: { id: 'imp-s', title: 'Imp', index: 1, total: 2 } });
  const impEp2 = mk('imp-2', { lastPracticed: 19000, importJob: { stage: 'download', source: 'x' }, series: { id: 'imp-s', title: 'Imp', index: 2, total: 2 } });
  const impSplit = M.splitShelfLead(M.composeShelf(M.groupBookshelf([impEp1, impEp2, solo])));
  assert.equal(impSplit.leadEntry?.kind, 'single');
  assert.equal(impSplit.leadEntry.record.id, 'solo');
  assert.equal(impSplit.restEntries.length, 1);
  assert.equal(impSplit.restEntries[0].kind, 'series');

  // Verify Home.tsx composes books + series BEFORE lead extraction and cover/new views handle series leadEntry
  const homeSrc = readFileSync('components/Home.tsx', 'utf8');
  const coverSrc = readFileSync('components/HomeCoverView.tsx', 'utf8');
  const partsSrc = readFileSync('components/HomeLayoutParts.tsx', 'utf8');
  assert.ok(homeSrc.includes('composeShelf(bookEntries)'), 'Home.tsx must compose books + series before lead extraction');
  assert.ok(homeSrc.includes('splitShelfLead(entries)'), 'Home.tsx must extract leadEntry via splitShelfLead');
  assert.ok(coverSrc.includes('SeriesShelfCard variant="lead"'), 'HomeCoverView.tsx must render SeriesShelfCard variant="lead" for series leadEntry');
  assert.ok(partsSrc.includes("entry.kind === 'series'") && partsSrc.includes('SeriesDrawer'), 'HomeLayoutParts.tsx must handle series entries with SeriesDrawer');

  // B2.2 + B2.3 PracticeConfig flags coexist cleanly without clobbering each other
  store.clear();
  assert.equal(M.getRelistenOn(), true);
  assert.equal(M.getSpeakOutput(), false);
  assert.equal(M.getCondensedPlay(), false);
  M.setPracticeFlag('speakOutput', true);
  M.setPracticeFlag('condensedPlay', true);
  assert.equal(M.getRelistenOn(), true, 'toggling B2.3 flags preserves B2.2 relistenOn default');
  M.setPracticeFlag('relistenOn', false);
  assert.equal(M.getRelistenOn(), false);
  assert.equal(M.getSpeakOutput(), true);
  assert.equal(M.getCondensedPlay(), true);
  store.clear();
}

// =========================================================================
// 3. Shared OPML Parser & Subscription Storage (`utils/opml.ts`)
// =========================================================================
{
  store.clear();
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <opml version="2.0">
    <body>
      <outline text="English">
        <outline text="Fallback" title="6 Minute English" xmlUrl="https://podcasts.files.bbci.co.uk/p02pc9tn.rss" />
        <outline text="Dup" xmlUrl="HTTPS://PODCASTS.FILES.BBCI.CO.UK/p02pc9tn.rss" />
        <outline text="&lt;script&gt;alert(1)&lt;/script&gt;&lt;b&gt;Clean&lt;/b&gt; Feed" xmlUrl="https://example.com/feed/" />
        <outline text="Trailing Slash Dup" xmlUrl="https://example.com/feed" />
      </outline>
      <outline text="XSS" xmlUrl="javascript:alert(1)" />
      <outline text="File" xmlUrl="file:///etc/passwd" />
      <outline text="Data" xmlUrl="data:text/xml,&lt;rss/&gt;" />
    </body>
  </opml>`;

  const parsed = M.parseOpml(xml, 12345);
  assert.equal(parsed.length, 2, 'deduplicates & filters unsafe protocols');
  assert.equal(parsed[0].title, '6 Minute English');
  assert.equal(parsed[1].title, 'Clean Feed', 'strips script tags and HTML');
  assert.equal(parsed[1].addedAt, 12345);

  const first = M.mergePodcastSubs(parsed);
  assert.equal(first.added, 2);
  assert.equal(first.total, 2);
  assert.equal(M.isPodcastSubscribed('https://example.com/feed'), true);

  // Idempotent duplicate merge adds 0
  const second = M.mergePodcastSubs(parsed);
  assert.equal(second.added, 0);
  assert.equal(second.total, 2);

  M.savePodcastSubs([parsed[0]]);
  assert.equal(M.getPodcastSubs().length, 1);

  M.removePodcastSub(parsed[0].feed);
  assert.equal(M.getPodcastSubs().length, 0);

  assert.throws(() => M.parseOpml('<bad-unclosed>'), /invalid XML/);
  store.set(M.PODCAST_SUBS_KEY, '{corrupt json');
  assert.deepEqual(M.getPodcastSubs(), [], 'resilient to corrupt localStorage');
}

// =========================================================================
// 4. yt-dlp Site Whitelist (`isSupportedVideoUrl` vs strict `isYouTubeUrl`)
// =========================================================================
{
  const allowed = [
    'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    'https://m.youtube.com/watch?v=jNQXAC9IVRw',
    'https://youtu.be/jNQXAC9IVRw',
    'https://www.bilibili.com/video/BV1xx411c7mD',
    'https://m.bilibili.com/video/BV1xx411c7mD',
    'https://b23.tv/abc123',
    'https://www.ted.com/talks/sir_ken_robinson',
    'https://embed.ted.com/talks/sir_ken_robinson',
    'https://vimeo.com/123456789',
    'https://player.vimeo.com/video/123456789',
  ];
  for (const u of allowed) {
    assert.equal(M.isSupportedVideoUrl(u), true, `should allow ${u}`);
  }

  const rejected = [
    'https://example.com/watch?v=1',
    'https://notyoutube.com/watch?v=jNQXAC9IVRw',
    'https://evilbilibili.com/video/BV1',
    'https://youtube.com@evil.com/watch?v=jNQXAC9IVRw',
    'http://127.0.0.1:8080/video',
    'http://192.168.1.10/video',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'ftp://vimeo.com/123456',
    '',
  ];
  for (const u of rejected) {
    assert.equal(M.isSupportedVideoUrl(u), false, `should reject ${u}`);
  }

  // Strictly YouTube-only guard for in-app YouTube window picks
  assert.equal(M.isYouTubeUrl('https://www.youtube.com/watch?v=jNQXAC9IVRw'), true);
  assert.equal(M.isYouTubeUrl('https://youtu.be/jNQXAC9IVRw'), true);
  assert.equal(M.isYouTubeUrl('https://www.bilibili.com/video/BV1xx411c7mD'), false);
  assert.equal(M.isYouTubeUrl('https://b23.tv/abc123'), false);
  assert.equal(M.isYouTubeUrl('https://www.ted.com/talks/sir_ken_robinson'), false);
  assert.equal(M.isYouTubeUrl('https://vimeo.com/123456789'), false);

  // Verify AddVideo dialog uses isSupportedVideoUrl while in-app YouTube pick guard stays strictly isYouTubeUrl
  const addVideoSrc = readFileSync('components/AddVideo.tsx', 'utf8');
  assert.ok(addVideoSrc.includes('isSupportedVideoUrl('), 'AddVideo.tsx must use isSupportedVideoUrl');
  assert.ok(!addVideoSrc.includes('isYouTubeUrl'), 'AddVideo.tsx must not restrict pasted URLs to YouTube-only');
  const importJobSrc = readFileSync('utils/importJob.ts', 'utf8');
  assert.ok(importJobSrc.includes('if (!isYouTubeUrl(url))'), 'onYouTubePick must remain strictly YouTube-only');
}

// =========================================================================
// 5. Bilingual i18n Key Parity (`zh` vs `en`)
// =========================================================================
{
  const zhKeys = new Set(Object.keys(M.zh));
  const enKeys = new Set(Object.keys(M.en));
  const missingInEn = [...zhKeys].filter(k => !enKeys.has(k));
  const missingInZh = [...enKeys].filter(k => !zhKeys.has(k));
  assert.deepEqual(missingInEn, [], `keys missing in i18n.en.ts: ${missingInEn.join(', ')}`);
  assert.deepEqual(missingInZh, [], `keys missing in i18n.zh.ts: ${missingInZh.join(', ')}`);
}

console.log('test-condensed-play.mjs: all assertions passed');
