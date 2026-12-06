/**
 * Tests for B1.2 Personal Dual-Dimension Vocab Brain, Multi-Lang Lemmatizer,
 * Cold Backfill, Anki Baseline, Backup isEmpty Asset Guard, Pure-Meta Dict Aggregation,
 * and Cross-Source Re-Encounter (docs/route-b-roadmap.md B1.2).
 *
 * Bundles the REAL TypeScript modules via esbuild (with real kuromoji dict from
 * node_modules/kuromoji/dict + in-memory IDB/localStorage).
 * Run with: node test-vocab-brain.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

// --- 1. In-memory IDB & localStorage harness ---
const clone = v => (v === undefined ? undefined : structuredClone(v));
const dbs = new Map();
const ls = new Map();

function ensureStore(dbName, storeName) {
  let dbMap = dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
}

let failNextVideosGetAll = false;
let failNextMetaPut = false;
class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); }
          catch (e) { req.error = e; this.error = e; req.onerror?.({ target: req }); this._finished = true; this.onerror?.(); return; }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const map = ensureStore(this.name, storeName);
        return {
          get: k => tx._schedule(() => clone(map.get(k))),
          getAll: () => tx._schedule(() => {
            if (this.name === 'linguaclip_db' && storeName === 'videos' && failNextVideosGetAll) {
              failNextVideosGetAll = false;
              throw new Error('simulated videos read failure');
            }
            return Array.from(map.values(), clone);
          }),
          put: v => tx._schedule(() => {
            if (this.name === 'linguaclip_review' && storeName === 'meta' && failNextMetaPut) {
              failNextMetaPut = false;
              throw new Error('simulated vocab meta write failure');
            }
            map.set(v.id, clone(v)); return v.id;
          }),
          delete: k => tx._schedule(() => { map.delete(k); }),
          clear: () => tx._schedule(() => { map.clear(); }),
        };
      },
    };
    queueMicrotask(() => { if (tx._pending === 0 && !tx._finished) { tx._finished = true; tx.oncomplete?.(); } });
    return tx;
  }
}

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
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
  key: i => Array.from(ls.keys())[i] ?? null,
  get length() { return ls.size; },
};

const waitTick = () => new Promise(r => setTimeout(r, 15));

// --- 2. Bundle real modules with kuromoji reading real node_modules/kuromoji/dict ---
const out = join(tmpdir(), `vocab-brain-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/lemmatize';
      export * from './utils/vocabBrain';
      export * from './utils/vocabAnki';
      export * from './utils/crossAppear';
      export * from './utils/dictRecommend';
      export { isEmpty, hasUserAssetMeta } from './utils/backup';
      export { addWord, addLine, setMastered, markAnkiSent, recordOutcome, deleteVideoCards, getAllCards, newCard, wordCardId } from './utils/review';
      export { saveVideoToDB, deleteVideoFromDB } from './utils/fileSystemAccess';
      export { getVocabPct, getVocabMarks, getCrossAppear, setPracticeFlag } from './utils/storage';
      export { computeVocabStatsFromMeta } from './utils/growthLedger';
      export { addLooked, jaKey } from './utils/readLooked';
      export { loadJa, jaReady } from './utils/japanese';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-desktop-brain',
    setup(b) {
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          import { readFileSync } from 'node:fs';
          export const jaDictStatus = async () => ({ installed: true, dir: 'node_modules/kuromoji/dict', bytes: 0 });
          export const readBinaryFile = async p => new Uint8Array(readFileSync(p));
          export const installJaDict = async () => {};
          export const removeJaDict = async () => {};
          export const onJaDictProgress = async () => () => {};
          export const ankiRequest = async (url, body) => globalThis.__MOCK_ANKI__(url, body);
          export const fetch = globalThis.fetch;
        `,
        resolveDir: process.cwd(),
      }));
    },
  }],
});
const M = await import(out);

// =========================================================================
// 1. Multi-Lang Lemmatizer (ja fallback before loadJa + real kuromoji after + en/es/fr/de/no + gzip <= 50 KB)
// =========================================================================
{
  const gzBytes = gzipSync(readFileSync('utils/lemmatize.ts')).length;
  assert.ok(gzBytes <= 50 * 1024, `utils/lemmatize.ts gzip ${gzBytes}B must be <= 50 KB`);

  // ja BEFORE loadJa(): MUST degrade gracefully to original headword and NEVER throw!
  assert.equal(M.jaReady(), false);
  assert.equal(M.lemmatize('食べました', 'ja'), '食べました');
  assert.ok(M.lemmatizeTokens('昨日、映画を見ました。', 'ja').length > 0);

  // Load real kuromoji dictionary from node_modules/kuromoji/dict
  assert.equal(await M.loadJa(), true);
  assert.equal(M.jaReady(), true);
  assert.equal(M.lemmatize('食べました', 'ja'), '食べる');
  assert.equal(M.lemmatize('頼まれた', 'ja'), '頼む', 'reuses exported jaKey to strip passive れる');
  assert.equal(M.jaKey('頼まれた'), '頼む');
  const jaToks = M.lemmatizeTokens('昨日友達と新宿で映画を食べました。', 'ja');
  assert.ok(jaToks.includes('食べる') && jaToks.includes('映画'), `ja tokens: ${jaToks}`);
  assert.ok(!jaToks.includes('で') && !jaToks.includes('を'), 'ja particles filtered');

  // en irregulars + rules + protected words
  assert.equal(M.lemmatize('went', 'en'), 'go');
  assert.equal(M.lemmatize('children', 'en'), 'child');
  assert.equal(M.lemmatize('better', 'en'), 'good');
  assert.equal(M.lemmatize('running', 'en'), 'run');
  assert.equal(M.lemmatize('making', 'en'), 'make');
  assert.equal(M.lemmatize('studies', 'en'), 'study');
  assert.equal(M.lemmatize('watched', 'en'), 'watch');
  assert.equal(M.lemmatize('stopped', 'en'), 'stop');
  assert.equal(M.lemmatize('this', 'en'), 'this');
  assert.equal(M.lemmatize('morning', 'en'), 'morning');

  // es / fr / de / no
  assert.equal(M.lemmatize('fui', 'es'), 'ser');
  assert.equal(M.lemmatize('llegué', 'es'), 'llegar');
  assert.equal(M.lemmatize('hablando', 'es'), 'hablar');
  assert.equal(M.lemmatize('veces', 'es'), 'vez');
  assert.equal(M.lemmatize('casas', 'es'), 'casa');
  assert.equal(M.lemmatize("l'homme", 'fr'), 'homme');
  assert.equal(M.lemmatize('suis', 'fr'), 'être');
  assert.equal(M.lemmatize('chevaux', 'fr'), 'cheval');
  assert.equal(M.lemmatize('parlaient', 'fr'), 'parler');
  assert.equal(M.lemmatize('très', 'fr'), 'très');
  assert.equal(M.lemmatize('ging', 'de'), 'gehen');
  assert.equal(M.lemmatize('gemacht', 'de'), 'machen');
  assert.equal(M.lemmatize('häuser', 'de'), 'haus');
  assert.equal(M.lemmatize('gikk', 'no'), 'gå');
  assert.equal(M.lemmatize('bøker', 'no'), 'bok');
  assert.equal(M.lemmatize('husene', 'no'), 'hus');
  assert.equal(M.lemmatize('snakker', 'no'), 'snakke');

  // Yomitan formsOf cache hook
  M.cacheYomitanLemma('de', 'verstand', 'verstehen');
  assert.equal(M.lemmatize('verstand', 'de'), 'verstehen');
  M.clearYomitanLemmaCache();

  // Stopwords filtered by default, kept when includeStopwords: true
  const enToks = M.lemmatizeTokens('The children went to the park in 2026!', 'en');
  assert.deepEqual(enToks, ['child', 'go', 'park']);
  const enAll = M.lemmatizeTokens('The children went', 'en', { includeStopwords: true });
  assert.deepEqual(enAll, ['the', 'child', 'go']);
}

// =========================================================================
// 2. Dual-Dimension Vocab Brain State Transitions + Review Hooks + Edge Cases
// =========================================================================
{
  const srt = '1\n00:00:01,000 --> 00:00:03,000\nShe discovered an extraordinary telescope yesterday.\n';
  await M.saveVideoToDB({
    id: 'vid-en-1', displayName: 'Astro Ep 1', videoFileName: 'astro.mp4', subtitleFileName: 'astro.srt',
    subtitleText: srt, currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1,
    completionRate: 0, dateAdded: 1000, lastPracticed: 1000, totalPracticeTime: 0, lang: 'en',
  });

  // Lookup -> r=1
  await M.recordVocabLookup('en', 'telescopes', 1000);
  let e = await M.getVocabEntry('en', 'telescope');
  assert.equal(e?.[0], 1, 'lookup sets r=1');
  assert.equal(e?.[3], 0, 'lookup leaves l=0');

  // Bookmark via real review.addWord -> r=2 (NEVER r=3!)
  await M.addWord({ videoId: 'vid-en-1', videoName: 'Astro Ep 1', text: 'She discovered an extraordinary telescope yesterday.', start: 1, end: 3 }, 'extraordinary', '<b>extraordinary</b>', '');
  await waitTick();
  e = await M.getVocabEntry('en', 'extraordinary');
  assert.equal(e?.[0], 2, 'bookmark/word card sets r=2, NEVER r=3');
  assert.equal(M.getVocabMarkKindSync('en', 'extraordinary'), 'learning');

  // Mastered via real review.setMastered -> r=3
  const wId = M.wordCardId('vid-en-1', 1, 'extraordinary');
  await M.setMastered(wId, true);
  await waitTick();
  e = await M.getVocabEntry('en', 'extraordinary');
  assert.equal(e?.[0], 3, 'setMastered upgrades word to r=3');

  // Mark Anki sent via real review.markAnkiSent -> r=3, and survives deleting card + video!
  await M.addWord({ videoId: 'vid-en-1', videoName: 'Astro Ep 1', text: 'She discovered an extraordinary telescope yesterday.', start: 1, end: 3 }, 'discovered', '<b>discover</b>', '');
  await waitTick();
  const dId = M.wordCardId('vid-en-1', 1, 'discovered');
  await M.markAnkiSent(dId, 2000);
  await waitTick();
  await M.deleteVideoCards('vid-en-1', false);
  await M.deleteVideoFromDB('vid-en-1');
  e = await M.getVocabEntry('en', 'discover');
  assert.equal(e?.[0], 3, 'Anki-sent word stays r=3 even after deleting video and all cards');

  // Lookup on a known word EXPLICITLY downgrades r=3 -> r=1 while preserving listen dim!
  await M.recordVocabListenKnown('en', ['discover'], 3000);
  e = await M.getVocabEntry('en', 'discover');
  assert.equal(e?.[0], 3);
  assert.equal(e?.[3], 2);
  await M.recordVocabLookup('en', 'discovered', 4000);
  e = await M.getVocabEntry('en', 'discover');
  assert.equal(e?.[0], 1, 'lookup downgrades r=3 -> r=1');
  assert.equal(e?.[3], 2, 'lookup preserves listen dimension');

  // Dictation all-correct on unknown word -> l=2 AND upgrades r=0 -> r=3!
  await M.recordVocabListenKnown('en', 'The astronauts photographed distant galaxies.', 5000);
  const gal = await M.getVocabEntry('en', 'galaxy');
  assert.equal(gal?.[0], 3, 'listen-known upgrades unknown r=0 -> r=3');
  assert.equal(gal?.[3], 2, 'listen-known sets l=2');

  // Dictation/listen miss on known word -> r=3 && l=1 ("看得懂但听不出")!
  await M.recordVocabListenMissed('en', ['galaxies'], 6000);
  const blind = await M.getVocabEntry('en', 'galaxy');
  assert.equal(blind?.[0], 3, 'listen-missed keeps r=3');
  assert.equal(blind?.[3], 1, 'listen-missed sets l=1');
  assert.equal(M.getVocabMarkKindSync('en', 'galaxies'), 'listenMissed');
  assert.equal(M.getVocabMarkKindAutoSync('galaxies', false, null), 'listenMissed', 'short-line auto fallback marks listenMissed');
  assert.equal(M.getVocabMarkKindAutoSync('extraordinary', false, null), null, 'mastered word with l=0 has no underline');
  assert.equal(M.formatVocabStatus(blind, 'zh'), '看得懂 · 听不出');
  assert.equal(M.formatVocabStatus(blind, 'en'), 'Known (reading) · Missed by ear');
  const spots = await M.getListenBlindspots('en');
  assert.ok(spots.some(s => s.lemma === 'galaxy'), 'galaxy appears in listen blindspots');

  // A8-7: a lockscreen "missed" event is applied at its own time and only over older listen state:
  // replaying it (ack failed) changes nothing, and never undoes a later "known".
  await M.recordVocabListenMissed('en', ['nebula'], 6500, true);
  let nebBg = await M.getVocabEntry('en', 'nebula');
  assert.equal(nebBg?.[3], 1, 'bg event sets l=1');
  assert.equal(nebBg?.[4], 6500, 'bg event is stamped with its own time');
  await M.recordVocabListenMissed('en', ['nebula'], 6500, true);
  nebBg = await M.getVocabEntry('en', 'nebula');
  assert.equal(nebBg?.[4], 6500, 'A8-7: replaying the same bg event does not move the listen clock');
  await M.recordVocabListenKnown('en', ['nebula'], 6600);
  await M.recordVocabListenMissed('en', ['nebula'], 6500, true);
  nebBg = await M.getVocabEntry('en', 'nebula');
  assert.equal(nebBg?.[3], 2, 'A8-7: a replayed older bg miss must not downgrade a later "known"');

  // B2: Real review.recordOutcome with numeric Grade (ReviewSession / mobile Review path!)
  const reviewVid = {
    id: 'vid-rev-1', displayName: 'Review Ep', videoFileName: 'rev.mp4', subtitleFileName: 'rev.srt',
    subtitleText: '1\n00:00:01,000 --> 00:00:03,000\nQuantum horizons shimmer brightly.\n',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1,
    completionRate: 0, dateAdded: 1000, lastPracticed: 1000, totalPracticeTime: 0, lang: 'en',
  };
  await M.saveVideoToDB(reviewVid);
  await M.recordVocabKnown('en', 'quantum', 7100);
  await M.addLine({ videoId: 'vid-rev-1', videoName: 'Review Ep', text: 'Quantum horizons shimmer brightly.', start: 1, end: 3 }, 'wrong');
  const lineCard = (await M.getAllCards()).find(c => c.videoId === 'vid-rev-1' && c.deck === 'line');
  assert.ok(lineCard, 'line card created');
  // Rating.Again (1) on sentence card -> l=1 (known 'quantum' becomes r=3, l=1 blindspot!)
  await M.recordOutcome(lineCard, 1, 7200);
  await waitTick();
  const qMiss = await M.getVocabEntry('en', 'quantum');
  assert.equal(qMiss?.[0], 3, 'Again keeps r=3 on known word');
  assert.equal(qMiss?.[3], 1, 'Again sets l=1 on sentence card');
  assert.ok((await M.getListenBlindspots('en')).some(s => s.lemma === 'quantum'), 'quantum enters listen blindspots');
  // Rating.Good (3) on sentence card -> l=2 (and unknown 'horizon' upgrades r=0 -> r=3!)
  await M.recordOutcome(lineCard, 3, 7300);
  await waitTick();
  const hGood = await M.getVocabEntry('en', 'horizon');
  assert.equal(hGood?.[0], 3, 'Good on sentence card upgrades unknown r=0 -> r=3');
  assert.equal(hGood?.[3], 2, 'Good on sentence card sets l=2');

  // Concurrent double-click / simultaneous dim writes: monotonic & non-clobbering
  await Promise.all([
    M.recordVocabKnown('en', 'nebula', 7000),
    M.recordVocabListenMissed('en', ['nebula'], 7000),
  ]);
  const neb = await M.getVocabEntry('en', 'nebula');
  assert.equal(neb?.[0], 3);
  assert.equal(neb?.[3], 1);
}

// =========================================================================
// 2b. B3 Regression: Cold-session lookup MUST NOT poison cacheLoaded or drop Anki/other-lang bases
// =========================================================================
{
  dbs.clear(); ls.clear(); M.resetVocabCache();
  const ankiWords50 = Array.from({ length: 50 }, (_, i) => `ankibase${i}`);
  await M.saveVocabAnkiBaseline('en', ['Core 2k'], ankiWords50, 1000);
  await M.writeCompactedVocabBase('ja', 'a'.repeat(64), {
    食べる: [3, 1000, 'dev1', 2, 1000, 'dev1'],
    映画: [3, 1000, 'dev1', 2, 1000, 'dev1'],
    新幹線: [3, 1000, 'dev1', 0, 0, ''],
  });
  // Simulate cold start before ensureVocabLoaded() has run: immediately fire a single-lang lookup!
  M.resetVocabCache();
  await M.recordVocabLookup('en', 'apple', 2000);
  // getKnownCount() MUST still hydrate full REVIEW_META (preserving vocab_anki:en & vocab_base:ja)!
  assert.equal(await M.getKnownCount('en'), 50, 'cold lookup must not hide vocab_anki:en');
  assert.equal(await M.getKnownCount('ja'), 3, 'cold lookup must not hide vocab_base:ja');
  assert.equal((await M.getVocabEntry('en', 'apple'))?.[0], 1);
}

// =========================================================================
// 3. Idempotent Cold Backfill Migration (ensureVocabMigrated)
// =========================================================================
{
  dbs.clear(); ls.clear(); M.resetVocabCache();
  await M.saveVideoToDB({
    id: 'hist-1', displayName: 'Old Video', videoFileName: 'old.mp4', subtitleFileName: 'old.srt',
    subtitleText: '1\n00:00:01,000 --> 00:00:03,000\nAncient temples survived earthquakes.\n',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1,
    completionRate: 0, dateAdded: 100, lastPracticed: 100, totalPracticeTime: 0, lang: 'en',
  });
  M.addLooked('hist-1', 'earthquakes', false);
  // Seed historical cards directly into IDB (simulating pre-B1.2 app data)
  const cardMap = ensureStore('linguaclip_review', 'cards');
  const cKnown = { ...M.newCard({ id: 'hist-1|1.00|w|temple', deck: 'word', videoId: 'hist-1', videoName: 'Old Video', text: 'Ancient temples survived earthquakes.', start: 1, end: 3, word: 'temples', definition: 'd', example: '' }, 'lookup', 100), mastered: 500 };
  const cLearn = M.newCard({ id: 'hist-1|1.00|w|ancient', deck: 'word', videoId: 'hist-1', videoName: 'Old Video', text: 'Ancient temples survived earthquakes.', start: 1, end: 3, word: 'ancient', definition: 'd', example: '' }, 'lookup', 100);
  const cStab = { ...M.newCard({ id: 'hist-1|1.00|w|survived', deck: 'word', videoId: 'hist-1', videoName: 'Old Video', text: 'Ancient temples survived earthquakes.', start: 1, end: 3, word: 'survived', definition: 'd', example: '' }, 'lookup', 100) };
  cStab.fsrs.stability = 12;
  cardMap.set(cKnown.id, cKnown);
  cardMap.set(cLearn.id, cLearn);
  cardMap.set(cStab.id, cStab);
  ensureStore('linguaclip_review', 'meta').set('migrated', { id: 'migrated', at: 1, count: 0 });

  await M.ensureVocabMigrated();
  await M.refreshVocabCache();
  assert.equal((await M.getVocabEntry('en', 'earthquake'))?.[0], 1, 'readLooked backfilled as r=1');
  assert.equal((await M.getVocabEntry('en', 'temple'))?.[0], 3, 'mastered word card backfilled as r=3');
  assert.equal((await M.getVocabEntry('en', 'ancient'))?.[0], 2, 'unmastered word card backfilled as r=2');
  assert.equal((await M.getVocabEntry('en', 'survive'))?.[0], 3, 'stability>=7 word card backfilled as r=3');
  assert.equal(ensureStore('linguaclip_review', 'meta').get('vocab_migrated')?.v, 1);

  // Downgrade temple after migration, re-run migration -> MUST be idempotent (never clobber!)
  await M.recordVocabLookup('en', 'temple', 9999);
  M.resetVocabCache();
  await M.ensureVocabMigrated();
  assert.equal((await M.getVocabEntry('en', 'temple'))?.[0], 1, 'second migration run does not overwrite post-migration downgrade');
}

// =========================================================================
// 4. Recognize % Gate (>= 50 known), Settings Toggles, & Anki Baseline
// =========================================================================
{
  dbs.clear(); ls.clear(); M.resetVocabCache();
  // Default toggles: vocabPct = ON, vocabMarks = OFF
  assert.equal(M.getVocabPct(), true, 'vocabPct defaults ON');
  assert.equal(M.getVocabMarks(), false, 'vocabMarks defaults OFF');
  M.setPracticeFlag('vocabPct', false);
  M.setPracticeFlag('vocabMarks', true);
  assert.equal(M.getVocabPct(), false);
  assert.equal(M.getVocabMarks(), true);
  M.setPracticeFlag('vocabPct', true);
  M.setPracticeFlag('vocabMarks', false);

  // Extract Anki HTML/ruby/sound values cleanly
  const extracted = M.extractWordsFromAnkiValues([
    '<b>Went</b> [sound:clip.mp3]',
    '<div>Running</div>',
    'This is a very long sentence that should be skipped from headwords',
    '42',
    '  children  ',
  ], 'en');
  assert.deepEqual(extracted, ['child', 'go', 'run']);

  // 49 words -> below 50 gate -> computeKnownPct returns null
  const words49 = Array.from({ length: 49 }, (_, i) => `knownword${i}`);
  await M.saveVocabAnkiBaseline('en', ['Core 2k'], words49, 1000);
  assert.equal(await M.getKnownCount('en'), 49);
  assert.equal(await M.computeKnownPct('en', 'knownword0 knownword1 unknownword'), null, '< 50 known words hides %');

  // Add 1 more known word -> hits 50 gate -> computes exact %!
  await M.recordVocabKnown('en', 'knownword49', 2000);
  assert.equal(await M.getKnownCount('en'), 50);
  const pct = await M.computeKnownPct('en', 'knownword0 knownword1 knownword49 mysteryword');
  assert.deepEqual(pct, { pct: 75, known: 3, total: 4 });

  // Looking up an Anki-baseline word downgrades it from r=3 -> r=1!
  await M.recordVocabLookup('en', 'knownword0', 3000);
  assert.equal((await M.getVocabEntry('en', 'knownword0'))?.[0], 1, 'lookup overrides read-only Anki baseline');

  // Missing an Anki-baseline word by ear yields r=3, l=1 blindspot!
  await M.recordVocabListenMissed('en', ['knownword1'], 3500);
  const k1 = await M.getVocabEntry('en', 'knownword1');
  assert.equal(k1?.[0], 3);
  assert.equal(k1?.[3], 1);

  // Desktop AnkiConnect import via real importAnkiConnectBaseline + mocked ankiRequest
  globalThis.__MOCK_ANKI__ = async (_url, body) => {
    const req = JSON.parse(body);
    if (req.action === 'findNotes') return JSON.stringify({ result: [101, 102], error: null });
    if (req.action === 'notesInfo') return JSON.stringify({
      result: [
        { fields: { Word: { value: '<ruby>食<rt>た</rt></ruby>べました', order: 0 } } },
        { fields: { Word: { value: '映画[えいが]', order: 0 } } },
      ],
      error: null,
    });
    return JSON.stringify({ result: [], error: null });
  };
  const jaSummary = await M.importAnkiConnectBaseline('http://127.0.0.1:8765', ['JP Core'], 'Word', 'ja');
  assert.equal(jaSummary.count, 2);
  assert.equal((await M.getVocabEntry('ja', '食べる'))?.[0], 3);
  assert.equal((await M.getVocabEntry('ja', '映画'))?.[0], 3);
}

// =========================================================================
// 5. Backup isEmpty & hasUserAssetMeta
// =========================================================================
{
  assert.equal(M.isEmpty({ videos: [], cards: [], reviewMeta: [] }), true);
  assert.equal(M.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'migrated', at: 1 }] }), true);
  assert.equal(M.hasUserAssetMeta([{ id: 'vocab_base:en', hash: 'a'.repeat(64), entries: {} }]), true);
  assert.equal(M.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'vocab_base:en', hash: 'a'.repeat(64), entries: {} }] }), false);
  assert.equal(M.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'vocab_delta:ja', entries: {} }] }), false);
  assert.equal(M.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'vocab_anki:en', words: 'go' }] }), false);
  assert.equal(M.isEmpty({ videos: [], cards: [], reviewMeta: [{ id: 'sync_ledger' }] }), false);
}

// =========================================================================
// 6. Pure-Meta Dict Aggregation (JPDB / BCCWJ / Pitch)
// =========================================================================
{
  const jaRecs = M.recommendedFor('zh', 'ja');
  assert.ok(jaRecs.some(r => r.kind === 'freq' && r.title.includes('JPDB')));
  assert.ok(jaRecs.some(r => r.kind === 'pitch'));
  const byKey = new Map();
  M.collectDictMeta('JPDB v2.2 Freq', [
    ['食べる', 'freq', JSON.stringify({ reading: 'たべる', frequency: { value: 215, displayValue: '215㋕' } })],
  ], byKey);
  M.collectDictMeta('Kanjium Pitch', [
    { k: '食べる', mode: 'pitch', data: { reading: 'たべる', pitches: [{ position: 2 }] } },
  ], byKey);
  const [enriched] = M.attachMetaToEntries([
    { word: '食べる', reading: 'たべる', phonetic: 'たべる', senses: [{ pos: 'v', text: ['to eat'], examples: [] }], source: 'local', dictName: 'Jitendex.org' },
  ], byKey);
  assert.equal(enriched.meta?.freq?.[0]?.label, '215㋕');
  assert.deepEqual(enriched.meta?.pitch?.[0]?.positions, [2]);

  // B1: dict_freq_batch Rust HashMap<String, Vec<DictMetaHit>> -> numeric min rank extraction
  const ranks = M.extractFreqRanks({
    食べる: [
      { dict: 'BCCWJ', mode: 'freq', data: '{"value":480,"displayValue":"480"}' },
      { dict: 'JPDB', mode: 'freq', data: { reading: 'たべる', frequency: { value: 215, displayValue: '215㋕' } } },
    ],
    apple: [{ dict: 'EN', mode: 'freq', data: 1200 }],
  });
  assert.deepEqual(ranks, { 食べる: 215, apple: 1200 });
}

// =========================================================================
// 7. Cross-Source Re-Encounter (max 5 distinct sources, cards first, orphan clips kept)
// =========================================================================
{
  const makeVid = (id, name, line) => ({
    id, displayName: name, videoFileName: `${id}.mp4`, subtitleFileName: `${id}.srt`,
    subtitleText: `1\n00:00:02,000 --> 00:00:05,000\n${line}\n`,
    videoPath: `/videos/${id}.mp4`, currentSubtitleIndex: 0, currentSectionIndex: 0,
    totalSubtitles: 1, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0, lang: 'en',
  });
  const vids = [
    makeVid('v-cur', 'Current Show', 'We went home early.'),
    makeVid('v1', 'Show 1', 'They went to Tokyo.'),
    makeVid('v2', 'Show 2', 'She goes there daily.'),
    makeVid('v3', 'Show 3', 'I am going tonight.'),
    makeVid('v4', 'Show 4', 'He went away.'),
    makeVid('v5', 'Show 5', 'Everyone went outside.'),
    makeVid('v6', 'Show 6', 'They are going home.'),
  ];
  const orphanCard = {
    ...M.newCard({ id: 'deleted-vid|4.00', deck: 'line', videoId: 'deleted-vid', videoName: 'Deleted Podcast', text: 'We went across the bridge.', start: 4, end: 7 }, 'saved', 10),
    clip: { kind: 'audio', file: 'deleted_4.00.m4a', from: 3.5 },
  };
  const hits = M.findCrossAppearancesInData('en', 'going', vids, [orphanCard], 'v-cur');
  assert.equal(hits.length, 5, 'capped at 5 distinct sources');
  assert.ok(hits.every(h => h.videoId !== 'v-cur'), 'excludes current video');
  assert.equal(hits[0].videoId, 'deleted-vid', 'saved/review card with clip is prioritized first');
  assert.equal(hits[0].hasCard, true);
  assert.equal(hits[0].clip?.file, 'deleted_4.00.m4a');
  assert.equal(new Set(hits.map(h => h.videoId)).size, 5, 'all 5 results come from distinct sources');

  // M1: Even when excludeVideoId is omitted (e.g. mobile Listen/Read), excludeLine still excludes current episode!
  const hitsByLine = M.findCrossAppearancesInData('en', 'going', vids, [orphanCard], undefined, 5, { text: 'We went home early.', start: 2 });
  assert.ok(hitsByLine.every(h => h.videoId !== 'v-cur'), 'excludeLine excludes current video even without videoId');

  // C6: AI-generated materials (`generated: true`) excluded from BOTH subtitle & card index!
  const genVid = { ...makeVid('v-gen', 'AI Story', 'A luminous zephyr drifted past.'), generated: true };
  const realVid = makeVid('v-real', 'Real Podcast', 'A cool zephyr blew across the bay.');
  const genCard = M.newCard({
    id: 'v-gen|2.00|w|zephyr', deck: 'word', videoId: 'v-gen', videoName: 'AI Story',
    text: 'A luminous zephyr drifted past.', start: 2, end: 5, word: 'zephyr', definition: 'breeze', example: '',
  }, 'lookup', 10);
  const genHits = M.findCrossAppearancesInData('en', 'zephyr', [genVid, realVid], [genCard]);
  assert.deepEqual(genHits.map(h => h.videoId), ['v-real'], 'C6: generated story & its cards excluded from cross-appear index');
}

// =========================================================================
// 8. C5 + C8: Cross-Appear Index Avoids Rebuild on Lookup/Grade + Toggle Gate
// =========================================================================
{
  dbs.clear(); ls.clear(); M.resetVocabCache(); M.invalidateCrossAppearIndex();
  assert.equal(M.getCrossAppear(), true, 'C8: crossAppear defaults ON');
  await M.saveVideoToDB({
    id: 'v-idx-1', displayName: 'Index Show 1', videoFileName: 'i1.mp4', subtitleFileName: 'i1.srt',
    subtitleText: '1\n00:00:01,000 --> 00:00:03,000\nLanterns illuminated the harbor.\n',
    videoPath: '/videos/i1.mp4', currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1,
    completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0, lang: 'en',
  });
  await M.addLine({ videoId: 'v-idx-1', videoName: 'Index Show 1', text: 'Lanterns illuminated the harbor.', start: 1, end: 3 }, 'saved');
  const lineC = (await M.getAllCards())[0];

  // C8: Turning crossAppear OFF returns [] and builds ZERO times!
  M.setPracticeFlag('crossAppear', false);
  assert.equal(M.getCrossAppear(), false);
  const buildsOff0 = M.getCrossAppearBuildCount();
  assert.deepEqual(await M.findCrossAppearances('en', 'lantern'), [], 'C8: disabled returns []');
  assert.equal(M.getCrossAppearBuildCount(), buildsOff0, 'C8: disabled never builds index');
  M.setPracticeFlag('crossAppear', true);

  // C5: Initial query builds once; lookup & FSRS grading trigger ZERO rebuilds!
  const b0 = M.getCrossAppearBuildCount();
  const h1 = await M.findCrossAppearances('en', 'lantern');
  assert.equal(h1.length, 1);
  assert.equal(M.getCrossAppearBuildCount(), b0 + 1, 'C5: first query builds index once');

  await M.recordVocabLookup('en', 'lantern', 1000);
  await M.recordVocabKnown('en', 'harbor', 1001);
  await M.recordOutcome(lineC, 3, 1002);
  await waitTick();
  const h2 = await M.findCrossAppearances('en', 'lantern');
  assert.equal(h2.length, 1);
  assert.equal(M.getCrossAppearBuildCount(), b0 + 1, 'C5: vocab lookups & FSRS grading MUST NOT rebuild cross-appear index');

  // Adding a new video DOES refresh the index so new material appears!
  await M.saveVideoToDB({
    id: 'v-idx-2', displayName: 'Index Show 2', videoFileName: 'i2.mp4', subtitleFileName: 'i2.srt',
    subtitleText: '1\n00:00:01,000 --> 00:00:03,000\nBright lanterns floated above.\n',
    videoPath: '/videos/i2.mp4', currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1,
    completionRate: 0, dateAdded: 2, lastPracticed: 2, totalPracticeTime: 0, lang: 'en',
  });
  const h3 = await M.findCrossAppearances('en', 'lantern');
  assert.equal(h3.length, 2, 'C5: adding video refreshes cross-appear index');
  assert.equal(M.getCrossAppearBuildCount(), b0 + 2);
}

// =========================================================================
// 9. C9 + C10: Anki Specified Field Skip & Newline-Only Phrase Splitting
// =========================================================================
{
  dbs.clear(); ls.clear(); M.resetVocabCache();
  globalThis.__MOCK_ANKI__ = async (_url, body) => {
    const req = JSON.parse(body);
    if (req.action === 'findNotes') return JSON.stringify({ result: [1, 2, 3], error: null });
    if (req.action === 'notesInfo') return JSON.stringify({
      result: [
        { fields: { Sentence: { value: 'First field sentence', order: 0 }, Word: { value: 'ubiquitous', order: 1 } } },
        { fields: { Sentence: { value: 'trapempty', order: 0 }, Word: { value: '   ', order: 1 } } },
        { fields: { Sentence: { value: 'trapmissing', order: 0 }, Meaning: { value: 'other note type', order: 1 } } },
      ],
      error: null,
    });
    return JSON.stringify({ result: [], error: null });
  };
  const specified = await M.importAnkiConnectBaseline('http://127.0.0.1:8765', ['MixedDeck'], 'Word', 'en');
  assert.equal(specified.count, 1, 'C9: specified field skips notes where field is missing or empty');
  assert.equal((await M.getVocabEntry('en', 'ubiquitous'))?.[0], 3);
  assert.equal(await M.getVocabEntry('en', 'trapempty'), null, 'C9: empty specified field must NOT fall back to first field');
  assert.equal(await M.getVocabEntry('en', 'trapmissing'), null, 'C9: missing specified field must NOT fall back to first field');

  // Empty fieldName (auto) DOES fall back to first field
  const fallback = await M.importAnkiConnectBaseline('http://127.0.0.1:8765', ['MixedDeck'], '', 'en');
  assert.equal(fallback.count, 3, 'C9: unspecified fieldName falls back to first field');

  // C10: Multi-word phrases stored newline-delimited MUST stay intact (not split into single words!)
  dbs.clear(); ls.clear(); M.resetVocabCache();
  await M.saveVocabAnkiBaseline('en', ['Phrases'], ['give up', 'look forward']);
  const summaries = await M.getAllVocabAnkiSummaries();
  assert.equal(summaries.en?.count, 2, 'C10: getAllVocabAnkiSummaries counts 2 phrases, not 4 words');
  assert.equal((await M.getVocabEntry('en', 'give up'))?.[0], 3, 'C10: full phrase "give up" recognized');
  assert.equal(await M.getVocabEntry('en', 'give'), null, 'C10: single word "give" NOT falsely marked known');
  assert.equal(await M.getVocabEntry('en', 'up'), null, 'C10: single word "up" NOT falsely marked known');
  const metaRows = Array.from(ensureStore('linguaclip_review', 'meta').values());
  assert.deepEqual(M.computeVocabStatsFromMeta(metaRows).en, [2, 0], 'C10: growthLedger counts 2 phrases, not 4 words');
}

// =========================================================================
// 10. C11 + C12: Cold Backfill Failure Retries + Vocab Hook Async Errors Caught
// =========================================================================
{
  dbs.clear(); ls.clear(); M.resetVocabCache();
  await M.saveVideoToDB({
    id: 'c11-v', displayName: 'Backfill Vid', videoFileName: 'b.mp4', subtitleFileName: 'b.srt',
    subtitleText: '1\n00:00:01,000 --> 00:00:03,000\nResilient penguins marched.\n',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1, completionRate: 0,
    dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0, lang: 'en',
  });
  const cCard = M.newCard({
    id: 'c11-v|1.00|w|penguin', deck: 'word', videoId: 'c11-v', videoName: 'Backfill Vid',
    text: 'Resilient penguins marched.', start: 1, end: 3, word: 'penguins', definition: 'bird', example: '',
  }, 'lookup', 10);
  ensureStore('linguaclip_review', 'cards').set(cCard.id, cCard);
  ensureStore('linguaclip_review', 'meta').set('migrated', { id: 'migrated', at: 1, count: 0 });

  // C11: Fail getAllVideosFromDB -> ensureVocabMigrated MUST reject and NOT write vocab_migrated!
  failNextVideosGetAll = true;
  await assert.rejects(() => M.ensureVocabMigrated(), /Failed to get video records/, 'C11: backfill rejects on read failure');
  assert.equal(ensureStore('linguaclip_review', 'meta').get('vocab_migrated'), undefined, 'C11: vocab_migrated NOT written on failure');

  // Next startup retry succeeds and backfills penguin!
  await M.ensureVocabMigrated();
  assert.equal(ensureStore('linguaclip_review', 'meta').get('vocab_migrated')?.v, 1, 'C11: retry writes vocab_migrated');
  assert.equal((await M.getVocabEntry('en', 'penguin'))?.[0], 2, 'C11: retry backfills historical card');

  // C12: Review vocab hook async error MUST be caught by runVocabHook (0 unhandledRejection!)
  const unhandled = [];
  const onRej = err => { unhandled.push(err); };
  process.on('unhandledRejection', onRej);
  const prevErr = console.error;
  let caughtErrs = 0;
  console.error = (...args) => {
    if (args.some(a => String(a).includes('simulated vocab meta write failure'))) caughtErrs++;
    else prevErr(...args);
  };
  try {
    await M.addWord({ videoId: 'c11-v', videoName: 'Backfill Vid', text: 'Resilient penguins marched.', start: 1, end: 3 }, 'resilient', 'tough', '').then(() => {
      failNextMetaPut = true;
    });
    await new Promise(r => setTimeout(r, 40));
  } finally {
    console.error = prevErr;
    process.off('unhandledRejection', onRej);
  }
  assert.equal(unhandled.length, 0, 'C12: review vocab hook rejection MUST NOT escape as unhandledRejection');
  assert.ok(caughtErrs >= 1, 'C12: review vocab hook rejection caught by runVocabHook');
}

console.log('test-vocab-brain: all passed');
