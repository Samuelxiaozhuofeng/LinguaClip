/**
 * Checks B1.3:
 * 1. Streaming AI Tutor context builder (<= 1,200 token hard cap, +-2 lines, vocab status line)
 * 2. 6-turn history trimming
 * 3. Stream abort() on close / line change (no late deltas, abortAiChat called)
 * 4. setCardNote + metaOnNote (preserves clip/mastered/ankiAt, bumps noteAt/noteBy, idempotent,
 *    concurrent writes, deleted target, cross-device mergeCard LWW on sentence cards)
 * 5. Spoiler-free Episode Guide in keywordPrep (chapters/questions parsing + old v:1 cache compat)
 * 6. serializeSRT + validateLineEdit + text-only vs timestamp-tweak remap dispatch
 * 7. simplifyCache ephemeral isolation (cache hit, text invalidation, never mutates original/IDB)
 * 8. watch.tutor ('?') shortcut registration
 *
 * Run with: node test-ai-tutor.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// --- Minimal serialized in-memory IndexedDB + localStorage harness ---
const clone = v => (v === undefined ? undefined : structuredClone(v));
const dbs = new Map(); // dbName -> Map<storeName, Map<id, val>>
const rwQueues = new Map(); // dbName -> Promise tail (serializes concurrent readwrite tx like real IDB)
const ls = new Map();

let onResetStorage = () => {};
function resetStorage() {
  dbs.clear();
  rwQueues.clear();
  ls.clear();
  onResetStorage();
}

function ensureStore(dbName, storeName) {
  let dbMap = dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
}

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) {
    ensureStore(this.name, storeName);
    return {};
  }
  transaction(storeNames, mode = 'readonly') {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const dbName = this.name;
    let releaseLock = null;
    const lockReady = mode === 'readwrite'
      ? (() => {
          const prev = rwQueues.get(dbName) ?? Promise.resolve();
          let res;
          const next = new Promise(r => { res = r; });
          rwQueues.set(dbName, prev.then(() => next));
          releaseLock = res;
          return prev;
        })()
      : Promise.resolve();

    const finishTx = (cb) => {
      if (tx._finished) return;
      tx._finished = true;
      cb?.();
      releaseLock?.();
    };

    const tx = {
      error: null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      _pending: 0,
      _finished: false,
      abort() {
        finishTx(() => queueMicrotask(() => this.onabort?.()));
      },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        lockReady.then(() => queueMicrotask(() => {
          if (this._finished) return;
          try {
            req.result = work();
            req.onsuccess?.({ target: req });
          } catch (e) {
            req.error = e;
            this.error = e;
            req.onerror?.({ target: req });
            finishTx(() => this.onerror?.());
            return;
          }
          if (--this._pending === 0 && !this._finished) {
            finishTx(() => this.oncomplete?.());
          }
        }));
        return req;
      },
      objectStore: storeName => {
        if (!names.includes(storeName)) throw new Error(`Store ${storeName} not in tx`);
        const getMap = () => ensureStore(dbName, storeName);
        return {
          get: key => tx._schedule(() => clone(getMap().get(key))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: val => tx._schedule(() => { getMap().set(val.id, clone(val)); return val.id; }),
          delete: key => tx._schedule(() => { getMap().delete(key); }),
          clear: () => tx._schedule(() => { getMap().clear(); }),
        };
      },
    };
    lockReady.then(() => queueMicrotask(() => {
      if (tx._pending === 0 && !tx._finished) finishTx(() => tx.oncomplete?.());
    }));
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

// Controllable hooks for desktop AI stream transport only (vocabBrain & reviewRemap are bundled REAL!)
let mockStreamImpl = async () => {};
let abortedIds = [];

globalThis.__B13_HOOKS__ = {
  streamAiChat: (...a) => mockStreamImpl(...a),
  abortAiChat: async id => { abortedIds.push(id); },
};

const out = join(tmpdir(), `ai-tutor-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * as tutor from './utils/aiTutor.ts';
      export * as notes from './utils/reviewNotes.ts';
      export * as simplify from './utils/simplifyCache.ts';
      export * as kw from './utils/keywordPrep.ts';
      export * as srt from './utils/srtParser.ts';
      export * as subtitleEdit from './components/SubtitleEditModal.tsx';
      export * as review from './utils/review.ts';
      export * as reviewRemap from './utils/reviewRemap.ts';
      export * as vocabBrain from './utils/vocabBrain.ts';
      export * as syncMeta from './utils/syncMeta.ts';
      export * as syncMerge from './utils/syncCardMerge.ts';
      export * as syncConfig from './utils/syncConfig.ts';
      export * as shortcuts from './utils/shortcutActions.ts';
      export * as videoStorage from './utils/videoStorage.ts';
      export * as fileSys from './utils/fileSystemAccess.ts';
      export { estimateTokens } from './utils/aiUsage.ts';
      export { hashSrt } from './utils/aiDrills.ts';
      export { AiError } from './utils/aiClient.ts';
      export { createSseParser } from './utils/aiStream.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'b13-test-stubs',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'http' }));
      b.onLoad({ filter: /.*/, namespace: 'http' }, () => ({
        contents: 'export const fetch = (...a) => globalThis.fetch(...a);',
      }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri' }, () => ({
        contents: `const no = () => { throw new Error('tauri'); };
          export const invoke = no, convertFileSrc = p => p, listen = async () => () => {},
            open = no, save = no, readTextFile = no, exists = no, readFile = no, homeDir = no,
            join = no, getCurrentWebview = no, getCurrentWindow = no, openUrl = no, revealItemInDir = no,
            check = no, relaunch = no, getVersion = no, Channel = class {};`,
      }));
      b.onResolve({ filter: /(?:^|\/)desktop(\.ts)?$/ }, a => ({ path: a.path, namespace: 'desk' }));
      b.onLoad({ filter: /.*/, namespace: 'desk' }, () => ({
        contents: `
          export const readCacheText = async () => null;
          export const writeCacheText = async () => {};
          export const removeCacheText = async () => {};
          export const streamAiChat = (...a) => globalThis.__B13_HOOKS__.streamAiChat(...a);
          export const abortAiChat = (...a) => globalThis.__B13_HOOKS__.abortAiChat(...a);
          export const jaDictStatus = async () => ({ installed: false, size: 0 });
          export const installJaDict = async () => {};
          export const removeJaDict = async () => {};
          export const readBinaryFile = async () => new Uint8Array();
          export const onJaDictProgress = async () => () => {};
        `,
      }));
    },
  }],
});

const M = await import(out);
const { tutor, notes, simplify, kw, srt, review, reviewRemap, vocabBrain, syncMeta, syncMerge, syncConfig, shortcuts, estimateTokens, hashSrt, AiError } = M;
onResetStorage = () => { vocabBrain.resetVocabCache(); };

const setAiCfg = (extra = {}) => {
  ls.set('linguaclip_ai_config', JSON.stringify({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-key',
    model: 'gpt-4o-mini',
    tiers: { fast: 'gpt-4o-mini', tutor: 'gpt-4o' },
    ...extra,
  }));
};

// =========================================================================
// 1. AI Tutor context builder: <= 1,200 token hard cap + +-2 lines + REAL vocabBrain status
// =========================================================================
{
  resetStorage();
  setAiCfg();
  assert.equal(tutor.MAX_CONTEXT_TOKENS, 1200);
  assert.equal(tutor.canAskTutor(), true, 'canAskTutor true when AI config set');

  // 1a. Includes current sentence, at most +-2 surrounding lines, title, lang, word, REAL B1.2 vocab status + lemmatization
  await vocabBrain.recordVocabKnown('en', 'understand');
  await vocabBrain.recordVocabListenMissed('en', 'We really understood what happened.');
  const ctx = await tutor.buildTutorContext({
    lineText: 'We really understood what happened last night.',
    before: ['LINE_B3_SHOULD_DROP', 'LINE_B2_KEEP', 'LINE_B1_KEEP'],
    after: ['LINE_A1_KEEP', 'LINE_A2_KEEP', 'LINE_A3_SHOULD_DROP'],
    word: 'understood',
    title: 'Detective Episode 1',
    lang: 'en',
    uiLang: 'zh',
  });
  assert.ok(ctx.includes('We really understood what happened last night.'), 'includes current sentence');
  assert.ok(ctx.includes('LINE_B2_KEEP') && ctx.includes('LINE_B1_KEEP'), 'includes -2 and -1 lines');
  assert.ok(ctx.includes('LINE_A1_KEEP') && ctx.includes('LINE_A2_KEEP'), 'includes +1 and +2 lines');
  assert.ok(!ctx.includes('LINE_B3_SHOULD_DROP'), 'drops lines before -2');
  assert.ok(!ctx.includes('LINE_A3_SHOULD_DROP'), 'drops lines after +2');
  assert.ok(ctx.includes('Detective Episode 1'), 'includes material title');
  assert.ok(ctx.includes('understood'), 'includes selected word');
  assert.ok(ctx.includes('看得懂 · 听不出'), 'includes REAL B1.2 lemmatized vocab brain status');
  assert.ok(estimateTokens(ctx) <= 1200, `normal context <= 1200 tokens (got ${estimateTokens(ctx)})`);

  // 1b. Graceful fallback when word is unknown or IDB is unavailable
  const ctxUnknown = await tutor.buildTutorContext({
    lineText: 'Simple sentence.',
    word: 'unseenword',
    lang: 'en',
    uiLang: 'en',
  });
  assert.ok(ctxUnknown.includes('Simple sentence.'));
  assert.ok(!ctxUnknown.includes('Learner status:'), 'no status badge for unseen word');
  assert.ok(estimateTokens(ctxUnknown) <= 1200);

  // 1c. Hard cap <= 1,200 tokens even with gigantic inputs (12,000+ chars)
  await vocabBrain.recordVocabBookmark('en', 'superlongword');
  const giant = 'word '.repeat(2500);
  const capped = await tutor.buildTutorContext({
    lineText: giant,
    before: [giant, giant],
    after: [giant, giant],
    word: 'superlongword'.repeat(30),
    title: 'A very long episode title '.repeat(40),
    lang: 'en',
    uiLang: 'zh',
    extra: giant,
  });
  assert.ok(
    estimateTokens(capped) <= 1200,
    `giant context must be hard-capped <= 1200 tokens, got ${estimateTokens(capped)}`,
  );
  assert.ok(capped.length <= 1200 * 4, 'char length within 1200-token budget');
}

// =========================================================================
// 2. 6-turn history trimming
// =========================================================================
{
  const makeTurns = n => {
    const outTurns = [];
    for (let i = 1; i <= n; i++) {
      outTurns.push({ role: 'user', content: `Q${i}` });
      outTurns.push({ role: 'assistant', content: `A${i}` });
    }
    return outTurns;
  };

  // 6 turns kept intact
  const six = tutor.trimTutorHistory(makeTurns(6));
  assert.equal(six.length, 12, '6 pairs = 12 messages kept');
  assert.equal(six[0].content, 'Q1');
  assert.equal(six[11].content, 'A6');

  // 9 turns trimmed to latest 6 turns (Q4..Q9)
  const nine = tutor.trimTutorHistory(makeTurns(9));
  assert.equal(nine.length, 12, '9 pairs trimmed to 6 pairs = 12 messages');
  assert.equal(nine[0].content, 'Q4', 'oldest 3 pairs dropped');
  assert.equal(nine[11].content, 'A9');

  // 6 completed turns + 1 new user question => drops Q1/A1 so total user turns === 6
  const msgs = tutor.buildTutorMessages('SYS', makeTurns(6), 'Q7');
  assert.equal(msgs[0].role, 'system');
  const userMsgs = msgs.filter(m => m.role === 'user');
  assert.equal(userMsgs.length, 6, 'max 6 user turns sent to model');
  assert.equal(userMsgs[0].content, 'Q2', 'Q1 dropped when sending Q7');
  assert.equal(userMsgs[5].content, 'Q7');

  // Orphan unanswered user turn after failed/aborted stream is stripped before follow-up (no consecutive user msgs)
  const afterFail = tutor.buildTutorMessages(
    'SYS',
    [
      { role: 'user', content: 'Q1' },
      { role: 'assistant', content: 'A1' },
      { role: 'user', content: 'Q2_failed_no_reply' },
    ],
    'Q3',
  );
  assert.deepEqual(
    afterFail.map(m => [m.role, m.content]),
    [['system', 'SYS'], ['user', 'Q1'], ['assistant', 'A1'], ['user', 'Q3']],
    'orphan unanswered user turn dropped before follow-up',
  );
  for (let i = 1; i < afterFail.length; i++) {
    assert.notEqual(afterFail[i].role, afterFail[i - 1].role, 'roles strictly alternate after orphan drop');
  }

  // Leading stray assistant message does not pair with subsequent assistant messages
  const strayTrim = tutor.trimTutorHistory([
    { role: 'assistant', content: 'stray1' },
    { role: 'assistant', content: 'stray2' },
    { role: 'user', content: 'Q1' },
    { role: 'assistant', content: 'A1' },
  ], 1);
  assert.deepEqual(
    strayTrim.map(m => [m.role, m.content]),
    [['user', 'Q1'], ['assistant', 'A1']],
    'trimTutorHistory keeps complete user+assistant pair and never merges stray assistants',
  );
}

// =========================================================================
// 3. Streaming abort() on close / line change (no late deltas, abortAiChat called)
// =========================================================================
{
  setAiCfg();
  abortedIds = [];
  const received = [];
  const ac = new AbortController();

  mockStreamImpl = async (req, onEvent) => {
    const body = JSON.parse(req.body);
    assert.equal(body.model, 'gpt-4o-mini', 'tutor uses fast tier model');
    onEvent({ type: 'delta', text: 'Part 1 ' });
    // Trigger abort mid-stream (as when user closes drawer or switches line)
    ac.abort();
    // Simulate a late transport event arriving after abort
    onEvent({ type: 'delta', text: 'LATE_AFTER_ABORT' });
    onEvent({ type: 'done' });
  };

  await assert.rejects(
    tutor.askTutorStream({
      context: { lineText: 'Break a leg!', lang: 'en', uiLang: 'zh' },
      history: [],
      question: '这是什么意思？',
      signal: ac.signal,
      onDelta: chunk => received.push(chunk),
    }),
    err => err instanceof AiError && err.code === 'aborted',
    'aborting stream rejects with AiError(aborted)',
  );
  assert.deepEqual(received, ['Part 1 '], 'no deltas delivered after abort()');
  assert.equal(abortedIds.length, 1, 'abortAiChat called for active stream');
}

// =========================================================================
// 4. setCardNote + metaOnNote + cross-device mergeCard LWW on sentence cards
// =========================================================================
{
  resetStorage();
  const devId = syncConfig.getSyncDeviceId();
  const ref = { videoId: 'vid-1', videoName: 'ep1.mp4', videoPath: '/v/ep1.mp4', text: 'I got the hang of it.', start: 12.5, end: 15.0 };
  const added = await review.addLine(ref, 'saved');
  assert.ok(added?.id);
  const clip = { file: 'vid-1_1250.m4a', from: 12.2, to: 15.3 };
  await review.setClip([added.id], clip);
  await review.setMastered(added.id, true);
  await review.markAnkiSent(added.id, 1_700_000_050_000);
  const before = await review.getCard(added.id);
  assert.ok(before?.clip && before.mastered && before.ankiAt);

  let cardChangeCount = 0;
  let syncDirtyCount = 0;
  const unsubCards = review.subscribeCards(() => { cardChangeCount++; });
  const unsubDirty = syncMeta.subscribeSyncDirty(() => { syncDirtyCount++; });

  // 4a. Append first note: preserves clip/mastered/ankiAt, writes meta.noteAt & noteBy, fires events
  const after1 = await notes.setCardNote(added.id, 'get the hang of = 掌握窍门');
  assert.equal(after1?.ai, 'get the hang of = 掌握窍门');
  assert.deepEqual(after1?.clip, clip, 'clip preserved');
  assert.equal(after1?.mastered, before.mastered, 'mastered preserved');
  assert.equal(after1?.ankiAt, before.ankiAt, 'ankiAt preserved');
  assert.equal(after1?.saved, true, 'saved preserved');
  assert.equal(cardChangeCount, 1, 'notifyReviewChanged fired');
  assert.equal(syncDirtyCount, 1, 'notifySyncDirty fired');

  const all1 = await review.readAll();
  const meta1 = syncMeta.readSyncMetaFromReviewMeta(all1.meta).cardMeta[added.id];
  assert.ok(meta1?.noteAt > 0, 'metaOnNote recorded noteAt');
  assert.equal(meta1?.noteBy, devId, 'metaOnNote recorded noteBy');

  // 4b. Double-click idempotency: appending exact same note twice does NOT duplicate
  const afterDup = await notes.setCardNote(added.id, 'get the hang of = 掌握窍门', 'append');
  assert.equal(afterDup?.ai, 'get the hang of = 掌握窍门', 'double-click append is idempotent');
  assert.equal(syncDirtyCount, 1, 'idempotent no-op does not bump sync dirty');

  // 4c. Concurrent writes serialize safely without losing either note
  await Promise.all([
    notes.setCardNote(added.id, 'Note concurrent A', 'append'),
    notes.setCardNote(added.id, 'Note concurrent B', 'append'),
  ]);
  const afterConcurrent = await review.getCard(added.id);
  assert.ok(afterConcurrent?.ai?.includes('Note concurrent A'), 'concurrent note A kept');
  assert.ok(afterConcurrent?.ai?.includes('Note concurrent B'), 'concurrent note B kept');
  assert.deepEqual(afterConcurrent?.clip, clip, 'clip preserved across concurrent writes');

  // 4d. Replace mode overwrites ai and bumps noteAt monotonically
  const prevNoteAt = syncMeta.readSyncMetaFromReviewMeta((await review.readAll()).meta).cardMeta[added.id].noteAt;
  const afterReplace = await notes.setCardNote(added.id, 'Clean summary note', 'replace');
  assert.equal(afterReplace?.ai, 'Clean summary note');
  const nextNoteAt = syncMeta.readSyncMetaFromReviewMeta((await review.readAll()).meta).cardMeta[added.id].noteAt;
  assert.ok(nextNoteAt > prevNoteAt, 'replace strictly bumps noteAt');

  // 4e. Deleted / non-existent card target is a safe no-op
  const dirtyBeforeMissing = syncDirtyCount;
  const missing = await notes.setCardNote('vid-1:999.00', 'ghost note');
  assert.equal(missing, null, 'missing card returns null');
  assert.equal(syncDirtyCount, dirtyBeforeMissing, 'missing card does not mark sync dirty');

  // 4f. Cross-device mergeCard LWW on sentence card note
  const cardMac = { ...afterReplace, ai: 'Note from Mac' };
  const metaMac = { ...meta1, noteAt: 1000, noteBy: 'dev-mac' };
  const cardPhone = { ...afterReplace, ai: 'Newer note from Phone' };
  const metaPhone = { ...meta1, noteAt: 2000, noteBy: 'dev-phone' };
  const ab = syncMerge.mergeCard(cardMac, metaMac, 'dev-mac', cardPhone, metaPhone, 'dev-phone');
  const ba = syncMerge.mergeCard(cardPhone, metaPhone, 'dev-phone', cardMac, metaMac, 'dev-mac');
  assert.equal(ab.card.ai, 'Newer note from Phone', 'newer noteAt wins on sentence card');
  assert.equal(ba.card.ai, 'Newer note from Phone', 'commutative merge on sentence card');
  assert.equal(ab.meta.noteAt, 2000);
  assert.equal(ab.meta.noteBy, 'dev-phone');

  // Old 0.11.0 peer (no noteAt / no ai) vs new peer with note
  const legacyCard = { ...afterReplace };
  delete legacyCard.ai;
  const legacyMeta = { bornAt: meta1.bornAt };
  const withLegacy = syncMerge.mergeCard(legacyCard, legacyMeta, 'dev-old', cardMac, metaMac, 'dev-mac');
  assert.equal(withLegacy.card.ai, 'Note from Mac', 'note survives merge with 0.11.0 peer');

  // Tie noteAt deterministic tie-break
  const tieA = syncMerge.mergeCard(cardMac, { ...metaMac, noteAt: 5000, noteBy: 'dev-a' }, 'dev-a', cardPhone, { ...metaPhone, noteAt: 5000, noteBy: 'dev-b' }, 'dev-b');
  const tieB = syncMerge.mergeCard(cardPhone, { ...metaPhone, noteAt: 5000, noteBy: 'dev-b' }, 'dev-b', cardMac, { ...metaMac, noteAt: 5000, noteBy: 'dev-a' }, 'dev-a');
  assert.equal(tieA.card.ai, tieB.card.ai, 'equal noteAt tie-break is commutative');

  // 4g. saveTutorNote: generated:true rejected even if card already exists; word card > line card > create line card
  const rejectedGen = await notes.saveTutorNote({ ref, note: 'Should not write on generated', generated: true });
  assert.equal(rejectedGen, null, 'generated:true rejected at top of saveTutorNote even when card exists');
  assert.equal((await review.getCard(added.id))?.ai, 'Clean summary note', 'existing card untouched for generated:true');

  // Word card takes priority over sentence card when word is provided and word card exists
  await review.addWord(ref, 'hang', '<b>hang</b>', '', '');
  const wid = review.wordCardId(ref.videoId, ref.start, 'hang');
  const savedOnWord = await notes.saveTutorNote({ ref, word: 'hang', note: 'Word-level tutor note' });
  assert.equal(savedOnWord?.id, wid, 'word card prioritized over sentence card');
  assert.equal((await review.getCard(wid))?.ai, 'Word-level tutor note');

  // Falls back to existing sentence card when word card does not exist
  const savedFallbackLine = await notes.saveTutorNote({ ref, word: 'unseen', note: 'Line fallback note' });
  assert.equal(savedFallbackLine?.id, added.id, 'falls back to sentence card when word card absent');
  assert.ok((await review.getCard(added.id))?.ai?.includes('Line fallback note'));

  // Creates new sentence card when neither word nor sentence card exists
  const freshRef = { videoId: 'vid-1', videoName: 'ep1.mp4', text: 'Brand new line.', start: 42.0, end: 44.5 };
  const createdCard = await notes.saveTutorNote({ ref: freshRef, note: 'Created card note' });
  assert.equal(createdCard?.id, review.lineCardId('vid-1', 42.0));
  assert.equal(createdCard?.ai, 'Created card note');

  unsubCards();
  unsubDirty();
}

// =========================================================================
// 5. Spoiler-Free Episode Guide in utils/keywordPrep.ts (v:1 compat)
// =========================================================================
{
  const lines = [
    { text: 'Welcome back to the morning science show.', startTime: 0.5, endTime: 3.2 },
    { text: 'Today we explore how octopuses camouflage themselves.', startTime: 4.0, endTime: 7.8 },
    { text: 'Their skin contains specialized pigment cells called chromatophores.', startTime: 8.5, endTime: 13.0 },
  ];
  const prompt = kw.keywordPrompt(lines, 'zh');
  assert.match(prompt, /chapters/, 'keywordPrompt requests chapters');
  assert.match(prompt, /questions/, 'keywordPrompt requests listening questions');
  assert.match(prompt, /剧透|spoiler/i, 'keywordPrompt includes anti-spoiler instruction');

  const parsed = kw.parseKeywordResponse(JSON.stringify({
    summary: 'An episode on octopus camouflage.',
    words: [{ line: 1, word: 'camouflage', meaning: '伪装', note: '动词' }],
    chapters: [
      { title: 'Opening topic', line: 0 },
      { title: 'How skin changes color', line: 2 },
      { title: 'Out of bounds chapter', line: 99 },
      { title: 'Duplicate line', line: 0 },
    ],
    questions: [
      { q: 'What animal ability is introduced?', a: 'Octopus camouflage.', line: 1 },
      { q: 'Bad line', a: 'Nope', line: -1 },
      { q: 'Missing answer', a: '', line: 2 },
    ],
  }), lines);
  assert.equal(parsed.chapters?.length, 2, 'valid chapters parsed, invalid/duplicate dropped');
  assert.deepEqual(parsed.chapters, [
    { title: 'Opening topic', line: 0, start: 0.5 },
    { title: 'How skin changes color', line: 2, start: 8.5 },
  ]);
  assert.equal(parsed.questions?.length, 1, 'valid questions parsed, bad ones dropped');
  assert.deepEqual(parsed.questions, [
    { q: 'What animal ability is introduced?', a: 'Octopus camouflage.', line: 1 },
  ]);

  // Backward compat: old v:1 cache without chapters/questions loads cleanly
  const srtHash = hashSrt(lines.map(l => l.text).join('\n'));
  const oldV1 = { v: 1, srt: srtHash, lang: 'zh', summary: parsed.summary, words: parsed.words };
  const loadedOld = kw.parseKeywordCache(JSON.stringify(oldV1), lines);
  assert.ok(loadedOld, 'old v:1 cache without chapters/questions remains valid');
  assert.equal(loadedOld.chapters, undefined);
  assert.equal(loadedOld.questions, undefined);

  // New v:1 cache with chapters & questions validates bounds & strips corrupt items/extra keys
  const newV1 = {
    ...oldV1,
    chapters: [
      { title: 'Opening', line: 0, start: 0.5, extra: 'strip' },
      { title: 'Drifted start', line: 2, start: 99.0 },
    ],
    questions: [
      { q: 'Q1', a: 'A1', line: 1, extra: 'strip' },
      { q: 'Bad', a: 123, line: 1 },
    ],
  };
  const loadedNew = kw.parseKeywordCache(JSON.stringify(newV1), lines);
  assert.equal(loadedNew.chapters?.length, 1);
  assert.equal(loadedNew.chapters[0].extra, undefined);
  assert.equal(loadedNew.questions?.length, 1);
  assert.equal(loadedNew.questions[0].extra, undefined);
}

// =========================================================================
// 6. serializeSRT + validateLineEdit + text-only vs timestamp-tweak remap
// =========================================================================
{
  assert.equal(typeof srt.serializeSRT, 'function', 'serializeSRT exported');
  assert.equal(typeof srt.validateLineEdit, 'function', 'validateLineEdit exported');

  const orig = [
    { id: 1, startTime: 0.5, endTime: 2.0, text: 'First line.' },
    { id: 2, startTime: 2.5, endTime: 5.0, text: 'Second line.' },
    { id: 3, startTime: 5.5, endTime: 8.25, text: 'Third line.' },
  ];
  const serialized = srt.serializeSRT(orig);
  const roundTripped = srt.parseSRT(serialized);
  assert.deepEqual(roundTripped, orig, 'serializeSRT -> parseSRT round-trips identically');

  // Long timestamp > 1 hour + ms rounding boundary (1.9999 -> 00:00:02,000)
  const longSrt = srt.serializeSRT([{ id: 1, startTime: 3661.9999, endTime: 3665.125, text: 'Hour mark' }]);
  assert.match(longSrt, /01:01:02,000 --> 01:01:05,125/);

  // Non-overlap validation
  assert.deepEqual(srt.validateLineEdit(orig, 1, '   ', 2.5, 5.0), { ok: false, error: 'emptyText' });
  assert.deepEqual(srt.validateLineEdit(orig, 1, 'Ok', 5.0, 5.0), { ok: false, error: 'endBeforeStart' });
  assert.deepEqual(srt.validateLineEdit(orig, 1, 'Ok', 1.9, 5.0), { ok: false, error: 'overlapPrev' });
  assert.deepEqual(srt.validateLineEdit(orig, 1, 'Ok', 2.5, 5.6), { ok: false, error: 'overlapNext' });
  assert.equal(srt.validateLineEdit(orig, 1, 'Exact touch', 2.0, 5.5).ok, true, 'touching neighbor boundary allowed');

  // Pre-existing overlapping SRT: text-only edit still succeeds
  const messy = [
    { id: 1, startTime: 0, endTime: 2.2, text: 'One' },
    { id: 2, startTime: 2.0, endTime: 4.0, text: 'Two typo' },
  ];
  assert.equal(srt.validateLineEdit(messy, 1, 'Two fixed', 2.0, 4.0).ok, true, 'text-only edit allowed on pre-overlapping SRT');

  // Dispatch: text-only vs timestamp-tweak via applySubtitleLineEdit (using REAL B1.1 reviewRemap!)
  assert.equal(typeof M.subtitleEdit.applySubtitleLineEdit, 'function', 'applySubtitleLineEdit exported');
  resetStorage();
  const rec = {
    id: 'vid-edit-1',
    displayName: 'Test Ep',
    videoFileName: 'test.mp4',
    subtitleFileName: 'test.srt',
    subtitleText: serialized,
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 3,
    completionRate: 0,
    dateAdded: 1000,
    lastPracticed: 1000,
    totalPracticeTime: 0,
    subsAt: 100,
    subsBy: 'old-dev',
  };
  await M.fileSys.saveVideoToDB(rec);

  // Seed REAL review cards (line + word with clip/ankiAt/mastered/note) at start=2.50
  const oldLineId = review.lineCardId('vid-edit-1', 2.5);
  const oldWordId = review.wordCardId('vid-edit-1', 2.5, 'second');
  const cardsStore = ensureStore('linguaclip_review', 'cards');
  cardsStore.set(oldLineId, {
    id: oldLineId,
    deck: 'line',
    videoId: 'vid-edit-1',
    videoName: 'test.mp4',
    text: 'Second line.',
    start: 2.5,
    end: 5.0,
    reasons: ['wrong'],
    saved: true,
    createdAt: 100,
    reps: 2,
    lapses: 0,
    interval: 6,
    ease: 2.5,
    due: 999999,
    clip: { kind: 'audio', file: 'clip-line-1_1.00-6.50.m4a', from: 1 }, // span-named: [1.00, 6.50] still covers the 2.3-5.2 edit below
    ankiAt: 4242,
    mastered: true,
    note: 'Important nuance',
  });
  cardsStore.set(oldWordId, {
    id: oldWordId,
    deck: 'word',
    videoId: 'vid-edit-1',
    videoName: 'test.mp4',
    word: 'second',
    definition: 'coming after first',
    text: 'Second line.',
    start: 2.5,
    end: 5.0,
    reasons: ['word'],
    saved: false,
    createdAt: 100,
    reps: 1,
    lapses: 0,
    interval: 1,
    ease: 2.5,
    due: 888888,
    clip: { kind: 'audio', file: 'clip-word-1_1.00-6.50.m4a', from: 1 },
  });

  let dirtyEvents = 0;
  const unsub = syncMeta.subscribeSyncDirty(() => { dirtyEvents++; });

  // 6a. Text-only edit (B8 P1): updates subtitleText AND updates line + word cards' text while preserving schedule/saved/clip/ankiAt/mastered/note & writing 0 tombstones
  const rText = await M.subtitleEdit.applySubtitleLineEdit({
    record: rec,
    lines: orig,
    index: 1,
    nextText: 'Second line corrected.',
    nextStart: 2.5,
    nextEnd: 5.0,
    now: 500,
  });
  assert.equal(rText.ok, true);
  assert.equal(rText.remapped, false, 'text-only edit keeps remapped=false (same timestamps)');
  assert.ok(dirtyEvents >= 1, 'notifySyncDirty fired on text-only edit');
  assert.ok(cardsStore.has(oldLineId) && cardsStore.has(oldWordId), 'cards remain at same IDs on text-only edit');
  assert.equal(cardsStore.get(oldLineId).text, 'Second line corrected.', 'B8: sentence card text updated on text-only edit');
  assert.equal(cardsStore.get(oldWordId).text, 'Second line corrected.', 'B8: word card example sentence text updated on text-only edit');
  assert.equal(cardsStore.get(oldLineId).clip?.file, 'clip-line-1_1.00-6.50.m4a', 'B8: text-only edit preserves line clip');
  assert.equal(cardsStore.get(oldLineId).saved, true, 'B8: text-only edit preserves saved');
  assert.equal(cardsStore.get(oldLineId).ankiAt, 4242, 'B8: text-only edit preserves ankiAt');
  assert.equal(cardsStore.get(oldLineId).mastered, true, 'B8: text-only edit preserves mastered');
  assert.equal(cardsStore.get(oldLineId).due, 999999, 'B8: text-only edit preserves schedule');
  assert.equal(cardsStore.get(oldWordId).clip?.file, 'clip-word-1_1.00-6.50.m4a', 'B8: text-only edit preserves word clip');
  const metaAfterText = ensureStore('linguaclip_review', 'meta').get(syncMeta.META_SYNC_TOMBSTONES);
  assert.equal(Object.keys(metaAfterText?.cards ?? {}).length, 0, 'B8: text-only edit writes 0 tombstones');
  const savedAfterText = await M.videoStorage.getVideoRecord('vid-edit-1');
  assert.ok(savedAfterText.subtitleText.includes('Second line corrected.'));
  assert.ok(savedAfterText.subsAt > 100, 'subsAt bumped');
  assert.equal(savedAfterText.subsBy, syncConfig.getSyncDeviceId(), 'subsBy set');

  // 6a-sync (B8 P2): concurrent sync update to another line while modal is open must NOT be clobbered on save
  {
    const syncRec = { ...rec, id: 'vid-edit-sync', subtitleText: serialized, subsAt: 100 };
    await M.fileSys.saveVideoToDB(syncRec);
    const syncedLines = [
      { id: 1, startTime: 0.5, endTime: 2.0, text: 'First line synced from phone.' },
      { id: 2, startTime: 2.5, endTime: 5.0, text: 'Second line.' },
      { id: 3, startTime: 5.5, endTime: 8.25, text: 'Third line.' },
    ];
    await M.videoStorage.updateVideoWith('vid-edit-sync', r => ({
      ...r,
      subtitleText: srt.serializeSRT(syncedLines),
      subsAt: 150,
      subsBy: 'phone-dev',
    }));
    // Modal still holds STALE `orig` (line 0 = 'First line.'), saves text edit to line 2
    const rMergeText = await M.subtitleEdit.applySubtitleLineEdit({
      record: syncRec,
      lines: orig,
      index: 2,
      nextText: 'Third line fixed.',
      nextStart: 5.5,
      nextEnd: 8.25,
      now: 700,
    });
    assert.equal(rMergeText.ok, true);
    const afterMergeText = await M.videoStorage.getVideoRecord('vid-edit-sync');
    assert.ok(afterMergeText.subtitleText.includes('First line synced from phone.'), 'B8 P2: text edit must preserve concurrent sync edit on line 0');
    assert.ok(afterMergeText.subtitleText.includes('Third line fixed.'), 'B8 P2: line 2 edit applied');

    // Sync updates line 2 again; modal with STALE `orig` saves a TIMESTAMP edit on line 1
    await M.videoStorage.updateVideoWith('vid-edit-sync', r => ({
      ...r,
      subtitleText: r.subtitleText.replace('Third line fixed.', 'Third line synced again.'),
      subsAt: (r.subsAt ?? 0) + 10,
      subsBy: 'phone-dev',
    }));
    const rMergeTime = await M.subtitleEdit.applySubtitleLineEdit({
      record: syncRec,
      lines: orig,
      index: 1,
      nextText: 'Second line shifted.',
      nextStart: 2.3,
      nextEnd: 5.2,
      now: 900,
    });
    assert.equal(rMergeTime.ok, true);
    const afterMergeTime = await M.videoStorage.getVideoRecord('vid-edit-sync');
    assert.ok(afterMergeTime.subtitleText.includes('First line synced from phone.'), 'B8 P2: timestamp edit preserves line 0 sync edit');
    assert.ok(afterMergeTime.subtitleText.includes('Third line synced again.'), 'B8 P2: timestamp edit preserves line 2 sync edit');
    assert.ok(afterMergeTime.subtitleText.includes('Second line shifted.'), 'B8 P2: timestamp edit applied');
  }

  // 6b. Timestamp edit -> REAL B1.1 remapVideoCards migrates line + word cards, preserves clip/ankiAt/mastered/note & tombstones old IDs
  const rTime = await M.subtitleEdit.applySubtitleLineEdit({
    record: savedAfterText,
    lines: rText.lines,
    index: 1,
    nextText: 'Second line shifted.',
    nextStart: 2.3,
    nextEnd: 5.2,
    now: 900,
  });
  assert.equal(rTime.ok, true);
  assert.equal(rTime.remapped, true, 'timestamp change dispatches real remap');
  assert.equal(ls.get(reviewRemap.REMAP_PENDING_KEY), undefined, 'pending remap key cleared after commit');
  const newLineId = review.lineCardId('vid-edit-1', 2.3);
  const newWordId = review.wordCardId('vid-edit-1', 2.3, 'second');
  assert.equal(cardsStore.has(oldLineId), false, 'old line card removed');
  assert.equal(cardsStore.has(oldWordId), false, 'old word card removed');
  const migratedLine = cardsStore.get(newLineId);
  const migratedWord = cardsStore.get(newWordId);
  assert.ok(migratedLine, 'remapped line card exists at new timestamp ID');
  assert.equal(migratedLine.start, 2.3);
  assert.equal(migratedLine.end, 5.2);
  assert.equal(migratedLine.text, 'Second line shifted.');
  assert.equal(migratedLine.clip?.file, 'clip-line-1_1.00-6.50.m4a', 'line clip preserved by real remapVideoCards');
  assert.equal(migratedLine.ankiAt, 4242, 'line ankiAt preserved by real remapVideoCards');
  assert.equal(migratedLine.mastered, true, 'line mastered preserved by real remapVideoCards');
  assert.equal(migratedLine.note, 'Important nuance', 'line note preserved by real remapVideoCards');
  assert.ok(migratedWord, 'remapped word card exists at new timestamp ID');
  assert.equal(migratedWord.clip?.file, 'clip-word-1_1.00-6.50.m4a', 'word clip preserved by real remapVideoCards');
  const metaStore = ensureStore('linguaclip_review', 'meta');
  const tombs = metaStore.get(syncMeta.META_SYNC_TOMBSTONES);
  assert.ok(tombs?.cards?.[oldLineId] > 0 && tombs?.cards?.[oldWordId] > 0, 'old card IDs tombstoned');
  const savedAfterTime = await M.videoStorage.getVideoRecord('vid-edit-1');
  assert.ok(savedAfterTime.subtitleText.includes('Second line shifted.'));
  assert.ok(savedAfterTime.subsAt > savedAfterText.subsAt);

  // 6c. 3-decimal abutting SRT timestamps preserved through formatEditSec without false timeChanged/overlap
  const msLines = [
    { id: 1, startTime: 0.0, endTime: 1.234, text: 'Abutting one' },
    { id: 2, startTime: 1.234, endTime: 3.567, text: 'Abutting two typo' },
    { id: 3, startTime: 3.567, endTime: 5.891, text: 'Abutting three' },
  ];
  assert.equal(M.subtitleEdit.formatEditSec(1.234), '1.234', '3-decimal ms preserved');
  assert.equal(M.subtitleEdit.formatEditSec(3.567), '3.567', '3-decimal ms preserved');
  assert.equal(M.subtitleEdit.formatEditSec(2.5), '2.50', 'exact 10ms formatted cleanly');
  const msRec = { ...rec, id: 'vid-ms-1', subtitleText: srt.serializeSRT(msLines) };
  await M.fileSys.saveVideoToDB(msRec);
  const rMsTextOnly = await M.subtitleEdit.applySubtitleLineEdit({
    record: msRec,
    lines: msLines,
    index: 1,
    nextText: 'Abutting two fixed',
    nextStart: Number(M.subtitleEdit.formatEditSec(msLines[1].startTime)),
    nextEnd: Number(M.subtitleEdit.formatEditSec(msLines[1].endTime)),
    now: 1200,
  });
  assert.equal(rMsTextOnly.ok, true, '3-decimal abutting text-only edit succeeds');
  assert.equal(rMsTextOnly.remapped, false, '3-decimal abutting text-only edit does NOT false-trigger remap');

  // 6d. Timestamp edit on deleted video record fails cleanly without leaving pending remap or tombstones
  const rDeleted = await M.subtitleEdit.applySubtitleLineEdit({
    record: { ...msRec, id: 'vid-deleted-gone' },
    lines: msLines,
    index: 1,
    nextText: 'Shift deleted',
    nextStart: 1.3,
    nextEnd: 3.5,
    now: 1300,
  });
  assert.deepEqual(rDeleted, { ok: false, error: 'outOfRange' }, 'deleted record rejected on timestamp edit');
  assert.equal(ls.get(reviewRemap.REMAP_PENDING_KEY), undefined, 'no pending remap left for deleted record');
  unsub();
}

// =========================================================================
// 7. simplifyCache ephemeral isolation (never mutates original / IDB / LS)
// =========================================================================
{
  resetStorage();
  setAiCfg();
  let fetchCalls = 0;
  globalThis.fetch = async (_url, init) => {
    fetchCalls++;
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'gpt-4o-mini', 'rewrite uses fast tier');
    return new Response(JSON.stringify({
      model: 'gpt-4o-mini',
      choices: [{ message: { content: 'He made a fast choice.' } }],
      usage: { prompt_tokens: 40, completion_tokens: 10 },
    }), { status: 200 });
  };

  const origSub = Object.freeze({ id: 7, startTime: 10, endTime: 14, text: 'He rendered an expeditious decision.' });
  const lsKeysBefore = new Set(Array.from(ls.keys()));
  const dbCountBefore = dbs.size;

  const simp1 = await simplify.simplifyLine({ recordId: 'rec-s1', lineId: origSub.id, text: origSub.text, lang: 'en' });
  assert.equal(simp1, 'He made a fast choice.');
  assert.equal(fetchCalls, 1);
  assert.equal(simplify.getSimplified('rec-s1', origSub.id, origSub.text), 'He made a fast choice.');

  // Cache hit: zero second AI call
  const simp2 = await simplify.simplifyLine({ recordId: 'rec-s1', lineId: origSub.id, text: origSub.text, lang: 'en' });
  assert.equal(simp2, 'He made a fast choice.');
  assert.equal(fetchCalls, 1, 'second call hits ephemeral memory cache');

  // Original subtitle text untouched; no IndexedDB writes; no localStorage keys besides ai_usage
  assert.equal(origSub.text, 'He rendered an expeditious decision.');
  assert.equal(dbs.size, dbCountBefore, 'simplifyCache never touches IndexedDB');
  const newLsKeys = Array.from(ls.keys()).filter(k => !lsKeysBefore.has(k) && k !== 'linguaclip_ai_usage');
  assert.deepEqual(newLsKeys, [], 'simplifyCache never persists to localStorage');

  // Editing subtitle text invalidates cache entry cleanly
  assert.equal(simplify.getSimplified('rec-s1', origSub.id, 'Edited text'), null);
  simplify.clearSimplifyCache('rec-s1');
  assert.equal(simplify.getSimplified('rec-s1', origSub.id, origSub.text), null);
}

// =========================================================================
// 8. Watch pause '?' shortcut registration
// =========================================================================
{
  const def = shortcuts.ACTION.get('watch.tutor');
  assert.ok(def, 'watch.tutor registered in shortcutActions');
  assert.deepEqual(def.def, { code: 'Slash', mod: false, shift: true }, 'watch.tutor default is ? (Shift+/)');
}

// =========================================================================
// 9. D4: Sentence card review backs render saved AI notes (`card.ai`) on desktop & mobile
// =========================================================================
{
  const { readFileSync } = await import('node:fs');
  const ReactMod = await import('react');
  const React = ReactMod.default ?? ReactMod;
  const { renderToStaticMarkup } = await import('react-dom/server');
  globalThis.__D4_REACT__ = ReactMod;
  const d4Out = join(tmpdir(), `ai-tutor-d4-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `
        export { SilentLineFace as DesktopSilentLineFace } from './components/ReviewStates.tsx';
        export { SilentLineFace as MobileSilentLineFace } from './mobile/ReviewFaces.tsx';
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'transform',
    outfile: d4Out,
    logLevel: 'error',
    plugins: [{
      name: 'd4-stubs',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-host', namespace: 'r' }));
        b.onLoad({ filter: /^react-host$/, namespace: 'r' }, () => ({
          contents: 'const R = globalThis.__D4_REACT__; export default R.default ?? R; export const { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useId, useContext, createContext, forwardRef, Fragment, createElement } = R; export const useSyncExternalStore = (sub, snap, srv) => R.useSyncExternalStore(sub, snap, srv ?? snap);',
        }));
        b.onResolve({ filter: /^react\/jsx-(?:dev-)?runtime$/ }, () => ({ path: 'react-jsx-host', namespace: 'r' }));
        b.onLoad({ filter: /^react-jsx-host$/, namespace: 'r' }, () => ({
          contents: 'const R = globalThis.__D4_REACT__; export const Fragment = R.Fragment; const make = (type, props, key) => { const { children, ...rest } = props || {}; if (key !== undefined) rest.key = key; return children === undefined ? R.createElement(type, rest) : Array.isArray(children) ? R.createElement(type, rest, ...children) : R.createElement(type, rest, children); }; export const jsx = make, jsxs = make, jsxDEV = make;',
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 't' }));
        b.onLoad({ filter: /.*/, namespace: 't' }, () => ({
          contents: 'const n = async () => null; export const invoke=n, convertFileSrc=p=>p, fetch=globalThis.fetch, listen=async()=>()=>{}, open=n, save=n, readTextFile=n, exists=n, readFile=n, homeDir=n, join=n, getCurrentWebview=n, getCurrentWindow=n, openUrl=n, revealItemInDir=n, check=n, relaunch=n, getVersion=n;',
        }));
      },
    }],
  });
  const D4 = await import(d4Out);
  const sampleCard = {
    id: 'vid-1|12.50', deck: 'line', videoId: 'vid-1', videoName: 'ep1.mp4',
    text: 'I got the hang of it.', start: 12.5, end: 15.0,
    reasons: ['saved'], saved: true, createdAt: 100,
    ai: 'get the hang of = 掌握窍门',
  };

  // Front faces must NOT spoil the note
  const deskFront = renderToStaticMarkup(React.createElement(D4.DesktopSilentLineFace, { card: sampleCard, turned: false, onLookup: () => {} }));
  const mobFront = renderToStaticMarkup(React.createElement(D4.MobileSilentLineFace, { card: sampleCard, trans: null, turned: false, onTurn: () => {} }));
  assert.ok(!deskFront.includes('掌握窍门'), 'D4: desktop silent sentence front must not show card.ai');
  assert.ok(!mobFront.includes('掌握窍门'), 'D4: mobile silent sentence front must not show card.ai');

  // Back faces MUST render card.ai using existing bg-accent-soft token
  const deskBack = renderToStaticMarkup(React.createElement(D4.DesktopSilentLineFace, { card: sampleCard, turned: true, onLookup: () => {} }));
  const mobBack = renderToStaticMarkup(React.createElement(D4.MobileSilentLineFace, { card: sampleCard, trans: null, turned: true, onTurn: () => {} }));
  assert.ok(deskBack.includes('掌握窍门') && deskBack.includes('bg-accent-soft'), 'D4: desktop SilentLineFace back must render card.ai');
  assert.ok(mobBack.includes('掌握窍门') && mobBack.includes('bg-accent-soft'), 'D4: mobile SilentLineFace back must render card.ai');

  // Desktop ReviewSession (audio sentence dictation back) & Mobile ReviewFaces Dictation back must also render card.ai
  const reviewSessionSrc = readFileSync('components/ReviewSession.tsx', 'utf8');
  assert.ok(reviewSessionSrc.includes('card.ai'), 'D4: ReviewSession.tsx must render card.ai on sentence card feedback back');
  const mobileFacesSrc = readFileSync('mobile/ReviewFaces.tsx', 'utf8');
  const dictationBlock = mobileFacesSrc.slice(mobileFacesSrc.indexOf('export const Dictation'), mobileFacesSrc.indexOf('export const SilentLineFace'));
  assert.ok(dictationBlock.includes('card.ai'), 'D4: mobile ReviewFaces.tsx Dictation back must render card.ai');
}

// =========================================================================
// 10. A9-1 / A9-2: English UI language produces localized English errors in askTutorStream
// =========================================================================
{
  const hasCjk = s => /[\u4e00-\u9fff]/.test(s);
  resetStorage();
  setAiCfg();
  ls.set('linguaclip_lang', 'en');

  // Pre-aborted askTutorStream in English
  const preAc = new AbortController();
  preAc.abort();
  await assert.rejects(
    tutor.askTutorStream({
      context: { lineText: 'Break a leg!', lang: 'en', uiLang: 'en' },
      history: [],
      question: 'What does this mean?',
      signal: preAc.signal,
    }),
    err => err instanceof AiError && err.code === 'aborted' && err.kind === 'aborted' && !hasCjk(err.message),
    'English pre-aborted tutor stream rejects with English AiError',
  );

  // HTTP 401 preserves provider detail with English message
  mockStreamImpl = async (_req, onEvent) => {
    onEvent({ type: 'error', code: 'http', status: 401, message: 'bad_key_detail' });
  };
  await assert.rejects(
    tutor.askTutorStream({
      context: { lineText: 'Break a leg!', lang: 'en', uiLang: 'en' },
      history: [],
      question: 'Explain',
    }),
    err => err instanceof AiError && err.code === 'http' && err.kind === 'http' && err.status === 401
      && err.message.includes('bad_key_detail') && !hasCjk(err.message),
    'English tutor HTTP error keeps provider detail and has no CJK',
  );

  // Post-first-token interruption keeps received deltas and emits English stream_interrupted error
  mockStreamImpl = async (_req, onEvent) => {
    onEvent({ type: 'delta', text: 'Good luck ' });
    onEvent({ type: 'error', code: 'http_fallback', message: 'SSE stream interrupted' });
  };
  const kept = [];
  await assert.rejects(
    tutor.askTutorStream({
      context: { lineText: 'Break a leg!', lang: 'en', uiLang: 'en' },
      history: [],
      question: 'Explain',
      onDelta: c => kept.push(c),
    }),
    err => err instanceof AiError && err.code === 'http' && err.kind === 'stream_interrupted' && !hasCjk(err.message),
    'English tutor mid-stream interruption has kind=stream_interrupted and no CJK',
  );
  assert.deepEqual(kept, ['Good luck '], 'received delta preserved on mid-stream interruption');
}

console.log('ai-tutor ok');
