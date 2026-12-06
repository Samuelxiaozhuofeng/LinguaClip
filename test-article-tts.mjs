/**
 * Comprehensive tests for B1.1 (articles, web clipper, Edge TTS upgrade, safe 2-phase remap,
 * subtitle version sync conflict resolution, silent recall after pure-article deletion, and
 * raw `hasAudio(` source guard).
 *
 * Run with: node test-article-tts.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

function makeEnv() {
  return {
    dbs: new Map(), // dbName -> Map<storeName, Map<id, row>>
    ls: new Map(),
    failNextVideoWrite: null,
  };
}

let env = makeEnv();

function getStoreMap(dbName, storeName) {
  let dbMap = env.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); env.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
}

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!env.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) {
    getStoreMap(this.name, storeName);
    return {};
  }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snapEnv = env;
    const tx = {
      error: null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      _pending: 0,
      _finished: false,
      abort() {
        this._finished = true;
        queueMicrotask(() => this.onabort?.());
      },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try {
            req.result = work();
            req.onsuccess?.({ target: req });
          } catch (e) {
            req.error = e;
            this.error = e;
            req.onerror?.({ target: req });
            this._finished = true;
            this.onerror?.();
            return;
          }
          if (--this._pending === 0 && !this._finished) {
            this._finished = true;
            this.oncomplete?.();
          }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const map = () => {
          let dbMap = snapEnv.dbs.get(this.name);
          if (!dbMap) { dbMap = new Map(); snapEnv.dbs.set(this.name, dbMap); }
          let st = dbMap.get(storeName);
          if (!st) { st = new Map(); dbMap.set(storeName, st); }
          return st;
        };
        return {
          get: key => tx._schedule(() => clone(map().get(key))),
          getAll: () => tx._schedule(() => Array.from(map().values(), clone)),
          put: val => tx._schedule(() => {
            if (this.name === 'linguaclip_db' && storeName === 'videos' && snapEnv.failNextVideoWrite) {
              const err = snapEnv.failNextVideoWrite;
              snapEnv.failNextVideoWrite = null;
              throw err;
            }
            map().set(val.id, clone(val));
            return val.id;
          }),
          delete: key => tx._schedule(() => {
            if (key && typeof key === 'object' && 'lower' in key && 'upper' in key) {
              for (const k of [...map().keys()]) {
                if (String(k) >= String(key.lower) && String(k) <= String(key.upper)) map().delete(k);
              }
            } else {
              map().delete(key);
            }
          }),
          clear: () => tx._schedule(() => { map().clear(); }),
        };
      },
    };
    queueMicrotask(() => {
      if (tx._pending === 0 && !tx._finished) {
        tx._finished = true;
        tx.oncomplete?.();
      }
    });
    return tx;
  }
}

globalThis.IDBKeyRange = {
  bound: (lower, upper) => ({ lower, upper }),
};

globalThis.indexedDB = {
  open(name) {
    const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      const db = new FakeIDBDatabase(name);
      req.result = db;
      req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
    return req;
  },
};

globalThis.localStorage = {
  getItem: k => (env.ls.has(k) ? env.ls.get(k) : null),
  setItem: (k, v) => { env.ls.set(k, String(v)); },
  removeItem: k => { env.ls.delete(k); },
  clear: () => { env.ls.clear(); },
  key: i => Array.from(env.ls.keys())[i] ?? null,
  get length() { return env.ls.size; },
};

const out = join(tmpdir(), `article-tts-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/articleSplit';",
      "export * from './utils/webClipper';",
      "export * from './utils/importArticle';",
      "export * from './utils/reviewRemap';",
      "export { mergeTwoVideos } from './utils/syncRekey';",
      "export { applyMergeToLocal, buildLocalSnapshot } from './utils/syncApply';",
      "export { mergeSnapshots } from './utils/syncMerge';",
      "export { readSyncMetaFromReviewMeta } from './utils/syncMeta';",
      "export { srtHash } from './utils/syncClock';",
      "export { parseSRT } from './utils/srtParser';",
      "export { buildSections } from './utils/sections';",
      "export { invalidateWordsCache, loadWords, parseWords } from './utils/wordTimes';",
      "export { cardHasAudio, isTextOnly, mediaKindOf } from './utils/mediaKind';",
      "export { checkBackup, clipFiles } from './utils/backup';",
      "export { addLine, addWord, deleteVideoCards, getAllCards, getCard, inReview, isDue, keepOrphans, lineCardId, markAnkiSent, newCard, readAll, setClip, setMastered, wordCardId } from './utils/review';",
      "export { deleteVideoFromDB, getVideoFromDB, saveVideoToDB } from './utils/fileSystemAccess';",
      "export { getLibraryFilter, saveLibraryFilter } from './utils/storage';",
      "export { defaultChoiceForNew, waysForRecord } from './utils/studyWays';",
      "export { cardWhere, lastWayName } from './utils/lastWayCard';",
      "export { syncAudioAvail, isAudioMissing } from './mobile/audioAvail';",
      "export { isWebAudioMissing } from './mobile/homeHelpers';",
      "export { resumeWayOf } from './mobile/resumePos';",
      "export { deleteRecord as deleteMobileRecord } from './mobile/importAudio';",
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
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const fetch = globalThis.fetch, convertFileSrc = p => p, invoke = async () => null, Channel = class { constructor(fn){ this.onmessage = fn; } }, homeDir = async () => "", join = async (...p) => p.join("/"), getCurrentWebview = () => ({}), getCurrentWindow = () => ({}), listen = async () => () => {}, open = async () => null, save = async () => null, openUrl = async () => {}, revealItemInDir = async () => {}, exists = async () => !!globalThis.__mockReadText, readFile = async () => new Uint8Array(), readTextFile = async p => (globalThis.__mockReadText ? globalThis.__mockReadText(p) : ""), remove = async () => {}, check = async () => null, relaunch = async () => {}, getVersion = async () => "0.0.0";',
      }));
    },
  }],
});

const M = await import(out);

// =========================================================================
// 1. Article splitting & synthetic SRT generation (utils/articleSplit.ts)
// =========================================================================
{
  assert.deepEqual(M.splitArticleLines('   \n\n\t  '), []);
  assert.deepEqual(M.articleToSrt('   '), { srt: '', lines: [] });
  assert.deepEqual(
    M.splitArticleLines('Check x < 5 and y > 10 today.'),
    ['Check x < 5 and y > 10 today.'],
    'plain text angle brackets are preserved verbatim',
  );

  const enRaw = [
    'Dr. Smith visited the U.S. lab on Jan. 5 and measured 3.14 liters.',
    '',
    'When learners listen every single day to stories they genuinely care about, because their brains connect meaning with sound naturally, their listening comprehension grows much faster than memorizing isolated lists.',
  ].join('\n');
  const enParagraphs = M.splitArticleParagraphs(enRaw);
  assert.equal(enParagraphs[0].paragraph, 0);
  assert.ok(enParagraphs[0].text.includes('Dr. Smith') && enParagraphs[0].text.includes('3.14'), 'abbreviations and decimals stay intact');
  assert.ok(enParagraphs.filter(s => s.paragraph === 1).length >= 2, 'long English sentence split into multiple lines');
  for (const s of enParagraphs) {
    const wc = s.text.split(/\s+/).filter(Boolean).length;
    assert.ok(wc <= M.MAX_SPACE_WORDS, `English line exceeds 18 words (${wc}): ${s.text}`);
  }

  const jaRaw = [
    '「今日はいい天気ですね。」と彼女は言った。',
    '毎朝コーヒーを飲みながら短い記事を読んで、分からない言葉だけを辞書で調べて復習カードに入れておくと、少しずつ確実に表現が頭に残っていきます。',
  ].join('\n\n');
  const jaParagraphs = M.splitArticleParagraphs(jaRaw);
  assert.equal(jaParagraphs[0].paragraph, 0);
  assert.ok(jaParagraphs[0].text.includes('「今日はいい天気ですね。」'), 'closing Japanese quote stays attached');
  assert.ok(jaParagraphs.filter(s => s.paragraph === 1).length >= 2, 'long Japanese sentence split into <= 45 char chunks');
  for (const s of jaParagraphs) {
    assert.ok([...s.text].length <= M.MAX_CJK_CHARS, `CJK line exceeds 45 chars: ${s.text}`);
  }

  const { srt, lines } = M.articleToSrt(enRaw);
  const parsed = M.parseSRT(srt);
  assert.equal(parsed.length, lines.length, 'synthetic SRT round-trips 1:1 through real parseSRT');
  assert.equal(parsed[0].startTime, 0, 'synthetic SRT starts at 0s');
  for (let i = 0; i < parsed.length; i++) {
    const dur = parsed[i].endTime - parsed[i].startTime;
    assert.ok(dur >= 3 && dur <= 5, `duration ${dur}s must be in [3, 5]`);
    if (i > 0) assert.equal(parsed[i].startTime, parsed[i - 1].endTime, 'monotonic non-overlapping timestamps');
  }
  assert.ok(M.buildSections(parsed, 4).length >= 1, 'real buildSections accepts synthetic SRT');
}

// =========================================================================
// 2. Web clipper URL normalization & Readability extraction (utils/webClipper.ts)
// =========================================================================
{
  assert.deepEqual(M.normalizeArticleUrl(''), { ok: false, reason: 'empty' });
  assert.deepEqual(M.normalizeArticleUrl('javascript:alert(1)'), { ok: false, reason: 'unsupported_protocol' });
  assert.deepEqual(M.normalizeArticleUrl('file:///etc/passwd'), { ok: false, reason: 'unsupported_protocol' });
  assert.deepEqual(M.normalizeArticleUrl('https://user:pass@example.com/a'), { ok: false, reason: 'invalid' });
  assert.deepEqual(M.normalizeArticleUrl('http://example.com/post?a=1'), {
    ok: true,
    url: 'https://example.com/post?a=1',
    upgradedFromHttp: true,
  });
  assert.deepEqual(M.normalizeArticleUrl('example.com/story'), {
    ok: true,
    url: 'https://example.com/story',
    upgradedFromHttp: false,
  });

  const sampleHtml = `<!doctype html>
  <html>
    <head>
      <title>Morning Coffee Habits | Daily News</title>
      <style>body { color: red; }</style>
      <script>window.__noise = "never include";</script>
    </head>
    <body>
      <header><nav><a href="/">Home</a> <a href="/about">About</a> <a href="/login">Sign in</a></nav></header>
      <div class="sidebar">
        <p><a href="/1">Link 1</a> <a href="/2">Link 2</a> <a href="/3">Link 3</a></p>
      </div>
      <main>
        <article class="post-content">
          <h1>Morning Coffee Habits</h1>
          <p>Drinking coffee slowly in the morning helps many readers focus on a short foreign-language essay &mdash; without feeling rushed.</p>
          <p>When you read one real article a day, idioms &amp; everyday phrasing begin to feel natural rather than textbook-stiff.</p>
        </article>
      </main>
      <aside class="related"><p>Subscribe to our newsletter!</p></aside>
      <footer><p>Copyright 2026 Daily News</p></footer>
    </body>
  </html>`;
  const extracted = M.extractArticleFromHtml(sampleHtml, 'https://daily.example/coffee');
  assert.equal(extracted.title, 'Morning Coffee Habits');
  assert.equal(extracted.paragraphs.length, 2);
  assert.ok(extracted.text.includes('essay — without feeling rushed.'), 'HTML entities decoded');
  assert.ok(extracted.text.includes('idioms & everyday phrasing'), 'ampersand entity decoded');
  assert.ok(!extracted.text.includes('never include'), 'script stripped');
  assert.ok(!extracted.text.includes('Copyright'), 'footer stripped');
  assert.ok(!extracted.text.includes('Subscribe'), 'aside stripped');

  // fetchAndExtractArticle preserves redirected finalUrl from native fetchArticleHtml
  const redirected = await M.fetchAndExtractArticle('http://short.example/coffee', async () => ({
    finalUrl: 'https://daily.example/articles/morning-coffee',
    html: sampleHtml,
  }));
  assert.equal(redirected.url, 'https://daily.example/articles/morning-coffee', 'finalUrl preserved after redirect');
  assert.equal(redirected.upgradedFromHttp, true);
  // B7: unclosed <p> tags on large HTML (400KB and 5MB) must run in linear time (< 1s)
  {
    const unclosed400k = `<html><body><div class="content">${'<p>Reading one real article every day builds lasting fluency. '.repeat(6800)}</div></body></html>`;
    const t0 = performance.now();
    const res = M.extractArticleFromHtml(unclosed400k, 'https://example.com/big');
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 200, `B7: 400KB unclosed <p> took ${elapsed.toFixed(1)}ms (expected < 200ms)`);
    assert.ok(res.paragraphs.length > 0, 'B7: unclosed <p> still extracts paragraphs');

    const unclosed5m = `<html><body><div class="content">${'<p>Reading one real article every day builds lasting fluency. '.repeat(86_000)}</div></body></html>`;
    const t5 = performance.now();
    const res5 = M.extractArticleFromHtml(unclosed5m, 'https://example.com/huge');
    const elapsed5 = performance.now() - t5;
    assert.ok(elapsed5 < 1000, `B7: 5MB unclosed <p> took ${elapsed5.toFixed(1)}ms (expected < 1000ms)`);
    assert.ok(res5.paragraphs.length > 0, 'B7: 5MB unclosed <p> extracts paragraphs');

    // Regression: <div> nested inside <p> must NOT drop the middle paragraph
    const pDivPHtml = '<html><body><article><p>Intro</p><p><div>Text inside div inside p, quite long sentence.</div></p><p>Outro</p></article></body></html>';
    assert.deepEqual(
      M.extractArticleFromHtml(pDivPHtml).paragraphs,
      ['Intro', 'Text inside div inside p, quite long sentence.', 'Outro'],
      'webClipper keeps <div> inside <p> inside <article>',
    );
    const pDivPBodyHtml = '<html><body><p>Intro</p><p><div>Text inside div inside p, quite long sentence.</div></p><p>Outro</p></body></html>';
    assert.deepEqual(
      M.extractArticleFromHtml(pDivPBodyHtml).paragraphs,
      ['Intro', 'Text inside div inside p, quite long sentence.', 'Outro'],
      'webClipper keeps <div> inside <p> inside <body>',
    );

    // Regression: <div> nested inside <li> must NOT truncate tail words after </div>
    const liDivTailHtml = '<html><body><article><ul><li><div>Inner text of item</div> tail words after div</li><li>Second item with enough words for readability scoring.</li></ul></article></body></html>';
    assert.deepEqual(
      M.extractArticleFromHtml(liDivTailHtml).paragraphs,
      ['Inner text of item tail words after div', 'Second item with enough words for readability scoring.'],
      'webClipper preserves tail text after </div> inside <li>',
    );
    assert.deepEqual(
      M.extractArticleFromHtml('<ul><li><div>Inner text of item</div> tail words after div</li></ul>').paragraphs,
      ['Inner text of item tail words after div'],
      'webClipper preserves tail text after </div> inside bare <li>',
    );

    // Preserve <br> splitting and three <figure> patterns unchanged
    assert.deepEqual(
      M.extractArticleFromHtml('<article><p>Line one.<br>Line two.<br/>Line three with enough words.</p></article>').paragraphs,
      ['Line one.', 'Line two.', 'Line three with enough words.'],
    );
    assert.deepEqual(
      M.extractArticleFromHtml('<article><p>First paragraph with enough words to score well.</p><figure><img src="a.png"><figcaption>Cap</figcaption></figure><p>Second paragraph with enough words.</p></article>').paragraphs,
      ['First paragraph with enough words to score well.', 'Second paragraph with enough words.'],
    );
    assert.deepEqual(
      M.extractArticleFromHtml('<article><p>First paragraph with enough words to score well.</p><figure><img src="a.png"><figcaption><p>Caption para</p></figcaption></figure><p>Second paragraph with enough words.</p></article>').paragraphs,
      ['First paragraph with enough words to score well.', 'Caption para', 'Second paragraph with enough words.'],
    );
    assert.deepEqual(
      M.extractArticleFromHtml('<article><p>Before <figure><img src="a.png"><figcaption>Cap</figcaption></figure> after with enough words.</p><p>Second paragraph.</p></article>').paragraphs,
      ['Before Cap after with enough words.', 'Second paragraph.'],
    );

    // Performance: 20,000 unclosed <p> + unmatched container closing tags must stay linear
    const unclosed20k = `<html><body><div class="content">${'<p>Reading builds fluency. '.repeat(20_000)}</div></body></html>`;
    const t20k = performance.now();
    const res20k = M.extractArticleFromHtml(unclosed20k);
    const elapsed20k = performance.now() - t20k;
    assert.ok(elapsed20k < 250, `20k unclosed <p> took ${elapsed20k.toFixed(1)}ms (expected < 250ms)`);
    assert.ok(res20k.paragraphs.length > 0);

    const unmatchedClose = `<html><body>${'<div>'.repeat(10_000)}<p>Real paragraph text long enough for scoring.</p>${'</section>'.repeat(10_000)}</body></html>`;
    const tUnm = performance.now();
    const resUnm = M.extractArticleFromHtml(unmatchedClose);
    const elapsedUnm = performance.now() - tUnm;
    assert.ok(elapsedUnm < 250, `10k open <div> + 10k unmatched </section> took ${elapsedUnm.toFixed(1)}ms (expected < 250ms)`);
    assert.deepEqual(resUnm.paragraphs, ['Real paragraph text long enough for scoring.']);
  }
}

// =========================================================================
// 3. reviewRemap.ts: unchanged ID, chained 0->5/5->10, crash resume, collision, deleted target
// =========================================================================
{
  // 3A. Unchanged ID (0 -> 0): updates end/text, ZERO tombstones, preserves all card fields & meta
  env = makeEnv();
  const vid = 'art-same';
  await M.saveVideoToDB({
    id: vid, displayName: 'Same', videoFileName: 'Same.txt', subtitleFileName: '',
    subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nOld text\n',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
    dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, mediaKind: 'article',
  });
  await M.addLine({ videoId: vid, videoName: 'Same.txt', text: 'Old text', start: 0, end: 3 }, 'saved');
  const lineId = M.lineCardId(vid, 0);
  await M.setClip([lineId], { kind: 'audio', file: 'same_0.00_0.00-4.50.m4a', from: 0 });
  await M.setMastered(lineId, true);
  await M.markAnkiSent(lineId, 555);
  await M.addWord({ videoId: vid, videoName: 'Same.txt', text: 'Old text', start: 0, end: 3 }, 'text', 'def1', 'ex1', 'ai1');
  const wordId = M.wordCardId(vid, 0, 'text');
  const beforeWord = await M.getCard(wordId);

  const res = await M.remapVideoCards({
    videoId: vid,
    remapId: 'remap-same-1',
    newSubtitleText: '1\n00:00:00,000 --> 00:00:04,500\nRefined text\n',
    newSubsAt: 2000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 0, toStart: 0, toEnd: 4.5, toText: 'Refined text' }],
  });
  assert.equal(res.remapped, 2);
  assert.equal(res.tombstoned, 0, 'unchanged ID writes zero tombstones');
  const afterLine = await M.getCard(lineId);
  const afterWord = await M.getCard(wordId);
  assert.equal(afterLine.text, 'Refined text');
  assert.equal(afterLine.end, 4.5);
  assert.deepEqual(afterLine.clip, { kind: 'audio', file: 'same_0.00_0.00-4.50.m4a', from: 0 }, 'clip preserved');
  assert.ok(afterLine.mastered > 0, 'mastered preserved');
  assert.equal(afterLine.ankiAt, 555, 'ankiAt preserved');
  assert.equal(afterWord.definition, 'def1');
  assert.equal(afterWord.example, 'ex1');
  assert.equal(afterWord.ai, 'ai1');
  assert.equal(afterWord.createdAt, beforeWord.createdAt);
  const metaAfter = M.readSyncMetaFromReviewMeta((await M.readAll()).meta);
  assert.equal(Object.keys(metaAfter.tombstones.cards).length, 0);
  assert.ok(metaAfter.cardMeta[lineId] && metaAfter.cardMeta[wordId], 'cardMeta preserved');
  assert.ok(metaAfter.cardMeta[lineId].textAt > 0, 'text-only remap stamps textAt on line card');
  assert.equal(metaAfter.cardMeta[lineId].textBy, 'dev-a', 'text-only remap stamps textBy on line card');
  assert.ok(metaAfter.cardMeta[wordId].textAt > 0, 'text-only remap stamps textAt on word card');
  assert.equal(localStorage.getItem(M.REMAP_PENDING_KEY), null, 'pending cleared');

  // Syncing the text-edited card ('Refined text') against a peer with older unedited ('Old text', no textAt)
  // MUST keep 'Refined text' even though 'Old text' < 'Refined text' lexicographically!
  const localSnapText = await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/own', now: 5000 });
  const peerOldLine = { ...afterLine, text: 'Old text' };
  const peerOldMeta = { bornAt: metaAfter.cardMeta[lineId].bornAt };
  const peerSnapText = {
    v: 1, devId: 'dev-b', platform: 'mac', ownDir: '/ownB', exportedAt: 5000, lastMergedAt: 0,
    videos: localSnapText.snapshot.videos, cards: [peerOldLine], cardMeta: { [lineId]: peerOldMeta },
    tombstones: { videos: {}, cards: {} }, daysDev: {},
    positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
  };
  const mText1 = M.mergeSnapshots(localSnapText.snapshot, [peerSnapText], {
    localPlatform: 'mac', localOwnDir: '/own', now: 5000, initialized: true, lastSyncAt: 1000,
    subtitles: localSnapText.subsByHash, localSubHashes: Object.keys(localSnapText.subsByHash),
  });
  const mText2 = M.mergeSnapshots(peerSnapText, [localSnapText.snapshot], {
    localPlatform: 'mac', localOwnDir: '/ownB', now: 5000, initialized: true, lastSyncAt: 1000,
    subtitles: localSnapText.subsByHash, localSubHashes: Object.keys(localSnapText.subsByHash),
  });
  assert.equal(mText1.snapshot.cards.find(c => c.id === lineId)?.text, 'Refined text', 'edited card text survives merge (local->peer)');
  assert.equal(mText2.snapshot.cards.find(c => c.id === lineId)?.text, 'Refined text', 'edited card text survives merge (peer->local)');
}

{
  // 3B. Chained remap (0 -> 5, 5 -> 10): zero self-kill, tombstones = sourceIds - finalTargetIds
  env = makeEnv();
  const vid = 'art-chain';
  await M.saveVideoToDB({
    id: vid, displayName: 'Chain', videoFileName: 'Chain.txt', subtitleFileName: '',
    subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nLine A\n\n2\n00:00:05,000 --> 00:00:08,000\nLine B\n',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 2, completionRate: 0,
    dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, mediaKind: 'article',
  });
  await M.addLine({ videoId: vid, videoName: 'Chain.txt', text: 'Line A', start: 0, end: 3 }, 'saved');
  await M.addWord({ videoId: vid, videoName: 'Chain.txt', text: 'Line A', start: 0, end: 3 }, 'Line', 'defA', 'exA', 'aiA');
  await M.addLine({ videoId: vid, videoName: 'Chain.txt', text: 'Line B', start: 5, end: 8 }, 'saved');
  await M.addWord({ videoId: vid, videoName: 'Chain.txt', text: 'Line B', start: 5, end: 8 }, 'Line', 'defB', 'exB', 'aiB');

  const res = await M.remapVideoCards({
    videoId: vid,
    remapId: 'remap-chain-1',
    newSubtitleText: '1\n00:00:05,000 --> 00:00:09,000\nLine A\n\n2\n00:00:10,000 --> 00:00:14,000\nLine B\n',
    newSubsAt: 2000,
    newSubsBy: 'dev-a',
    pairs: [
      { fromStart: 0, toStart: 5, toEnd: 9, toText: 'Line A' },
      { fromStart: 5, toStart: 10, toEnd: 14, toText: 'Line B' },
    ],
  });
  assert.equal(res.remapped, 4);
  assert.equal(res.tombstoned, 2, 'only 0.00 line & word tombstoned; 5.00 is NOT self-killed');
  assert.equal(await M.getCard(M.lineCardId(vid, 0)), null);
  assert.equal(await M.getCard(M.wordCardId(vid, 0, 'Line')), null);
  assert.equal((await M.getCard(M.lineCardId(vid, 5)))?.text, 'Line A');
  assert.equal((await M.getCard(M.wordCardId(vid, 5, 'Line')))?.definition, 'defA');
  assert.equal((await M.getCard(M.lineCardId(vid, 10)))?.text, 'Line B');
  assert.equal((await M.getCard(M.wordCardId(vid, 10, 'Line')))?.definition, 'defB');

  const syncMeta = M.readSyncMetaFromReviewMeta((await M.readAll()).meta);
  assert.ok(syncMeta.tombstones.cards[M.lineCardId(vid, 0)] > 0);
  assert.ok(syncMeta.tombstones.cards[M.wordCardId(vid, 0, 'Line')] > 0);
  assert.equal(syncMeta.tombstones.cards[M.lineCardId(vid, 5)], undefined, '5.00 NEVER tombstoned');
  assert.equal(syncMeta.tombstones.cards[M.wordCardId(vid, 5, 'Line')], undefined, '5.00 word NEVER tombstoned');
  assert.equal(syncMeta.tombstones.cards[M.lineCardId(vid, 10)], undefined, '10.00 NEVER tombstoned');
}

{
  // 3C. Crash between Phase 2 (cards done) and Phase 3 (video write fails) -> resumePendingRemap completes idempotently!
  env = makeEnv();
  const vid = 'art-crash';
  const oldSrt = '1\n00:00:00,000 --> 00:00:03,000\nFirst\n\n2\n00:00:05,000 --> 00:00:08,000\nSecond\n';
  const newSrt = '1\n00:00:05,000 --> 00:00:09,000\nFirst\n\n2\n00:00:10,000 --> 00:00:14,000\nSecond\n';
  await M.saveVideoToDB({
    id: vid, displayName: 'Crash', videoFileName: 'Crash.txt', subtitleFileName: '',
    subtitleText: oldSrt,
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 2, completionRate: 0,
    dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, mediaKind: 'article', subsAt: 1000, subsBy: 'dev-a',
  });
  await M.addLine({ videoId: vid, videoName: 'Crash.txt', text: 'First', start: 0, end: 3 }, 'saved');
  await M.addLine({ videoId: vid, videoName: 'Crash.txt', text: 'Second', start: 5, end: 8 }, 'saved');

  // Inject failure on Phase 3 (`linguaclip_db.videos.put`)
  env.failNextVideoWrite = new Error('simulated crash mid-write');
  await assert.rejects(
    () => M.remapVideoCards({
      videoId: vid,
      remapId: 'remap-crash-1',
      newSubtitleText: newSrt,
      newSubsAt: 2000,
      newSubsBy: 'dev-a',
      pairs: [
        { fromStart: 0, toStart: 5, toEnd: 9, toText: 'First' },
        { fromStart: 5, toStart: 10, toEnd: 14, toText: 'Second' },
      ],
      patch: { videoPath: '/own/art-crash.mp3', videoFileName: 'Crash.mp3' },
    }),
    /simulated crash/,
  );

  // Pending record must still exist and VideoRecord still has old SRT; cards already moved to 5 & 10.
  assert.ok(localStorage.getItem(M.REMAP_PENDING_KEY), 'pending survives crash');
  assert.equal((await M.getVideoFromDB(vid)).subtitleText, oldSrt, 'video not yet updated before resume');
  assert.equal((await M.getCard(M.lineCardId(vid, 5)))?.text, 'First');
  assert.equal((await M.getCard(M.lineCardId(vid, 10)))?.text, 'Second');

  // Startup resume: MUST skip Phase 2 (no double-shift of 5 -> 10!), finish Phase 3, clear pending!
  await M.resumePendingRemap();
  assert.equal(localStorage.getItem(M.REMAP_PENDING_KEY), null, 'pending cleared after resume');
  const recAfter = await M.getVideoFromDB(vid);
  assert.equal(recAfter.subtitleText, newSrt, 'video subtitleText updated on resume');
  assert.equal(recAfter.subsAt, 2000);
  assert.equal(recAfter.videoPath, '/own/art-crash.mp3');
  assert.equal(recAfter.videoFileName, 'Crash.mp3');
  assert.equal((await M.getCard(M.lineCardId(vid, 5)))?.text, 'First', 'card 5 was NOT double-remapped');
  assert.equal((await M.getCard(M.lineCardId(vid, 10)))?.text, 'Second', 'card 10 intact');
}

{
  // 3D. Target collision merges via real mergeCard + deleted target clears pending safely
  env = makeEnv();
  const vid = 'art-collide';
  await M.saveVideoToDB({
    id: vid, displayName: 'Collide', videoFileName: 'Collide.txt', subtitleFileName: '',
    subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nA\n\n2\n00:00:05,000 --> 00:00:08,000\nB\n',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 2, completionRate: 0,
    dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, mediaKind: 'article',
  });
  await M.addLine({ videoId: vid, videoName: 'Collide.txt', text: 'A', start: 0, end: 3 }, 'wrong');
  await M.addLine({ videoId: vid, videoName: 'Collide.txt', text: 'B', start: 5, end: 8 }, 'saved');
  await M.markAnkiSent(M.lineCardId(vid, 5), 777);
  await M.remapVideoCards({
    videoId: vid,
    remapId: 'remap-collide-1',
    newSubtitleText: '1\n00:00:05,000 --> 00:00:08,000\nMerged AB\n',
    newSubsAt: 3000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 0, toStart: 5, toEnd: 8, toText: 'Merged AB' }],
  });
  const mergedCard = await M.getCard(M.lineCardId(vid, 5));
  assert.ok(mergedCard.reasons.includes('wrong') && mergedCard.reasons.includes('saved'), 'collision merged both reasons via mergeCard');
  assert.equal(mergedCard.ankiAt, 777, 'collision preserved target ankiAt');
  assert.equal(mergedCard.text, 'Merged AB');

  // 3E. Remapped card bumps bornAt so a remote device's stale tombstone at newId cannot kill it
  env = makeEnv();
  const vidB = 'art-born';
  await M.saveVideoToDB({
    id: vidB, displayName: 'Born', videoFileName: 'Born.txt', subtitleFileName: '',
    subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nAlpha\n',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
    dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, mediaKind: 'article',
  });
  await M.addLine({ videoId: vidB, videoName: 'Born.txt', text: 'Alpha', start: 0, end: 3 }, 'saved');
  const oldLineId = M.lineCardId(vidB, 0);
  const newLineId = M.lineCardId(vidB, 2.5);
  const metaBefore = M.readSyncMetaFromReviewMeta((await M.readAll()).meta);
  const oldBorn = metaBefore.cardMeta[oldLineId]?.bornAt ?? 0;
  await M.remapVideoCards({
    videoId: vidB,
    remapId: 'remap-born-1',
    newSubtitleText: '1\n00:00:02,500 --> 00:00:05,500\nAlpha\n',
    newSubsAt: 2000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 0, toStart: 2.5, toEnd: 5.5, toText: 'Alpha' }],
  });
  const metaAfterBorn = M.readSyncMetaFromReviewMeta((await M.readAll()).meta);
  const newBorn = metaAfterBorn.cardMeta[newLineId]?.bornAt ?? 0;
  assert.ok(newBorn > oldBorn, `newId bornAt (${newBorn}) must bump strictly above old bornAt (${oldBorn})`);
  // Merge with remote peer holding a stale tombstone at newLineId (older than newBorn) -> remapped card survives!
  const localSnapBorn = await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/own', now: newBorn + 10 });
  const remoteStaleTomb = {
    v: 1, devId: 'dev-remote', platform: 'mac', ownDir: '/ownR', exportedAt: newBorn + 10, lastMergedAt: 0,
    videos: [], cards: [], cardMeta: {}, tombstones: { videos: {}, cards: { [newLineId]: newBorn - 1 } },
    daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
  };
  const mergedBorn = M.mergeSnapshots(localSnapBorn.snapshot, [remoteStaleTomb], {
    localPlatform: 'mac', localOwnDir: '/own', now: newBorn + 10,
    subtitles: localSnapBorn.subsByHash, localSubHashes: Object.keys(localSnapBorn.subsByHash),
  });
  assert.ok(mergedBorn.snapshot.cards.some(c => c.id === newLineId), 'remapped card survives stale remote tombstone at newId');

  // B4: remapVideoCards must abort if pending recovery log cannot be persisted to localStorage
  {
    env = makeEnv();
    const vid = 'art-ls-fail';
    const oldSrt = '1\n00:00:00,000 --> 00:00:03,000\nOriginal\n';
    await M.saveVideoToDB({
      id: vid, displayName: 'LSFail', videoFileName: 'LSFail.txt', subtitleFileName: '',
      subtitleText: oldSrt, currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1,
      completionRate: 0, dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, mediaKind: 'article',
    });
    await M.addLine({ videoId: vid, videoName: 'LSFail.txt', text: 'Original', start: 0, end: 3 }, 'saved');
    const origSetItem = globalThis.localStorage.setItem;
    globalThis.localStorage.setItem = (k, v) => {
      if (k === M.REMAP_PENDING_KEY) throw new Error('QuotaExceededError');
      return origSetItem(k, v);
    };
    try {
      await assert.rejects(
        () => M.remapVideoCards({
          videoId: vid, remapId: 'remap-ls-fail',
          newSubtitleText: '1\n00:00:05,000 --> 00:00:08,000\nMoved\n',
          newSubsAt: 5000, newSubsBy: 'dev-a',
          pairs: [{ fromStart: 0, toStart: 5, toEnd: 8, toText: 'Moved' }],
        }),
        /QuotaExceededError/,
        'B4: writePending failure must abort remapVideoCards',
      );
    } finally {
      globalThis.localStorage.setItem = origSetItem;
    }
    assert.ok(await M.getCard(M.lineCardId(vid, 0)), 'B4: old card must remain untouched on pending write failure');
    assert.equal(await M.getCard(M.lineCardId(vid, 5)), null, 'B4: new card must not be written');
    assert.equal((await M.getVideoFromDB(vid)).subtitleText, oldSrt, 'B4: video subtitleText must remain untouched');
  }

  // B5: changing patch.videoPath drops stale clip; keeping same/omitted videoPath preserves clip
  {
    env = makeEnv();
    const vid = 'art-audio-swap';
    await M.saveVideoToDB({
      id: vid, displayName: 'Swap', videoFileName: 'Swap.mp3', subtitleFileName: '',
      videoPath: '/own/old-tts.mp3',
      subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nHello world.\n',
      currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
      dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, mediaKind: 'article',
    });
    await M.addLine({ videoId: vid, videoName: 'Swap.mp3', videoPath: '/own/old-tts.mp3', text: 'Hello world.', start: 0, end: 3 }, 'saved');
    const oldId = M.lineCardId(vid, 0);
    await M.setClip([oldId], { kind: 'audio', file: 'old-tts-clip.m4a', from: 0 });
    await M.markAnkiSent(oldId, 888);
    await M.setMastered(oldId, true);

    await M.remapVideoCards({
      videoId: vid, remapId: 'remap-swap-1',
      newSubtitleText: '1\n00:00:02,000 --> 00:00:05,000\nHello world.\n',
      newSubsAt: 6000, newSubsBy: 'dev-a',
      pairs: [{ fromStart: 0, toStart: 2, toEnd: 5, toText: 'Hello world.' }],
      patch: { videoPath: '/books/new-audiobook.mp3', videoFileName: 'new-audiobook.mp3' },
    });
    const swapped = await M.getCard(M.lineCardId(vid, 2));
    assert.equal(swapped.clip, undefined, 'B5: changing videoPath must drop stale clip from previous audio source');
    assert.equal(swapped.videoPath, '/books/new-audiobook.mp3');
    assert.equal(swapped.ankiAt, 888, 'B5: ankiAt preserved when dropping stale clip');
    assert.ok(swapped.mastered > 0, 'B5: mastered preserved when dropping stale clip');
  }

  // Pending remap for an already-deleted video still settles and clears pending key.
  localStorage.setItem(M.REMAP_PENDING_KEY, JSON.stringify({
    remapId: 'remap-gone-1', videoId: 'deleted-vid', newSubtitleText: '1\n00:00:00,000 --> 00:00:03,000\nHi\n',
    newSubsAt: 4000, newSubsBy: 'dev-a', pairs: [],
  }));
  await M.resumePendingRemap();
  assert.equal(localStorage.getItem(M.REMAP_PENDING_KEY), null, 'deleted video pending remap cleared cleanly');
}

// =========================================================================
// 4. Three-device subtitle sync conflict + missing remote sub atomic preservation
// =========================================================================
{
  const subOld = '1\n00:00:00,000 --> 00:00:03,000\nDraft text\n';
  const subNew = '1\n00:00:00,000 --> 00:00:02,400\nDraft text\n\n2\n00:00:02,400 --> 00:00:05,100\nSecond line\n';
  const hOld = M.srtHash(subOld);
  const hNew = M.srtHash(subNew);

  const vA = {
    id: 'art-sync', displayName: 'Essay', videoFileName: 'Essay.mp3', subtitleFileName: '',
    srtHash: hNew, totalSubtitles: 2, subsAt: 2000, subsBy: 'devA', mediaKind: 'article',
    currentSubtitleIndex: 0, currentSectionIndex: 0, completionRate: 0,
    dateAdded: 100, bornAt: 100, lastPracticed: 1500, totalPracticeTime: 20,
  };
  const vB = {
    id: 'art-sync', displayName: 'Essay', videoFileName: 'Essay.txt', subtitleFileName: '',
    srtHash: hOld, totalSubtitles: 1, subsAt: 1000, subsBy: 'devA', mediaKind: 'article',
    currentSubtitleIndex: 1, currentSectionIndex: 0, completionRate: 50,
    dateAdded: 100, bornAt: 100, lastPracticed: 9000, totalPracticeTime: 80,
  };
  const vC = {
    id: 'art-sync', displayName: 'Essay', videoFileName: 'Essay.txt', subtitleFileName: '',
    srtHash: hOld, totalSubtitles: 1, subsAt: 1000, subsBy: 'devA', mediaKind: 'article',
    currentSubtitleIndex: 1, currentSectionIndex: 0, completionRate: 90,
    dateAdded: 100, bornAt: 100, lastPracticed: 99999, totalPracticeTime: 120,
  };

  // A edits -> B merges (even with newer lastPracticed) -> offline C merges later (even newer lastPracticed): A's subtitle wins!
  const ab = M.mergeTwoVideos(vB, 'devB', vA, 'devA');
  assert.equal(ab.srtHash, hNew);
  assert.equal(ab.totalSubtitles, 2);
  assert.equal(ab.subsAt, 2000);
  assert.equal(ab.subsBy, 'devA');
  assert.equal(ab.videoFileName, 'Essay.mp3');
  assert.equal(ab.mediaKind, 'article');
  assert.equal(ab.lastPracticed, 9000, 'practice progress still kept');

  const abc = M.mergeTwoVideos(ab, 'devB', vC, 'devC');
  const cab = M.mergeTwoVideos(vC, 'devC', ab, 'devB');
  assert.equal(abc.srtHash, hNew, 'offline C cannot overwrite A->B subtitle');
  assert.equal(abc.subsAt, 2000);
  assert.equal(abc.subsBy, 'devA');
  assert.equal(abc.videoFileName, 'Essay.mp3');
  assert.equal(cab.srtHash, abc.srtHash, 'commutative across device order');
  assert.equal(cab.subsAt, abc.subsAt);

  // Equal subsAt tie-break by subsBy is deterministic and commutative
  const tie1 = { ...vA, subsAt: 3000, subsBy: 'devX', srtHash: 'hx', videoFileName: 'x.mp3' };
  const tie2 = { ...vA, subsAt: 3000, subsBy: 'devY', srtHash: 'hy', videoFileName: 'y.mp3' };
  assert.equal(M.mergeTwoVideos(tie1, 'devX', tie2, 'devY').srtHash, 'hy');
  assert.equal(M.mergeTwoVideos(tie2, 'devY', tie1, 'devX').srtHash, 'hy');

  // Legacy 0.11.0 peers (no subsAt/subsBy): falls back to lastPracticed
  const old1 = { ...vB, subsAt: undefined, subsBy: undefined, mediaKind: undefined, lastPracticed: 500 };
  const old2 = { ...vA, subsAt: undefined, subsBy: undefined, mediaKind: undefined, lastPracticed: 800 };
  assert.equal(M.mergeTwoVideos(old1, 'dev1', old2, 'dev2').srtHash, hNew);

  // Missing remote subtitle during applyMergeToLocal: MUST preserve full local (subtitleText, srtHash, totalSubtitles, subsAt, subsBy)
  env = makeEnv();
  await M.saveVideoToDB({
    id: 'art-sync', displayName: 'Essay', videoFileName: 'Essay.txt', subtitleFileName: '',
    subtitleText: subOld, currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
    dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, mediaKind: 'article', subsAt: 1000, subsBy: 'devB',
  });
  const localBundle = await M.buildLocalSnapshot({ platform: 'mac', ownDir: '/own', now: 5000 });
  const peerSnap = {
    v: 1, devId: 'devA', platform: 'mac', ownDir: '/ownA', exportedAt: 5000, lastMergedAt: 0,
    videos: [vA], cards: [], cardMeta: {}, tombstones: { videos: {}, cards: {} },
    daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
  };
  const merged = M.mergeSnapshots(localBundle.snapshot, [peerSnap], {
    localPlatform: 'mac', localOwnDir: '/own', now: 5000,
    subtitles: localBundle.subsByHash, localSubHashes: Object.keys(localBundle.subsByHash),
  });
  // Simulate failed download of remote `hNew`: downloadedSubs is empty!
  await M.applyMergeToLocal({
    result: merged,
    downloadedSubs: {},
    platform: 'mac',
    localOwnDir: '/own',
  });
  const recAfterFail = await M.getVideoFromDB('art-sync');
  assert.equal(recAfterFail.subtitleText, subOld, 'keeps old local subtitleText');
  assert.equal(M.srtHash(recAfterFail.subtitleText), hOld, 'keeps old srtHash');
  assert.equal(recAfterFail.totalSubtitles, 1, 'keeps old totalSubtitles');
  assert.equal(recAfterFail.videoFileName, 'Essay.txt', 'keeps old local videoFileName on subMissing');
  assert.equal(recAfterFail.mediaKind, 'article', 'keeps local mediaKind on subMissing');
  assert.equal(recAfterFail.subsAt, 1000, 'NEVER stamps new remote subsAt onto old local subtitleText');
  assert.equal(recAfterFail.subsBy, 'devB', 'keeps old local subsBy');
}

// =========================================================================
// 5. Article import + TTS upgrade + Edge 403 fallback + Delete keep-cards silent recall
// =========================================================================
{
  env = makeEnv();
  M.saveLibraryFilter('video');
  const rec = await M.createArticleRecord({
    title: 'Daily Essay',
    text: 'First sentence of the essay. Second sentence of the essay.',
    sourceUrl: 'https://example.com/essay',
    lang: 'en',
  });
  assert.equal(rec.mediaKind, 'article');
  assert.equal(rec.videoFileName, 'Daily Essay.txt');
  assert.equal(rec.subtitleFileName, '');
  assert.equal(rec.videoPath, undefined);
  assert.equal(M.isTextOnly(rec), true);
  assert.equal(M.getLibraryFilter(), 'all', 'adding article resets video filter to all');
  assert.deepEqual(M.waysForRecord(rec, true), ['read'], 'text-only article allows read way only');
  assert.deepEqual(M.defaultChoiceForNew(rec, true, true), { kind: 'read', by: 'all' });
  assert.equal(M.lastWayName(rec, null), 'home.readMode');
  assert.deepEqual(
    M.cardWhere(rec, { part: 0, parts: 1, line: 0, lines: 2, customSec: 3, customPct: 50, read: true, readLine: 2 }, (k, v) => `${k}:${v?.n ?? ''}`),
    { text: 'home.readLineAt:2', pct: 50 },
  );

  // Add line + word cards from the pure article
  const subs = M.parseSRT(rec.subtitleText);
  await M.addLine({ videoId: rec.id, videoName: rec.videoFileName, text: subs[0].text, start: subs[0].startTime, end: subs[0].endTime }, 'saved');
  await M.addWord({ videoId: rec.id, videoName: rec.videoFileName, text: subs[1].text, start: subs[1].startTime, end: subs[1].endTime }, 'essay', 'short piece', 'ex', '');
  const lineC = await M.getCard(M.lineCardId(rec.id, subs[0].startTime));
  const wordC = await M.getCard(M.wordCardId(rec.id, subs[1].startTime, 'essay'));
  assert.equal(M.inReview(lineC), true, 'pure-article line card is in review');
  assert.equal(M.isDue(lineC), true, 'pure-article line card is due');
  assert.equal(M.cardHasAudio(lineC, rec), false, 'pure-article card has no audio -> silent recall');
  assert.equal(M.cardHasAudio(wordC, rec), false);

  // Edge TTS 403 / offline failure leaves text-only record and cards 100% intact
  await assert.rejects(
    () => M.upgradeArticleToAudio(rec, 'en-US-JennyNeural', undefined, {
      synthesize: async () => { throw new Error('HTTP 403'); },
    }),
    /403/,
  );
  assert.equal((await M.getVideoFromDB(rec.id)).videoPath, undefined, 'failed TTS leaves article text-only');
  assert.ok(await M.getCard(lineC.id), 'cards untouched on TTS error');

  // Delete pure article WITH keepCards = true -> simulate restart & backup/restore -> cards remain reviewable in silent mode!
  await M.deleteVideoFromDB(rec.id);
  const kept = await M.deleteVideoCards(rec.id, true);
  await M.keepOrphans(kept);
  assert.equal(kept.length, 2);
  const reviewDump = await M.readAll();
  const backupProblem = M.checkBackup(
    {
      format: 1, app: '0.11.0', createdAt: Date.now(), platform: 'mac', ownDir: '/own',
      videos: 0, cards: reviewDump.cards.length, hadLicense: false, files: true, clips: M.clipFiles(reviewDump.cards),
    },
    { videos: [], cards: reviewDump.cards, reviewMeta: reviewDump.meta, localStorage: {} },
    '0.11.0',
  );
  assert.equal(backupProblem, null, 'backup with kept pure-article orphan cards passes checkBackup');
  for (const c of reviewDump.cards) {
    assert.equal(M.inReview(c), true, 'kept pure-article card stays in review after delete/restart/restore');
    assert.equal(M.cardHasAudio(c, null), false, 'deleted pure-article orphan card uses silent recall (never prompts pick video)');
  }

  // B1: legacy orphan card from deleted video (kept card + kept video file, no clip) MUST still count as having audio
  assert.equal(
    M.cardHasAudio({ videoId: 'deleted-vid', videoPath: '/movies/ep1.mp4', start: 10, end: 13 }, null),
    true,
    'B1: orphan video card with videoPath and valid start/end has audio when record is missing',
  );
  assert.equal(
    M.cardHasAudio({ videoId: 'deleted-vid', videoPath: '/movies/ep1.mp4', start: 10, end: 10 }, null),
    false,
    'B1: orphan card with invalid end <= start has no audio',
  );
  assert.equal(
    M.cardHasAudio({ videoId: 'deleted-art', videoPath: undefined, start: 10, end: 13 }, null),
    false,
    'B1: orphan pure-article card without videoPath remains silent',
  );

  // TTS upgrade success path on a fresh article with cards using real Rust `{ word, start, end, line }` (seconds) shape
  const rec2 = await M.createArticleRecord({ title: 'Audio Essay', text: 'Alpha line. Beta line.', lang: 'en' });
  const subs2 = M.parseSRT(rec2.subtitleText);
  await M.addLine({ videoId: rec2.id, videoName: rec2.videoFileName, text: subs2[0].text, start: subs2[0].startTime, end: subs2[0].endTime }, 'saved');
  await M.addLine({ videoId: rec2.id, videoName: rec2.videoFileName, text: subs2[1].text, start: subs2[1].startTime, end: subs2[1].endTime }, 'saved');
  // Seed wordTimes cache with Promise<null> prior to TTS upgrade to verify invalidateWordsCache clears it.
  assert.equal(await M.loadWords(rec2.id), null);
  let wordsWrittenJson = null;
  const upgraded = await M.upgradeArticleToAudio(rec2, 'en-US-JennyNeural', undefined, {
    synthesize: async (id) => ({
      audioPath: `/own/${id}.mp3`,
      srt: '1\n00:00:00,000 --> 00:00:01,800\nAlpha line.\n\n2\n00:00:01,800 --> 00:00:03,600\nBeta line.\n',
      words: [
        { word: 'Alpha', start: 0, end: 0.6, line: 0 },
        { word: 'line', start: 0.6, end: 1.8, line: 0 },
        { word: 'Beta', start: 1.8, end: 2.5, line: 1 },
        { word: 'line', start: 2.5, end: 3.6, line: 1 },
      ],
    }),
    writeWords: async (_id, text) => { wordsWrittenJson = text; },
  });
  assert.equal(upgraded.videoPath, `/own/${rec2.id}.mp3`);
  assert.equal(upgraded.videoFileName, 'Audio Essay.mp3');
  assert.equal(M.isTextOnly(upgraded), false, 'upgraded article is no longer text-only');
  const parsedWords = M.parseWords(wordsWrittenJson);
  assert.deepEqual(parsedWords, [
    { w: 'Alpha', from: 0, to: 600 },
    { w: 'line', from: 600, to: 1800 },
    { w: 'Beta', from: 1800, to: 2500 },
    { w: 'line', from: 2500, to: 3600 },
  ], 'Rust seconds-based word timings converted accurately into wordTimes ms format');
  // Verify invalidateWordsCache really cleared the prior Promise<null> so loadWords re-reads fresh cache!
  globalThis.__mockReadText = () => wordsWrittenJson;
  try {
    assert.deepEqual(await M.loadWords(rec2.id), parsedWords, 'loadWords reads fresh words after invalidateWordsCache');
  } finally {
    delete globalThis.__mockReadText;
  }
  const moved2 = await M.getCard(M.lineCardId(rec2.id, 1.8));
  assert.equal(moved2?.text, 'Beta line.', 'card remapped to real TTS timestamp');
  assert.equal(M.cardHasAudio(moved2, upgraded), true, 'upgraded article card now has audio');

  // If remapVideoCards fails during upgradeArticleToAudio, existing words cache MUST stay untouched!
  const oldWordsJson = JSON.stringify([{ w: 'OldAudioWord', from: 0, to: 900 }]);
  let storedWords = oldWordsJson;
  let writeWordsCalls = 0;
  const origSetItemUp = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = (k, v) => {
    if (k === M.REMAP_PENDING_KEY) throw new Error('QuotaExceededError');
    return origSetItemUp(k, v);
  };
  try {
    await assert.rejects(
      () => M.upgradeArticleToAudio(upgraded, 'en-US-JennyNeural', undefined, {
        synthesize: async (id) => ({
          audioPath: `/own/${id}-v2.mp3`,
          srt: '1\n00:00:00,000 --> 00:00:02,000\nAlpha line.\n\n2\n00:00:02,000 --> 00:00:04,000\nBeta line.\n',
          words: [{ word: 'NewAudioWord', start: 0, end: 1.0, line: 0 }],
        }),
        writeWords: async (_id, text) => { writeWordsCalls++; storedWords = text; },
      }),
      /QuotaExceededError/,
    );
  } finally {
    globalThis.localStorage.setItem = origSetItemUp;
  }
  assert.equal(writeWordsCalls, 0, 'words cache must NOT be written when remapVideoCards fails');
  assert.equal(storedWords, oldWordsJson, 'old words cache content must remain intact when upgrade remap fails');
}

// =========================================================================
// 6. Mobile pure-article audio availability, home helpers & resume way
// =========================================================================
{
  const pureArticle = {
    id: 'art-1', displayName: 'Essay', videoFileName: 'Essay.txt', subtitleFileName: '',
    subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nHi\n', mediaKind: 'article', videoPath: '',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
    dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
  };
  assert.equal(M.syncAudioAvail(pureArticle, { android: false }), false, 'pure article has no playable audio');
  assert.equal(M.syncAudioAvail({ ...pureArticle, videoPath: undefined }, { android: true }), false);
  assert.equal(M.isAudioMissing(pureArticle, { android: false }), false, 'pure article is NOT reported as missing audio');
  assert.equal(M.isWebAudioMissing(pureArticle, new Set()), false, 'pure article is NOT missing on PWA home');
  assert.equal(M.resumeWayOf(pureArticle), 'read', 'pure article opens in read way on mobile');
  assert.equal(M.syncAudioAvail({ id: 'vid-1', videoPath: '' }, { android: false }), false);
  assert.equal(M.isAudioMissing({ id: 'vid-1', videoPath: '' }, { android: false }), true);
  assert.equal(M.isWebAudioMissing({ ...pureArticle, id: 'vid-1', mediaKind: 'video' }, new Set()), true);

  // PWA deleteRecord(id, true) on pure-text article preserves cards and registers linguaclip_kept_orphans
  env = makeEnv();
  const pwaArt = await M.createArticleRecord({ title: 'PWA Essay', text: 'One line. Two lines.', lang: 'en' });
  const pwaSubs = M.parseSRT(pwaArt.subtitleText);
  await M.addLine({ videoId: pwaArt.id, videoName: pwaArt.videoFileName, text: pwaSubs[0].text, start: pwaSubs[0].startTime, end: pwaSubs[0].endTime }, 'saved');
  await M.addWord({ videoId: pwaArt.id, videoName: pwaArt.videoFileName, text: pwaSubs[1].text, start: pwaSubs[1].startTime, end: pwaSubs[1].endTime }, 'lines', 'def', 'ex', '');
  const pwaLineId = M.lineCardId(pwaArt.id, pwaSubs[0].startTime);
  const pwaWordId = M.wordCardId(pwaArt.id, pwaSubs[1].startTime, 'lines');
  await M.deleteMobileRecord(pwaArt.id, true);
  assert.equal(await M.getVideoFromDB(pwaArt.id), null, 'PWA article record deleted');
  assert.ok(await M.getCard(pwaLineId), 'PWA deleteRecord(id, true) keeps line card');
  assert.ok(await M.getCard(pwaWordId), 'PWA deleteRecord(id, true) keeps word card');
  const keptList = JSON.parse(localStorage.getItem('linguaclip_kept_orphans') || '[]');
  assert.ok(keptList.includes(pwaLineId) && keptList.includes(pwaWordId), 'PWA deleteRecord(id, true) registers kept_orphans');
}

// =========================================================================
// 7. Source guard: zero raw `hasAudio(` in audio-expecting modules
// =========================================================================
{
  const guardedFiles = [
    'utils/clips.ts',
    'utils/ankiExport.ts',
    'mobile/ankiDroidExport.ts',
    'components/BackupRow.tsx',
    'components/CardsPage.tsx',
    'mobile/review/cardFilter.ts',
    'hooks/useStudioReview.ts',
    'components/ReviewSession.tsx',
  ];
  const offenders = [];
  for (const f of guardedFiles) {
    const src = readFileSync(f, 'utf8');
    if (/\bhasAudio\s*\(/.test(src)) offenders.push(f);
  }
  assert.deepEqual(offenders, [], `Raw hasAudio( forbidden in: ${offenders.join(', ')}`);
}

console.log('test-article-tts: all passed');
