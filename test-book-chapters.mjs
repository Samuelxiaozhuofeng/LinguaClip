/**
 * End-to-end tests for B2.1 EPUB Book Chapters:
 * 1. Long-chapter (~600 lines) automatic sub-splitting into ~250-line chapters with sequential
 *    book.index / book.total, zero-based timestamps, pure BookMeta (no coverPath/base64), and backup check.
 * 2. Bookshelf collapse grouping (`groupBookshelf`) + `filterCounts`: active chapter resume,
 *    "第 X / Y 章", average `认识 %`, order preservation with non-book items, partial sync edge case.
 * 3. Whole-book cascade delete (`deleteWholeBook`): deletes all chapters, respects `keepCards` true/false,
 *    cleans localStorage positions/looked/mask, invokes job-cancel & file-cleanup hooks, double-click/concurrent idempotency.
 * 4. Audiobook MP3 + EPUB LCS alignment (`alignAudiobookToBook`): attaches zero-typo original book sentences
 *    onto noisy Whisper word timestamps (ms & sec, typos, omissions, insertions, narrator intro, CJK),
 *    guarantees strict monotonic non-overlapping timestamps, and preserves cards via `remapVideoCards`.
 * 5. Real `utils/syncPack.ts` PWA offline JSON sync pack export -> import roundtrip (`SYNC_FORMAT = 1`)
 *    verifying multi-chapter `book` metadata survives intact + concurrent/old-version compatibility.
 * 6. Source guard: zero `@tauri-apps` leakage in `utils/bookChapters.ts` and `mobile/platform/desktop.ts`.
 *
 * Run with: node test-book-chapters.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

function makeDeviceEnv(name, platform, ownDir) {
  return { name, platform, ownDir, dbs: new Map(), ls: new Map(), preSnapshots: 0 };
}

let activeDev = makeDeviceEnv('dev-a', 'mac', '/Users/test/Movies/LinguaClip');

function ensureStore(dbName, storeName) {
  let dbMap = activeDev.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); activeDev.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
}

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!activeDev.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const dev = activeDev;
    const snapshots = new Map();
    for (const sName of names) {
      let dbMap = dev.dbs.get(this.name);
      if (!dbMap) { dbMap = new Map(); dev.dbs.set(this.name, dbMap); }
      let st = dbMap.get(sName);
      if (!st) { st = new Map(); dbMap.set(sName, st); }
      snapshots.set(sName, new Map(Array.from(st.entries(), ([k, v]) => [k, clone(v)])));
    }
    const rollback = () => {
      const dbMap = dev.dbs.get(this.name);
      if (!dbMap) return;
      for (const [sName, snap] of snapshots) dbMap.set(sName, snap);
    };
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() {
        if (this._finished) return;
        this._finished = true;
        rollback();
        queueMicrotask(() => this.onabort?.());
      },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); }
          catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req });
            this._finished = true; rollback(); this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const getMap = () => dev.dbs.get(this.name).get(storeName);
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: v => tx._schedule(() => {
            if (this.name === 'linguaclip_db' && storeName === 'videos' && dev.failPutId === v?.id) {
              throw new Error('QuotaExceededError');
            }
            getMap().set(v.id, clone(v));
            return v.id;
          }),
          delete: k => tx._schedule(() => {
            if (k && typeof k === 'object' && 'lower' in k && 'upper' in k) {
              for (const key of [...getMap().keys()]) {
                if (String(key) >= String(k.lower) && String(key) <= String(k.upper)) getMap().delete(key);
              }
            } else {
              getMap().delete(k);
            }
          }),
          clear: () => tx._schedule(() => { getMap().clear(); }),
        };
      },
    };
    queueMicrotask(() => { if (tx._pending === 0 && !tx._finished) { tx._finished = true; tx.oncomplete?.(); } });
    return tx;
  }
}

globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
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
  getItem: k => (activeDev.ls.has(k) ? activeDev.ls.get(k) : null),
  setItem: (k, v) => { activeDev.ls.set(k, String(v)); },
  removeItem: k => { activeDev.ls.delete(k); },
  clear: () => { activeDev.ls.clear(); },
  key: i => Array.from(activeDev.ls.keys())[i] ?? null,
  get length() { return activeDev.ls.size; },
};

const out = join(tmpdir(), `book-chapters-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/bookChapters';",
      "export { filterCounts, matchesLibraryFilter } from './components/HomeShelfHelpers';",
      "export { parseSRT } from './utils/srtParser';",
      "export { checkBackup, FORMAT } from './utils/backup';",
      "export { remapVideoCards } from './utils/reviewRemap';",
      "export { exportOfflineSyncPack, previewOfflineSyncPack } from './utils/syncPack';",
      "export { SYNC_FORMAT } from './utils/syncTypes';",
      "export { getAllVideosFromDB, getVideoFromDB, saveVideoToDB, saveVideosToDB, subscribeVideos } from './utils/fileSystemAccess';",
      "export { deleteWholeBookDesktop, importEpubFromPath, linkChapterAudiobook, resolveAudioWords } from './utils/importEpub';",
      "export { invalidateWordsCache } from './utils/wordTimes';",
      "export { addLine, addWord, getAllCards, getCard, orphanCards, setClip, setMastered, markAnkiSent, wordCardId } from './utils/review';",
      "export { getCustomPos, getLastWay, getWatchPos, setWatchPos, setCustomPos, setLastWay } from './utils/storage';",
      "export { addLooked, getLooked, getReadPos, setReadPos } from './utils/readLooked';",
      "export { getMask, setMask } from './utils/subtitleMask';",
      "export { resetVocabCache } from './utils/vocabBrain';",
    ].join('\n'),
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  alias: { '@pro': './utils/proStub.ts' },
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const fetch = globalThis.fetch;
          export const convertFileSrc = p => p;
          export const invoke = async (cmd, args) => (globalThis.__mockInvoke ? globalThis.__mockInvoke(cmd, args) : null);
          export const Channel = class { constructor(fn){ this.onmessage = fn; } };
          export const homeDir = async () => '/mock-home';
          export const join = async (...p) => p.join('/').replace(/\\/+/g, '/');
          export const getCurrentWebview = () => ({});
          export const getCurrentWindow = () => ({});
          export const listen = async () => () => {};
          export const open = async () => null;
          export const save = async () => null;
          export const openUrl = async () => {};
          export const revealItemInDir = async () => {};
          export const exists = async p => (globalThis.__mockFiles ? globalThis.__mockFiles.has(p) : false);
          export const readFile = async () => new Uint8Array();
          export const readTextFile = async p => (globalThis.__mockFiles?.get(p) ?? '');
          export const remove = async () => {};
          export const check = async () => null;
          export const relaunch = async () => {};
          export const getVersion = async () => '0.0.0';
        `,
      }));
    },
  }],
});

const M = await import(out);

// =========================================================================
// 1. Long-chapter (~600 lines) automatic sub-splitting (`splitBookChapters`)
// =========================================================================
{
  // Build a realistic 600-sentence chapter across 120 paragraphs (5 sentences per paragraph).
  const longParagraphs = [];
  for (let p = 0; p < 120; p++) {
    const sents = [];
    for (let s = 0; s < 5; s++) {
      sents.push(`Paragraph ${p + 1} sentence ${s + 1} describes the harbor lantern glowing softly in the evening mist.`);
    }
    longParagraphs.push(sents.join(' '));
  }

  const epub = {
    title: 'Harbor Chronicles',
    author: 'Clara Vance',
    lang: 'en-US',
    coverPath: '/Users/test/Movies/LinguaClip/covers/book-harbor.png',
    chapters: [
      {
        title: 'Prologue',
        paragraphs: [
          'The wind blew quietly across the wooden pier.',
          'Nobody expected the ship to return before autumn.',
        ],
      },
      {
        title: 'Chapter 1: The Long Crossing',
        paragraphs: longParagraphs,
      },
      {
        title: 'Blank Interlude',
        paragraphs: ['   ', '\n'],
      },
      {
        title: 'Epilogue',
        paragraphs: ['At last the harbor bells rang out over calm water.'],
      },
    ],
  };

  const chapters = M.splitBookChapters(epub, 'book-harbor', 250, { now: 1_700_000_000_000 });
  // Prologue (1) + Chapter 1 (600 lines -> 3 chunks of <=250 lines) + Epilogue (1) = 5 records; blank chapter skipped.
  assert.equal(chapters.length, 5, `expected 5 chapters after splitting 600-line chapter, got ${chapters.length}`);

  // Sub-split titles & line bounds
  assert.equal(chapters[0].displayName, 'Prologue');
  assert.equal(chapters[1].displayName, 'Chapter 1: The Long Crossing (1/3)');
  assert.equal(chapters[2].displayName, 'Chapter 1: The Long Crossing (2/3)');
  assert.equal(chapters[3].displayName, 'Chapter 1: The Long Crossing (3/3)');
  assert.equal(chapters[4].displayName, 'Epilogue');

  const splitSum = chapters[1].totalSubtitles + chapters[2].totalSubtitles + chapters[3].totalSubtitles;
  assert.equal(splitSum, 600, 'sub-splitting must preserve all 600 sentences without dropping any');
  for (const idx of [1, 2, 3]) {
    assert.ok(
      chapters[idx].totalSubtitles > 0 && chapters[idx].totalSubtitles <= 250,
      `sub-chapter ${idx} line count ${chapters[idx].totalSubtitles} must be in 1..250`,
    );
  }

  // Verify sequential book metadata, zero-based timestamps, lightweight SRT, NO coverPath/base64!
  chapters.forEach((ch, i) => {
    assert.equal(ch.mediaKind, 'article');
    assert.equal(ch.subtitleFileName, '');
    assert.ok(ch.videoFileName.endsWith('.txt'));
    assert.equal(ch.lang, 'en');
    assert.equal(ch.videoPath, undefined);
    assert.deepEqual(ch.book, {
      id: 'book-harbor',
      title: 'Harbor Chronicles',
      author: 'Clara Vance',
      index: i,
      total: 5,
    });
    assert.equal('coverPath' in ch.book, false, 'VideoRecord.book must NEVER store coverPath');
    const subs = M.parseSRT(ch.subtitleText);
    assert.equal(subs.length, ch.totalSubtitles);
    assert.equal(subs[0].startTime, 0, `chapter ${i} must start at 0s`);
    assert.ok(Buffer.byteLength(ch.subtitleText, 'utf8') < 40_000, `chapter ${i} SRT must stay lightweight`);
  });

  // Must pass real backup.ts FORMAT=1 validation cleanly
  const backupProblem = M.checkBackup(
    {
      format: M.FORMAT,
      app: '0.11.0',
      createdAt: 1_700_000_000_000,
      platform: 'mac',
      ownDir: '/Users/test/Movies/LinguaClip',
      videos: chapters.length,
      cards: 0,
      hadLicense: false,
      files: false,
      clips: [],
    },
    { videos: chapters, cards: [], reviewMeta: [], localStorage: {} },
    '0.12.0',
  );
  assert.equal(backupProblem, null, `checkBackup rejected EPUB chapter records: ${JSON.stringify(backupProblem)}`);
}

// =========================================================================
// 2. Bookshelf collapse grouping (`groupBookshelf`) + `filterCounts`
// =========================================================================
{
  const makeRec = (id, overrides = {}) => ({
    id,
    displayName: id,
    videoFileName: `${id}.mp4`,
    subtitleFileName: `${id}.srt`,
    subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nHello world.\n',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 1,
    completionRate: 0,
    dateAdded: 1000,
    lastPracticed: 1000,
    totalPracticeTime: 0,
    ...overrides,
  });

  const bookACh = M.splitBookChapters(
    {
      title: 'Book Alpha',
      author: 'Author A',
      lang: 'en',
      chapters: [
        { title: 'Ch 1', paragraphs: ['First line.'] },
        { title: 'Ch 2', paragraphs: ['Second line.'] },
        { title: 'Ch 3', paragraphs: ['Third line.'] },
      ],
    },
    'book-alpha',
    250,
    { now: 5000 },
  );
  // Simulate user reading Chapter 2 (index 1) most recently!
  bookACh[1].lastPracticed = 9000;
  bookACh[1].completionRate = 60;

  const bookBCh = M.splitBookChapters(
    {
      title: 'Book Beta',
      lang: 'ja',
      chapters: [
        { title: '第一章', paragraphs: ['朝が来ました。'] },
        { title: '第二章', paragraphs: ['夜になりました。'] },
      ],
    },
    'book-beta',
    250,
    { now: 2000 },
  );

  const videoTop = makeRec('vid-1', { lastPracticed: 10_000 });
  const articleMid = makeRec('art-1', { mediaKind: 'article', videoFileName: 'art-1.txt', subtitleFileName: '', lastPracticed: 6000 });
  const videoOld = makeRec('vid-2', { lastPracticed: 1000 });

  // Order as returned by getAllVideoRecords() (lastPracticed desc)
  const shelfRecords = [videoTop, bookACh[1], articleMid, bookACh[0], bookACh[2], bookBCh[0], bookBCh[1], videoOld];
  const vocabPcts = new Map([
    [bookACh[0].id, 80],
    [bookACh[1].id, 90],
    [bookACh[2].id, 94],
  ]);

  const entries = M.groupBookshelf(shelfRecords, vocabPcts);
  assert.equal(entries.length, 5, 'expected 2 videos + 1 standalone article + 2 collapsed books = 5 entries');
  assert.equal(entries[0].kind, 'video');
  assert.equal(entries[0].record.id, 'vid-1');
  assert.equal(entries[1].kind, 'book');
  assert.equal(entries[1].bookId, 'book-alpha');
  assert.equal(entries[1].title, 'Book Alpha');
  assert.equal(entries[1].author, 'Author A');
  assert.equal(entries[1].total, 3);
  assert.equal(entries[1].chapters.length, 3);
  assert.deepEqual(entries[1].chapters.map(c => c.book.index), [0, 1, 2]);
  assert.equal(entries[1].activeChapter.id, bookACh[1].id, 'must resume most recently practiced chapter');
  assert.equal(entries[1].activeIndex, 1, 'activeIndex should point to Chapter 2 (0-based 1)');
  assert.equal(entries[1].avgVocabPct, 88, 'average of 80, 90, 94 rounds to 88');

  assert.equal(entries[2].kind, 'video');
  assert.equal(entries[2].record.id, 'art-1');

  assert.equal(entries[3].kind, 'book');
  assert.equal(entries[3].bookId, 'book-beta');
  assert.equal(entries[3].activeChapter.id, bookBCh[0].id, 'untouched book must default to chapter 0');
  assert.equal(entries[3].activeIndex, 0);
  assert.equal(entries[3].avgVocabPct, null, 'missing vocabPct (OFF or <50 known) must stay null');

  assert.equal(entries[4].kind, 'video');
  assert.equal(entries[4].record.id, 'vid-2');

  // Filter counts collapse each book into 1 article item (not N chapters!)
  const counts = M.filterCounts(shelfRecords);
  assert.deepEqual(counts, { all: 5, video: 2, podcast: 0, article: 3, image: 0 });

  // Edge case: partial synced book (only chapter index 0 & 2 present of total 3, chapter 2 active)
  const partialEntries = M.groupBookshelf([bookACh[2], bookACh[0]]);
  assert.equal(partialEntries.length, 1);
  assert.equal(partialEntries[0].kind, 'book');
  assert.equal(partialEntries[0].total, 3);
  assert.equal(partialEntries[0].chapters.length, 2);
}

// =========================================================================
// 3. Whole-book cascade delete (`deleteWholeBook`) + edge cases
// =========================================================================
async function testCascadeDelete(keepCards) {
  activeDev = makeDeviceEnv(`del-${keepCards}`, 'mac', '/Users/test/Movies/LinguaClip');
  M.resetVocabCache();

  const bookChs = M.splitBookChapters(
    {
      title: 'Delete Target Book',
      lang: 'en',
      chapters: [
        { title: 'Ch 1', paragraphs: ['Alpha one sentence.'] },
        { title: 'Ch 2', paragraphs: ['Beta two sentence.'] },
        { title: 'Ch 3', paragraphs: ['Gamma three sentence.'] },
      ],
    },
    'book-del',
    250,
    { now: 3000 },
  );
  // Give chapter 1 a TTS audio path to test deleteMedia flag
  bookChs[1].videoPath = '/Users/test/Movies/LinguaClip/ch2.mp3';

  const bystander = {
    id: 'bystander-vid',
    displayName: 'Unrelated Video',
    videoFileName: 'unrelated.mp4',
    subtitleFileName: 'unrelated.srt',
    subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nKeep me alive.\n',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 1,
    completionRate: 0,
    dateAdded: 1000,
    lastPracticed: 1000,
    totalPracticeTime: 0,
  };

  for (const r of [...bookChs, bystander]) await M.saveVideoToDB(r);

  // Add review cards across chapters + bystander
  await M.addLine({ videoId: bookChs[0].id, videoName: bookChs[0].videoFileName, text: 'Alpha one sentence.', start: 0, end: 3 }, 'saved');
  await M.addWord({ videoId: bookChs[1].id, videoName: bookChs[1].videoFileName, text: 'Beta two sentence.', start: 0, end: 3 }, 'beta', 'second letter', '', '');
  await M.addLine({ videoId: bystander.id, videoName: bystander.videoFileName, text: 'Keep me alive.', start: 0, end: 3 }, 'saved');

  // Seed localStorage positions, looked words, and subtitle masks for every chapter + bystander
  for (const r of [...bookChs, bystander]) {
    M.setWatchPos(r.id, 12);
    M.setCustomPos(r.id, 9);
    M.setLastWay(r.id, 'read');
    M.addLooked(r.id, 'alpha', false);
    M.setReadPos(r.id, 3);
    M.setMask(r.id, { x: 0.1, y: 0.8, w: 0.8, h: 0.1, on: true });
  }

  const cancelled = [];
  const cleaned = [];
  let coverCleaned = null;

  const res = await M.deleteWholeBook('book-del', [...bookChs, bystander], {
    keepCards,
    deleteMedia: true,
    onCancelJobs: ch => { cancelled.push(ch.id); },
    onCleanupFiles: (ch, delMedia) => { cleaned.push({ id: ch.id, delMedia, path: ch.videoPath }); },
    onCleanupBookCover: bid => { coverCleaned = bid; },
  });

  assert.equal(res.deletedIds.length, 3);
  assert.equal(res.failedIds.length, 0);
  assert.equal(cancelled.length, 3);
  assert.equal(cleaned.length, 3);
  assert.equal(cleaned.find(x => x.id === bookChs[1].id)?.delMedia, true);
  assert.equal(coverCleaned, 'book-del');

  // DB check: all 3 book chapters gone, bystander intact
  const remaining = await M.getAllVideosFromDB();
  assert.deepEqual(remaining.map(r => r.id), ['bystander-vid']);

  // localStorage cleanup check: all book chapter state wiped, bystander intact
  for (const ch of bookChs) {
    assert.equal(M.getWatchPos(ch.id), 0);
    assert.equal(M.getCustomPos(ch.id), 0);
    assert.equal(M.getLastWay(ch.id), null);
    assert.deepEqual(M.getLooked(ch.id), []);
    assert.equal(M.getReadPos(ch.id), 0);
    assert.equal(M.getMask(ch.id), null);
  }
  assert.equal(M.getWatchPos('bystander-vid'), 12);
  assert.equal(M.getLastWay('bystander-vid'), 'read');

  // Card check: respects keepCards true vs false
  const cards = await M.getAllCards();
  const bookCards = cards.filter(c => bookChs.some(ch => ch.id === c.videoId));
  const bystanderCards = cards.filter(c => c.videoId === 'bystander-vid');
  assert.equal(bystanderCards.length, 1, 'bystander card must never be touched');

  if (keepCards) {
    assert.equal(bookCards.length, 2, 'keepCards=true must preserve all chapter review cards');
    assert.equal(res.keptOrphanIds.length, 2);
    // Registered via keepOrphans -> orphanCards() must NOT nag about them
    const unkeptOrphans = await M.orphanCards();
    assert.equal(unkeptOrphans.length, 0, 'kept chapter cards must be registered via keepOrphans');
  } else {
    assert.equal(bookCards.length, 0, 'keepCards=false must delete all chapter review cards');
    assert.equal(res.keptOrphanIds.length, 0);
  }

  // Edge case: double-click / concurrent re-delete is idempotent and safe
  const [dup1, dup2] = await Promise.all([
    M.deleteWholeBook('book-del', bookChs, { keepCards }),
    M.deleteWholeBook('book-del', bookChs, { keepCards }),
  ]);
  assert.equal(dup1.failedIds.length, 0);
  assert.equal(dup2.failedIds.length, 0);
  assert.deepEqual((await M.getAllVideosFromDB()).map(r => r.id), ['bystander-vid']);
}

await testCascadeDelete(false);
await testCascadeDelete(true);

// =========================================================================
// 4. Audiobook MP3 + EPUB LCS Alignment (`alignAudiobookToBook`) + Remap
// =========================================================================
{
  const bookSubs = [
    { id: 1, startTime: 0, endTime: 3, text: 'The morning train arrived quietly at the small coastal station.' },
    { id: 2, startTime: 3, endTime: 6, text: 'Elena adjusted her scarf and stepped onto the wooden platform.' },
    { id: 3, startTime: 6, endTime: 9, text: 'An extraordinary phenomenon shimmered above the dark harbor.' },
    { id: 4, startTime: 9, endTime: 12, text: 'She opened her weathered notebook beside the brass lamp.' },
    { id: 5, startTime: 12, endTime: 15, text: 'Tomorrow would bring a long voyage across unknown seas.' },
  ];

  // Noisy Whisper words in MILLISECONDS:
  // - Narrator intro ("Chapter one narrated by studio") before line 1
  // - Typo in line 1 ("arrived" -> "arived", "coastal" -> "costal")
  // - Inserted filler ("um") in line 2
  // - ENTIRE line 3 omitted/garbled by ASR!
  // - Typo in line 4 ("weathered" -> "wethered")
  // - Trailing word dropped in line 5 ("seas")
  const whisperMs = [
    { w: 'Chapter', from: 200, to: 650 },
    { w: 'one', from: 700, to: 1000 },
    { w: 'narrated', from: 1050, to: 1600 },
    { w: 'by', from: 1620, to: 1800 },
    { w: 'studio.', from: 1820, to: 2300 },
    // Line 1 (~3.0s - 7.5s)
    { w: 'The', from: 3000, to: 3200 },
    { w: 'morning', from: 3220, to: 3700 },
    { w: 'train', from: 3750, to: 4200 },
    { w: 'arived', from: 4250, to: 4800 },
    { w: 'quietly', from: 4850, to: 5400 },
    { w: 'at', from: 5420, to: 5600 },
    { w: 'the', from: 5620, to: 5800 },
    { w: 'small', from: 5850, to: 6300 },
    { w: 'costal', from: 6350, to: 6900 },
    { w: 'station.', from: 6950, to: 7500 },
    // Line 2 (~8.1s - 12.6s) with filler "um"
    { w: 'Elena', from: 8100, to: 8600 },
    { w: 'adjusted', from: 8650, to: 9200 },
    { w: 'um', from: 9220, to: 9400 },
    { w: 'her', from: 9450, to: 9650 },
    { w: 'scarf', from: 9700, to: 10200 },
    { w: 'and', from: 10250, to: 10450 },
    { w: 'stepped', from: 10500, to: 11000 },
    { w: 'onto', from: 11050, to: 11350 },
    { w: 'the', from: 11400, to: 11550 },
    { w: 'wooden', from: 11600, to: 12050 },
    { w: 'platform.', from: 12100, to: 12600 },
    // Line 3 completely garbled/dropped (~13s - 17s gap)
    { w: 'zzz', from: 14000, to: 14500 },
    { w: 'static', from: 14600, to: 15000 },
    // Line 4 (~17.2s - 21.8s)
    { w: 'She', from: 17200, to: 17500 },
    { w: 'opened', from: 17550, to: 18000 },
    { w: 'her', from: 18050, to: 18300 },
    { w: 'wethered', from: 18350, to: 19000 },
    { w: 'notebook', from: 19050, to: 19700 },
    { w: 'beside', from: 19750, to: 20200 },
    { w: 'the', from: 20250, to: 20450 },
    { w: 'brass', from: 20500, to: 21100 },
    { w: 'lamp.', from: 21150, to: 21800 },
    // Line 5 (~22.5s - 26.2s, missing final word "seas")
    { w: 'Tomorrow', from: 22500, to: 23100 },
    { w: 'would', from: 23150, to: 23500 },
    { w: 'bring', from: 23550, to: 24000 },
    { w: 'a', from: 24050, to: 24200 },
    { w: 'long', from: 24250, to: 24650 },
    { w: 'voyage', from: 24700, to: 25300 },
    { w: 'across', from: 25350, to: 25800 },
    { w: 'unknown', from: 25850, to: 26400 },
  ];

  const aligned = M.alignAudiobookToBook(bookSubs, whisperMs);
  assert.equal(aligned.subtitles.length, bookSubs.length);
  assert.equal(aligned.pairs.length, bookSubs.length);

  // Exact original zero-typo book text MUST be preserved 100% verbatim!
  for (let i = 0; i < bookSubs.length; i++) {
    assert.equal(aligned.subtitles[i].text, bookSubs[i].text, `line ${i} text must remain exact zero-typo original`);
    assert.ok(aligned.subtitles[i].startTime >= 0, `line ${i} startTime must be >= 0`);
    assert.ok(aligned.subtitles[i].endTime > aligned.subtitles[i].startTime, `line ${i} endTime must exceed startTime`);
    if (i > 0) {
      assert.ok(
        aligned.subtitles[i].startTime >= aligned.subtitles[i - 1].endTime,
        `timestamps must never overlap/reverse at line ${i}: prevEnd=${aligned.subtitles[i - 1].endTime}, curStart=${aligned.subtitles[i].startTime}`,
      );
    }
  }

  // Line 1 must anchor at ~3.0s..7.5s (skipping narrator intro 0.2..2.3s!)
  assert.ok(Math.abs(aligned.subtitles[0].startTime - 3.0) <= 0.3, `line 0 start=${aligned.subtitles[0].startTime} should be near 3.0s`);
  assert.ok(Math.abs(aligned.subtitles[0].endTime - 7.5) <= 0.3, `line 0 end=${aligned.subtitles[0].endTime} should be near 7.5s`);
  // Line 2 must anchor at ~8.1s..12.6s despite filler "um"
  assert.ok(Math.abs(aligned.subtitles[1].startTime - 8.1) <= 0.3, `line 1 start=${aligned.subtitles[1].startTime} should be near 8.1s`);
  assert.ok(Math.abs(aligned.subtitles[1].endTime - 12.6) <= 0.3, `line 1 end=${aligned.subtitles[1].endTime} should be near 12.6s`);
  // Line 3 (unmatched!) must be monotonically interpolated strictly inside [12.6, 17.2]
  assert.ok(aligned.subtitles[2].startTime >= aligned.subtitles[1].endTime);
  assert.ok(aligned.subtitles[2].endTime <= aligned.subtitles[3].startTime);
  // Line 4 must anchor at ~17.2s..21.8s
  assert.ok(Math.abs(aligned.subtitles[3].startTime - 17.2) <= 0.3, `line 3 start=${aligned.subtitles[3].startTime} should be near 17.2s`);
  assert.ok(Math.abs(aligned.subtitles[3].endTime - 21.8) <= 0.3, `line 3 end=${aligned.subtitles[3].endTime} should be near 21.8s`);
  // Line 5 must anchor at ~22.5s
  assert.ok(Math.abs(aligned.subtitles[4].startTime - 22.5) <= 0.3, `line 4 start=${aligned.subtitles[4].startTime} should be near 22.5s`);

  // Verify SRT parses back to exact same count & text
  const reparsed = M.parseSRT(aligned.srt);
  assert.equal(reparsed.length, bookSubs.length);
  assert.equal(reparsed[2].text, bookSubs[2].text);

  // Also test SECONDS input ({ w, from, to } in seconds)
  const whisperSec = whisperMs.map(x => ({ w: x.w, from: x.from / 1000, to: x.to / 1000 }));
  const alignedSec = M.alignAudiobookToBook(bookSubs, whisperSec);
  assert.ok(Math.abs(alignedSec.subtitles[0].startTime - 3.0) <= 0.3);
  assert.ok(Math.abs(alignedSec.subtitles[3].startTime - 17.2) <= 0.3);

  // Also test CJK alignment when Whisper splits characters differently
  const jaSubs = [
    { id: 1, startTime: 0, endTime: 3, text: '静かな朝が港に訪れた。' },
    { id: 2, startTime: 3, endTime: 6, text: '彼女は手帳を開いて言葉を書いた。' },
  ];
  const jaAsr = [
    { w: '静かな', from: 1500, to: 2400 },
    { w: '朝が', from: 2450, to: 3000 },
    { w: '港に', from: 3050, to: 3600 },
    { w: '訪れた', from: 3650, to: 4400 },
    { w: '彼女', from: 5000, to: 5500 },
    { w: 'は手帳を', from: 5550, to: 6500 },
    { w: '開いて', from: 6550, to: 7200 },
    { w: '書いた', from: 7400, to: 8200 },
  ];
  const alignedJa = M.alignAudiobookToBook(jaSubs, jaAsr);
  assert.equal(alignedJa.subtitles[0].text, jaSubs[0].text);
  assert.equal(alignedJa.subtitles[1].text, jaSubs[1].text);
  assert.ok(Math.abs(alignedJa.subtitles[0].startTime - 1.5) <= 0.3);
  assert.ok(Math.abs(alignedJa.subtitles[1].startTime - 5.0) <= 0.3);
  assert.ok(alignedJa.subtitles[0].endTime <= alignedJa.subtitles[1].startTime);

  // End-to-end check: remapVideoCards preserves ankiAt/mastered and drops stale clip when audio source changes (B5),
  // while preserving clip when audio source is unchanged!
  activeDev = makeDeviceEnv('remap-book', 'mac', '/Users/test/Movies/LinguaClip');
  const chRec = {
    id: 'book-ch-remap',
    displayName: 'Chapter 1',
    videoFileName: 'Chapter 1.mp3',
    videoPath: '/Users/test/old-tts-ch1.mp3',
    subtitleFileName: '',
    subtitleText: bookSubs.map((s, i) => `${i + 1}\n00:00:${String(s.startTime).padStart(2, '0')},000 --> 00:00:${String(s.endTime).padStart(2, '0')},000\n${s.text}`).join('\n\n') + '\n',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: bookSubs.length,
    completionRate: 0,
    dateAdded: 1000,
    lastPracticed: 1000,
    totalPracticeTime: 0,
    mediaKind: 'article',
    book: { id: 'bk-1', title: 'Test Book', index: 0, total: 1 },
  };
  await M.saveVideoToDB(chRec);
  await M.addWord(
    { videoId: chRec.id, videoName: chRec.videoFileName, videoPath: chRec.videoPath, text: bookSubs[3].text, start: bookSubs[3].startTime, end: bookSubs[3].endTime },
    'weathered',
    'worn by weather',
    '',
    '',
  );
  const wCardId = M.wordCardId(chRec.id, bookSubs[3].startTime, 'weathered');
  await M.setClip([wCardId], { kind: 'audio', file: 'old-tts-clip.m4a', from: 9 });
  await M.markAnkiSent(wCardId, 55_555);
  await M.setMastered(wCardId, true);

  await M.remapVideoCards({
    videoId: chRec.id,
    remapId: 'audiobook-align-1',
    newSubtitleText: aligned.srt,
    newSubsAt: 20_000,
    newSubsBy: 'dev-a',
    pairs: aligned.pairs,
    patch: { videoPath: '/Users/test/audiobook-ch1.mp3', videoFileName: 'audiobook-ch1.mp3', mediaKind: 'article' },
  });

  const remappedCards = await M.getAllCards();
  assert.equal(remappedCards.length, 1);
  assert.ok(Math.abs(remappedCards[0].start - aligned.subtitles[3].startTime) < 0.01);
  assert.equal(remappedCards[0].text, bookSubs[3].text);
  assert.equal(remappedCards[0].clip, undefined, 'B5: stale clip from old TTS audio must be cleared when switching to audiobook');
  assert.equal(remappedCards[0].ankiAt, 55_555, 'ankiAt must be preserved');
  assert.ok(remappedCards[0].mastered, 'mastered must be preserved');
  const updatedRec = await M.getVideoFromDB(chRec.id);
  assert.deepEqual(updatedRec.book, chRec.book, 'book metadata must survive audiobook remap');

  // Re-attaching a clip cut from the new audiobook and tweaking timestamps (same videoPath) MUST keep clip!
  await M.setClip([remappedCards[0].id], { kind: 'audio', file: 'audiobook-clip.m4a', from: aligned.subtitles[3].startTime });
  await M.remapVideoCards({
    videoId: chRec.id,
    remapId: 'audiobook-tweak-same-audio',
    newSubtitleText: aligned.srt,
    newSubsAt: 21_000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: aligned.subtitles[3].startTime, toStart: aligned.subtitles[3].startTime + 0.1, toEnd: aligned.subtitles[3].endTime, toText: bookSubs[3].text }],
    patch: { videoPath: '/Users/test/audiobook-ch1.mp3' },
  });
  const afterSameAudio = await M.getAllCards();
  assert.deepEqual(afterSameAudio[0].clip, { kind: 'audio', file: 'audiobook-clip.m4a', from: aligned.subtitles[3].startTime }, 'B5: clip preserved when videoPath did not change');
}

// =========================================================================
// 5. Real `utils/syncPack.ts` PWA offline JSON sync pack roundtrip (SYNC_FORMAT = 1)
// =========================================================================
{
  const devA = makeDeviceEnv('pwa-a', 'pwa', '');
  const devB = makeDeviceEnv('pwa-b', 'pwa', '');

  activeDev = devA;
  M.resetVocabCache();
  const chaptersA = M.splitBookChapters(
    {
      title: 'Sync Voyage',
      author: 'Jules',
      lang: 'en',
      chapters: [
        { title: 'Part I', paragraphs: ['The compass needle pointed due north.', 'All sails were raised at dawn.'] },
        { title: 'Part II', paragraphs: ['Dolphins leaped beside the wooden hull.', 'The captain charted the reef carefully.'] },
        { title: 'Part III', paragraphs: ['A lighthouse flashed on the distant cape.'] },
      ],
    },
    'book-sync-1',
    250,
    { now: 1_700_000_010_000 },
  );
  // User on Device A reads Part II most recently and adds a word card
  chaptersA[1].lastPracticed = 1_700_000_099_000;
  for (const ch of chaptersA) await M.saveVideoToDB(ch);
  M.setReadPos(chaptersA[1].id, 3);
  await M.addWord(
    { videoId: chaptersA[1].id, videoName: chaptersA[1].videoFileName, text: 'The captain charted the reef carefully.', start: 3, end: 6 },
    'charted',
    'mapped out',
    '',
    '',
  );

  const exported = await M.exportOfflineSyncPack({ platform: 'pwa', ownDir: '', format: 'json' });
  assert.ok(exported?.json, 'PWA exportOfflineSyncPack must return JSON string');
  const parsedPack = JSON.parse(exported.json);
  assert.equal(parsedPack.v, M.SYNC_FORMAT, 'sync pack must preserve SYNC_FORMAT = 1');
  assert.equal(parsedPack.v, 1);
  assert.equal(parsedPack.snapshot.videos.length, 3);
  for (const vh of parsedPack.snapshot.videos) {
    assert.ok(vh.book && vh.book.id === 'book-sync-1', 'L1a SyncVideoHeader must carry lightweight book metadata');
    assert.equal('coverPath' in vh.book, false);
  }

  // Import into empty Device B (PWA) via real previewOfflineSyncPack -> apply()
  activeDev = devB;
  M.resetVocabCache();
  const preview = await M.previewOfflineSyncPack(
    { kind: 'json', text: exported.json },
    {
      platform: 'pwa',
      ownDir: '',
      savePreSnapshot: async () => { devB.preSnapshots++; },
      now: () => 1_700_000_200_000,
    },
  );
  assert.equal(preview.newerFormat, false);
  assert.equal(preview.peerVideos, 3);
  assert.equal(preview.peerCards, 1);
  let videoNotifies = 0;
  const unsubVideos = M.subscribeVideos(() => { videoNotifies++; });
  await preview.apply();
  unsubVideos();
  assert.ok(videoNotifies > 0, 'offline pack import must notify video-list readers (cross-appear index)');
  assert.equal(devB.preSnapshots, 1);

  const videosB = await M.getAllVideosFromDB();
  assert.equal(videosB.length, 3, 'Device B must receive all 3 book chapters');
  const cardsB = await M.getAllCards();
  assert.equal(cardsB.length, 1, 'Device B must receive the book word card');

  const groupedB = M.groupBookshelf(videosB);
  assert.equal(groupedB.length, 1, 'Device B shelf must collapse all 3 synced chapters into 1 BookGroup');
  assert.equal(groupedB[0].kind, 'book');
  assert.equal(groupedB[0].bookId, 'book-sync-1');
  assert.equal(groupedB[0].title, 'Sync Voyage');
  assert.equal(groupedB[0].author, 'Jules');
  assert.equal(groupedB[0].total, 3);
  assert.equal(groupedB[0].activeIndex, 1, 'Device B must resume the chapter Device A read last (Part II)');
  assert.equal(M.parseSRT(groupedB[0].chapters[0].subtitleText)[0].startTime, 0);

  // Old-version (0.11.0) compatibility: a peer snapshot that lacks `book` on an older video still merges cleanly
  const oldPeerPack = JSON.stringify({
    format: 'linguaclip-sync-pack',
    v: 1,
    snapshot: {
      v: 1,
      devId: 'legacy-0110',
      platform: 'mac',
      ownDir: '/Users/old/Movies/LinguaClip',
      exportedAt: 1_700_000_250_000,
      lastMergedAt: 0,
      videos: [
        {
          id: 'legacy-vid-1',
          displayName: 'Old 0.11 Video',
          videoFileName: 'old.mp4',
          subtitleFileName: 'old.srt',
          currentSubtitleIndex: 2,
          currentSectionIndex: 0,
          totalSubtitles: 2,
          completionRate: 50,
          dateAdded: 1_699_000_000_000,
          lastPracticed: 1_700_000_240_000,
          totalPracticeTime: 30,
          srtHash: 'legacy-hash-not-used',
        },
      ],
      cards: [],
      cardMeta: {},
      tombstones: { videos: {}, cards: {} },
      daysDev: {},
      positions: { watch: {}, custom: {}, read: {}, lastWay: {} },
      posAt: {},
    },
    subs: {
      'legacy-hash-not-used': '1\n00:00:00,000 --> 00:00:02,000\nLegacy line one.\n\n2\n00:00:02,000 --> 00:00:04,000\nLegacy line two.\n',
    },
  });
  const previewLegacy = await M.previewOfflineSyncPack(
    { kind: 'json', text: oldPeerPack },
    {
      platform: 'pwa',
      ownDir: '',
      savePreSnapshot: async () => { devB.preSnapshots++; },
      now: () => 1_700_000_260_000,
    },
  );
  await previewLegacy.apply();
  const afterLegacy = await M.getAllVideosFromDB();
  assert.equal(afterLegacy.length, 4, 'legacy 0.11.0 video merges alongside 3 EPUB chapters');
  const groupedAfterLegacy = M.groupBookshelf(afterLegacy);
  assert.equal(groupedAfterLegacy.length, 2, '1 legacy video + 1 collapsed EPUB book');
}

// =========================================================================
// 6. Source-code guard: ZERO @tauri-apps imports in shared/PWA modules
// =========================================================================
{
  const tauriImportRe = /(?:from\s+|import\s*\(\s*)['"]@tauri-apps\//;
  const bookSrc = readFileSync('utils/bookChapters.ts', 'utf8');
  assert.equal(tauriImportRe.test(bookSrc), false, 'utils/bookChapters.ts must NEVER import @tauri-apps');
  const pwaDesktopSrc = readFileSync('mobile/platform/desktop.ts', 'utf8');
  assert.equal(tauriImportRe.test(pwaDesktopSrc), false, 'mobile/platform/desktop.ts must NEVER import @tauri-apps');
}

// =========================================================================
// 7. Mixed-script CJK+Latin, capped-band mismatched-length DP, ms normalization,
//    atomic single-tx saveVideosToDB rollback, and resolveAudioWords cache safety
// =========================================================================
{
  // 7a. Mixed-script CJK + Latin/digits must retain BOTH Latin/digits and CJK tokens!
  const mixedSubs = [
    { id: 1, startTime: 0, endTime: 3, text: 'iPhoneを買った。' },
    { id: 2, startTime: 3, endTime: 6, text: '2026年にTokyoへ行く。' },
  ];
  const mixedAsr = [
    { w: 'iPhone', from: 2000, to: 2600 },
    { w: 'を買った', from: 2650, to: 3400 },
    { w: '2026', from: 5000, to: 5700 },
    { w: '年に', from: 5750, to: 6200 },
    { w: 'Tokyo', from: 6250, to: 6900 },
    { w: 'へ行く', from: 6950, to: 7600 },
  ];
  const alignedMixed = M.alignAudiobookToBook(mixedSubs, mixedAsr);
  assert.equal(alignedMixed.totalBookWords, 12, 'expected iPhone+4 CJK + 2026+2 CJK+Tokyo+3 CJK = 12 tokens');
  assert.equal(alignedMixed.matchedWords, 12, 'all 12 mixed-script tokens (Latin, digits, CJK) must match');
  assert.ok(Math.abs(alignedMixed.subtitles[0].startTime - 2.0) <= 0.1);
  assert.ok(Math.abs(alignedMixed.subtitles[1].startTime - 5.0) <= 0.1);

  // 7b. Large mismatched-length anchor + capped-band DP stress test (guards against OOM!)
  const largeSubs = [];
  for (let i = 0; i < 150; i++) {
    largeSubs.push({
      id: i + 1,
      startTime: i * 3,
      endTime: (i + 1) * 3,
      text: `Sentence anchorword${i} carries uniquevocab${i} across the wide northern harbor under quiet stars.`,
    });
  }
  const hugeAsr = [];
  let tMs = 0;
  // 15,000 unrelated prefix words (full-book MP3 before this chapter!)
  for (let k = 0; k < 15_000; k++) {
    hugeAsr.push({ w: `filler${k % 50}`, from: tMs, to: tMs + 200 });
    tMs += 210;
  }
  const chapterStartSec = tMs / 1000;
  for (const s of largeSubs) {
    for (const tok of s.text.split(/\s+/)) {
      hugeAsr.push({ w: tok, from: tMs, to: tMs + 220 });
      tMs += 250;
    }
  }
  // 2,500 unrelated suffix words
  for (let k = 0; k < 2_500; k++) {
    hugeAsr.push({ w: `epilogue${k % 40}`, from: tMs, to: tMs + 200 });
    tMs += 210;
  }
  const t0 = Date.now();
  const largeAligned = M.alignAudiobookToBook(largeSubs, hugeAsr);
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 4000, `large mismatched alignment took too long: ${elapsedMs}ms`);
  assert.equal(largeAligned.subtitles.length, 150);
  assert.ok(Math.abs(largeAligned.subtitles[0].startTime - chapterStartSec) <= 1.0, 'must anchor onto true chapter start inside full-book MP3');
  for (let i = 0; i < largeAligned.subtitles.length; i++) {
    assert.equal(largeAligned.subtitles[i].text, largeSubs[i].text);
    assert.ok(largeAligned.subtitles[i].endTime > largeAligned.subtitles[i].startTime);
    if (i > 0) assert.ok(largeAligned.subtitles[i].startTime >= largeAligned.subtitles[i - 1].endTime);
  }

  // Zero-anchor extreme length mismatch (1,500 x 25,000 repetitive words): exercises capped 3M-cell band directly!
  const repSubs = Array.from({ length: 150 }, (_, i) => ({
    id: i + 1, startTime: i * 3, endTime: (i + 1) * 3,
    text: 'one two three four five six seven eight nine ten',
  }));
  const repAsr = Array.from({ length: 25_000 }, (_, k) => ({
    w: ['alpha', 'beta', 'gamma', 'delta', 'one'][k % 5],
    from: k * 200,
    to: k * 200 + 180,
  }));
  const repAligned = M.alignAudiobookToBook(repSubs, repAsr);
  assert.equal(repAligned.subtitles.length, 150);
  for (let i = 0; i < repAligned.subtitles.length; i++) {
    assert.ok(repAligned.subtitles[i].endTime > repAligned.subtitles[i].startTime);
    if (i > 0) assert.ok(repAligned.subtitles[i].startTime >= repAligned.subtitles[i - 1].endTime);
  }

  // 7c. normalizeWhisperWordsMs normalizes both seconds and ms cleanly to integer ms
  assert.deepEqual(
    M.normalizeWhisperWordsMs([{ w: 'Hello', from: 0.5, to: 1.25 }, { w: 'world', from: 1.3, to: 2.0 }]),
    [{ w: 'Hello', from: 500, to: 1250 }, { w: 'world', from: 1300, to: 2000 }],
  );
  assert.deepEqual(
    M.normalizeWhisperWordsMs([{ w: 'Hello', from: 500, to: 1250 }, { w: 'world', from: 1300, to: 2000 }]),
    [{ w: 'Hello', from: 500, to: 1250 }, { w: 'world', from: 1300, to: 2000 }],
  );
  assert.deepEqual(
    M.normalizeWhisperWordsMs([{ word: 'Hi', start: 1.2, end: 1.8 }]),
    [{ w: 'Hi', from: 1200, to: 1800 }],
  );

  // 7d. Atomic single-tx saveVideosToDB commits all or rolls back all on error
  activeDev = makeDeviceEnv('atomic-tx', 'mac', '/mock-home/Movies/LinguaClip');
  const batchChs = M.splitBookChapters(
    {
      title: 'Atomic Book',
      lang: 'en',
      chapters: [
        { title: 'Ch 1', paragraphs: ['First chapter line.'] },
        { title: 'Ch 2', paragraphs: ['Second chapter line.'] },
        { title: 'Ch 3', paragraphs: ['Third chapter line.'] },
      ],
    },
    'book-atomic',
    250,
    { now: 4000 },
  );
  activeDev.failPutId = batchChs[2].id;
  await assert.rejects(() => M.saveVideosToDB(batchChs), /Failed to save video records/);
  assert.equal((await M.getAllVideosFromDB()).length, 0, 'failed single-tx batch must roll back completely with 0 partial chapters');
  activeDev.failPutId = null;
  await M.saveVideosToDB(batchChs);
  assert.equal((await M.getAllVideosFromDB()).length, 3, 'successful single-tx batch must persist all 3 chapters');

  // 7e. resolveAudioWords ignores stale own TTS words cache when linking a different MP3,
  //     prefers sibling/sidecar first, and purges stale own words cache when new audio has no timings.
  const ownWordsPath = `/mock-home/Movies/LinguaClip/${batchChs[0].id}.words.json`;
  const sidecarPath = '/audio/book-ch1.words.json';
  const trashed = [];
  globalThis.__mockFiles = new Map([
    [ownWordsPath, JSON.stringify([{ w: 'stale', from: 100, to: 400 }])],
  ]);
  globalThis.__mockInvoke = async (cmd, args) => {
    if (cmd === 'trash_file') trashed.push(args.path);
    return null;
  };
  M.invalidateWordsCache(batchChs[0].id);

  const recWithOldTts = { ...batchChs[0], videoPath: '/mock-home/Movies/LinguaClip/old-tts.mp3' };
  await M.saveVideoToDB(recWithOldTts);

  // Different audio path with NO sibling/sidecar -> must NOT reuse stale TTS cache!
  const wDiff = await M.resolveAudioWords(recWithOldTts, '/audio/different.mp3');
  assert.equal(wDiff, null, 'must never reuse stale own TTS words cache for a different audioPath');

  // Same audio path -> MAY reuse own cache
  const wSame = await M.resolveAudioWords(recWithOldTts, '/mock-home/Movies/LinguaClip/old-tts.mp3');
  assert.ok(wSame && wSame[0].w === 'stale', 'same audioPath reuses own words cache');

  // Sidecar exists -> prefers sidecar even when own cache exists
  globalThis.__mockFiles.set(sidecarPath, JSON.stringify([{ w: 'First', from: 1000, to: 1500 }]));
  const wSidecar = await M.resolveAudioWords(recWithOldTts, '/audio/book-ch1.mp3');
  assert.ok(wSidecar && wSidecar[0].w === 'First', 'sidecar words.json takes precedence for newly linked audio');

  // B3: linking audio without word timings must NOT modify record or trash stale cache!
  const linkedNoWords = await M.linkChapterAudiobook(recWithOldTts, '/audio/untranscribed.mp3');
  assert.equal(linkedNoWords?.aligned, false);
  assert.equal(linkedNoWords?.reason, 'noWords', 'B3: missing word timings reports noWords');
  assert.equal((await M.getVideoFromDB(recWithOldTts.id))?.videoPath, '/mock-home/Movies/LinguaClip/old-tts.mp3', 'B3: record videoPath must NOT change when no word timings exist');
  assert.equal(trashed.includes(ownWordsPath), false, 'B3: must NOT trash existing <id>.words.json when linking fails with no words');

  // B3: zero-match and low-match audio must be rejected without modifying record or remapping cards!
  {
    const chSubs = M.parseSRT(recWithOldTts.subtitleText);
    const zeroMatch = M.alignAudiobookToBook(chSubs, [
      { w: 'completely', from: 1000, to: 1500 },
      { w: 'unrelated', from: 1600, to: 2200 },
      { w: 'podcast', from: 2300, to: 2900 },
    ]);
    assert.equal(zeroMatch.aligned, false, 'B3: zero-match alignment must report aligned=false');
    const beforeSub = (await M.getVideoFromDB(recWithOldTts.id)).subtitleText;
    await M.addLine({ videoId: recWithOldTts.id, videoName: recWithOldTts.videoFileName, text: chSubs[0].text, start: chSubs[0].startTime, end: chSubs[0].endTime }, 'saved');
    const linkedZero = await M.linkChapterAudiobook(recWithOldTts, '/audio/wrong-chapter.mp3', [
      { w: 'completely', from: 1000, to: 1500 },
      { w: 'unrelated', from: 1600, to: 2200 },
      { w: 'podcast', from: 2300, to: 2900 },
    ]);
    assert.equal(linkedZero?.aligned, false);
    assert.equal(linkedZero?.reason, 'lowMatch', 'B3: zero-match audiobook must return lowMatch');
    assert.equal((await M.getVideoFromDB(recWithOldTts.id))?.videoPath, '/mock-home/Movies/LinguaClip/old-tts.mp3', 'B3: zero-match must not modify videoPath');
    assert.equal((await M.getVideoFromDB(recWithOldTts.id))?.subtitleText, beforeSub, 'B3: zero-match must not modify subtitleText');
  }

  // If remapVideoCards fails during linkChapterAudiobook, existing <id>.words.json cache MUST remain untouched!
  {
    const prevWordsJson = globalThis.__mockFiles.get(ownWordsPath);
    const writeCacheCalls = [];
    const prevMockInvoke = globalThis.__mockInvoke;
    globalThis.__mockInvoke = async (cmd, args) => {
      if (cmd === 'write_cache') {
        writeCacheCalls.push(args);
        if (args.kind === 'words') globalThis.__mockFiles.set(`/mock-home/Movies/LinguaClip/${args.id}.words.json`, args.text);
      }
      return prevMockInvoke ? prevMockInvoke(cmd, args) : null;
    };
    const origLsSet = globalThis.localStorage.setItem;
    globalThis.localStorage.setItem = (k, v) => {
      if (k === 'linguaclip_remap_pending') throw new Error('QuotaExceededError');
      return origLsSet(k, v);
    };
    try {
      await assert.rejects(
        () => M.linkChapterAudiobook(recWithOldTts, '/audio/book-ch1-fail.mp3', [
          { w: 'First', from: 1000, to: 1400 },
          { w: 'chapter', from: 1450, to: 1900 },
          { w: 'line.', from: 1950, to: 2400 },
        ]),
        /QuotaExceededError/,
      );
    } finally {
      globalThis.localStorage.setItem = origLsSet;
      globalThis.__mockInvoke = prevMockInvoke;
    }
    assert.equal(writeCacheCalls.length, 0, 'linkChapterAudiobook must NOT overwrite words cache before remap succeeds');
    assert.equal(globalThis.__mockFiles.get(ownWordsPath), prevWordsJson, 'old <id>.words.json must remain intact after failed remap');
    assert.equal((await M.getVideoFromDB(recWithOldTts.id))?.videoPath, '/mock-home/Movies/LinguaClip/old-tts.mp3', 'record still points to old audio');
  }

  // B2: deleteWholeBookDesktop with deleteMedia=true must NOT trash an MP3 still referenced outside the book!
  {
    activeDev = makeDeviceEnv('b2-shared-mp3', 'mac', '/mock-home/Movies/LinguaClip');
    const trashedB2 = [];
    const sharedMp3 = '/audio/shared-audiobook.mp3';
    const ownMp3 = '/mock-home/Movies/LinguaClip/ch-own.mp3';
    const b2Chs = M.splitBookChapters(
      {
        title: 'Shared Audio Book',
        lang: 'en',
        chapters: [
          { title: 'Ch 1', paragraphs: ['Shared chapter line.'] },
          { title: 'Ch 2', paragraphs: ['Own chapter line.'] },
        ],
      },
      'book-b2',
      250,
      { now: 5000 },
    );
    b2Chs[0].videoPath = sharedMp3;
    b2Chs[1].videoPath = ownMp3;
    const outsideAudio = {
      id: 'outside-mp3-rec',
      displayName: 'Standalone Audiobook',
      videoFileName: 'shared-audiobook.mp3',
      subtitleFileName: 'shared-audiobook.srt',
      videoPath: sharedMp3,
      subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nShared line.\n',
      currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
      dateAdded: 1000, lastPracticed: 1000, totalPracticeTime: 0, mediaKind: 'audio',
    };
    for (const r of [...b2Chs, outsideAudio]) await M.saveVideoToDB(r);
    const ch0Words = `/mock-home/Movies/LinguaClip/${b2Chs[0].id}.words.json`;
    globalThis.__mockFiles = new Map([
      [sharedMp3, 'mp3'],
      [ownMp3, 'mp3'],
      [ch0Words, '[]'],
    ]);
    globalThis.__mockInvoke = async (cmd, args) => {
      if (cmd === 'trash_file') trashedB2.push(args.path);
      return null;
    };
    await M.deleteWholeBookDesktop('book-b2', [...b2Chs, outsideAudio], { keepCards: false, deleteMedia: true });
    assert.equal(trashedB2.includes(sharedMp3), false, 'B2: shared MP3 referenced outside book must NOT be trashed');
    assert.equal(trashedB2.includes(ch0Words), true, 'B2: chapter own cache file should still be trashed');
    assert.equal(trashedB2.includes(ownMp3), true, 'B2: unshared chapter MP3 should be trashed');
  }

  // B6: deleteWholeBookDesktop with keepCards=true must pre-clip audio chapters BEFORE deleting records/audio!
  {
    activeDev = makeDeviceEnv('b6-preclip', 'mac', '/mock-home/Movies/LinguaClip');
    const b6Chs = M.splitBookChapters(
      {
        title: 'Audio Clip Book',
        lang: 'en',
        chapters: [
          { title: 'Text Ch', paragraphs: ['Text only line.'] },
          { title: 'Audio Ch', paragraphs: ['Spoken audio line.'] },
        ],
      },
      'book-b6',
      250,
      { now: 6000 },
    );
    b6Chs[1].videoPath = '/mock-home/Movies/LinguaClip/ch-audio.mp3';
    for (const r of b6Chs) await M.saveVideoToDB(r);
    await M.addLine({ videoId: b6Chs[1].id, videoName: b6Chs[1].videoFileName, videoPath: b6Chs[1].videoPath, text: 'Spoken audio line.', start: 0, end: 3 }, 'saved');
    localStorage.setItem('linguaclip_practice_config', JSON.stringify({ saveClips: true, clipKind: 'audio' }));
    const cutCalls = [];
    const trashedB6 = [];
    globalThis.__mockFiles = new Map([
      [b6Chs[1].videoPath, 'mp3'],
    ]);
    globalThis.__mockInvoke = async (cmd, args) => {
      if (cmd === 'cut_clip') {
        // Must happen BEFORE audio file is trashed and while record still exists!
        assert.equal(trashedB6.includes(b6Chs[1].videoPath), false, 'B6: cut_clip must run before audio is trashed');
        cutCalls.push(args);
        const clipFile = `${args.key}.m4a`;
        globalThis.__mockFiles.set(`/mock-home/Movies/LinguaClip/clips/${clipFile}`, 'm4a');
        return { file: clipFile, image: null };
      }
      if (cmd === 'trash_file') trashedB6.push(args.path);
      return null;
    };
    await M.deleteWholeBookDesktop('book-b6', b6Chs, { keepCards: true, deleteMedia: true });
    assert.equal(cutCalls.length, 1, 'B6: audio chapter card must be clipped before whole-book delete');
    const keptCards = await M.getAllCards();
    assert.equal(keptCards.length, 1);
    assert.ok(keptCards[0].clip?.file, 'B6: kept card from deleted audio chapter must have clip attached');
  }

  // B11: desktop EPUB path ending with /tmp/import-book*.epub outside ownDir/tmp must NOT be trashed!
  {
    activeDev = makeDeviceEnv('b11-staged', 'mac', '/mock-home/Movies/LinguaClip');
    const trashedB11 = [];
    globalThis.__mockInvoke = async (cmd, args) => {
      if (cmd === 'parse_epub') return { title: 'My Book', chapters: [{ title: 'Ch 1', paragraphs: ['Hello world.'] }] };
      if (cmd === 'trash_file') trashedB11.push(args.path);
      return null;
    };
    await M.importEpubFromPath('/Users/alice/Desktop/tmp/import-book-notes.epub');
    assert.deepEqual(trashedB11, [], 'B11: desktop user file matching tmp/import-book*.epub must NOT be trashed');
    await M.importEpubFromPath('/tmp/import-book-12345.epub');
    assert.deepEqual(trashedB11, [], 'B11: /tmp/import-book-12345.epub outside ownDir must NOT be trashed');
    await M.importEpubFromPath('/mock-home/Movies/LinguaClip/tmp/import-book-1700000000000.epub');
    assert.deepEqual(trashedB11, ['/mock-home/Movies/LinguaClip/tmp/import-book-1700000000000.epub'], 'B11: exact Android staged copy in ownDir/tmp/import-book-<digits>.epub IS cleaned up');
  }

  globalThis.__mockFiles = null;
  globalThis.__mockInvoke = null;
}

console.log('test-book-chapters.mjs: ALL PASSED');
