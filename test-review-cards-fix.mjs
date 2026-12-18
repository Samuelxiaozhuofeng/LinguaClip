/**
 * Regression checks for fix/review-cards:
 *   - A3-3: remapVideoCards drops stale clip when new [start, end] exceeds old clip coverage;
 *           fillClips uses span-distinct filename so re-cutting never reuses an old clip file on disk.
 *   - A3-5: cards due later today (days === 0, due > now) show "今天晚些" / "Later today" instead of "明天".
 *   - A3-6: mobile findCardMedia returns src: null for silent speak-output cards ({ start: 0, end: 0 }).
 *   - A5-6: mobile filterLibraryCards treats picture word cards (img-*) as playable via isCardListPlayable.
 *
 * Run with: node test-review-cards-fix.mjs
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
    diskFiles: new Set(),
    cutCalls: [],
    swept: [],
    trashCalls: [],
    mobileRecords: new Map(),
    prepareCalls: [],
    transCache: new Map(),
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
            map().set(val.id, clone(val));
            return val.id;
          }),
          delete: key => tx._schedule(() => { map().delete(key); }),
          clear: () => tx._schedule(() => { map().clear(); }),
        };
      },
    };
    queueMicrotask(() => {
      if (tx._pending === 0 && !tx._finished) {
        tx._finished = true;
        this.oncomplete?.();
      }
    });
    return tx;
  }
}

const openDbs = new Map();
globalThis.indexedDB = {
  open(name) {
    const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      let db = openDbs.get(name);
      const isNew = !db || !env.dbs.has(name);
      if (!db) {
        db = new FakeIDBDatabase(name);
        openDbs.set(name, db);
      }
      req.result = db;
      if (isNew && req.onupgradeneeded) req.onupgradeneeded({ target: req });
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
};

globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
globalThis.__reviewFixEnv = () => env;

// Bundle 1: remap + clips + review + i18n + mobile cardFilter + desktop CardsPage
const outMain = join(tmpdir(), `review-cards-fix-main-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export { remapVideoCards } from './utils/reviewRemap';",
      "export { clipCoversSpan } from './utils/clipSpan';",
      "export { fillClips, clipSpan, clipKey } from './utils/clips';",
      "export { addLine, addWord, getAllCards, getCard, lineCardId, wordCardId, newCard, setClip } from './utils/review';",
      "export { saveVideoToDB } from './utils/fileSystemAccess';",
      "export { savePracticeConfig, getPracticeConfig } from './utils/storage';",
      "export { zhReviewCards } from './utils/i18n/zh/reviewCards';",
      "export { enReviewCards } from './utils/i18n/en/reviewCards';",
      "export { setLang } from './utils/i18n';",
      "export { default as React } from 'react';",
      "export { renderToStaticMarkup } from 'react-dom/server';",
      "export { default as CardsPage } from './components/CardsPage';",
      "export { cardScheduleLabel, filterLibraryCards } from './mobile/review/cardFilter';",
    ].join('\n'),
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  outfile: outMain,
  logLevel: 'error',
  plugins: [
    {
      name: 'stub-desktop-and-heavy-ui',
      setup(b) {
        b.onResolve({ filter: /(?:^|\/)desktop$/ }, args => {
          if (args.importer.includes('mobile/platform/')) return null;
          return { path: 'desktop-stub', namespace: 'stub' };
        });
        b.onLoad({ filter: /^desktop-stub$/, namespace: 'stub' }, () => ({
          contents: `
            export const pathExists = async (p) => {
              const e = globalThis.__reviewFixEnv();
              return e.diskFiles.has(p);
            };
            export const clipPath = async (f) => '/clips/' + f;
            export const cutClip = async (src, from, to, name, kind) => {
              const e = globalThis.__reviewFixEnv();
              const ext = kind === 'video' ? 'mp4' : 'm4a';
              const file = name + '.' + ext;
              const full = '/clips/' + file;
              // Mimic Rust clips.rs & Android desktop.android.ts: if output file already exists on disk, reuse it without re-cutting!
              if (e.diskFiles.has(full)) {
                return { file, image: kind === 'audio' ? name + '.jpg' : null };
              }
              e.diskFiles.add(full);
              e.cutCalls.push({ src, from, to, name, kind, file });
              return { file, image: kind === 'audio' ? name + '.jpg' : null };
            };
            export const backupKeptClips = async () => [];
            export const sweepClips = async (keep) => {
              globalThis.__reviewFixEnv().swept.push([...keep]);
              return 0;
            };
            export const trashFile = async (p) => {
              globalThis.__reviewFixEnv().trashCalls.push(p);
            };
            export const videoSrcFromPath = (p) => 'asset://' + p;
            export const readBinaryFile = async () => new Uint8Array();
            export const readCacheText = async () => null;
            export const writeCacheText = async () => {};
            export const ankiRequest = async () => '';
            export const pictureB64 = async () => '';
            export const pictureSrc = async () => '';
            export const isDesktop = true;
            export const PLAYABLE = ['.mp4', '.m4a', '.mp3'];
            export const VIDEO_EXTS = ['.mp4', '.m4a', '.mp3'];
            export const synthesizeSpeech = async () => null;
            export const ttsCustomSupported = () => false;
            export const ttsCacheGet = async () => null;
            export const ttsCachePut = async () => {};
            export const jaDictStatus = async () => ({ installed: false, size: 0 });
            export const installJaDict = async () => {};
            export const removeJaDict = async () => {};
            export const onJaDictProgress = async () => () => {};
            export const dictCheck = async () => ({});
            export const dictDownload = async () => [];
            export const dictImport = async () => [];
            export const dictList = async () => [];
            export const dictLookup = async () => [];
            export const dictMove = async () => [];
            export const dictRemove = async () => [];
            export const dictUpdate = async () => [];
            export const dictFreqBatch = async () => ({});
            export const onDictProgress = async () => () => {};
            export const pickDictZip = async () => null;
          `,
        }));
        b.onResolve({ filter: /ankiExport$/ }, () => ({ path: 'anki-stub', namespace: 'stub' }));
        b.onLoad({ filter: /^anki-stub$/, namespace: 'stub' }, () => ({
          contents: `
            export const exportToAnki = async () => null;
            export const getExportProgress = () => null;
            export const subscribeExport = () => () => {};
          `,
        }));
        b.onResolve({ filter: /ReviewSession$/ }, () => ({ path: 'rev-sess-stub', namespace: 'stub' }));
        b.onLoad({ filter: /^rev-sess-stub$/, namespace: 'stub' }, () => ({
          contents: `
            export const clipOf = (c) => [c.start, c.end];
            export const useClip = () => ({ play: () => {}, playVoice: async () => {}, speakText: () => {}, stop: () => {}, video: () => null });
          `,
        }));
        b.onResolve({ filter: /wordVoice$/ }, () => ({ path: 'wv-stub', namespace: 'stub' }));
        b.onLoad({ filter: /^wv-stub$/, namespace: 'stub' }, () => ({
          contents: `export const wordVoiceUrl = async () => null;`,
        }));
        b.onResolve({ filter: /CardsPictureThumb$/ }, () => ({ path: 'thumb-stub', namespace: 'stub' }));
        b.onLoad({ filter: /^thumb-stub$/, namespace: 'stub' }, () => ({
          contents: `export const CardsPictureThumb = () => null;`,
        }));
        b.onResolve({ filter: /ReviewPage$/ }, () => ({ path: 'revpage-stub', namespace: 'stub' }));
        b.onLoad({ filter: /^revpage-stub$/, namespace: 'stub' }, () => ({
          contents: `
            export const DAY = 86_400_000;
            export const startOfDay = (ms) => new Date(ms).setHours(0, 0, 0, 0);
            export const fmt = (ms, o) => new Date(ms).toLocaleDateString('en-US', o);
          `,
        }));
      },
    },
  ],
});

// Bundle 2: mobile/review/useReviewClip.ts (findCardMedia)
const outMobileClip = join(tmpdir(), `review-cards-fix-mobile-clip-${process.pid}.mjs`);
await build({
  stdin: {
    contents: "export { findCardMedia } from './mobile/review/useReviewClip';",
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: outMobileClip,
  logLevel: 'error',
  plugins: [
    {
      name: 'stub-mobile-clip-deps',
      setup(b) {
        b.onResolve({ filter: /fileSystemAccess$/ }, () => ({ path: 'fs-stub', namespace: 'mstub' }));
        b.onLoad({ filter: /^fs-stub$/, namespace: 'mstub' }, () => ({
          contents: `
            export const getVideoFromDB = async (id) => globalThis.__reviewFixEnv().mobileRecords.get(id) ?? null;
            export const getAllVideosFromDB = async () => [...globalThis.__reviewFixEnv().mobileRecords.values()];
          `,
        }));
        b.onResolve({ filter: /platform\/desktop$/ }, () => ({ path: 'mdesk-stub', namespace: 'mstub' }));
        b.onLoad({ filter: /^mdesk-stub$/, namespace: 'mstub' }, () => ({
          contents: `
            export const prepareSrc = async (p) => { globalThis.__reviewFixEnv().prepareCalls.push(p); };
            export const videoSrcFromPath = (p) => 'mock-src:' + p;
            export const resolveCardClipSrc = async (f) => 'clip-src:' + f;
            export const readCacheText = async (id, kind) => globalThis.__reviewFixEnv().transCache.get(id + ':' + kind) ?? null;
            export const keptAudioPath = async (f) => 'kept/' + f;
          `,
        }));
        b.onResolve({ filter: /platform\/androidBridge$/ }, () => ({ path: 'mbridge-stub', namespace: 'mstub' }));
        b.onLoad({ filter: /^mbridge-stub$/, namespace: 'mstub' }, () => ({
          contents: `
            export const callAndroid = async () => ({ exists: false });
            export const isAndroidNative = () => false;
          `,
        }));
        b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: 'mstore-stub', namespace: 'mstub' }));
        b.onLoad({ filter: /^mstore-stub$/, namespace: 'mstub' }, () => ({
          contents: `export const audioIds = async () => [];`,
        }));
      },
    },
  ],
});

const M = await import(outMain);
const MC = await import(outMobileClip);

const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (e) {
    failures.push({ name, error: e });
    console.error(`FAIL: ${name}\n  ${e instanceof Error ? e.message : String(e)}`);
  }
}

// =========================================================================
// A3-3: Subtitle remap exceeding clip margin drops clip & fillClips avoids filename reuse
// =========================================================================
await check('A3-3: remapVideoCards keeps clip within margin and drops clip when exceeding margin', async () => {
  env = makeEnv();
  const vid = 'vid-a33';
  await M.saveVideoToDB({
    id: vid,
    displayName: 'Demo',
    videoFileName: 'demo.mp4',
    videoPath: '/videos/demo.mp4',
    subtitleFileName: 'demo.srt',
    subtitleText: '1\n00:00:10,000 --> 00:00:12,000\nOriginal line\n',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 1,
    completionRate: 0,
    dateAdded: 100,
    lastPracticed: 100,
    totalPracticeTime: 0,
    mediaKind: 'video',
  });
  await M.addLine({ videoId: vid, videoName: 'demo.mp4', videoPath: '/videos/demo.mp4', text: 'Original line', start: 10, end: 12 }, 'saved');
  await M.addWord({ videoId: vid, videoName: 'demo.mp4', videoPath: '/videos/demo.mp4', text: 'Original line', start: 10, end: 12 }, 'original', 'first', '', '');
  const lineId = M.lineCardId(vid, 10);
  const wordId = M.wordCardId(vid, 10, 'original');
  const origClip = { kind: 'video', file: `${vid}_10.00_8.50-13.50.mp4`, from: 8.5 }; // span-named (legacy names: separate check)
  await M.setClip([lineId, wordId], origClip);

  // 1) Text-only edit keeps clip
  await M.remapVideoCards({
    videoId: vid,
    remapId: 'a33-text-only',
    newSubtitleText: '1\n00:00:10,000 --> 00:00:12,000\nEdited text\n',
    newSubsAt: 1000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 10, toStart: 10, toEnd: 12, toText: 'Edited text' }],
  });
  assert.deepEqual((await M.getCard(lineId)).clip, origClip, 'text-only edit preserves line clip');
  assert.deepEqual((await M.getCard(wordId)).clip, origClip, 'text-only edit preserves word clip');

  // 2) Small nudge within 1.5s margin ([8.5, 13.5]) keeps clip
  await M.remapVideoCards({
    videoId: vid,
    remapId: 'a33-within-margin',
    newSubtitleText: '1\n00:00:09,500 --> 00:00:13,000\nEdited text\n',
    newSubsAt: 2000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 10, toStart: 9.5, toEnd: 13.0, toText: 'Edited text' }],
  });
  const nudgedLineId = M.lineCardId(vid, 9.5);
  const nudgedWordId = M.wordCardId(vid, 9.5, 'original');
  assert.deepEqual((await M.getCard(nudgedLineId)).clip, origClip, 'nudge within margin preserves line clip');
  assert.deepEqual((await M.getCard(nudgedWordId)).clip, origClip, 'nudge within margin preserves word clip');

  // 3) Extending `end` past old clip coverage (same ID, end -> 15.5 > 13.5) MUST drop clip
  await M.remapVideoCards({
    videoId: vid,
    remapId: 'a33-end-exceeded',
    newSubtitleText: '1\n00:00:09,500 --> 00:00:15,500\nExtended line\n',
    newSubsAt: 3000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 9.5, toStart: 9.5, toEnd: 15.5, toText: 'Extended line' }],
  });
  assert.equal((await M.getCard(nudgedLineId)).clip, undefined, 'end exceeding margin drops line clip (same id)');
  assert.equal((await M.getCard(nudgedWordId)).clip, undefined, 'end exceeding margin drops word clip (same id)');
  assert.equal(env.trashCalls.length, 0, 'remapVideoCards must never directly delete clip files');

  // 4) Shifting `start` earlier than clip.from MUST drop clip
  await M.setClip([nudgedLineId], { kind: 'video', file: `${vid}_9.50_8.00-17.00.mp4`, from: 8.0 });
  await M.remapVideoCards({
    videoId: vid,
    remapId: 'a33-start-before-from',
    newSubtitleText: '1\n00:00:07,000 --> 00:00:15,500\nEarlier line\n',
    newSubsAt: 4000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 9.5, toStart: 7.0, toEnd: 15.5, toText: 'Earlier line' }],
  });
  assert.equal((await M.getCard(M.lineCardId(vid, 7.0))).clip, undefined, 'start before clip.from drops clip');
});

await check('A3-3: fillClips re-cuts with distinct filename when end extends (same start) and leaves old file for sweep', async () => {
  env = makeEnv();
  const vid = 'vid-a33-recut';
  env.diskFiles.add('/videos/demo.mp4');
  M.savePracticeConfig({ ...M.getPracticeConfig(), saveClips: true, clipKind: 'video' });
  await M.saveVideoToDB({
    id: vid,
    displayName: 'Demo',
    videoFileName: 'demo.mp4',
    videoPath: '/videos/demo.mp4',
    subtitleFileName: 'demo.srt',
    subtitleText: '1\n00:00:10,000 --> 00:00:12,000\nLine one\n',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 1,
    completionRate: 0,
    dateAdded: 100,
    lastPracticed: 100,
    totalPracticeTime: 0,
    mediaKind: 'video',
  });
  await M.addLine({ videoId: vid, videoName: 'demo.mp4', videoPath: '/videos/demo.mp4', text: 'Line one', start: 10, end: 12 }, 'saved');
  const lineId = M.lineCardId(vid, 10);

  // Initial cut for [10, 12] -> [8.5, 13.5]
  await M.fillClips();
  assert.equal(env.cutCalls.length, 1, 'initial fillClips cuts once');
  const firstClip = (await M.getCard(lineId)).clip;
  assert.ok(firstClip?.file, 'card received initial clip');
  const firstFile = firstClip.file;

  // Remap extends ONLY end: [10, 12] -> [10, 16] (start stays 10.00!)
  await M.remapVideoCards({
    videoId: vid,
    remapId: 'a33-recut-1',
    newSubtitleText: '1\n00:00:10,000 --> 00:00:16,000\nLine one extended\n',
    newSubsAt: 5000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 10, toStart: 10, toEnd: 16, toText: 'Line one extended' }],
  });
  assert.equal((await M.getCard(lineId)).clip, undefined, 'clip cleared after end extended past margin');
  assert.ok(env.diskFiles.has('/clips/' + firstFile), 'old clip file remains on disk for sweep (not deleted immediately)');

  // fillClips runs again -> MUST cut a brand-new clip file (not reuse old file on disk!)
  await M.fillClips();
  assert.equal(env.cutCalls.length, 2, 'fillClips must actually invoke cutClip for the new span instead of reusing old filename');
  const secondClip = (await M.getCard(lineId)).clip;
  assert.ok(secondClip?.file, 'card received re-cut clip');
  assert.notEqual(secondClip.file, firstFile, 're-cut clip must use a distinct filename from the stale clip');
  assert.deepEqual([env.cutCalls[1].from, env.cutCalls[1].to], [8.5, 17.5], 'second cut covers [8.5, 17.5]');

  const lastKept = env.swept[env.swept.length - 1];
  assert.ok(lastKept.includes(secondClip.file), 'sweep keep-list protects new clip');
  assert.equal(lastKept.includes(firstFile), false, 'sweep keep-list drops stale old clip so GC collects it');

  // Repeated small edits on a span-named clip: [10, 16] (cut 8.50-17.50) -> [10, 17] keeps -> [10, 18] drops!
  await M.remapVideoCards({
    videoId: vid,
    remapId: 'a33-repeat-1',
    newSubtitleText: '1\n00:00:10,000 --> 00:00:17,000\nLine one extended\n',
    newSubsAt: 6000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 10, toStart: 10, toEnd: 17, toText: 'Line one extended' }],
  });
  assert.deepEqual((await M.getCard(lineId)).clip, secondClip, 'first small tweak stays within 8.50-17.50');
  await M.remapVideoCards({
    videoId: vid,
    remapId: 'a33-repeat-2',
    newSubtitleText: '1\n00:00:10,000 --> 00:00:18,000\nLine one extended\n',
    newSubsAt: 7000,
    newSubsBy: 'dev-a',
    pairs: [{ fromStart: 10, toStart: 10, toEnd: 18, toText: 'Line one extended' }],
  });
  assert.equal((await M.getCard(lineId)).clip, undefined, 'second tweak past actual clip end 17.50 drops clip');
});

await check('A3-3: legacy clip names (no span) never drift: any end extension or unknown-from start shift re-cuts', async () => {
  const legacy = { kind: 'video', file: 'v_10.00.mp4', from: 8.5 }; // real file covers [8.5, 13.5]
  assert.equal(M.clipCoversSpan(legacy, { start: 10, end: 12 }, 10, 12), true, 'unchanged span keeps');
  assert.equal(M.clipCoversSpan(legacy, { start: 10, end: 12 }, 10, 11.5), true, 'shrinking end keeps');
  assert.equal(M.clipCoversSpan(legacy, { start: 10, end: 12 }, 9, 12), true, 'start moving down to clip.from keeps');
  assert.equal(M.clipCoversSpan(legacy, { start: 10, end: 12 }, 10, 13), false, 'legacy: end extension re-cuts (true end unknown)');
  // Two kept tweaks in a row (12 -> 13 -> 14) must not ride on an estimate that already moved
  assert.equal(M.clipCoversSpan(legacy, { start: 10, end: 13 }, 10, 14), false, 'legacy: second tweak past the real end re-cuts');
  assert.equal(M.clipCoversSpan({ kind: 'video', file: 'v_10.00.mp4' }, { start: 10, end: 12 }, 9.5, 12), false, 'legacy without from: earlier start re-cuts');
  // Span-named clips still use the exact range from the name
  const named = { kind: 'video', file: 'v_10.00_8.50-13.50.mp4', from: 8.5 };
  assert.equal(M.clipCoversSpan(named, { start: 10, end: 13 }, 10, 13.5), true);
  assert.equal(M.clipCoversSpan(named, { start: 10, end: 13 }, 10, 14), false);

  // Through remap: a legacy clip, end 12 -> 13 (inside the old 1.5s estimate) is dropped for a re-cut
  env = makeEnv();
  const vid = 'vid-a33-legacy';
  await M.addLine({ videoId: vid, videoName: 'demo.mp4', videoPath: '/videos/demo.mp4', text: 'Old line', start: 10, end: 12 }, 'saved');
  const lineId = M.lineCardId(vid, 10);
  await M.setClip([lineId], { kind: 'video', file: `${vid}_10.00.mp4`, from: 8.5 });
  await M.remapVideoCards({
    videoId: vid, remapId: 'a33-legacy-1', newSubtitleText: '1\n00:00:10,000 --> 00:00:13,000\nOld line\n',
    newSubsAt: 1000, newSubsBy: 'dev-a', pairs: [{ fromStart: 10, toStart: 10, toEnd: 13, toText: 'Old line' }],
  });
  assert.equal((await M.getCard(lineId)).clip, undefined, 'legacy clip dropped on end extension');
});

// =========================================================================
// A3-5: Cards due later today (days === 0) show "今天晚些" / "Later today", not "明天"
// =========================================================================
await check('A3-5: i18n keys + Desktop CardsPage + Mobile cardScheduleLabel show later-today instead of tomorrow', () => {
  assert.equal(typeof M.zhReviewCards['review.dueLaterToday'], 'string', 'zh review.dueLaterToday exists');
  assert.equal(typeof M.enReviewCards['review.dueLaterToday'], 'string', 'en review.dueLaterToday exists');
  assert.ok(M.zhReviewCards['review.dueLaterToday'].length > 0);
  assert.ok(M.enReviewCards['review.dueLaterToday'].length > 0);

  // Fixed midday local time so +2h is guaranteed same calendar day and +24h is tomorrow
  const fixedNow = new Date(2026, 5, 15, 10, 0, 0).getTime();
  const laterToday = fixedNow + 2 * 3600_000;
  const tomorrow = fixedNow + 24 * 3600_000;

  const mkCard = (id, due) => {
    const c = M.newCard(
      { id, deck: 'line', videoId: 'v1', videoName: 'Ep1', videoPath: '/v1.mp4', text: `Line ${id}`, start: 1, end: 4 },
      'saved',
      fixedNow - 86_400_000,
    );
    return { ...c, fsrs: { ...c.fsrs, due } };
  };

  const cLater = mkCard('later', laterToday);
  const cTmr = mkCard('tmr', tomorrow);

  // Mobile pure logic
  assert.deepEqual(M.cardScheduleLabel(cLater, fixedNow), { kind: 'laterToday' }, 'mobile cardScheduleLabel returns laterToday for days===0');
  assert.deepEqual(M.cardScheduleLabel(cTmr, fixedNow), { kind: 'tomorrow' }, 'mobile cardScheduleLabel returns tomorrow for days===1');

  // Desktop CardsPage real SSR render
  const realNow = Date.now;
  Date.now = () => fixedNow;
  try {
    M.setLang('zh');
    const htmlLaterZh = M.renderToStaticMarkup(M.React.createElement(M.CardsPage, { deck: 'line', cards: [cLater] }));
    assert.ok(htmlLaterZh.includes(M.zhReviewCards['review.dueLaterToday']), `desktop zh later-today renders "${M.zhReviewCards['review.dueLaterToday']}", got: ${htmlLaterZh}`);
    assert.equal(htmlLaterZh.includes(M.zhReviewCards['review.dueTomorrow']), false, 'desktop zh later-today must not render 明天');

    const htmlTmrZh = M.renderToStaticMarkup(M.React.createElement(M.CardsPage, { deck: 'line', cards: [cTmr] }));
    assert.ok(htmlTmrZh.includes(M.zhReviewCards['review.dueTomorrow']), 'desktop zh tomorrow still renders 明天');

    M.setLang('en');
    const htmlLaterEn = M.renderToStaticMarkup(M.React.createElement(M.CardsPage, { deck: 'line', cards: [cLater] }));
    assert.ok(htmlLaterEn.includes(M.enReviewCards['review.dueLaterToday']), `desktop en later-today renders "${M.enReviewCards['review.dueLaterToday']}"`);
    assert.equal(htmlLaterEn.includes(M.enReviewCards['review.dueTomorrow']), false, 'desktop en later-today must not render Tomorrow');
  } finally {
    Date.now = realNow;
    M.setLang('zh');
  }
});

// =========================================================================
// A3-6: Mobile findCardMedia ignores silent speak-output cards ({ start: 0, end: 0 })
// =========================================================================
await check('A3-6: mobile findCardMedia returns src: null for silent {0,0} speak-output cards', async () => {
  env = makeEnv();
  env.mobileRecords.set('v-audio', {
    id: 'v-audio',
    mediaKind: 'audio',
    videoPath: 'blob:v-audio',
    videoFileName: 'pod.mp3',
    subtitleText: '1\n00:00:10,000 --> 00:00:13,000\nHello world\n',
  });
  env.mobileRecords.set('v-article', {
    id: 'v-article',
    mediaKind: 'article',
    videoPath: '',
    videoFileName: 'art.txt',
    subtitleText: '1\n00:00:00,000 --> 00:00:03,000\nArticle sentence\n',
  });

  // 1) Silent speak-output word card: start=0, end=0 on an audio record
  const speakSilent = M.newCard(
    { id: 'v-audio|0.00|w|phrase', deck: 'word', videoId: 'v-audio', videoName: 'pod.mp3', videoPath: 'blob:v-audio', word: 'phrase', text: 'Natural sentence', start: 0, end: 0 },
    'lookup',
  );
  const resSilent = await MC.findCardMedia(speakSilent);
  assert.equal(resSilent.src, null, 'silent {0,0} speak-output card must NOT return source audio');
  assert.equal(env.prepareCalls.length, 0, 'must not prepare source media for silent {0,0} card');

  // 2) Normal audio word card with valid interval [10, 13]
  const normalWord = M.newCard(
    { id: 'v-audio|10.00|w|hello', deck: 'word', videoId: 'v-audio', videoName: 'pod.mp3', word: 'hello', text: 'Hello world', start: 10, end: 13 },
    'lookup',
  );
  const resNormal = await MC.findCardMedia(normalWord);
  assert.equal(resNormal.src, 'mock-src:blob:v-audio', 'valid [10,13] word card still resolves source audio');
  assert.equal(resNormal.offset, 0);

  // 3) Deleted-video card with standalone clip and valid [10, 13]
  const clippedCard = {
    ...M.newCard(
      { id: 'v-gone|10.00', deck: 'line', videoId: 'v-gone', videoName: 'gone.mp3', text: 'Clip line', start: 10, end: 13 },
      'saved',
    ),
    clip: { kind: 'audio', file: 'v-gone_10.00.m4a', from: 8.5 },
  };
  const resClip = await MC.findCardMedia(clippedCard);
  assert.equal(resClip.src, 'clip-src:v-gone_10.00.m4a', 'deleted-video card with valid clip still plays clip');
  assert.equal(resClip.offset, 8.5);

  // 4) Text-only article line card returns src: null
  const artLine = M.newCard(
    { id: 'v-article|0.00', deck: 'line', videoId: 'v-article', videoName: 'art.txt', text: 'Article sentence', start: 0, end: 3 },
    'saved',
  );
  const resArt = await MC.findCardMedia(artLine);
  assert.equal(resArt.src, null, 'text-only article card returns src: null');
});

// =========================================================================
// A5-6: Mobile card library sorts picture word cards as playable (not sunk to bottom)
// =========================================================================
await check('A5-6: mobile filterLibraryCards treats img-* word cards as playable via isCardListPlayable', () => {
  const NOW = 1_700_000_000_000;
  const mkW = (id, more) => {
    const c = M.newCard(
      { id, deck: 'word', videoId: 'v-en', videoName: 'Ep', videoPath: '/ep.mp4', word: 'w', text: 'ctx', start: 10, end: 13, ...more },
      'lookup',
      NOW - 86_400_000,
    );
    return { ...c, ...more, fsrs: { ...c.fsrs, due: more.due } };
  };

  const picWord = mkW('pic-w', { videoId: 'img-en-scene1', videoPath: undefined, word: 'kettle', text: 'A red kettle.', start: 0, end: 0, due: NOW - 5000 });
  const vidWord = mkW('vid-w', { videoId: 'v-en', videoPath: '/ep.mp4', word: 'coffee', text: 'Hot coffee.', start: 10, end: 13, due: NOW - 1000 });
  const silentWord = mkW('silent-w', { videoId: 'v-en', videoPath: '/ep.mp4', word: 'idiom', text: 'My sentence.', start: 0, end: 0, due: NOW - 9000 });

  const recordById = new Map([
    ['v-en', { id: 'v-en', mediaKind: 'video', videoPath: '/ep.mp4' }],
  ]);

  const sorted = M.filterLibraryCards([vidWord, silentWord, picWord], {
    deck: 'word',
    lang: 'all',
    langs: null,
    query: '',
    recordById,
  });

  assert.deepEqual(
    sorted.map(c => c.id),
    ['pic-w', 'vid-w', 'silent-w'],
    'picture word card sorts with playable cards by due; silent speak-output card stays last',
  );
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) FAILED.`);
  process.exit(1);
}
console.log('review-cards-fix ok');
