/**
 * Behavioral tests for Picture-Word A1–A3:
 * - A1: 12 built-in packs (assets, tauri resources config, 5 languages, zh/en UI meanings, dedup by pack+lang)
 * - A2: img-<lang>- prefix language resolution in deckLang & wordVoice, orphan card cleanup skips img- cards
 * - A3: picture record CRUD & transactional edits (utils/picture/store.ts) and addPictureCard (utils/picture/cards.ts)
 *
 * Run with: node test-picture-store.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

// --- Minimal transactional in-memory IndexedDB + localStorage harness ---
const state = { dbs: new Map(), ls: new Map(), failReviewPut: false };
const resetEnv = () => { state.dbs.clear(); state.ls.clear(); state.failReviewPut = false; };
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
    const snapshots = new Map();
    for (const sName of names) {
      const st = ensureStore(this.name, sName);
      snapshots.set(sName, new Map(Array.from(st.entries(), ([k, v]) => [k, clone(v)])));
    }
    const rollback = () => {
      const dbMap = state.dbs.get(this.name);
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
        const getMap = () => state.dbs.get(this.name).get(storeName);
        return {
          get: k => tx._schedule(() => clone(getMap().get(k))),
          getAll: () => tx._schedule(() => Array.from(getMap().values(), clone)),
          put: v => tx._schedule(() => {
            if (this.name === 'linguaclip_review' && storeName === 'cards' && state.failReviewPut) {
              throw new Error('Simulated review DB write failure');
            }
            getMap().set(v.id, clone(v));
            return v.id;
          }),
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
    queueMicrotask(() => {
      req.result = new FakeIDBDatabase(name);
      req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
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

// Stub Tauri IPC & dictVoice for behavioral tests (zero real network/IPC)
let packImportCalls = [], voiceCalls = [];
globalThis.__packImport = async packId => {
  packImportCalls.push(packId);
  const hex = Buffer.from(`pack:${packId}`).toString('hex').padEnd(32, '0').slice(0, 32);
  return { name: `${hex}.jpg`, w: 1024, h: 682 };
};
globalThis.__dict = async (word, lang) => { voiceCalls.push(`dict|${lang}|${word}`); return 'none'; };
globalThis.__tts = async (word, voice) => { voiceCalls.push(`tts|${voice}|${word}`); return new Uint8Array([0xff, 0xfb, 0x90, 0x00]).buffer; };

const out = join(tmpdir(), `picture-store-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/ids.ts';",
      "export * from './utils/picture/boxes.ts';",
      "export * from './utils/picture/store.ts';",
      "export * from './utils/picture/cards.ts';",
      "export * from './utils/picture/packs.ts';",
      "export { cardLangs, videoLang } from './utils/deckLang.ts';",
      "export { wordVoiceUrl, wordVoiceB64 } from './utils/wordVoice.ts';",
      "export { getAllCards, getCard, orphanCards, wordCardId, addWord, newCard } from './utils/review.ts';",
      "export { getAllVideoRecords, getVideoRecord } from './utils/videoStorage.ts';",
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
    name: 'stub-tauri-and-voice',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, a => {
        if (a.path === '@tauri-apps/api/core') {
          return {
            contents: [
              'export const invoke = (cmd, args) => {',
              '  if (cmd === "picture_pack_import") return globalThis.__packImport(args.packId);',
              '  if (cmd === "tts") return globalThis.__tts(args.text, args.voice);',
              '  return Promise.resolve(null);',
              '};',
              'export const convertFileSrc = p => p;',
            ].join('\n'),
          };
        }
        return {
          contents: [
            'export const open = async () => null;',
            'export const save = async () => null;',
            'export const exists = async () => false;',
            'export const readFile = async () => new Uint8Array();',
            'export const readTextFile = async () => "";',
            'export const homeDir = async () => "/tmp";',
            'export const join = async (...p) => p.join("/");',
            'export const listen = async () => () => {};',
            'export const getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: async () => {} });',
            'export const getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} });',
            'export const getVersion = async () => "0.13.0";',
            'export const openUrl = async () => {};',
            'export const revealItemInDir = async () => {};',
            'export const check = async () => null;',
            'export const relaunch = async () => {};',
            'export const fetch = (...a) => globalThis.fetch(...a);',
          ].join('\n'),
        };
      });
      b.onResolve({ filter: /\/dictVoice$/ }, a => ({ path: a.path, namespace: 'voice-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'voice-stub' }, () => ({
        contents: 'export const dictVoice = (word, lang) => globalThis.__dict(word, lang);',
      }));
    },
  }],
});

const M = await import(out);
let passed = 0;
async function test(name, fn) {
  resetEnv();
  packImportCalls = [];
  voiceCalls = [];
  await fn();
  passed++;
}

// --- A1: Built-in packs catalog, bundled assets, 5 languages, zh/en UI, deduplication ---

await test('A1: 12 built-in packs exist on disk as valid compact JPEGs and are bundled in tauri.conf.json', async () => {
  const packs = M.listPacks();
  assert.equal(packs.length, 12);
  const ids = packs.map(p => p.id);
  for (const expected of ['bedroom', 'kitchen', 'bathroom', 'living-room', 'classroom', 'supermarket', 'fruit', 'wardrobe', 'desk', 'park', 'zoo', 'transport']) {
    assert.ok(ids.includes(expected), `missing pack ${expected}`);
  }
  for (const p of packs) {
    assert.ok(p.titleZh.length > 0 && p.titleEn.length > 0);
    assert.ok(p.itemCount >= 10, `pack ${p.id} should have >=10 items`);
    assert.equal(p.previewUrl, `/picture-packs/${p.id}.jpg`);
    const filePath = join(process.cwd(), 'public', 'picture-packs', `${p.id}.jpg`);
    assert.ok(existsSync(filePath), `missing pack asset ${filePath}`);
    const stat = statSync(filePath);
    assert.ok(stat.size > 10_000 && stat.size < 1_000_000, `pack ${p.id} size ${stat.size} out of bounds`);
    const head = readFileSync(filePath).subarray(0, 2);
    assert.equal(head[0], 0xff);
    assert.equal(head[1], 0xd8);
  }
  const conf = JSON.parse(readFileSync(join(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(conf.bundle?.resources?.['../public/picture-packs/*.jpg'], 'picture-packs/');
});

await test('A1: all 12 packs × 6 languages (incl. Norwegian) produce valid slots, articles, and zh/en UI meanings', async () => {
  assert.deepEqual([...M.PACK_LANGS], ['en', 'ja', 'fr', 'de', 'es', 'no']);
  assert.equal(M.isPackLang('ko'), false);
  assert.equal(M.isPackLang('no'), true);

  for (const p of M.listPacks()) {
    const enBase = M.buildPackItems(p.id, 'en', 'en');
    for (const lang of M.PACK_LANGS) {
      const zhItems = M.buildPackItems(p.id, lang, 'zh');
      const enItems = M.buildPackItems(p.id, lang, 'en');
      assert.equal(zhItems.length, p.itemCount);
      assert.equal(enItems.length, p.itemCount);
      zhItems.forEach((it, idx) => {
        assert.equal(it.slot, idx);
        assert.ok(it.word.length > 0);
        assert.ok(it.meaning.length > 0, `${p.id}/${lang}[${idx}] should have zh meaning on zh UI`);
        assert.equal(M.validBox(it.box), true, `${p.id}/${lang}[${idx}] has invalid box`);
        if (lang === 'en' || lang === 'ja') {
          assert.equal(it.article, undefined, `${p.id}/${lang}[${idx}] must not have article`);
        } else if (lang === 'no') {
          if (it.pos === 'n.pl.') {
            assert.equal(it.article, undefined, `${p.id}/no[${idx}] plural omits article`);
          } else {
            assert.ok(['en', 'ei', 'et'].includes(it.article), `${p.id}/no[${idx}] invalid ar ${it.article}`);
          }
        } else {
          assert.ok(typeof it.article === 'string' && it.article.length > 0, `${p.id}/${lang}[${idx}] missing article`);
          assert.ok(typeof it.pos === 'string' && it.pos.startsWith('n.'), `${p.id}/${lang}[${idx}] missing gendered pos`);
        }
      });
      enItems.forEach((it, idx) => {
        assert.equal(it.slot, idx);
        const expectedEn = lang === 'en' ? '' : enBase[idx].word;
        assert.equal(it.meaning, expectedEn, `${p.id}/${lang}[${idx}] meaning mismatch on en UI`);
        assert.equal(it.sentenceMeaning, undefined, `${p.id}/${lang}[${idx}] sentenceMeaning must be omitted on en UI`);
      });
    }
  }
  assert.throws(() => M.buildPackItems('kitchen', 'ko', 'zh'));
  assert.throws(() => M.buildPackItems('nonexistent-pack', 'en', 'zh'));
});

await test('A1: each of the 6 languages creates an independent pack record and re-creating returns existing id', async () => {
  const createdIds = new Map();
  for (const lang of M.PACK_LANGS) {
    const first = await M.openOrCreatePack('kitchen', lang, { uiLang: 'zh' });
    assert.equal(first.created, true);
    assert.equal(first.id, first.record.id);
    assert.equal(M.isPictureId(first.id), true);
    assert.equal(M.langFromPictureId(first.id), lang);
    assert.equal(first.record.lang, lang);
    assert.equal(first.record.mediaKind, 'image');
    assert.equal(first.record.subtitleText, '');
    assert.equal(first.record.videoPath, '');
    assert.equal(first.record.displayName, '厨房');
    assert.equal(first.record.picture.pack, 'kitchen');
    assert.equal(first.record.picture.level, 'daily');
    assert.equal(first.record.picture.rev, 0);
    assert.equal(first.record.picture.nextSlot, first.record.picture.items.length);
    assert.match(first.record.picture.image, /^[0-9a-f]{32}\.jpg$/);
    assert.equal(first.record.picture.items[0].slot, 0);
    createdIds.set(lang, first.id);
  }
  assert.equal(new Set(createdIds.values()).size, 6, '6 languages produce 6 distinct records');
  assert.equal(packImportCalls.length, 6);

  // Repeating openOrCreatePack for every language returns the exact existing id without importing again
  for (const lang of M.PACK_LANGS) {
    const again = await M.openOrCreatePack('kitchen', lang, { uiLang: 'zh' });
    assert.equal(again.created, false);
    assert.equal(again.id, createdIds.get(lang));
  }
  assert.equal(packImportCalls.length, 6, 'duplicate open must not re-import pack image');
  assert.equal((await M.getAllVideoRecords()).length, 6);

  // Concurrent double-click on same pack+lang creates only one record
  const [a, b] = await Promise.all([
    M.openOrCreatePack('bedroom', 'en', { uiLang: 'en' }),
    M.openOrCreatePack('bedroom', 'en', { uiLang: 'en' }),
  ]);
  assert.equal(a.id, b.id);
  assert.equal(a.record.displayName, 'Bedroom');
  assert.equal(a.record.picture.items[0].meaning, '');
  assert.equal((await M.getAllVideoRecords()).length, 7);
});

// --- A2: Prefix language detection & orphan cleanup ---

await test('A2: single img-en-... card (kettle) with no record resolves to en in cardLangs and wordVoice', async () => {
  const vid = M.newPictureId('en');
  const kettleCard = M.newCard({
    id: M.wordCardId(vid, 3, 'kettle'),
    deck: 'word',
    videoId: vid,
    videoName: '厨房',
    text: 'kettle',
    start: 3,
    end: 3,
    word: 'kettle',
    definition: '水壶',
    example: '',
  }, 'lookup');

  const langs = M.cardLangs([kettleCard], []);
  assert.equal(langs.get(kettleCard.id), 'en');

  // Also test other languages + unknown future prefix
  const jaCard = M.newCard({ id: 'img-ja-1|0.00|w|a', deck: 'word', videoId: 'img-ja-1', videoName: 'x', text: 'abc', start: 0, end: 0, word: 'abc' }, 'lookup');
  const frCard = M.newCard({ id: 'img-fr-1|0.00|w|a', deck: 'word', videoId: 'img-fr-1', videoName: 'x', text: 'kettle', start: 0, end: 0, word: 'kettle' }, 'lookup');
  const koCard = M.newCard({ id: 'img-ko-1|0.00|w|a', deck: 'word', videoId: 'img-ko-1', videoName: 'x', text: 'kettle', start: 0, end: 0, word: 'kettle' }, 'lookup');
  const multi = M.cardLangs([jaCard, frCard, koCard], []);
  assert.equal(multi.get(jaCard.id), 'ja');
  assert.equal(multi.get(frCard.id), 'fr');
  assert.equal(multi.get(koCard.id), 'other');

  // wordVoiceUrl with no record in DB resolves language from img-en- prefix
  const url = await M.wordVoiceUrl('kettle', vid, 2000);
  assert.ok(typeof url === 'string' && url.startsWith('blob:'));
  assert.ok(voiceCalls.includes('dict|en|kettle'));
  assert.ok(voiceCalls.includes('tts|en-US-JennyNeural|kettle'));

  // Non-picture missing record still returns null
  const missing = await M.wordVoiceUrl('kettle', 'regular-missing-video', 2000);
  assert.equal(missing, null);
});

await test('A2: findOrphanCards skips img- cards while still reporting regular orphan video cards', async () => {
  const picId = M.newPictureId('en');
  await M.addWord({ videoId: picId, videoName: 'Kitchen', text: 'A silver kettle.', start: 3, end: 3 }, 'kettle', '水壶', '');
  await M.addWord({ videoId: 'deleted-regular-video', videoName: 'Old Movie', text: 'Hello world', start: 12, end: 14 }, 'hello', '你好', '');
  const orphans = await M.orphanCards();
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].videoId, 'deleted-regular-video');
});

// --- A3: Picture record store & addPictureCard ---

await test('A3: createPictureRecord, editPicture, patchPictureMeta, and applyDetectedPicture preserve fields and rev safety', async () => {
  const rec = await M.createPictureRecord({
    lang: 'fr',
    displayName: 'Cuisine',
    image: '0123456789abcdef0123456789abcdef.jpg',
    items: [
      { slot: 0, word: 'bouilloire', meaning: '水壶', box: [100, 100, 300, 300] },
      { slot: 1, word: 'tasse', meaning: '杯子', box: [400, 400, 500, 500] },
    ],
  });
  assert.equal(M.isPictureId(rec.id), true);
  assert.equal(M.langFromPictureId(rec.id), 'fr');
  assert.equal(rec.lang, 'fr');
  assert.equal(rec.mediaKind, 'image');
  assert.equal(rec.subtitleText, '');
  assert.equal(rec.videoPath, '');
  assert.equal(rec.picture.rev, 0);
  assert.equal(rec.picture.nextSlot, 2);

  // Field-level metadata patch does not clobber picture data
  await M.patchPictureMeta(rec.id, { displayName: 'Ma Cuisine' });
  const afterPatch = await M.getPictureRecord(rec.id);
  assert.equal(afterPatch.displayName, 'Ma Cuisine');
  assert.equal(afterPatch.picture.items.length, 2);

  // User edit via editPicture increments rev transactionally
  const edited = await M.editPicture(rec.id, cur => ({
    ...cur,
    items: cur.items.map(it => (it.slot === 0 ? { ...it, word: 'théière' } : it)),
  }));
  assert.equal(edited.picture.rev, 1);
  assert.equal(edited.picture.items[0].word, 'théière');
  assert.equal(edited.displayName, 'Ma Cuisine');

  // Stale detection (captured at rev 0) is rejected and does NOT overwrite user's rename
  const staleRes = await M.applyDetectedPicture(
    rec.id,
    [{ word: 'bouilloire', meaning: '水壶', box: [120, 120, 320, 320] }],
    0,
    new Set([0]),
  );
  assert.equal(staleRes.status, 'stale');
  assert.equal((await M.getPictureRecord(rec.id)).picture.items[0].word, 'théière');

  // Fresh detection (rev 1) applies: preserves slot 0 (with card) as gone, keeps slot 1, allocates slot 2
  const okRes = await M.applyDetectedPicture(
    rec.id,
    [
      { word: 'tasse', meaning: '马克杯', box: [410, 410, 510, 510] },
      { word: 'fourchette', meaning: '叉子', box: [600, 600, 700, 700] },
    ],
    1,
    new Set([0]),
    '0123456789abcdef0123456789abcdef.jpg',
  );
  assert.equal(okRes.status, 'applied');
  const bySlot = new Map(okRes.record.picture.items.map(it => [it.slot, it]));
  assert.equal(bySlot.get(0).gone, true);
  assert.equal(bySlot.get(1).meaning, '马克杯');
  assert.equal(bySlot.get(2).word, 'fourchette');
  assert.equal(okRes.record.picture.nextSlot, 3);
});

await test('A3: addPictureCard matches red line 2, writes kept_orphans, deduplicates by slot after rename, and never throws', async () => {
  const src = { id: M.newPictureId('en'), name: '厨房', lang: 'en' };
  const kettle = {
    slot: 3,
    word: 'kettle',
    meaning: '水壶',
    phonetic: '/ˈkɛtl/',
    box: [100, 100, 200, 200],
    sentence: 'A silver kettle sits on the stove.',
    sentenceMeaning: '炉灶上放着一个银色水壶。',
  };

  const card = await M.addPictureCard(src, kettle);
  assert.ok(card, 'should return created ReviewCard');
  assert.equal(card.id, M.wordCardId(src.id, 3, 'kettle'));
  assert.equal(card.deck, 'word');
  assert.equal(card.videoId, src.id);
  assert.equal(card.videoName, '厨房');
  assert.equal(card.start, 3);
  assert.equal(card.end, 3);
  assert.equal(card.word, 'kettle');
  assert.equal(card.definition, '水壶 /ˈkɛtl/');
  assert.equal(card.text, 'A silver kettle sits on the stove.');
  assert.equal(card.example, '炉灶上放着一个银色水壶。');
  assert.equal(card.clip, undefined);

  // Immediately written to localStorage linguaclip_kept_orphans
  const kept = JSON.parse(localStorage.getItem('linguaclip_kept_orphans') || '[]');
  assert.deepEqual(kept, [card.id]);

  // Rename word on the same slot -> addPictureCard returns the existing card and creates NO second card
  const renamed = { ...kettle, word: 'teapot', meaning: '茶壶' };
  const second = await M.addPictureCard(src, renamed);
  assert.ok(second);
  assert.equal(second.id, card.id);
  assert.equal(second.word, 'kettle', 'existing card keeps original word and schedule');
  assert.equal((await M.getAllCards()).length, 1);
  assert.deepEqual(JSON.parse(localStorage.getItem('linguaclip_kept_orphans') || '[]'), [card.id], 'no duplicate ids in kept_orphans');

  // Item without sentence uses word itself as text; empty meaning (English UI) keeps phonetic only
  const noSent = {
    slot: 4,
    word: 'mug',
    meaning: '',
    phonetic: '/mʌɡ/',
    box: [200, 200, 300, 300],
  };
  const mugCard = await M.addPictureCard(src, noSent);
  assert.ok(mugCard);
  assert.equal(mugCard.text, 'mug');
  assert.equal(mugCard.definition, '/mʌɡ/');
  assert.equal(mugCard.example, '');
  assert.equal(mugCard.clip, undefined);
  assert.deepEqual(JSON.parse(localStorage.getItem('linguaclip_kept_orphans') || '[]'), [card.id, mugCard.id]);

  // Concurrent double-click on a new slot creates only one card
  const spoon = { slot: 5, word: 'spoon', meaning: '勺子', box: [300, 300, 350, 350] };
  const [c1, c2] = await Promise.all([M.addPictureCard(src, spoon), M.addPictureCard(src, spoon)]);
  assert.equal(c1.id, c2.id);
  assert.equal((await M.getAllCards()).length, 3);

  // Review DB write failure must NOT throw or block practice
  state.failReviewPut = true;
  const origErr = console.error;
  console.error = () => {};
  try {
    const failed = await M.addPictureCard(src, { slot: 6, word: 'fork', meaning: '叉子', box: [400, 400, 450, 450] });
    assert.equal(failed, null);
  } finally {
    console.error = origErr;
  }
});

console.log(`picture-store ok (${passed} tests)`);
