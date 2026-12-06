// Regression tests for picture-word judging, article card dedup, Norwegian packs, Anki/vocabBrain article stripping, and schema/model rules.
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));
const state = { dbs: new Map(), ls: new Map() };
const resetEnv = () => { state.dbs.clear(); state.ls.clear(); };
const ensureStore = (dbName, storeName) => {
  let dbMap = state.dbs.get(dbName);
  if (!dbMap) { dbMap = new Map(); state.dbs.set(dbName, dbMap); }
  let st = dbMap.get(storeName);
  if (!st) { st = new Map(); dbMap.set(storeName, st); }
  return st;
};

class FakeIDBDatabase {
  constructor(name) {
    this.name = name;
    this.objectStoreNames = { contains: s => !!state.dbs.get(this.name)?.has(s) };
  }
  createObjectStore(storeName) { ensureStore(this.name, storeName); return {}; }
  transaction(storeNames) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const snapshots = new Map(names.map(s => [s, new Map(Array.from(ensureStore(this.name, s).entries(), ([k, v]) => [k, clone(v)]))]));
    const rollback = () => { const m = state.dbs.get(this.name); if (m) for (const [k, s] of snapshots) m.set(k, s); };
    const tx = {
      error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _finished: false,
      abort() { if (this._finished) return; this._finished = true; rollback(); queueMicrotask(() => this.onabort?.()); },
      _schedule(work) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        this._pending++;
        queueMicrotask(() => {
          if (this._finished) return;
          try { req.result = work(); req.onsuccess?.({ target: req }); }
          catch (e) { req.error = e; this.error = e; req.onerror?.({ target: req }); this._finished = true; rollback(); this.onerror?.(); return; }
          if (--this._pending === 0 && !this._finished) { this._finished = true; this.oncomplete?.(); }
        });
        return req;
      },
      objectStore: storeName => {
        const getMap = () => ensureStore(this.name, storeName);
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: v => tx._schedule(() => { getMap().set(v.id, clone(v)); return v.id; }),
          delete: k => tx._schedule(() => { getMap().delete(k); }),
          clear: () => tx._schedule(() => { getMap().clear(); }),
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
    queueMicrotask(() => { req.result = new FakeIDBDatabase(name); req.onupgradeneeded?.({ target: req }); req.onsuccess?.({ target: req }); });
    return req;
  },
};
globalThis.localStorage = {
  getItem: k => (state.ls.has(k) ? state.ls.get(k) : null),
  setItem: (k, v) => { state.ls.set(k, String(v)); },
  removeItem: k => { state.ls.delete(k); },
  clear: () => { state.ls.clear(); },
  key: i => Array.from(state.ls.keys())[i] ?? null,
  get length() { return state.ls.size; },
};
class FakeNode { constructor(t, s = '') { this.nodeType = t; this.textContent = s; this.childNodes = []; } }
FakeNode.TEXT_NODE = 3;
class FakeEl extends FakeNode { constructor(tag) { super(1, ''); this.tagName = tag.toUpperCase(); } getAttribute() { return null; } }
globalThis.Node = FakeNode;
globalThis.Element = FakeEl;
globalThis.DOMParser = class {
  parseFromString(html) {
    const body = new FakeEl('body');
    if (html) body.childNodes.push(new FakeNode(3, String(html)));
    return { body };
  }
};

let voiceCalls = [], ankiCalls = [];
globalThis.__packImport = async id => ({ name: `${Buffer.from(id).toString('hex').padEnd(32, '0').slice(0, 32)}.jpg`, w: 800, h: 600 });
globalThis.__dict = async (w, l) => { voiceCalls.push(`dict|${l}|${w}`); return 'none'; };
globalThis.__tts = async (w, v) => { voiceCalls.push(`tts|${v}|${w}`); return new Uint8Array([0xff, 0xfb, 0x90, 0x00]).buffer; };
globalThis.__ankiReq = async (_u, body) => JSON.stringify({ result: body.action === 'version' ? 6 : 1, error: null });

const out = join(tmpdir(), `pic-lang-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/ids.ts';",
      "export * from './utils/picture/article.ts';",
      "export * from './utils/picture/judge.ts';",
      "export * from './utils/picture/cards.ts';",
      "export * from './utils/picture/config.ts';",
      "export * from './utils/picture/packs.ts';",
      "export * from './utils/picture/store.ts';",
      "export * from './utils/picture/vision.ts';",
      "export * from './hooks/useWordMarks.ts';",
      "export * from './utils/syncMerge.ts';",
      "export * from './utils/vocabBrain.ts';",
      "export * from './utils/anki.ts';",
      "export { wordVoiceUrl, wordVoiceB64 } from './utils/wordVoice.ts';",
      "export { getAllCards, newCard, wordCardId } from './utils/review.ts';",
      "export { saveVideoToDB } from './utils/fileSystemAccess.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, a => ({
        contents: a.path === '@tauri-apps/api/core'
          ? [
              'export const invoke = (c, a) => {',
              '  if (c === "picture_pack_import") return globalThis.__packImport(a.packId);',
              '  if (c === "tts") return globalThis.__tts(a.text, a.voice);',
              '  if (c === "anki_request") { const parsed = JSON.parse(a.body); globalThis.__ankiPush(parsed); return globalThis.__ankiReq(a.url, parsed); }',
              '  return Promise.resolve(null);',
              '};',
              'export const convertFileSrc = p => p;',
            ].join('\n')
          : 'const n = async () => null; export const open=n,save=n,exists=n,readFile=n,readTextFile=n,homeDir=async()=>"/tmp",join=async(...p)=>p.join("/"),listen=async()=>()=>{},getCurrentWindow=()=>({}),getCurrentWebview=()=>({}),getVersion=async()=>"0.13.0",openUrl=n,revealItemInDir=n,check=n,relaunch=n,fetch=(...a)=>globalThis.fetch(...a);',
      }));
      b.onResolve({ filter: /\/dictVoice$/ }, a => ({ path: a.path, namespace: 'dv-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'dv-stub' }, () => ({ contents: 'export const dictVoice = (w, l) => globalThis.__dict(w, l);' }));
    },
  }],
});
globalThis.__ankiPush = b => ankiCalls.push(b);
const M = await import(out);

const droidOut = join(tmpdir(), `pic-lang-droid-${process.pid}.mjs`);
await build({
  entryPoints: ['mobile/ankiDroidExport.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: droidOut,
  logLevel: 'error',
  plugins: [{
    name: 'droid-stub',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 't' }));
      b.onLoad({ filter: /.*/, namespace: 't' }, () => ({
        contents: 'const n = async () => null; export const invoke=n,convertFileSrc=p=>p,open=n,save=n,exists=n,readFile=n,readTextFile=n,remove=n,homeDir=async()=>"/tmp",join=async(...p)=>p.join("/"),listen=async()=>()=>{},getCurrentWindow=()=>({}),getCurrentWebview=()=>({}),getVersion=async()=>"0.13.0",openUrl=n,revealItemInDir=n,check=n,relaunch=n,fetch=(...a)=>globalThis.fetch(...a);',
      }));
      b.onResolve({ filter: /platform\/wordPlatform$/ }, () => ({ path: join(process.cwd(), 'mobile/platform/wordPlatform.android.ts') }));
      b.onResolve({ filter: /\/dictVoice$/ }, a => ({ path: a.path, namespace: 'd' }));
      b.onLoad({ filter: /.*/, namespace: 'd' }, () => ({ contents: 'export const dictVoice = (...a) => globalThis.__droidDict(...a);' }));
    },
  }],
});
const D = await import(droidOut);

let passed = 0;
async function runTest(name, fn) {
  resetEnv();
  M.resetVocabCache?.();
  voiceCalls = [];
  ankiCalls = [];
  await fn();
  passed++;
}

// 1. Mixed-version sync card ID compatibility (desktop article card vs old bare mobile card)
await runTest('Blocking #1: addPictureCard keeps bare-word cardId and mergeSnapshots produces zero duplicates', async () => {
  const src = { id: M.newPictureId('de'), name: 'Wohnzimmer', lang: 'de' };
  const newCard = await M.addPictureCard(src, { slot: 0, word: 'Tisch', article: 'der', meaning: '桌子', box: [10, 10, 90, 90] });
  assert.ok(newCard);
  assert.equal(newCard.word, 'der Tisch');
  assert.equal(newCard.id, M.wordCardId(src.id, 0, 'Tisch'));

  // Simulate older mobile build adding the exact same slot as bare word "Tisch"
  const oldMobileCard = M.newCard({
    id: `${src.id}|0.00|w|tisch`,
    deck: 'word',
    videoId: src.id,
    videoName: 'Wohnzimmer',
    text: 'Der Tisch.',
    start: 0,
    end: 0,
    word: 'Tisch',
    definition: '桌子',
    example: '',
  }, 'lookup', 100);
  const mkSnap = (devId, platform, card) => ({
    v: 1, devId, platform, ownDir: '', exportedAt: 200, lastMergedAt: 0,
    videos: [], cards: [card], cardMeta: { [card.id]: { bornAt: card.createdAt || 100 } },
    tombstones: { videos: {}, cards: {} }, daysDev: {}, positions: {}, posAt: {},
  });
  const baseSnap = mkSnap('dev-a', 'android', oldMobileCard);
  const deskSnap = mkSnap('dev-b', 'mac', newCard);
  const merged = M.mergeSnapshots(baseSnap, [deskSnap], {
    localPlatform: 'android', localOwnDir: '', now: 300, initialized: true, lastSyncAt: 0,
  });
  const slotCards = merged.snapshot.cards.filter(c => c.videoId === src.id && c.start === 0);
  assert.equal(slotCards.length, 1, 'mixed old/new picture slot cards must merge into 1 card');
});

// 2. Number + accent separation, symmetric indefinite expectedArticle, alt variant lock, Norwegian genders, combining marks
await runTest('Blocking #2/#3/#4 & General #1: judgePictureAnswer handles number+accent, alt variants, Norwegian en/ei/et, combining marks', async () => {
  const sofa = { word: 'Sofa', article: 'das', pos: 'n.n.' };
  assert.equal(M.judgePictureAnswer('die Sofas', sofa, 'de').verdict, 'right');
  assert.deepEqual(M.judgePictureAnswer('das Sofas', sofa, 'de'), { verdict: 'near', reason: 'article', expectedArticle: 'das', targetWord: 'Sofa' });

  const lampara = { word: 'lámpara', article: 'la', pos: 'n.f.' };
  const lasLamparas = M.judgePictureAnswer('las lamparas', lampara, 'es');
  assert.equal(lasLamparas.verdict, 'near');
  assert.equal(lasLamparas.reason, 'accent');
  assert.equal(lasLamparas.expectedArticle, undefined, 'correct plural article with accent diff must not demand la');

  const cafe = { word: 'café', article: 'le', pos: 'n.m.' };
  assert.equal(M.judgePictureAnswer('les cafes', cafe, 'fr').reason, 'accent');
  assert.equal(M.judgePictureAnswer('le cafes', cafe, 'fr').reason, 'both');

  // Manually edited indefinite article accepts matching definite & indefinite
  assert.equal(M.judgePictureAnswer('la table', { word: 'table', article: 'une', pos: 'n.f.' }, 'fr').verdict, 'right');
  assert.equal(M.judgePictureAnswer('le tapis', { word: 'tapis', article: 'un', pos: 'n.m.' }, 'fr').verdict, 'right');

  // Spelling/inflection variants in alts cannot bypass primary article check
  const noShirt = { word: 'T-skjorte', article: 'ei', pos: 'n.', alts: ['t skjorte'] };
  assert.equal(M.judgePictureAnswer('et T-skjorte', noShirt, 'no').verdict, 'near');
  const esScissors = { word: 'tijeras', article: 'las', pos: 'n.f.pl.', alts: ['tijera'] };
  assert.equal(M.judgePictureAnswer('los tijeras', esScissors, 'es').verdict, 'near');
  assert.equal(M.judgePictureAnswer('la tijera', esScissors, 'es').verdict, 'right');

  // Fixed Norwegian pack items
  const parkNo = M.buildPackItems('park', 'no', 'zh');
  assert.equal(parkNo[2].word, 'fontene');
  assert.equal(parkNo[2].article, 'en');
  assert.equal(M.judgePictureAnswer('en fontene', parkNo[2], 'no').verdict, 'right');
  const deskNo = M.buildPackItems('desk', 'no', 'zh');
  assert.equal(deskNo[1].article, 'en');
  const clsNo = M.buildPackItems('classroom', 'no', 'zh');
  assert.match(clsNo[9].sentence, /^Ei lita grønn plante /);

  // English "the café" highlights é (index 7), not 'c', and uncomposed combining mark does not count as right
  const enCafe = M.judgePictureAnswer('the cafe', { word: 'the café' }, 'en');
  assert.equal(enCafe.verdict, 'near');
  assert.deepEqual(enCafe.accentMarks, [false, false, false, false, false, false, false, true]);
  assert.equal(M.judgePictureAnswer('a\u0331', { word: 'a' }, 'en').verdict, 'near');
});

// 3. Anki desktop & Android bare word voice/sentence matching + wordVoice + vocabBrain deleted-scene & backfill
await runTest('Blocking #5/#6 & General #2: Anki/AnkiDroid/wordVoice/vocabBrain strip articles and resolve img-<lang>- IDs', async () => {
  // Desktop addNote keeps der Tisch in Word while bolding Tisch in Sentence
  await M.addNote('http://127.0.0.1:8765', {
    deckName: 'De',
    modelName: 'Basic',
    fieldMapping: { Sentence: 'sentence', Word: 'word' },
  }, {
    sentence: 'Auf dem Tisch steht eine Lampe.',
    videoName: 'Zimmer',
    timestamp: '',
    word: 'der Tisch',
    matchWord: 'Tisch',
  });
  const note = ankiCalls[0].params.note;
  assert.equal(note.fields.Word, 'der Tisch');
  assert.equal(note.fields.Sentence, 'Auf dem <b>Tisch</b> steht eine Lampe.');

  // AnkiDroid buildNoteFields highlights both Tisch and elided French L'écharpe
  const deFields = D.buildNoteFields(M.newCard({
    id: 'img-de-1|0.00|w|tisch', deck: 'word', videoId: 'img-de-1', videoName: 'Zimmer',
    text: 'Auf dem Tisch.', start: 0, end: 0, word: 'der Tisch', definition: '桌子', example: '',
  }, 'lookup', 1));
  assert.match(deFields[0], /<b>Tisch<\/b>/);
  assert.equal(deFields[3], 'der Tisch');

  const frFields = D.buildNoteFields(M.newCard({
    id: 'img-fr-1|0.00|w|écharpe', deck: 'word', videoId: 'img-fr-1', videoName: 'Garde',
    text: "L'écharpe est bleue.", start: 0, end: 0, word: "l'écharpe", definition: '围巾', example: '',
  }, 'lookup', 1));
  assert.match(frFields[0], /<b>L'écharpe<\/b>/);

  // wordVoiceUrl / wordVoiceB64 strip articles on de & no
  const deId = M.newPictureId('de');
  const noId = M.newPictureId('no');
  await M.wordVoiceUrl('der Tisch', deId, 2000);
  await M.wordVoiceB64('ei seng', noId, 2000);
  assert.ok(voiceCalls.includes('dict|de|Tisch'));
  assert.ok(voiceCalls.includes('dict|no|seng'));
  assert.equal(voiceCalls.some(v => v.includes('der Tisch') || v.includes('ei seng')), false);

  // AnkiDroid export passes bare "Tisch" to getWordVoiceBytes
  const droidVoiceSeen = [];
  globalThis.__droidDict = async w => { droidVoiceSeen.push(w); return new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20]).buffer; };
  const origWin = globalThis.window;
  globalThis.window = {
    LinguaAndroid: {
      isAvailable: () => true,
      call(reqId, method, argsJson) {
        queueMicrotask(() => {
          const args = argsJson ? JSON.parse(argsJson) : {};
          const res = method === 'anki.status' ? { installed: true, permitted: true, apiAvailable: true }
            : method === 'anki.ensureModel' ? { modelId: 1 }
            : method === 'anki.ensureDeck' ? { deckId: 10 }
            : method === 'anki.addMedia' ? { ref: `[sound:${args.preferredName}.wav]`, fileName: `${args.preferredName}.wav` }
            : method === 'anki.addNote' ? { noteId: 1 }
            : { deleted: true };
          globalThis.window.__lcAndroidResolve(reqId, true, JSON.stringify(res));
        });
      },
    },
  };
  try {
    const c = M.newCard({
      id: `${deId}|0.00|w|tisch`, deck: 'word', videoId: deId, videoName: 'Zimmer',
      text: 'Der Tisch.', start: 0, end: 0, word: 'der Tisch', definition: '桌子',
    }, 'lookup', 1);
    const store = new Map([[c.id, c]]);
    await D.exportToAnkiDroid([c], undefined, {
      getVideos: async () => [],
      getAllCards: async () => [c],
      getCard: async id => store.get(id) ?? null,
      markSent: async () => {},
      writeTempVoice: async (_b, ext, f) => `/tmp/${f}.${ext}`,
    });
    assert.deepEqual(droidVoiceSeen, ['Tisch']);
  } finally {
    globalThis.window = origWin;
  }

  // vocabBrain migration records bare lemma 'tisch' even when video record is deleted and text is short
  const gonePicId = M.newPictureId('de');
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('linguaclip_review');
    r.onupgradeneeded = e => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('cards')) d.createObjectStore('cards');
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = rej;
  });
  await new Promise(res => {
    const tx = db.transaction(['cards'], 'readwrite');
    tx.objectStore('cards').put(M.newCard({
      id: `${gonePicId}|0.00|w|tisch`, deck: 'word', videoId: gonePicId, videoName: 'Gone',
      text: 'der Tisch', start: 0, end: 0, word: 'der Tisch', definition: '桌子',
    }, 'lookup', 10));
    tx.oncomplete = res;
  });
  await M.ensureVocabMigrated();
  const deMap = await M.getVocabMap('de');
  assert.equal(deMap.tisch?.[0], 2, 'deleted picture card resolves de via img-de- and lemmatizes bare tisch');
  assert.equal('der tisch' in deMap, false, 'article must not enter vocabBrain');
});

// 4. Schema, Doubao regex boundaries, and existing pack English UI backfill
await runTest('General #4/#5/#6: detectResponseSchema, autoBoxFormat boundaries, and openOrCreatePack English backfill', async () => {
  assert.equal('article' in M.detectResponseSchema('en').properties.items.items.properties, false);
  assert.equal('article' in M.detectResponseSchema('ja').properties.items.items.properties, false);
  assert.equal('article' in M.detectResponseSchema('de').properties.items.items.properties, true);
  assert.equal('article' in M.detectResponseSchema('no').properties.items.items.properties, true);

  assert.equal(M.autoBoxFormat('doubao-seedance-1-0-pro', 'openai'), 'yxyx-1000');
  assert.equal(M.autoBoxFormat('doubao-seededit-3-0-i2i', 'openai'), 'yxyx-1000');
  assert.equal(M.autoBoxFormat('doubao-seed-1-6-250615', 'openai'), 'xyxy-1000');
  assert.equal(M.autoBoxFormat('doubao-vision-pro-32k', 'openai'), 'xyxy-1000');

  // Seed legacy French pack with empty meanings and 1 customized slot word
  const legacyId = M.newPictureId('fr');
  await M.saveVideoToDB({
    id: legacyId,
    displayName: 'Kitchen',
    videoFileName: '',
    videoPath: '',
    subtitleFileName: '',
    subtitleText: '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 0,
    completionRate: 0,
    dateAdded: 1,
    lastPracticed: 1,
    totalPracticeTime: 0,
    lang: 'fr',
    mediaKind: 'image',
    picture: {
      image: '0123456789abcdef0123456789abcdef.jpg',
      level: 'daily',
      rev: 2,
      nextSlot: 2,
      pack: 'kitchen',
      items: [
        { slot: 0, word: 'réfrigérateur', article: 'le', meaning: '', box: [10, 10, 90, 90] },
        { slot: 1, word: 'custom-word', article: 'le', meaning: '', box: [10, 10, 90, 90] },
      ],
    },
  });
  const reopened = await M.openOrCreatePack('kitchen', 'fr', { uiLang: 'en' });
  assert.equal(reopened.created, false);
  assert.equal(reopened.record.picture.rev, 2, 'backfill must not bump user rev');
  assert.equal(reopened.record.picture.items[0].meaning, 'refrigerator', 'unmodified slot backfilled with English word');
  assert.equal(reopened.record.picture.items[1].meaning, '', 'customized slot left untouched');
});

// 5. Round 2 fixes: duplicate-article card ID sync, French elision, inflected alts, alt lookup saving, direct backfill
await runTest('Round 2 fixes: mixed dup-article sync, Fr elision, rideaux/Banane alts, alt lookup save, direct backfill', async () => {
  // Fix 1: manual item with word="der Tisch" and article="der" shares same ID as older mobile bare word "der Tisch"
  const deSrc = { id: M.newPictureId('de'), name: 'Zimmer', lang: 'de' };
  const dupDesk = await M.addPictureCard(deSrc, { slot: 1, word: 'der Tisch', article: 'der', meaning: '桌子', box: [10, 10, 90, 90] });
  assert.ok(dupDesk);
  assert.equal(dupDesk.id, M.wordCardId(deSrc.id, 1, 'der Tisch'));
  const oldMobDup = M.newCard({
    id: `${deSrc.id}|1.00|w|der tisch`, deck: 'word', videoId: deSrc.id, videoName: 'Zimmer',
    text: 'Der Tisch.', start: 1, end: 1, word: 'der Tisch', definition: '桌子', example: '',
  }, 'lookup', 100);
  const dupMerged = M.mergeSnapshots(
    { v: 1, devId: 'a', platform: 'android', ownDir: '', exportedAt: 200, lastMergedAt: 0, videos: [], cards: [oldMobDup], cardMeta: { [oldMobDup.id]: { bornAt: 100 } }, tombstones: { videos: {}, cards: {} }, daysDev: {}, positions: {}, posAt: {} },
    [{ v: 1, devId: 'b', platform: 'mac', ownDir: '', exportedAt: 200, lastMergedAt: 0, videos: [], cards: [dupDesk], cardMeta: { [dupDesk.id]: { bornAt: 100 } }, tombstones: { videos: {}, cards: {} }, daysDev: {}, positions: {}, posAt: {} }],
    { localPlatform: 'android', localOwnDir: '', now: 300, initialized: true, lastSyncAt: 0 },
  );
  assert.equal(dupMerged.snapshot.cards.filter(c => c.videoId === deSrc.id && c.start === 1).length, 1);

  // Fix 2: French elision rules on plural->singular & une/h aspiré
  const kitchenFr = M.buildPackItems('kitchen', 'fr', 'zh');
  const frBananas = kitchenFr.find(it => it.word === 'bananes');
  assert.ok(frBananas);
  assert.equal(M.judgePictureAnswer("l'banane", frBananas, 'fr').verdict, 'near');
  assert.equal(M.judgePictureAnswer('la banane', frBananas, 'fr').verdict, 'right');
  const uneArmoire = { word: 'armoire', article: 'une', pos: 'n.f.' };
  assert.equal(M.judgePictureAnswer("l'armoire", uneArmoire, 'fr').verdict, 'right');
  assert.equal(M.judgePictureAnswer('la armoire', uneArmoire, 'fr').verdict, 'near');
  assert.equal(M.judgePictureAnswer("l'hibou", { word: 'hibou', article: 'le', pos: 'n.m.' }, 'fr').verdict, 'near');

  // Fix 3: Inflected alts inherit primary article rules while real synonyms stay free
  const bedroomFr = M.buildPackItems('bedroom', 'fr', 'zh');
  const frRideau = bedroomFr.find(it => it.word === 'rideau');
  assert.ok(frRideau);
  assert.equal(M.judgePictureAnswer('la rideaux', frRideau, 'fr').verdict, 'near');
  assert.equal(M.judgePictureAnswer('les rideaux', frRideau, 'fr').verdict, 'right');
  const kitchenDe = M.buildPackItems('kitchen', 'de', 'zh');
  const deBananas = kitchenDe.find(it => it.word === 'Bananen');
  assert.ok(deBananas);
  assert.equal(M.judgePictureAnswer('das Banane', deBananas, 'de').verdict, 'near');
  assert.equal(M.judgePictureAnswer('die Banane', deBananas, 'de').verdict, 'right');
  assert.equal(M.judgePictureAnswer('Banane', deBananas, 'de').verdict, 'right');
  const livingDe = M.buildPackItems('living-room', 'de', 'zh');
  const deSofa = livingDe.find(it => it.word === 'Sofa');
  assert.equal(M.judgePictureAnswer('die Couch', deSofa, 'de').verdict, 'right');
  assert.equal(M.judgePictureAnswer('kateter', { word: 'catéter', article: 'el', pos: 'n.m.', alts: ['kateter'] }, 'es').verdict, 'right');

  // Fix 4: Looking up revealed alt ("siège") does not show or overwrite primary ("chaise") slot card
  const frId = M.newPictureId('fr');
  assert.equal(await M.keepPictureLookupWord({
    videoId: frId, videoName: 'Bedroom', slot: 0, slotWord: 'chaise', word: 'chaise', article: 'la', definition: 'chair', lang: 'fr',
  }), 'saved');
  assert.equal(await M.findWordMarkCard({ videoId: frId, start: 0, slotWord: 'chaise' }, 'siège'), null);
  assert.equal(await M.keepPictureLookupWord({
    videoId: frId, videoName: 'Bedroom', slot: 0, slotWord: 'chaise', word: 'siège', definition: 'seat', lang: 'fr',
  }), 'saved');
  const frCards = (await M.getAllCards()).filter(c => c.videoId === frId);
  assert.equal(frCards.length, 2);
  assert.equal(frCards.find(c => c.word === 'la chaise')?.definition, 'chair');
  assert.equal(frCards.find(c => c.word === 'siège')?.definition, 'seat');

  // Fix 5: Direct backfillPackItems works without openOrCreatePack (Home shelf path)
  const shelfId = M.newPictureId('fr');
  const shelfRec = {
    id: shelfId, displayName: 'Kitchen', videoFileName: '', videoPath: '', subtitleFileName: '', subtitleText: '',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 0, completionRate: 0, dateAdded: 1, lastPracticed: 1,
    totalPracticeTime: 0, lang: 'fr', mediaKind: 'image',
    picture: { image: '0123456789abcdef0123456789abcdef.jpg', level: 'daily', rev: 4, nextSlot: 2, pack: 'kitchen',
      items: [{ slot: 0, word: 'réfrigérateur', article: 'le', meaning: '', box: [10, 10, 90, 90] }, { slot: 1, word: 'perso', article: 'le', meaning: '', box: [10, 10, 90, 90] }] },
  };
  await M.saveVideoToDB(shelfRec);
  const direct = await M.backfillPackItems(shelfRec, 'en');
  assert.ok(direct);
  assert.equal(direct.picture.rev, 4);
  assert.equal(direct.picture.items[0].meaning, 'refrigerator');
  assert.equal(direct.picture.items[1].meaning, '');
  assert.equal((await M.getPictureRecord(shelfId)).picture.items[0].meaning, 'refrigerator');

  // Old German pack records (created before articles) get `article` backfilled, even on Chinese UI; user-renamed words untouched.
  const deId = M.newPictureId('de');
  const deRec = {
    ...shelfRec, id: deId, lang: 'de',
    picture: { ...shelfRec.picture, pack: 'bedroom', rev: 7,
      items: [{ slot: 0, word: 'Bett', meaning: '床', box: [10, 10, 90, 90] }, { slot: 1, word: 'Polster', meaning: '枕头', box: [10, 10, 90, 90] }] },
  };
  await M.saveVideoToDB(deRec);
  const deFilled = await M.backfillPackItems(deRec, 'zh');
  assert.ok(deFilled);
  assert.equal(deFilled.picture.rev, 7);
  assert.equal(deFilled.picture.items[0].article, 'das');
  assert.equal(deFilled.picture.items[0].meaning, '床');
  assert.equal(deFilled.picture.items[1].article, undefined);
  assert.equal(await M.backfillPackItems(deFilled, 'zh'), null);

  // French: old item had the generic pack pos `n.` → upgraded to gendered `n.f.` with the article; a user-cleared article ('') stays cleared.
  const frOldId = M.newPictureId('fr');
  const frItem = { slot: 9, word: 'armoire', meaning: '衣柜', pos: 'n.', box: [10, 10, 90, 90] };
  const frRec = { ...shelfRec, id: frOldId, lang: 'fr', picture: { ...shelfRec.picture, pack: 'bedroom', rev: 3, items: [frItem] } };
  await M.saveVideoToDB(frRec);
  const frFilled = await M.backfillPackItems(frRec, 'zh');
  assert.equal(frFilled.picture.items[0].article, "l'");
  assert.equal(frFilled.picture.items[0].pos, 'n.f.');
  const frCleared = { ...frRec, id: M.newPictureId('fr'), picture: { ...frRec.picture, items: [{ ...frItem, article: '' }] } };
  await M.saveVideoToDB(frCleared);
  const frClearedOut = await M.backfillPackItems(frCleared, 'zh');
  assert.equal(frClearedOut.picture.items[0].article, '', 'user-cleared article is never refilled');
  assert.equal(frClearedOut.picture.items[0].pos, 'n.f.');
  assert.equal(await M.backfillPackItems(frClearedOut, 'zh'), null);
  // Already article-filled by the previous build but pos still `n.` → pos upgraded alone.
  const frPrev = { ...frRec, id: M.newPictureId('fr'), picture: { ...frRec.picture, items: [{ ...frItem, article: "l'" }] } };
  await M.saveVideoToDB(frPrev);
  const frPrevFilled = await M.backfillPackItems(frPrev, 'zh');
  assert.equal(frPrevFilled.picture.items[0].pos, 'n.f.');
  assert.equal(frPrevFilled.picture.items[0].article, "l'");
  assert.equal(await M.backfillPackItems(frPrevFilled, 'zh'), null);
});

console.log(`test-picture-lang: ${passed} passed`);
