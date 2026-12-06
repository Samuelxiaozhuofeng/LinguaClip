// 回归自检：A4-8（文章朗读生成中途删记录 / 读库失败时的产物清理与卡片）、A4-9（createArticleRecord 句数按 parseSRT 统计）。A4-1 与纯 SRT 用例在 test-article-text-fix.mjs。
/**
 * Run with: node test-article-import-fix.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clone = v => (v === undefined ? undefined : structuredClone(v));

function makeEnv() {
  return {
    dbs: new Map(),
    ls: new Map(),
    trashed: [],
    failVideoGets: 0,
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
          get: key => tx._schedule(() => {
            if (storeName === 'videos' && snapEnv.failVideoGets > 0) {
              snapEnv.failVideoGets--;
              throw new Error('fake IDB read failed');
            }
            return clone(map().get(key));
          }),
          getAll: () => tx._schedule(() => Array.from(map().values(), clone)),
          put: val => tx._schedule(() => {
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
  getItem: k => (env.ls.has(k) ? env.ls.get(k) : null),
  setItem: (k, v) => { env.ls.set(k, String(v)); },
  removeItem: k => { env.ls.delete(k); },
  clear: () => { env.ls.clear(); },
  key: i => Array.from(env.ls.keys())[i] ?? null,
  get length() { return env.ls.size; },
};

globalThis.__mockInvoke = async (cmd, args) => {
  if (cmd === 'trash_file') env.trashed.push(args?.path);
  return null;
};

const out = join(tmpdir(), `article-import-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/webClipper';",
      "export * from './utils/importArticle';",
      "export * from './utils/srtParser';",
      "export * from './utils/articleSplit';",
      "export * from './utils/bookChapters';",
      "export { REMAP_PENDING_KEY } from './utils/reviewRemap';",
      "export { readSyncMetaFromReviewMeta } from './utils/syncMeta';",
      "export { addLine, addWord, getAllCards, getCard, lineCardId, readAll, wordCardId } from './utils/review';",
      "export { deleteVideoFromDB, getVideoFromDB, saveVideoToDB } from './utils/fileSystemAccess';",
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
          export const exists = async () => false;
          export const readFile = async () => new Uint8Array();
          export const readTextFile = async () => '';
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

const failures = [];
async function runCase(name, fn) {
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// =========================================================================
// A4-8: upgradeArticleToAudio aborts & cleans generated files if record was deleted
// =========================================================================
await runCase('A4-8a: deleted during synthesize -> trashes mp3, never writes words, never touches cards', async () => {
  env = makeEnv();
  const rec = await M.createArticleRecord({
    title: 'Transient Article',
    text: 'Alpha sentence here. Beta sentence here.',
    lang: 'en',
  });
  const oldSubs = M.parseSRT(rec.subtitleText);
  await M.addLine({ videoId: rec.id, videoName: rec.videoFileName, text: oldSubs[0].text, start: oldSubs[0].startTime, end: oldSubs[0].endTime }, 'saved');
  await M.addWord({ videoId: rec.id, videoName: rec.videoFileName, text: oldSubs[1].text, start: oldSubs[1].startTime, end: oldSubs[1].endTime }, 'Beta', 'second letter', '', '');
  const origLineId = M.lineCardId(rec.id, oldSubs[0].startTime);
  const origWordId = M.wordCardId(rec.id, oldSubs[1].startTime, 'Beta');
  const beforeLine = await M.getCard(origLineId);
  const beforeWord = await M.getCard(origWordId);

  let writeWordsCalls = 0;
  let notified = 0;
  const unsub = M.subscribeArticleUpdated(() => { notified++; });
  try {
    await assert.rejects(
      () => M.upgradeArticleToAudio(rec, 'en-US-JennyNeural', undefined, {
        synthesize: async (id) => {
          // Simulate user deleting the article while Edge TTS is synthesizing
          await M.deleteVideoFromDB(id);
          return {
            audioPath: `/mock-home/Movies/LinguaClip/${id}.mp3`,
            srt: '1\n00:00:00,000 --> 00:00:02,100\nAlpha sentence here.\n\n2\n00:00:02,100 --> 00:00:04,200\nBeta sentence here.\n',
            words: [{ word: 'Alpha', start: 0, end: 0.8, line: 0 }],
          };
        },
        writeWords: async () => { writeWordsCalls++; },
      }),
      /article:deleted/,
    );
  } finally {
    unsub();
  }

  assert.equal(writeWordsCalls, 0, 'words.json must NOT be written when record was deleted during synthesize');
  assert.equal(notified, 0, 'subscribeArticleUpdated must NOT fire for deleted record');
  assert.equal(await M.getVideoFromDB(rec.id), null, 'deleted record must stay deleted');
  assert.ok(env.trashed.includes(`/mock-home/Movies/LinguaClip/${rec.id}.mp3`), `generated mp3 must be trashed, got: ${JSON.stringify(env.trashed)}`);
  assert.deepEqual(await M.getCard(origLineId), beforeLine, 'existing line card must remain completely untouched');
  assert.deepEqual(await M.getCard(origWordId), beforeWord, 'existing word card must remain completely untouched');
  assert.equal(await M.getCard(M.lineCardId(rec.id, 2.1)), null, 'no remapped card created');
  assert.equal(localStorage.getItem(M.REMAP_PENDING_KEY), null, 'no remap pending written');
  const syncMeta = M.readSyncMetaFromReviewMeta((await M.readAll()).meta);
  assert.equal(Object.keys(syncMeta.tombstones.cards).length, 0, 'no card tombstones created');
});

await runCase('A4-8b: deleted before writeWords -> trashes mp3, skips writeWords and notify', async () => {
  env = makeEnv();
  const rec = await M.createArticleRecord({
    title: 'Deleted Before Words',
    text: 'First line. Second line.',
    lang: 'en',
  });
  let getCalls = 0;
  let writeWordsCalls = 0;
  let notified = 0;
  const unsub = M.subscribeArticleUpdated(() => { notified++; });
  try {
    await assert.rejects(
      () => M.upgradeArticleToAudio(rec, 'en-US-JennyNeural', undefined, {
        synthesize: async (id) => ({
          audioPath: `/mock-home/Movies/LinguaClip/${id}.mp3`,
          srt: '1\n00:00:00,000 --> 00:00:01,500\nFirst line.\n\n2\n00:00:01,500 --> 00:00:03,000\nSecond line.\n',
          words: [{ word: 'First', start: 0, end: 0.7, line: 0 }],
        }),
        getRecord: async (id) => {
          getCalls++;
          // 1st check (before remap): still exists; 2nd check (before writeWords): deleted!
          if (getCalls >= 2) {
            await M.deleteVideoFromDB(id);
            return null;
          }
          return M.getVideoFromDB(id);
        },
        writeWords: async () => { writeWordsCalls++; },
      }),
      /article:deleted/,
    );
  } finally {
    unsub();
  }

  assert.equal(writeWordsCalls, 0, 'writeWords must NOT be called when record vanished before writeWords');
  assert.equal(notified, 0, 'notifyArticleUpdated must NOT fire');
  assert.ok(env.trashed.includes(`/mock-home/Movies/LinguaClip/${rec.id}.mp3`), `generated mp3 must be trashed, got: ${JSON.stringify(env.trashed)}`);
});

await runCase('A4-8c: deleted during writeWords (before final commit) -> trashes mp3 AND words.json', async () => {
  env = makeEnv();
  const rec = await M.createArticleRecord({
    title: 'Deleted During Words',
    text: 'One line only.',
    lang: 'en',
  });
  let notified = 0;
  const unsub = M.subscribeArticleUpdated(() => { notified++; });
  try {
    await assert.rejects(
      () => M.upgradeArticleToAudio(rec, 'en-US-JennyNeural', undefined, {
        synthesize: async (id) => ({
          audioPath: `/mock-home/Movies/LinguaClip/${id}.mp3`,
          srt: '1\n00:00:00,000 --> 00:00:01,500\nOne line only.\n',
          words: [{ word: 'One', start: 0, end: 0.5, line: 0 }],
        }),
        writeWords: async (id) => {
          // Simulate record deleted while words.json was being written
          await M.deleteVideoFromDB(id);
        },
      }),
      /article:deleted/,
    );
  } finally {
    unsub();
  }

  assert.equal(notified, 0, 'notifyArticleUpdated must NOT fire after final check sees deletion');
  assert.ok(env.trashed.includes(`/mock-home/Movies/LinguaClip/${rec.id}.mp3`), `mp3 must be trashed, got: ${JSON.stringify(env.trashed)}`);
  assert.ok(env.trashed.includes(`/mock-home/Movies/LinguaClip/${rec.id}.words.json`), `words.json must be trashed, got: ${JSON.stringify(env.trashed)}`);
});

const TWO_LINE_SRT = '1\n00:00:00,000 --> 00:00:05,000\nFirst line.\n\n2\n00:00:05,000 --> 00:00:09,000\nSecond line.\n';
async function seedTwoLineArticle(title) {
  const rec = await M.createArticleRecord({ title, text: 'First line. Second line.', lang: 'en' });
  const subs = M.parseSRT(rec.subtitleText);
  await M.addLine({ videoId: rec.id, videoName: rec.videoFileName, text: subs[1].text, start: subs[1].startTime, end: subs[1].endTime }, 'saved');
  return { rec, subs, mp3: `/mock-home/Movies/LinguaClip/${rec.id}.mp3` };
}
const ttsTwoLines = async id => ({
  audioPath: `/mock-home/Movies/LinguaClip/${id}.mp3`,
  srt: TWO_LINE_SRT,
  words: [{ word: 'First', start: 0, end: 0.7, line: 0 }],
});

await runCase('A4-8d: a failed IDB read after remap must NOT trash the mp3 the record now uses', async () => {
  env = makeEnv();
  const { rec, mp3 } = await seedTwoLineArticle('Read Fails Late');
  await M.upgradeArticleToAudio(rec, 'en-US-JennyNeural', undefined, {
    synthesize: ttsTwoLines,
    // words.json written -> the final existence check's read fails once
    writeWords: async () => { env.failVideoGets = 1; },
  }).catch(() => {});
  const stored = await M.getVideoFromDB(rec.id);
  assert.equal(stored?.videoPath, mp3, 'record must reference the generated mp3');
  assert.ok(!env.trashed.includes(mp3), `mp3 in use must not be trashed on a read error, got: ${JSON.stringify(env.trashed)}`);
  assert.ok(await M.getCard(M.lineCardId(rec.id, 5)), 'card migrated to the synthesized time');
});

await runCase('A4-8e: a failed IDB read before remap -> rejects, cards untouched, nothing trashed', async () => {
  env = makeEnv();
  const { rec, subs, mp3 } = await seedTwoLineArticle('Read Fails Early');
  const cardId = M.lineCardId(rec.id, subs[1].startTime);
  const before = await M.getCard(cardId);
  await assert.rejects(() => M.upgradeArticleToAudio(rec, 'en-US-JennyNeural', undefined, {
    synthesize: async id => { env.failVideoGets = 1; return ttsTwoLines(id); },
  }), /Failed to get video record/);
  assert.deepEqual(await M.getCard(cardId), before, 'card untouched');
  assert.ok(!env.trashed.includes(mp3), 'unconfirmed deletion must not trash anything');
  assert.equal((await M.getVideoFromDB(rec.id))?.videoPath, rec.videoPath, 'record untouched');
});

await runCase('A4-8f: deleted (cards kept) after the first check but before the card tx -> migrated cards keep their mp3', async () => {
  env = makeEnv();
  const { rec, mp3 } = await seedTwoLineArticle('Deleted Before Card Tx');
  let calls = 0;
  await assert.rejects(() => M.upgradeArticleToAudio(rec, 'en-US-JennyNeural', undefined, {
    synthesize: ttsTwoLines,
    getRecord: async id => {
      const r = await M.getVideoFromDB(id);
      if (++calls === 1) await M.deleteVideoFromDB(id); // user deletes the article, keeps cards
      return r;
    },
  }), /article:deleted/);
  assert.equal(await M.getVideoFromDB(rec.id), null, 'deleted record stays deleted');
  const card = await M.getCard(M.lineCardId(rec.id, 5));
  assert.ok(card, 'card was already migrated by the remap');
  assert.equal(card.videoPath, mp3, 'migrated card points at the generated mp3');
  assert.ok(!env.trashed.includes(mp3), `mp3 used by kept cards must not be trashed, got: ${JSON.stringify(env.trashed)}`);
});

await runCase('A4-8g: deleted with its cards before the card tx -> nothing migrated, mp3 trashed', async () => {
  env = makeEnv();
  const rec = await M.createArticleRecord({ title: 'No Cards', text: 'First line. Second line.', lang: 'en' });
  const mp3 = `/mock-home/Movies/LinguaClip/${rec.id}.mp3`;
  let calls = 0;
  await assert.rejects(() => M.upgradeArticleToAudio(rec, 'en-US-JennyNeural', undefined, {
    synthesize: ttsTwoLines,
    getRecord: async id => {
      const r = await M.getVideoFromDB(id);
      if (++calls === 1) await M.deleteVideoFromDB(id);
      return r;
    },
  }), /article:deleted/);
  assert.ok(env.trashed.includes(mp3), `unreferenced mp3 must be trashed, got: ${JSON.stringify(env.trashed)}`);
});

// =========================================================================
// A4-9: createArticleRecord keeps totalSubtitles === parseSRT().length
//       (pure parseSRT / splitBookChapters cases live in test-article-text-fix.mjs)
// =========================================================================
await runCase('A4-9d: createArticleRecord line counts match parseSRT', async () => {
  env = makeEnv();
  const articleText = [
    'When x < 10 and y > 20, the formula holds.',
    '<Diagram A>',
    'Generics such as List<String> make code safer.',
  ].join('\n');
  const rec = await M.createArticleRecord({ title: 'Math & Code', text: articleText, lang: 'en' });
  const parsed = M.parseSRT(rec.subtitleText);
  assert.equal(parsed.length, 3, `expected 3 parsed lines, got ${parsed.length}: ${JSON.stringify(parsed.map(s => s.text))}`);
  assert.equal(rec.totalSubtitles, parsed.length, 'createArticleRecord totalSubtitles must match parseSRT length');
  assert.deepEqual(parsed.map(s => s.text), [
    'When x < 10 and y > 20, the formula holds.',
    '<Diagram A>',
    'Generics such as List<String> make code safer.',
  ]);

  // Legacy/old stored article record round-trip through parseSRT -> serializeSRT -> parseSRT
  const legacySrt = '1\n00:00:00,000 --> 00:00:03,000\nCheck x < 10 and y > 20.\n\n2\n00:00:03,000 --> 00:00:06,000\nReturn List<String> now.\n';
  const legacyParsed = M.parseSRT(legacySrt);
  const roundTripped = M.parseSRT(M.serializeSRT(legacyParsed));
  assert.deepEqual(roundTripped, legacyParsed);
  assert.equal(roundTripped[0].text, 'Check x < 10 and y > 20.');
  assert.equal(roundTripped[1].text, 'Return List<String> now.');

  // Article containing a standalone stripped tag line also keeps totalSubtitles === parseSRT().length
  const recWithTag = await M.createArticleRecord({
    title: 'With Tag',
    text: 'Real line one.\n<i></i>\nReal line two.',
    lang: 'en',
  });
  assert.equal(recWithTag.totalSubtitles, M.parseSRT(recWithTag.subtitleText).length);
});

if (failures.length > 0) {
  console.error(`test-article-import-fix: ${failures.length} failed:\n` + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log('test-article-import-fix: all passed');
