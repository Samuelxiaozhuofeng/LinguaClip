/**
 * Comprehensive tests for B2.3 AI Story Studio, second Edge neural voices,
 * HARD anti-FSRS-pollution guard for `generated: true` materials, and 3-min post-study output loop.
 * Run with: node test-story-studio.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
let env = { dbs: new Map(), ls: new Map() };
const getStoreMap = (dbName, storeName) => {
  let dbMap = env.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); env.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
};

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!env.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { getStoreMap(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snap = env;
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() { this._finished = true; queueMicrotask(() => this.onabort?.()); },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); } catch (e) {
            req.error = e; this.error = e; req.onerror?.({ target: req });
            this._finished = true; this.onerror?.(); return;
          }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const map = () => {
          let dbMap = snap.dbs.get(this.name);
          if (!dbMap) { dbMap = new Map(); snap.dbs.set(this.name, dbMap); }
          let st = dbMap.get(storeName);
          if (!st) { st = new Map(); dbMap.set(storeName, st); }
          return st;
        };
        return {
          get: key => tx._schedule(() => clone(map().get(key))),
          getAll: () => tx._schedule(() => Array.from(map().values(), x => clone(x))),
          put: val => tx._schedule(() => { map().set(val.id, clone(val)); return val.id; }),
          delete: key => tx._schedule(() => { map().delete(key); }),
          clear: () => tx._schedule(() => { map().clear(); }),
        };
      },
    };
    return tx;
  }
}

globalThis.indexedDB = {
  open(name) {
    const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      req.result = new FakeIDBDatabase(name);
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

const out = join(tmpdir(), `story-studio-test-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/speech.ts';
      export * from './utils/storyStudio.ts';
      export * from './utils/speakOutput.ts';
      export { resolveSpeakRecord } from './components/SpeakOutputModal.tsx';
      export { cardHasAudio } from './utils/mediaKind.ts';
      export { saveLineGuarded } from './hooks/useSavedLines.ts';
      export { shouldRecordStudioLine } from './hooks/useStudioReview.ts';
      export { markLineMissed, restoreMissedToReview } from './mobile/listenMissed.ts';
      export { saveWordCard, keepWordCardOutcome } from './mobile/useWordLookup.ts';
      export { addWord, addLine, getAllCards, getCard, markAnkiSent, setMastered, setClip, newCard, wordCardId } from './utils/review.ts';
      export { getAllVideoRecords, getVideoRecord } from './utils/videoStorage.ts';
      export { saveVideoToDB } from './utils/fileSystemAccess.ts';
      export { getVocabEntry, resetVocabCache } from './utils/vocabBrain.ts';
      export { getLibraryFilter, saveLibraryFilter, getSpeakOutput, setPracticeFlag } from './utils/storage.ts';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          const noop = async () => null;
          export const invoke = async (cmd, args) => {
            if (cmd === 'trash_file') globalThis.__trashed?.push(args?.path);
            return null;
          }; export const convertFileSrc = p => p; export const homeDir = async () => '/home';
          export const join = async (...xs) => xs.join('/'); export const getCurrentWebview = noop;
          export const getCurrentWindow = noop; export const listen = async () => () => {};
          export const open = noop; export const save = noop; export const openUrl = noop;
          export const revealItemInDir = noop; export const exists = async () => false;
          export const readFile = noop; export const readTextFile = noop; export const remove = noop;
          export const check = noop; export const relaunch = noop; export const getVersion = async () => '0.12.0';
          export const fetch = noop;
        `,
      }));
    },
  }],
});

const M = await import(out);
const resetEnv = () => { env = { dbs: new Map(), ls: new Map() }; M.resetVocabCache(); };
const makeRec = (overrides = {}) => ({
  id: crypto.randomUUID(), displayName: 'Episode 1', videoFileName: 'ep1.mp4', subtitleFileName: 'ep1.srt',
  subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nHello world today.\n\n2\n00:00:12,000 --> 00:00:15,000\nLet us take a rain check tonight.\n',
  currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 2, completionRate: 0,
  dateAdded: 1_700_000_000_000, lastPracticed: 1_700_000_000_000, totalPracticeTime: 0, lang: 'en', ...overrides,
});

// 1. Second Edge Neural Voice (VOICES_B & voicePairFor) for ALL 10 languages
{
  for (const l of ['en', 'es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'zh', 'no']) {
    assert.ok(M.VOICES[l] && M.VOICES_B[l] && M.VOICES[l] !== M.VOICES_B[l], `distinct voices for ${l}`);
    assert.match(M.VOICES_B[l], /^[A-Za-z0-9-]+Neural$/);
    assert.deepEqual(M.voicePairFor(l), [M.VOICES[l], M.VOICES_B[l]]);
  }
  assert.deepEqual(M.voicePairFor('en-GB'), [M.VOICES.en, M.VOICES_B.en]);
  assert.deepEqual(M.voicePairFor('unknown-xx'), [M.VOICES.en, M.VOICES_B.en]);
}

// 2. pickStudioTargets: blindspots -> due -> hard -> learning + latest real topic
{
  const now = 1_700_000_500_000;
  const realOlder = makeRec({ id: 'real-old', displayName: 'Old Podcast', lastPracticed: now - 100_000 });
  const realLatest = makeRec({ id: 'real-new', displayName: 'Coffee Shop Talk', lastPracticed: now - 10_000 });
  const genNewest = makeRec({ id: 'gen-new', displayName: 'Generated Story', lastPracticed: now, generated: true });
  const vocab = {
    resilient: [3, now - 5000, 'd1', 1, now - 1000, 'd1'],
    nuance: [3, now - 5000, 'd1', 1, now - 500, 'd1'],
    known: [3, now - 5000, 'd1', 2, now - 500, 'd1'],
  };
  const mkCard = (id, word, due, lapses, stability, difficulty = 5) => ({
    ...M.newCard({ id, deck: 'word', videoId: realLatest.id, videoName: 'ep', text: `Sample ${word}`, start: 1, end: 2, word, definition: 'def', example: '' }, 'lookup'),
    fsrs: { due, stability, difficulty, elapsed_days: 0, scheduled_days: 1, reps: 2, lapses, state: 2, last_review: now - 86_400_000 },
  });
  const cards = [
    mkCard('c1', 'elusive', now - 1000, 3, 1.2, 7.5), mkCard('c2', 'candid', now - 2000, 1, 2.0, 6.2),
    mkCard('c3', 'resilient', now - 3000, 2, 1.0, 8.0), mkCard('c4', 'momentum', now + 86_400_000, 2, 3.0, 7.0),
    ...Array.from({ length: 9 }, (_, i) => mkCard(`w${i}`, `word${i}`, now - 100, 0, 1, 5)),
  ];
  const res = M.pickStudioTargets('en', cards, vocab, [realOlder, genNewest, realLatest], { now });
  assert.equal(res.topic, 'Coffee Shop Talk');
  assert.equal(res.targets.length, 12);
  assert.deepEqual(res.targets.slice(0, 3).map(t => [t.word, t.reason]), [['nuance', 'blindspot'], ['resilient', 'blindspot'], ['elusive', 'due']]);
  assert.equal(new Set(res.targets.map(t => t.lemma)).size, 12);
  assert.ok(!res.targets.some(t => t.lemma === 'known'));
}

// 3. Token Estimation, Dual-Host Dialogue Parser & Lemmatized Coverage Check
{
  const est = M.estimateStoryTokens('en', ['resilient', 'nuance', 'elusive'], 'Coffee Shop', 'dialogue');
  assert.ok(est.promptTokens > 20 && est.totalTokens === est.promptTokens + est.outputTokens);
  const turns = M.parseDialogueLines('A: Hi.\nB: Hello.\nSpeaker A: Nice.\n**B**: Great!', 'en');
  assert.deepEqual(turns.map(t => [t.speaker, t.voice]), [['A', M.VOICES.en], ['B', M.VOICES_B.en], ['A', M.VOICES.en], ['B', M.VOICES_B.en]]);
  const cov = M.checkTargetCoverage('She was running late and went straight with nuance.', ['run', 'go', 'nuance', 'elusive'], 'en');
  assert.deepEqual(cov.hit, ['run', 'go', 'nuance']);
  assert.deepEqual(cov.missed, ['elusive']);
  assert.equal(cov.ratio, 0.75);
}

// 4. generateStoryMaterial: fast tier, NO silent retry, A/B voices, filter reset, PWA/403 fallback, mid-TTS abort
{
  resetEnv();
  M.saveLibraryFilter('podcast'); // audio story has no podcast field -> must reset to 'all'
  let chatCalls = 0, capturedFeature = '', capturedVoices = [], cachedWords = '';
  const gen = await M.generateStoryMaterial(
    { lang: 'en', targets: ['nuance', 'resilient', 'elusive'], topic: 'Morning Commute', mode: 'dialogue' },
    {
      runChat: async opts => {
        chatCalls++; capturedFeature = opts.feature;
        return { content: JSON.stringify({ title: 'Subway Chat', body: 'A: That nuance surprised me.\nB: People stay resilient.' }), model: 'm', usage: { input: 90, output: 45, est: false } };
      },
      synthesize: async (id, lines, voice, _r, _p, voices) => {
        capturedVoices = voices ?? [];
        assert.equal(lines.length, 2); assert.equal(voice, M.VOICES.en);
        return { audioPath: `/tmp/${id}.mp3`, srt: '1\n00:00:00,000 --> 00:00:02,000\nThat nuance surprised me.\n\n2\n00:00:02,000 --> 00:00:04,000\nPeople stay resilient.\n', words: [{ word: 'nuance', start: 0.3, end: 0.8, line: 0 }] };
      },
      writeWords: async (_id, text) => { cachedWords = text; },
    },
  );
  assert.equal(chatCalls, 1, 'no silent retry when coverage < 100%');
  assert.equal(capturedFeature, 'story');
  assert.deepEqual(capturedVoices, [M.VOICES.en, M.VOICES_B.en]);
  assert.equal(gen.audioReady, true);
  assert.equal(gen.record.mediaKind, 'audio');
  assert.equal(gen.record.generated, true);
  assert.equal(M.getLibraryFilter(), 'all', 'podcast filter resets to all for generated audio story');
  assert.ok(cachedWords.includes('"nuance"'));

  // Keeping 'video' filter stays on 'video' for audio story; text fallback resets 'video' -> 'all'
  M.saveLibraryFilter('video');
  const fallbackRes = await M.generateStoryMaterial(
    { lang: 'ja', targets: ['準備'], topic: '旅行', mode: 'story' },
    {
      runChat: async () => ({ content: '```json\n{"title":"旅の準備","body":"旅行のために準備をしました。"}\n```', model: 'm', usage: { input: 60, output: 30, est: false } }),
      synthesize: async () => { throw new Error('tts:unsupported'); },
    },
  );
  assert.equal(fallbackRes.audioReady, false);
  assert.equal(fallbackRes.record.mediaKind, 'article');
  assert.equal(fallbackRes.record.generated, true);
  assert.equal(M.getLibraryFilter(), 'all', 'video filter resets to all for text fallback');

  // Mid-TTS abort must throw 'aborted', leave 0 orphan records in DB, AND clean up generated audio file (A9)
  const beforeCount = (await M.getAllVideoRecords()).length;
  const ac = new AbortController();
  globalThis.__trashed = [];
  await assert.rejects(
    () => M.generateStoryMaterial(
      { lang: 'en', targets: ['nuance'], mode: 'story', signal: ac.signal },
      {
        runChat: async () => ({ content: '{"title":"T","body":"Hello nuance."}', model: 'm', usage: { input: 10, output: 10, est: false } }),
        synthesize: async () => { ac.abort(); return { audioPath: '/tmp/x.mp3', srt: '1\n00:00:00,000 --> 00:00:01,000\nHello nuance.\n', words: [] }; },
      },
    ),
    /aborted/,
  );
  assert.equal((await M.getAllVideoRecords()).length, beforeCount, 'aborted mid-TTS writes 0 records');
  assert.ok(globalThis.__trashed.includes('/tmp/x.mp3'), 'aborted mid-TTS cleans up generated audio file');

  // saveRecord failure after TTS + writeWords must clean up BOTH audio file and words cache (A9)
  globalThis.__trashed = [];
  await assert.rejects(
    () => M.generateStoryMaterial(
      { lang: 'en', targets: ['nuance'], mode: 'story' },
      {
        runChat: async () => ({ content: '{"title":"T2","body":"Hello nuance."}', model: 'm', usage: { input: 10, output: 10, est: false } }),
        synthesize: async (id) => ({ audioPath: `/tmp/${id}.mp3`, srt: '1\n00:00:00,000 --> 00:00:01,000\nHello nuance.\n', words: [{ word: 'nuance', start: 0.1, end: 0.5, line: 0 }] }),
        writeWords: async () => {},
        saveRecord: async () => { throw new Error('idb_write_fail'); },
      },
    ),
    /idb_write_fail/,
  );
  assert.ok(globalThis.__trashed.some(p => p.endsWith('.mp3')), 'saveRecord failure cleans up generated mp3');
  assert.ok(globalThis.__trashed.some(p => p.endsWith('.words.json')), 'saveRecord failure cleans up generated words cache');
}

// 5. HARD ANTI-FSRS-POLLUTION GUARD (including utils/review.ts addLine defense-in-depth & fail-safe DB error)
{
  resetEnv();
  const realRec = makeRec({ id: 'real-vid-1', displayName: 'Real Movie', lang: 'en' });
  const genRec = makeRec({ id: 'gen-story-1', displayName: 'AI Story', mediaKind: 'audio', generated: true, lang: 'en' });
  await M.saveVideoToDB(realRec);
  await M.saveVideoToDB(genRec);
  const sub = { id: 1, startTime: 2.5, endTime: 6.0, text: 'The resilient commuter abandoned the old plan.' };

  assert.equal(M.shouldRecordStudioLine(true), false);
  assert.equal(M.shouldRecordStudioLine(false), true);
  assert.equal(await M.saveLineGuarded({ videoId: genRec.id, videoName: genRec.videoFileName, text: sub.text, start: sub.startTime, end: sub.endTime }, true), null);
  assert.equal(await M.saveLineGuarded({ videoId: genRec.id, videoName: genRec.videoFileName, text: sub.text, start: sub.startTime, end: sub.endTime }, undefined), null);
  // Fail safe when getVideoRecord rejects
  assert.equal(await M.saveLineGuarded({ videoId: realRec.id, videoName: realRec.videoFileName, text: sub.text, start: sub.startTime, end: sub.endTime }, undefined, { getVideoRecord: async () => { throw new Error('idb err'); } }), null);
  // Defense-in-depth: even direct addLine() refuses generated:true records
  assert.equal(await M.addLine({ videoId: genRec.id, videoName: genRec.videoFileName, text: sub.text, start: sub.startTime, end: sub.endTime }, 'wrong'), null);
  // Mobile listenMissed blocks FSRS write while preserving light vocab recall
  assert.equal(await M.markLineMissed(genRec, sub), false);
  await M.restoreMissedToReview(genRec, sub);
  assert.equal((await M.getAllCards()).length, 0);
  await new Promise(r => setTimeout(r, 30));
  const vocabEntry = await M.getVocabEntry('en', 'resilient');
  assert.ok(vocabEntry && vocabEntry[3] === 1);

  // Real record writes line card normally
  assert.ok((await M.saveLineGuarded({ videoId: realRec.id, videoName: realRec.videoFileName, text: sub.text, start: sub.startTime, end: sub.endTime }, false))?.created);

  // Real-source word card preserved (clip/ankiAt/mastered/text untouched) on generated:true saves
  await M.addWord({ videoId: realRec.id, videoName: realRec.videoFileName, text: 'Real movie sentence with abandon.', start: 10, end: 13 }, 'abandon', '<b>abandon</b><br/>to leave behind', 'real ex', 'real ai');
  const realWordId = M.wordCardId(realRec.id, 10, 'abandon');
  await M.setClip([realWordId], { file: 'real-clip.mp4' });
  await M.markAnkiSent(realWordId, 1_700_000_123_000);
  await M.setMastered(realWordId, true);
  const beforeRealCard = await M.getCard(realWordId);

  assert.equal(M.hasRealSourceWordCard(await M.getAllCards(), 'abandoned', 'en', new Set([genRec.id])), true);
  assert.equal(await M.saveWordGuarded({ ref: { videoId: genRec.id, videoName: genRec.videoFileName, text: 'Fake AI sentence.', start: 1, end: 3 }, word: 'abandoned', definition: '<b>fake</b>', generated: true, lang: 'en' }), 'already_exists');
  let mobileWrites = 0;
  assert.equal(
    await M.keepWordCardOutcome(
      { word: 'abandoned', line: sub, lang: 'en', phrase: false, dict: null, ai: null },
      { definition: 'fake', example: '', ai: '' },
      { videoId: genRec.id, videoName: genRec.videoFileName, generated: true, lang: 'en' },
      { addWord: async () => { mobileWrites++; }, addWordIfNew: async () => { mobileWrites++; }, getAllCards: M.getAllCards, getAllRecords: M.getAllVideoRecords },
    ),
    'already_exists',
  );
  assert.equal(mobileWrites, 0);
  assert.deepEqual(await M.getCard(realWordId), beforeRealCard);
  assert.equal((await M.getAllCards()).filter(c => c.deck === 'word').length, 1);

  assert.equal(await M.saveWordGuarded({ ref: { videoId: genRec.id, videoName: genRec.videoFileName, text: 'Pure serendipity!', start: 5, end: 7 }, word: 'serendipity', definition: '<b>serendipity</b>', generated: true, lang: 'en' }), 'saved');
  assert.equal((await M.getAllCards()).filter(c => c.deck === 'word').length, 2);
}

// 6. 3-Min Post-Study Output (default OFF, missing-record safety, matched span vs silent card)
{
  resetEnv();
  assert.equal(M.getSpeakOutput(), false);
  M.setPracticeFlag('speakOutput', true);
  assert.equal(M.getSpeakOutput(), true);
  M.setPracticeFlag('speakOutput', false);

  const realRec = makeRec({ id: 'speak-real-1' });
  const unrelatedRec = makeRec({ id: 'unrelated-1', subtitleText: '1\n00:00:00,000 --> 00:00:02,000\nCompletely different.\n' });
  await M.saveVideoToDB(realRec);
  // Missing-record safety: resolveSpeakRecord MUST return null (never unrelated record) when unmatched
  assert.equal(M.resolveSpeakRecord(null, [unrelatedRec], [], []), null);
  assert.equal(M.resolveSpeakRecord(null, [unrelatedRec, realRec], [{ id: 2, startTime: 12, endTime: 15, text: 'Let us take a rain check tonight.' }], [])?.id, 'speak-real-1');

  const fb = await M.requestSpeakFeedback(
    { sentence: 'I want to take a rain check for dinner.', phrase: 'take a rain check', lang: 'en', uiLang: 'zh' },
    { runChat: async opts => { assert.equal(opts.feature, 'speak'); return { content: '{"natural":"Mind if I take a rain check on dinner?","why":"用 on 更地道"}', model: 'm', usage: { input: 40, output: 20, est: false } }; } },
  );
  assert.equal((await M.getAllCards()).length, 0, 'never auto-saves');

  // Matched episode phrase attaches the episode line's real timestamp (cardHasAudio === true)
  assert.equal(await M.saveSpeakCard({ record: realRec, phrase: 'take a rain check', userSentence: 'orig', feedback: fb, lang: 'en' }), 'saved');
  // A6: Existing card at same (videoId, start, word) MUST return 'already_exists' and preserve original definition/example/ai/clip!
  const existingId = M.wordCardId(realRec.id, 12, 'take a rain check');
  await M.addWord(
    { videoId: realRec.id, videoName: realRec.videoFileName, text: 'Let us take a rain check tonight.', start: 12, end: 15 },
    'take a rain check',
    '<b>REAL DICT DEF</b>',
    'real dict example',
    'real ai note',
  );
  await M.setClip([existingId], { file: 'real-rain-check.mp4' });
  const beforeSpeak = await M.getCard(existingId);
  const dupOutcome = await M.saveSpeakCard({
    record: realRec,
    phrase: 'take a rain check',
    userSentence: 'new speak sentence that must not overwrite',
    feedback: { natural: 'New natural phrasing', why: 'new why' },
    lang: 'en',
  });
  assert.equal(dupOutcome, 'already_exists', 'saveSpeakCard must return already_exists when card already exists');
  assert.deepEqual(await M.getCard(existingId), beforeSpeak, 'existing real word card must not be overwritten by saveSpeakCard');
  // Unmatched custom phrase saves as silent card (start=0, end=0 -> cardHasAudio === false, never plays video intro)
  assert.equal(await M.saveSpeakCard({ record: realRec, phrase: 'brand new idiom', userSentence: 'orig2', feedback: fb, lang: 'en' }), 'saved');
  const speakCards = await M.getAllCards();
  const matched = speakCards.find(c => c.word === 'take a rain check');
  const silent = speakCards.find(c => c.word === 'brand new idiom');
  assert.equal(matched.start, 12); assert.equal(matched.end, 15);
  assert.equal(M.cardHasAudio(matched, realRec), true);
  assert.equal(silent.start, 0); assert.equal(silent.end, 0);
  assert.equal(M.cardHasAudio(silent, realRec), false, 'unmatched speak card is silent (end <= start)');
}

// 7. Static Guard Audit across all desktop + mobile write paths
{
  const mustGuard = [
    'App.tsx', 'utils/review.ts', 'hooks/useStudioReview.ts', 'hooks/useSavedLines.ts',
    'pro/useListenWords.ts', 'pro/ListenPage.tsx', 'pro/ReaderPage.tsx', 'pro/ReaderPhrases.tsx',
    'components/WatchPage.tsx', 'components/Studio.tsx', 'components/DefinitionPanel.tsx',
    'components/KeywordCard.tsx', 'components/ReviewSession.tsx',
    'mobile/useWordLookup.ts', 'mobile/listenMissed.ts', 'mobile/Listen.tsx',
    'mobile/reader/KeywordsCard.tsx', 'mobile/reader/PhrasesCard.tsx',
    'mobile/ways/Blur.tsx', 'mobile/ways/Cloze.tsx', 'mobile/ways/Custom.tsx',
    'mobile/ways/Dictation.tsx', 'mobile/ways/Read.tsx',
  ];
  for (const file of mustGuard) {
    assert.ok(readFileSync(file, 'utf8').includes('generated'), `${file} must enforce generated guard`);
  }
}

console.log('test-story-studio.mjs: all assertions passed');
