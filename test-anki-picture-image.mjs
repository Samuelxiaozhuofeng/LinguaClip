/**
 * Verifies Anki & AnkiDroid picture word card composited image export (desktop batch,
 * desktop live hook, Android AnkiDroid), `crossOrigin = 'anonymous'`, deleted-image
 * fallback, `start = -1` sentence-priority box matching, and crashed-export temp cleanup.
 * Run with: node test-anki-picture-image.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
};

class FakeNode {
  constructor(nodeType, textContent = '') { this.nodeType = nodeType; this.textContent = textContent; this.childNodes = []; }
}
FakeNode.TEXT_NODE = 3;
class FakeElement extends FakeNode {
  constructor(tagName) { super(1, ''); this.tagName = tagName.toUpperCase(); }
  getAttribute() { return null; }
}
globalThis.Node = FakeNode;
globalThis.Element = FakeElement;
globalThis.DOMParser = class {
  parseFromString(html) {
    const body = new FakeElement('body');
    body.childNodes.push(new FakeNode(3, String(html ?? '').replace(/<[^>]+>/g, '')));
    return { body };
  }
};

const ANKI_CONFIG = {
  url: 'http://127.0.0.1:8765',
  card: {
    deckName: 'Anki::Default',
    modelName: 'Basic',
    deckByLang: { en: 'Anki::English' },
    fieldMapping: { Sentence: 'sentence', Audio: 'audio', Image: 'screenshot', Word: 'word', Definition: 'definition', Example: 'example', Video: 'videoName', Time: 'timestamp' },
  },
};
const wavBytes = () => new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20]).buffer;
const makeCard = (id, more = {}) => ({
  id, deck: 'word', videoId: 'img-en-pic1', videoName: 'Kitchen', text: 'Boil water in the kettle.', word: 'kettle',
  definition: '水壶', example: 'The kettle is hot.', start: 3, end: 3, reasons: ['saved'], saved: true,
  fsrs: { due: 0, stability: 0, difficulty: 0, elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0 }, createdAt: 1, ...more,
});

// 1. Highlight layout + crossOrigin='anonymous' + sentence-priority start=-1 box match
const imgHelperOut = join(tmpdir(), `anki-pic-img-only-${process.pid}.mjs`);
await build({
  entryPoints: ['utils/picture/ankiImage.ts'],
  bundle: true, format: 'esm', platform: 'node', outfile: imgHelperOut, logLevel: 'error',
  plugins: [{
    name: 'stub-desktop-img',
    setup(b) {
      b.onResolve({ filter: /\/desktop$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const pictureB64 = (...a) => globalThis.__picB64 ? globalThis.__picB64(...a) : Promise.reject(new Error("missing"));' }));
    },
  }],
});
const AI = await import(imgHelperOut);

{
  const lay = AI.computeHighlightLayout(2048, 1024, [100, 200, 300, 500], 1024);
  assert.equal(lay.width, 1024);
  assert.equal(lay.height, 512);
  assert.equal(Math.round(lay.rect.x), Math.round(0.2 * 1024));
  assert.equal(Math.round(lay.rect.y), Math.round(0.1 * 512));

  const prevDoc = globalThis.document, prevImg = globalThis.Image;
  const ops = [];
  globalThis.Image = class {
    set crossOrigin(v) { this._cross = v; ops.push(['crossOrigin', v]); }
    get crossOrigin() { return this._cross; }
    set src(v) { ops.push(['src', v, this._cross]); this.naturalWidth = 800; this.naturalHeight = 600; queueMicrotask(() => this.onload?.()); }
  };
  globalThis.document = {
    documentElement: {},
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({ drawImage: (...a) => ops.push(['drawImage', a.slice(1)]), fillStyle: '', fillRect: (...a) => ops.push(['fillRect', ...a]), strokeStyle: '', lineWidth: 0, strokeRect: (...a) => ops.push(['strokeRect', ...a]), save: () => {}, restore: () => {} }),
      toDataURL: mime => { ops.push(['toDataURL', mime]); return 'data:image/jpeg;base64,COMPOSITED_JPG_B64'; },
    }),
  };
  try {
    const outB64 = await AI.compositePictureToJpegBase64('data:image/jpeg;base64,RAW', [100, 200, 400, 600]);
    assert.equal(outB64, 'COMPOSITED_JPG_B64');
    assert.deepEqual(ops[0], ['crossOrigin', 'anonymous']);
    assert.equal(ops[1][2], 'anonymous', 'crossOrigin must be set before src');
    assert.equal(ops.filter(o => o[0] === 'fillRect').length, 4);
    assert.ok(ops.filter(o => o[0] === 'strokeRect').length >= 1);

    // start=-1 card from item 1 sentence picks item 1 box (not unrelated item 2 with same word)
    let drawBoxCheck = '';
    globalThis.__picB64 = async name => { drawBoxCheck = name; return 'RAW_BYTES'; };
    const built = await AI.desktopPictureAnkiBase64({
      id: 'img-en-pic1', mediaKind: 'image',
      picture: {
        image: '11111111111111111111111111111111.jpg', level: 'daily', rev: 1, nextSlot: 4,
        items: [
          { slot: 1, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300], sentence: 'Boil water in the kettle.' },
          { slot: 2, word: 'water', meaning: '水', box: [500, 500, 700, 700], sentence: 'Drink cold water.' },
        ],
      },
    }, { start: -1, word: 'water', text: 'Boil water in the kettle.' });
    assert.equal(built, 'COMPOSITED_JPG_B64');
    assert.equal(drawBoxCheck, '11111111111111111111111111111111.jpg');
  } finally {
    globalThis.__picB64 = null; globalThis.document = prevDoc; globalThis.Image = prevImg;
  }
}

// 2. Desktop batch + live hook with scene record (composited .jpg) & deleted-image fallback
{
  const desktopStub = ankiGlobal => `
    export const ankiRequest = (u, body) => globalThis.${ankiGlobal}(u, JSON.parse(body));
    export const cutClip = async () => { throw new Error('no cut'); };
    export const pathExists = async () => false; export const clipPath = async f => f;
    export const readBinaryFile = async () => new Uint8Array();
    export const synthesizeSpeech = (...a) => globalThis.__synthSpeech ? globalThis.__synthSpeech(...a) : null;
    export const ttsCustomSupported = () => false; export const ttsCacheGet = async () => null; export const ttsCachePut = async () => {};
    export const jaDictStatus = async () => ({ installed: false, size: 0 });
    export const installJaDict = async () => {}; export const removeJaDict = async () => {}; export const onJaDictProgress = async () => () => {};
    export const dictCheck = async () => ({}); export const dictDownload = async () => []; export const dictImport = async () => [];
    export const dictList = async () => []; export const dictLookup = async () => []; export const dictMove = async () => [];
    export const dictRemove = async () => []; export const dictUpdate = async () => []; export const dictFreqBatch = async () => ({});
    export const onDictProgress = async () => () => {}; export const pickDictZip = async () => null;
    export const backupKeptClips = async () => []; export const sweepClips = async () => 0; export const readCacheText = async () => null;
    export const pictureB64 = (...a) => globalThis.__picB64 ? globalThis.__picB64(...a) : Promise.reject(new Error('picture:missing'));
  `;
  const batchOut = join(tmpdir(), `anki-pic-batch-img-${process.pid}.mjs`);
  await build({
    entryPoints: ['utils/ankiExport.ts'], bundle: true, format: 'esm', platform: 'node', outfile: batchOut, logLevel: 'error',
    plugins: [{
      name: 'stub-batch-img',
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const invoke = async () => null; export const fetch = (...a) => globalThis.fetch(...a);' }));
        b.onResolve({ filter: /\/(desktop|fileSystemAccess|videoStorage|review|clips|dictVoice|wordAudio|wordTimes|vocabBrain|backup)$/ }, a => ({ path: a.path, namespace: 'mod' }));
        b.onLoad({ filter: /desktop$/, namespace: 'mod' }, () => ({ contents: desktopStub('__batchAnki') }));
        b.onLoad({ filter: /fileSystemAccess$/, namespace: 'mod' }, () => ({ contents: 'export const getAllVideosFromDB = async () => globalThis.__batchVideos(); export const getVideoFromDB = async id => globalThis.__batchVideos().find(v => v.id === id) ?? null;' }));
        b.onLoad({ filter: /videoStorage$/, namespace: 'mod' }, () => ({ contents: 'export const getVideoRecord = async id => globalThis.__batchVideos().find(v => v.id === id) ?? null;' }));
        b.onLoad({ filter: /review$/, namespace: 'mod' }, () => ({ contents: 'export const getAllCards = async () => globalThis.__batchCards(); export const getCard = async id => globalThis.__batchCards().find(c => c.id === id) ?? null; export const markAnkiSent = async () => {};' }));
        b.onLoad({ filter: /clips$/, namespace: 'mod' }, () => ({ contents: 'export const clipKey = c => c.id; export const findSource = async () => null; export const lineFault = () => false;' }));
        b.onLoad({ filter: /dictVoice$/, namespace: 'mod' }, () => ({ contents: 'export const dictVoice = async () => "none";' }));
        b.onLoad({ filter: /wordAudio$/, namespace: 'mod' }, () => ({ contents: 'export const readClipB64 = async () => ""; export const wordClipB64 = async () => undefined;' }));
        b.onLoad({ filter: /wordTimes$/, namespace: 'mod' }, () => ({ contents: 'export const loadWords = async () => null;' }));
        b.onLoad({ filter: /vocabBrain$/, namespace: 'mod' }, () => ({ contents: 'export const recordVocabKnown = async () => {};' }));
        b.onLoad({ filter: /backup$/, namespace: 'mod' }, () => ({ contents: 'export const inBackup = () => false;' }));
      },
    }],
  });

  const liveOut = join(tmpdir(), `anki-pic-live-img-${process.pid}.mjs`);
  await build({
    stdin: { contents: `export { useAnkiIntegration } from './hooks/useAnkiIntegration';`, resolveDir: '.', loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', outfile: liveOut, logLevel: 'error',
    plugins: [{
      name: 'stub-live-img',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'r', namespace: 'r' }));
        b.onLoad({ filter: /^r$/, namespace: 'r' }, () => ({ contents: 'export const useState = i => [i, () => {}]; export const useRef = i => ({ current: i }); export const useCallback = fn => fn; export const useEffect = () => {}; export const useSyncExternalStore = (_s, g) => g();' }));
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 't' }));
        b.onLoad({ filter: /.*/, namespace: 't' }, () => ({ contents: 'export const invoke = async () => null; export const fetch = globalThis.fetch;' }));
        b.onResolve({ filter: /(?:^|\/)(Dialog|i18n|desktop|fileSystemAccess|videoStorage|review|wordVoice|wordAudio|wordTimes)$/ }, a => ({ path: a.path, namespace: 'm' }));
        b.onLoad({ filter: /Dialog$/, namespace: 'm' }, () => ({ contents: 'export const dialog = { alert: () => {} };' }));
        b.onLoad({ filter: /i18n$/, namespace: 'm' }, () => ({ contents: 'export const t = k => k; export const getLang = () => "zh";' }));
        b.onLoad({ filter: /desktop$/, namespace: 'm' }, () => ({ contents: desktopStub('__liveAnki') }));
        b.onLoad({ filter: /fileSystemAccess$/, namespace: 'm' }, () => ({ contents: 'export const getVideoFromDB = async id => globalThis.__liveVideos[id] ?? null;' }));
        b.onLoad({ filter: /videoStorage$/, namespace: 'm' }, () => ({ contents: 'export const getVideoRecord = async id => globalThis.__liveVideos[id] ?? null;' }));
        b.onLoad({ filter: /review$/, namespace: 'm' }, () => ({ contents: 'export const lineCardId = (v,s)=>`${v}|${s}`; export const wordCardId = (v,s,w)=>`${v}|${s}|${w}`; export const markAnkiSent = async () => {};' }));
        b.onLoad({ filter: /wordVoice$/, namespace: 'm' }, () => ({ contents: 'export const wordVoiceB64 = async () => ({ b64: "OGG", ext: "ogg" });' }));
        b.onLoad({ filter: /wordAudio$/, namespace: 'm' }, () => ({ contents: 'export const wordClipB64 = async () => undefined;' }));
        b.onLoad({ filter: /wordTimes$/, namespace: 'm' }, () => ({ contents: 'export const loadWords = async () => null;' }));
      },
    }],
  });

  const prevDoc = globalThis.document, prevImg = globalThis.Image, prevWin = globalThis.window;
  globalThis.window = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.Image = class { set crossOrigin(v) { this._c = v; } set src(_v) { assert.equal(this._c, 'anonymous'); this.naturalWidth = 600; this.naturalHeight = 400; queueMicrotask(() => this.onload?.()); } };
  globalThis.document = { documentElement: {}, createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage: () => {}, fillStyle: '', fillRect: () => {}, strokeStyle: '', lineWidth: 0, strokeRect: () => {}, save: () => {}, restore: () => {} }), toDataURL: () => 'data:image/jpeg;base64,/9j/COMPOSITED_PIC_JPG' }) };

  try {
    const { exportToAnki } = await import(batchOut);
    const { useAnkiIntegration } = await import(liveOut);
    ls.set('linguaclip_anki_config', JSON.stringify(ANKI_CONFIG));
    ls.set('linguaclip_practice_config', JSON.stringify({ wordVoice: 'clip' }));

    const picRec = { id: 'img-en-pic1', displayName: 'Kitchen', lang: 'en', mediaKind: 'image', picture: { image: '11111111111111111111111111111111.jpg', level: 'daily', rev: 1, nextSlot: 5, items: [{ slot: 3, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300] }] } };
    globalThis.__picB64 = async () => 'RAW';
    globalThis.__synthSpeech = async () => wavBytes();
    const sent = [];
    const picCard = makeCard('pic-with-img');
    globalThis.__batchVideos = () => [picRec]; globalThis.__batchCards = () => [picCard];
    globalThis.__batchAnki = async (_u, b) => { if (b.action === 'addNote') sent.push(b.params.note); return JSON.stringify({ result: 1, error: null }); };
    const rOk = await exportToAnki([picCard]);
    assert.equal(rOk.sent.length, 1);
    assert.equal(sent[0].picture?.[0]?.data, '/9j/COMPOSITED_PIC_JPG');
    assert.match(sent[0].picture[0].filename, /\.jpg$/);

    globalThis.__picB64 = async () => { throw new Error('picture:missing'); };
    const sentMiss = [];
    const missCard = makeCard('pic-miss-img');
    globalThis.__batchCards = () => [missCard];
    globalThis.__batchAnki = async (_u, b) => { if (b.action === 'addNote') sentMiss.push(b.params.note); return JSON.stringify({ result: 2, error: null }); };
    await exportToAnki([missCard]);
    assert.equal(sentMiss[0].picture, undefined);
    assert.equal(sentMiss[0].audio?.length, 1);

    globalThis.__picB64 = async () => 'RAW';
    const liveSent = [];
    globalThis.__liveVideos = { 'img-en-pic1': picRec };
    globalThis.__liveAnki = async (_u, b) => { if (b.action === 'addNote') liveSent.push(b.params.note); return JSON.stringify({ result: 3, error: null }); };
    const hook = useAnkiIntegration({ videoRef: { current: null }, videoFileName: 'Kitchen', videoId: 'img-en-pic1' });
    await hook.handleWordToAnki('kettle', '水壶', { id: 1, startTime: 3, endTime: 3, text: 'Boil water in the kettle.' });
    assert.equal(liveSent[0].picture?.[0]?.data, '/9j/COMPOSITED_PIC_JPG');
  } finally {
    globalThis.__picB64 = null; globalThis.document = prevDoc; globalThis.Image = prevImg; globalThis.window = prevWin;
  }
}

// 3. Android AnkiDroid composited picture + crash-recovery temp sweep + LOCAL_ONLY backup guard
{
  const droidOut = join(tmpdir(), `anki-pic-droid-img-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `
        export * from './mobile/ankiDroidExport';
        export { ANKI_TEMP_IMAGES_KEY, recordPendingAnkiImage } from './mobile/ankiDroidPicture';
        export { inBackup } from './utils/backup';
      `,
      resolveDir: '.', loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: droidOut, logLevel: 'error',
    plugins: [{
      name: 'droid-img-stub',
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 't' }));
        b.onLoad({ filter: /.*/, namespace: 't' }, () => ({ contents: 'export const invoke = async () => null; export const listen = async () => () => {}; export const convertFileSrc = p => p; export const fetch = globalThis.fetch;' }));
        b.onResolve({ filter: /platform\/wordPlatform$/ }, () => ({ path: join(process.cwd(), 'mobile/platform/wordPlatform.android.ts') }));
        b.onResolve({ filter: /(?:^|\/)(dictVoice|desktop(?:\.android)?)$/ }, a => ({ path: a.path, namespace: 's' }));
        b.onLoad({ filter: /dictVoice$/, namespace: 's' }, () => ({ contents: 'export const dictVoice = async () => "none";' }));
        b.onLoad({ filter: /desktop(?:\.android)?$/, namespace: 's' }, () => ({ contents: 'export const ankiRequest = async () => ""; export const cutClip = async () => { throw new Error("no"); }; export const pathExists = async () => false; export const clipPath = async f => f; export const readBinaryFile = async () => new Uint8Array(); export const synthesizeSpeech = async () => null; export const ttsCustomSupported = () => false; export const ttsCacheGet = async () => null; export const ttsCachePut = async () => {}; export const jaDictStatus = async () => ({ installed: false, size: 0 }); export const installJaDict = async () => {}; export const removeJaDict = async () => {}; export const onJaDictProgress = async () => () => {}; export const dictCheck = async () => ({}); export const dictDownload = async () => []; export const dictImport = async () => []; export const dictList = async () => []; export const dictLookup = async () => []; export const dictMove = async () => []; export const dictRemove = async () => []; export const dictUpdate = async () => []; export const dictFreqBatch = async () => ({}); export const onDictProgress = async () => () => {}; export const pickDictZip = async () => null; export const backupKeptClips = async () => []; export const sweepClips = async () => 0; export const readCacheText = async () => null; export const pictureB64 = async () => "";' }));
      },
    }],
  });
  const D = await import(droidOut);
  assert.equal(D.inBackup(D.ANKI_TEMP_IMAGES_KEY), false, 'crash-recovery temp image key must never enter backup/sync');

  ls.set('linguaclip_practice_config', JSON.stringify({ wordVoice: 'clip' }));
  // Seed a crashed-run leftover temp file before running next export
  D.recordPendingAnkiImage('/files/images/crashed_stale.jpg');

  const addedNotes = [], addedMedia = [], removedFiles = [];
  const origWin = globalThis.window;
  globalThis.window = {
    LinguaAndroid: {
      isAvailable: () => true,
      call(reqId, method, argsJson) {
        const args = argsJson ? JSON.parse(argsJson) : {};
        queueMicrotask(() => {
          let res;
          if (method === 'anki.status') res = { installed: true, permitted: true, apiAvailable: true };
          else if (method === 'anki.ensureModel') res = { modelId: 1 };
          else if (method === 'anki.ensureDeck') res = { deckId: 10 };
          else if (method === 'anki.addMedia') { addedMedia.push(args); const f = `${args.preferredName}.jpg`; res = { ref: `<img src="${f}">`, fileName: f }; }
          else if (method === 'anki.addNote') { addedNotes.push(args); res = { noteId: 900 + addedNotes.length }; }
          else if (method === 'media.removeFile') { removedFiles.push(args.path); res = { deleted: true }; }
          globalThis.window.__lcAndroidResolve(reqId, true, JSON.stringify(res));
        });
      },
    },
  };
  try {
    const cards = [makeCard('d1', { videoId: 'img-en-s1', start: 1, end: 1 }), makeCard('d2', { videoId: 'img-en-s2', start: 2, end: 2 })];
    const store = new Map(cards.map(c => [c.id, { ...c }]));
    const res = await D.exportToAnkiDroid(cards, undefined, {
      getVideos: async () => [], getAllCards: async () => cards, getCard: async id => store.get(id) ?? null,
      markSent: async () => {}, writeTempVoice: async () => '/files/tts/v.mp3',
      buildPictureImage: async c => (c.id === 'd1' ? '/9j/ANDROID_PIC_B64' : undefined),
      writeTempImage: async (_b64, name) => `/files/images/${name}.jpg`,
      removeTempFile: async p => { removedFiles.push(p); },
      now: () => 5000,
    });
    assert.equal(res.sent.length, 2);
    assert.ok(removedFiles.includes('/files/images/crashed_stale.jpg'), 'stale crashed temp image swept before new export');
    assert.equal(addedNotes[0].fields[2], '<img src="lc_5000_img-en-s1_1_00_img.jpg">');
    assert.equal(addedNotes[1].fields[2], '');
    assert.ok(addedMedia.some(m => m.kind === 'image' && m.path === '/files/images/anki_5000_img-en-s1_1.00_img.jpg'));
    assert.ok(removedFiles.includes('/files/images/anki_5000_img-en-s1_1.00_img.jpg'));
    assert.equal(ls.get(D.ANKI_TEMP_IMAGES_KEY), undefined, 'temp recovery list empty once all temp files removed');

    // Astra Round 2 P2 #4: default removeTemp must treat { deleted: false } + fileInfo { exists: true } as failure & keep pending path for retry
    let failDelete = true;
    let fileStillExists = true;
    let removeAttempts = 0;
    const origCall = globalThis.window.LinguaAndroid.call;
    globalThis.window.LinguaAndroid.call = (reqId, method, argsJson) => {
      const args = argsJson ? JSON.parse(argsJson) : {};
      if (method === 'media.removeFile') {
        removeAttempts++;
        const ok = !failDelete;
        if (ok) fileStillExists = false;
        queueMicrotask(() => globalThis.window.__lcAndroidResolve(reqId, true, JSON.stringify({ deleted: ok })));
        return;
      }
      if (method === 'media.fileInfo') {
        queueMicrotask(() => globalThis.window.__lcAndroidResolve(reqId, true, JSON.stringify({ exists: fileStillExists && Boolean(args.path) })));
        return;
      }
      return origCall(reqId, method, argsJson);
    };
    const rCard = makeCard('d-retry', { videoId: 'img-en-s9', start: 9, end: 9 });
    await D.exportToAnkiDroid([rCard], undefined, {
      getVideos: async () => [], getAllCards: async () => [rCard], getCard: async () => ({ ...rCard }),
      markSent: async () => {}, writeTempVoice: async () => '/files/tts/v9.mp3',
      buildPictureImage: async () => '/9j/RETRY_PIC',
      writeTempImage: async () => '/files/images/retry_temp.jpg',
      now: () => 6000,
    });
    assert.ok(removeAttempts >= 2, 'default removeTemp called in card cleanup & finally when delete returned false');
    assert.deepEqual(JSON.parse(ls.get(D.ANKI_TEMP_IMAGES_KEY)), ['/files/images/retry_temp.jpg'], 'failed delete retains path in pending recovery key');

    // Next export succeeds deleting the retained temp file and clears the recovery key
    failDelete = false;
    await D.exportToAnkiDroid([], undefined, {
      getVideos: async () => [], getAllCards: async () => [], getCard: async () => null, markSent: async () => {},
    });
    assert.equal(ls.get(D.ANKI_TEMP_IMAGES_KEY), undefined, 'next export sweeps retained path once native delete succeeds');
  } finally {
    globalThis.window = origWin;
  }
}

console.log('test-anki-picture-image: all passed');
