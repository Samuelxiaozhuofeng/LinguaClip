/**
 * Verifies Anki export behavior for picture word cards (`img-<lang>-...`) across all three paths:
 * 1. Desktop batch export (`utils/ankiExport.ts`)
 * 2. Desktop live add (`hooks/useAnkiIntegration.ts`)
 * 3. Android AnkiDroid export (`mobile/ankiDroidExport.ts` + `mobile/platform/wordPlatform.android.ts`)
 *
 * Run with: node test-anki-picture.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// --- Minimal browser globals shared by bundled modules ---
const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
};

class FakeNode {
  constructor(nodeType, textContent = '') {
    this.nodeType = nodeType;
    this.textContent = textContent;
    this.childNodes = [];
  }
}
FakeNode.TEXT_NODE = 3;
class FakeElement extends FakeNode {
  constructor(tagName, attrs = {}) {
    super(1, '');
    this.tagName = tagName.toUpperCase();
    this._attrs = attrs;
  }
  getAttribute(k) { return this._attrs[k] ?? null; }
}
globalThis.Node = FakeNode;
globalThis.Element = FakeElement;
globalThis.DOMParser = class {
  parseFromString(html) {
    const root = new FakeElement('body');
    const stack = [root];
    const re = /<\/?([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
      const parent = stack[stack.length - 1];
      if (m[3] !== undefined) {
        parent.childNodes.push(new FakeNode(3, m[3]));
      } else if (m[0].startsWith('</')) {
        if (stack.length > 1) stack.pop();
      } else {
        const tag = m[1].toLowerCase();
        const attrs = {};
        const src = /src=["']([^"']*)["']/i.exec(m[2] || '');
        if (src) attrs.src = src[1];
        const el = new FakeElement(tag, attrs);
        parent.childNodes.push(el);
        if (!['br', 'img'].includes(tag) && !m[0].endsWith('/>')) stack.push(el);
      }
    }
    return { body: root };
  }
};

const makeCard = (id, more = {}) => ({
  id,
  deck: 'word',
  videoId: 'img-en-pic1',
  videoName: 'Kitchen Scene',
  text: 'Boil water in the kettle.',
  word: 'kettle',
  definition: '水壶',
  example: 'The kettle is hot.',
  start: 3,
  end: 3,
  reasons: ['saved'],
  saved: true,
  fsrs: { due: 0, stability: 0, difficulty: 0, elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0 },
  createdAt: 1,
  ...more,
});

const ANKI_CONFIG = {
  url: 'http://127.0.0.1:8765',
  card: {
    deckName: 'Anki::Default',
    modelName: 'Basic',
    deckByLang: { en: 'Anki::English', ja: 'Anki::Japanese' },
    fieldMapping: {
      Sentence: 'sentence',
      Audio: 'audio',
      Image: 'screenshot',
      Word: 'word',
      Definition: 'definition',
      Example: 'example',
      Video: 'videoName',
      Time: 'timestamp',
    },
  },
};

const wavBytes = () => new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
]).buffer;
const oggBytes = () => new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]).buffer;

const desktopStub = (ankiGlobal, cutImpl) => `
  export const ankiRequest = (u, body) => globalThis.${ankiGlobal}(u, JSON.parse(body));
  export const cutClip = ${cutImpl};
  export const pathExists = async () => true;
  export const clipPath = async f => f;
  export const readBinaryFile = async () => new Uint8Array([1, 2, 3]);
  export const synthesizeSpeech = (...a) => globalThis.__synthSpeech ? globalThis.__synthSpeech(...a) : null;
  export const ttsCustomSupported = () => globalThis.__ttsCustom ?? false;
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
  export const backupKeptClips = async () => [];
  export const sweepClips = async () => 0;
  export const readCacheText = async () => null; export const pictureB64 = async () => { throw new Error('picture:missing'); };
`;

// =========================================================================
// 1. Desktop Batch Export (utils/ankiExport.ts + real utils/wordVoice.ts)
// =========================================================================
{
  const batchOut = join(tmpdir(), `anki-pic-batch-${process.pid}.mjs`);
  await build({
    entryPoints: ['utils/ankiExport.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: batchOut,
    logLevel: 'error',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-batch',
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const invoke = async () => null; export const fetch = (...a) => globalThis.fetch(...a);' }));
        b.onResolve({ filter: /\/(desktop|fileSystemAccess|videoStorage|review|clips|dictVoice|wordAudio|wordTimes|vocabBrain)$/ }, a => ({ path: a.path, namespace: 'mod' }));
        b.onLoad({ filter: /desktop$/, namespace: 'mod' }, () => ({
          contents: desktopStub('__batchAnki', '(...a) => globalThis.__batchCut(...a)'),
        }));
        b.onLoad({ filter: /fileSystemAccess$/, namespace: 'mod' }, () => ({
          contents: `
            export const getAllVideosFromDB = async () => globalThis.__batchVideos();
            export const getVideoFromDB = async id => globalThis.__batchVideos().find(v => v.id === id) ?? null;
          `,
        }));
        b.onLoad({ filter: /videoStorage$/, namespace: 'mod' }, () => ({
          contents: 'export const getVideoRecord = async id => globalThis.__batchVideos().find(v => v.id === id) ?? null;',
        }));
        b.onLoad({ filter: /review$/, namespace: 'mod' }, () => ({
          contents: `
            export const getAllCards = async () => globalThis.__batchCards();
            export const getCard = async id => globalThis.__batchCards().find(c => c.id === id) ?? null;
            export const markAnkiSent = async (id, at) => globalThis.__batchMark(id, at);
          `,
        }));
        b.onLoad({ filter: /clips$/, namespace: 'mod' }, () => ({
          contents: `
            export const clipKey = c => \`\${c.videoId}_\${c.start.toFixed(2)}\`;
            export const findSource = (...a) => globalThis.__batchFindSource(...a);
            export const lineFault = e => /^(ffmpeg|clip|missing):/.test(e instanceof Error ? e.message : String(e));
          `,
        }));
        b.onLoad({ filter: /dictVoice$/, namespace: 'mod' }, () => ({
          contents: 'export const dictVoice = (...a) => globalThis.__batchDictVoice(...a);',
        }));
        b.onLoad({ filter: /wordAudio$/, namespace: 'mod' }, () => ({
          contents: `
            export const readClipB64 = (...a) => globalThis.__batchReadClipB64(...a);
            export const wordClipB64 = (...a) => globalThis.__batchWordClipB64(...a);
          `,
        }));
        b.onLoad({ filter: /wordTimes$/, namespace: 'mod' }, () => ({
          contents: 'export const loadWords = async () => null;',
        }));
        b.onLoad({ filter: /vocabBrain$/, namespace: 'mod' }, () => ({
          contents: 'export const recordVocabKnown = async () => {};',
        }));
      },
    }],
  });

  const { exportToAnki } = await import(batchOut);
  ls.set('linguaclip_anki_config', JSON.stringify(ANKI_CONFIG));
  // Explicitly set wordVoice = 'clip': picture card MUST bypass this and still fetch word voice.
  ls.set('linguaclip_practice_config', JSON.stringify({ wordVoice: 'clip' }));
  ls.set('linguaclip_tts_config', JSON.stringify({
    mode: 'custom',
    provider: 'openai',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:9999/v1',
    model: 'tts-1',
    voices: { en: 'alloy' },
    speed: 1,
  }));
  globalThis.__ttsCustom = true;
  const origFetchBatch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    voiceCalls.push({ synth: body.input, voice: body.voice });
    if (body.input === 'ghost') return new Response('missing', { status: 404 });
    return new Response(wavBytes(), { status: 200, headers: { 'content-type': 'audio/wav' } });
  };

  const sentNotes = [];
  const cutCalls = [];
  const findSourceCalls = [];
  const readClipCalls = [];
  const wordClipCalls = [];
  const voiceCalls = [];
  const marked = [];

  const picOk = makeCard('pic-ok', { videoId: 'img-en-pic1', word: 'kettle', start: 3, end: 3 });
  const picLong = makeCard('pic-long', { videoId: 'img-en-pic1', word: 'a'.repeat(301), start: 4, end: 4 });
  const picSilent = makeCard('pic-none', { videoId: 'img-en-pic1', word: 'ghost', start: 5, end: 5 });
  const videoReg = makeCard('vid-reg', {
    videoId: 'v-en',
    videoName: 'Episode 1',
    text: 'I need a coffee now.',
    word: 'coffee',
    definition: '咖啡',
    example: 'Hot coffee.',
    start: 65,
    end: 68,
  });

  const cards = [picOk, picLong, picSilent, videoReg];
  globalThis.__batchVideos = () => [{ id: 'v-en', lang: 'en', videoPath: '/videos/ep1.mp4' }]; // no img-en-pic1 record!
  globalThis.__batchCards = () => cards;
  globalThis.__batchMark = async (id, at) => { marked.push([id, at]); };
  globalThis.__batchFindSource = async c => { findSourceCalls.push(c.id); return { path: '/videos/ep1.mp4', offset: 0 }; };
  globalThis.__batchCut = async (src, from, to, name) => {
    cutCalls.push({ src, from, to, name });
    return { file: `${name}.m4a`, image: `${name}.jpg` };
  };
  globalThis.__batchReadClipB64 = async file => {
    readClipCalls.push(file);
    return file.endsWith('.jpg') ? 'SHOT_B64' : 'LINE_M4A_B64';
  };
  globalThis.__batchWordClipB64 = async (_src, _line, word) => {
    wordClipCalls.push(word);
    return 'CLIP_WORD_M4A_B64';
  };
  globalThis.__batchDictVoice = async (word, lang) => {
    voiceCalls.push({ word, lang });
    return 'none';
  };
  globalThis.__synthSpeech = async (word, voice) => {
    voiceCalls.push({ synth: word, voice });
    if (word === 'ghost') return null;
    // Return real WAV bytes so tts/route detects wav format -> .wav filename!
    return wavBytes();
  };
  globalThis.__batchAnki = async (_url, body) => {
    if (body.action === 'addNote') {
      sentNotes.push(body.params.note);
      return JSON.stringify({ result: 100 + sentNotes.length, error: null });
    }
    return JSON.stringify({ result: 6, error: null });
  };

  let res;
  try {
    res = await exportToAnki(cards);
  } finally {
    globalThis.fetch = origFetchBatch;
    globalThis.__ttsCustom = false;
    ls.delete('linguaclip_tts_config');
  }
  assert.equal(res.stopped, undefined);
  assert.deepEqual(res.sent, ['pic-ok', 'pic-long', 'pic-none', 'vid-reg']);
  assert.equal(res.silent, 2, 'pic-long + pic-none are text-only; pic-ok has word voice so NOT silent');

  // Picture card with voice: word audio only, no clip cut, no screenshot, empty timestamp, .wav ext
  const nOk = sentNotes[0];
  assert.equal(nOk.deckName, 'Anki::English', 'language inferred from img-en- without DB record');
  assert.equal(nOk.fields.Time, '', 'picture card timestamp must be empty');
  assert.equal(nOk.fields.Word, 'kettle');
  assert.equal(nOk.fields.Definition, '水壶');
  assert.equal(nOk.fields.Example, 'The kettle is hot.');
  assert.equal(nOk.picture, undefined, 'picture card must not attach screenshot');
  assert.equal(nOk.audio?.length, 1, 'picture card attaches only word audio');
  assert.equal(nOk.audio[0].data, Buffer.from(wavBytes()).toString('base64'));
  assert.match(nOk.audio[0].filename, /^linguaclip_word_\d+\.wav$/, 'filename extension follows voice ext');

  // Picture card >300 chars & voice missing: text only, empty timestamp, no media
  for (const n of [sentNotes[1], sentNotes[2]]) {
    assert.equal(n.fields.Time, '');
    assert.equal(n.picture, undefined);
    assert.equal(n.audio, undefined);
  }

  // Never called findSource/cutClip/readClipB64/wordClipB64 for any picture card
  assert.deepEqual(findSourceCalls, ['vid-reg']);
  assert.equal(cutCalls.length, 1);
  assert.deepEqual(wordClipCalls, ['coffee']);
  // Paid TTS: Anki word audio = the chosen service only (no dictionary). 301-char word dropped before any request;
  // video card must not hit wordVoice when wordVoice='clip'; 404 is not retried (one call for 'ghost').
  assert.deepEqual(voiceCalls.filter(v => v.word), [], 'paid mode never asks the dictionary for Anki word audio');
  assert.deepEqual(
    voiceCalls.filter(v => v.synth).map(v => v.synth),
    ['kettle', 'ghost'],
    'bypassed wordVoice=clip for picture cards, dropped >300 chars, skipped video card, 404 not retried',
  );

  // Regression: normal video card behavior unchanged
  const nVid = sentNotes[3];
  assert.equal(nVid.deckName, 'Anki::English');
  assert.equal(nVid.fields.Time, '01:05');
  assert.equal(nVid.picture?.length, 1);
  assert.equal(nVid.audio?.length, 2);
  assert.match(nVid.audio[0].filename, /\.m4a$/);
  assert.match(nVid.audio[1].filename, /\.m4a$/);
}

// =========================================================================
// 2. Desktop Live Add (hooks/useAnkiIntegration.ts)
// =========================================================================
{
  const liveOut = join(tmpdir(), `anki-pic-live-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: `
        export { useAnkiIntegration, withLangDeck } from './hooks/useAnkiIntegration';
        export { __reset, __render } from 'react';
      `,
      resolveDir: '.',
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: liveOut,
    logLevel: 'error',
    plugins: [{
      name: 'stub-live',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-shim', namespace: 'shim' }));
        b.onLoad({ filter: /^react-shim$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
            let states = [], refs = [], cbs = [], effects = [], si = 0, ri = 0, ci = 0, ei = 0;
            const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
            export const __reset = () => { for (const e of effects) e?.cleanup?.(); states = []; refs = []; cbs = []; effects = []; si = ri = ci = ei = 0; };
            export const __render = (fn) => {
              si = ri = ci = ei = 0;
              const out = fn();
              for (const e of effects) { if (e && e.pending) { e.pending = false; e.cleanup?.(); e.cleanup = e.cb() || undefined; } }
              return out;
            };
            export const useState = init => { const i = si++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
            export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
            export const useCallback = (fn, deps) => { const i = ci++; if (cbs[i] && same(deps, cbs[i].deps)) return cbs[i].fn; cbs[i] = { fn, deps }; return fn; };
            export const useEffect = (cb, deps) => { const i = ei++; const prev = effects[i]; if (!prev || !deps || !same(deps, prev.deps)) effects[i] = { cb, deps, cleanup: prev?.cleanup, pending: true }; };
            export const useSyncExternalStore = (_s, g) => g();
          `,
        }));
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri' }));
        b.onLoad({ filter: /.*/, namespace: 'tauri' }, () => ({ contents: 'export const invoke = async () => null; export const fetch = globalThis.fetch;' }));
        b.onResolve({ filter: /(?:^|\/)(Dialog|i18n|desktop|fileSystemAccess|videoStorage|review|wordVoice|wordAudio|wordTimes)$/ }, a => ({ path: a.path, namespace: 'mod' }));
        b.onLoad({ filter: /Dialog$/, namespace: 'mod' }, () => ({ contents: 'export const dialog = { alert: (...a) => globalThis.__liveAlerts.push(a) };' }));
        b.onLoad({ filter: /i18n$/, namespace: 'mod' }, () => ({ contents: "export const t = k => k; export const getLang = () => 'zh';" }));
        b.onLoad({ filter: /desktop$/, namespace: 'mod' }, () => ({
          contents: desktopStub('__liveAnki', "async () => { throw new Error('no cut expected'); }"),
        }));
        b.onLoad({ filter: /fileSystemAccess$/, namespace: 'mod' }, () => ({
          contents: 'export const getVideoFromDB = async id => globalThis.__liveVideos[id] ?? null;',
        }));
        b.onLoad({ filter: /videoStorage$/, namespace: 'mod' }, () => ({
          contents: 'export const getVideoRecord = async id => globalThis.__liveVideos[id] ?? null;',
        }));
        b.onLoad({ filter: /review$/, namespace: 'mod' }, () => ({
          contents: `
            export const lineCardId = (v, s) => \`\${v}|\${s.toFixed(2)}\`;
            export const wordCardId = (v, s, w) => \`\${v}|\${s.toFixed(2)}|\${w}\`;
            export const markAnkiSent = async (id, at) => { globalThis.__liveMarked.push([id, at]); };
          `,
        }));
        b.onLoad({ filter: /wordVoice$/, namespace: 'mod' }, () => ({
          contents: 'export const wordVoiceB64 = (...a) => globalThis.__liveWordVoice(...a);',
        }));
        b.onLoad({ filter: /wordAudio$/, namespace: 'mod' }, () => ({
          contents: 'export const wordClipB64 = (...a) => globalThis.__liveWordClip(...a);',
        }));
        b.onLoad({ filter: /wordTimes$/, namespace: 'mod' }, () => ({
          contents: 'export const loadWords = async () => null;',
        }));
      },
    }],
  });

  const { useAnkiIntegration, __reset, __render } = await import(liveOut);
  ls.set('linguaclip_anki_config', JSON.stringify(ANKI_CONFIG));
  ls.set('linguaclip_practice_config', JSON.stringify({ wordVoice: 'clip' }));

  const liveNotes = [];
  const liveWordClips = [];
  const liveVoiceCalls = [];
  globalThis.__liveAlerts = [];
  globalThis.__liveMarked = [];
  globalThis.__liveVideos = { 'v-en': { id: 'v-en', lang: 'en', videoPath: '/videos/ep1.mp4' } }; // no img-en-pic1 in DB
  globalThis.__liveWordVoice = async (word, videoId) => {
    liveVoiceCalls.push({ word, videoId });
    if (word.length > 300 || word === 'missing') return undefined;
    return { b64: 'OGG_WORD_B64', ext: 'ogg' };
  };
  globalThis.__liveWordClip = async (_src, _sub, word) => {
    liveWordClips.push(word);
    return 'LIVE_WORD_CLIP_B64';
  };
  globalThis.__liveAnki = async (_url, body) => {
    if (body.action === 'addNote') liveNotes.push(body.params.note);
    return JSON.stringify({ result: 201, error: null });
  };

  // Picture card live add: no <video>, wordVoice='clip' bypassed, empty timestamp, .ogg filename, no screenshot/line clip
  __reset();
  const picHook = __render(() => useAnkiIntegration({
    videoRef: { current: null },
    videoFileName: 'Kitchen Scene',
    videoId: 'img-en-pic1',
  }));
  await picHook.handleWordToAnki('kettle', '水壶', { id: 1, startTime: 4, endTime: 4, text: 'Boil the kettle.' }, 'Hot kettle.');
  assert.equal(globalThis.__liveAlerts.length, 0);
  assert.equal(liveNotes.length, 1);
  assert.equal(liveNotes[0].deckName, 'Anki::English');
  assert.equal(liveNotes[0].fields.Time, '', 'live picture card timestamp must be empty');
  assert.equal(liveNotes[0].picture, undefined, 'live picture card must have no screenshot');
  assert.equal(liveNotes[0].audio?.length, 1, 'live picture card must have only word audio');
  assert.equal(liveNotes[0].audio[0].data, 'OGG_WORD_B64');
  assert.match(liveNotes[0].audio[0].filename, /^linguaclip_word_\d+\.ogg$/);
  assert.equal(liveWordClips.length, 0);
  assert.equal(globalThis.__liveMarked[0][0], 'img-en-pic1|4.00|kettle');

  // Picture card >300 chars or missing voice: sends text-only without throwing or falling back to clip
  await picHook.handleWordToAnki('x'.repeat(301), 'too long', { id: 2, startTime: 5, endTime: 5, text: 'Long word.' });
  await picHook.handleWordToAnki('missing', 'absent', { id: 3, startTime: 6, endTime: 6, text: 'Missing voice.' });
  assert.equal(liveNotes[1].audio, undefined);
  assert.equal(liveNotes[1].fields.Time, '');
  assert.equal(liveNotes[2].audio, undefined);
  assert.equal(liveNotes[2].fields.Time, '');

  // Normal video card regression with fake <video>, AudioContext, MediaRecorder, FileReader, canvas
  const origWindow = globalThis.window;
  const origDoc = globalThis.document;
  const origAudioCtx = globalThis.AudioContext;
  const origMediaRec = globalThis.MediaRecorder;
  const origFileReader = globalThis.FileReader;
  globalThis.window = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.document = {
    createElement: tag => {
      assert.equal(tag, 'canvas');
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => {} }),
        toDataURL: () => 'data:image/jpeg;base64,CANVAS_SHOT',
      };
    },
  };
  globalThis.AudioContext = class {
    resume = async () => {};
    createMediaElementSource = () => ({ connect: () => {}, disconnect: () => {} });
    createGain = () => ({ gain: { value: 1 }, connect: () => {} });
    createMediaStreamDestination = () => ({ stream: {} });
  };
  globalThis.MediaRecorder = class {
    static isTypeSupported = m => m === 'audio/mp4;codecs=mp4a.40.2';
    state = 'inactive';
    start = () => { this.state = 'recording'; this.ondataavailable?.({ data: { size: 4 } }); };
    stop = () => { this.state = 'inactive'; this.onstop?.(); };
  };
  globalThis.FileReader = class {
    readAsDataURL = () => { this.result = 'data:audio/mp4;base64,REC_LINE_M4A'; queueMicrotask(() => this.onloadend?.()); };
  };
  try {
    __reset();
    const fakeVideo = {
      videoWidth: 640,
      videoHeight: 360,
      duration: 200,
      currentTime: 0,
      paused: true,
      playbackRate: 1,
      volume: 1,
      dataset: {},
      play: async () => {},
      pause: () => {},
    };
    const vidHook = __render(() => useAnkiIntegration({
      videoRef: { current: fakeVideo },
      videoFileName: 'Episode 1',
      videoId: 'v-en',
    }));
    await vidHook.handleWordToAnki('coffee', '咖啡', { id: 10, startTime: 65, endTime: 66, text: 'I need coffee.' }, 'Ex');
    const nVid = liveNotes[3];
    assert.equal(nVid.fields.Time, '01:05');
    assert.equal(nVid.picture?.[0].data, 'CANVAS_SHOT');
    assert.equal(nVid.audio?.length, 2);
    assert.match(nVid.audio[0].filename, /\.m4a$/);
    assert.match(nVid.audio[1].filename, /\.m4a$/);
    assert.deepEqual(liveWordClips, ['coffee']);
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDoc;
    globalThis.AudioContext = origAudioCtx;
    globalThis.MediaRecorder = origMediaRec;
    globalThis.FileReader = origFileReader;
  }
}

// =========================================================================
// 3. Android AnkiDroid Export (mobile/ankiDroidExport.ts + wordPlatform.android.ts)
// =========================================================================
{
  const droidOut = join(tmpdir(), `anki-pic-droid-${process.pid}.mjs`);
  await build({
    entryPoints: ['mobile/ankiDroidExport.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: droidOut,
    logLevel: 'error',
    jsx: 'automatic',
    plugins: [{
      name: 'android-swap-and-stub',
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri' }));
        b.onLoad({ filter: /.*/, namespace: 'tauri' }, () => ({ contents: 'export const invoke = async () => null; export const listen = async () => () => {}; export const convertFileSrc = p => p; export const fetch = (...a) => globalThis.fetch;' }));
        // Mirror vite.android.config.ts swap: wordPlatform.ts -> wordPlatform.android.ts
        b.onResolve({ filter: /platform\/wordPlatform$/ }, () => ({
          path: join(process.cwd(), 'mobile/platform/wordPlatform.android.ts'),
        }));
        b.onResolve({ filter: /(?:^|\/)(dictVoice|desktop(?:\.android)?)$/ }, a => ({ path: a.path, namespace: 'astub' }));
        b.onLoad({ filter: /dictVoice$/, namespace: 'astub' }, () => ({ contents: 'export const dictVoice = (...a) => globalThis.__droidDictVoice(...a);' }));
        b.onLoad({ filter: /desktop(?:\.android)?$/, namespace: 'astub' }, () => ({
          contents: desktopStub('__unusedAnki', 'async () => { throw new Error("no cut"); }'),
        }));
      },
    }],
  });

  const { exportToAnkiDroid } = await import(droidOut);
  ls.set('linguaclip_practice_config', JSON.stringify({ wordVoice: 'clip' }));

  const addedNotes = [];
  const addedMedia = [];
  const removedFiles = [];
  const writtenTemps = [];
  const cuts = [];
  const origWindow = globalThis.window;
  globalThis.window = {
    LinguaAndroid: {
      isAvailable: () => true,
      call(reqId, method, argsJson) {
        const args = argsJson ? JSON.parse(argsJson) : {};
        queueMicrotask(() => {
          let res;
          if (method === 'anki.status') res = { installed: true, permitted: true, apiAvailable: true };
          else if (method === 'anki.ensureModel') res = { modelId: 1 };
          else if (method === 'anki.ensureDeck') res = { deckId: args.name === 'LinguaClip::Japanese' ? 20 : 10 };
          else if (method === 'anki.addMedia') {
            addedMedia.push(args);
            const ext = args.path.includes('.') ? args.path.split('.').pop() : (args.kind === 'image' ? 'jpg' : 'm4a');
            const fileName = `${args.preferredName}.${ext}`;
            const ref = args.kind === 'audio' ? `[sound:${fileName}]` : `<img src="${fileName}">`;
            res = { ref, fileName };
          } else if (method === 'anki.addNote') {
            addedNotes.push(args);
            res = { noteId: 700 + addedNotes.length };
          } else if (method === 'media.removeFile') {
            removedFiles.push(args.path);
            res = { deleted: true };
          }
          globalThis.window.__lcAndroidResolve(reqId, true, JSON.stringify(res));
        });
      },
    },
  };

  try {
    globalThis.__droidDictVoice = async (w) => {
      if (w === '猫') return wavBytes(); // real WAV header -> ext 'wav'
      return 'none';
    };
    globalThis.__synthSpeech = async () => null;

    const picWav = makeCard('droid-pic-wav', {
      videoId: 'img-ja-s1',
      videoName: 'Street',
      text: '猫がいる。',
      word: '猫',
      definition: 'cat',
      example: 'There is a cat.',
      start: 2,
      end: 2,
    });
    const picLong = makeCard('droid-pic-long', {
      videoId: 'img-en-s2',
      word: 'z'.repeat(301),
      start: 7,
      end: 7,
    });
    const picMiss = makeCard('droid-pic-miss', {
      videoId: 'img-en-s3',
      word: 'absent',
      start: 8,
      end: 8,
    });
    const vidCard = makeCard('droid-vid', {
      videoId: 'v-en',
      videoName: 'Show 1',
      text: 'hello apple today',
      word: 'apple',
      definition: '苹果',
      start: 65,
      end: 68,
    });

    const cards = [picWav, picLong, picMiss, vidCard];
    const store = new Map(cards.map(c => [c.id, { ...c }]));
    const res = await exportToAnkiDroid(cards, undefined, {
      getVideos: async () => [{ id: 'v-en', lang: 'en' }],
      getAllCards: async () => cards,
      getCard: async id => store.get(id) ?? null,
      markSent: async (id, at) => { const c = store.get(id); if (c) c.ankiAt = at; },
      clipPath: async f => `/files/clips/${f}`,
      pathExists: async () => false,
      findSource: async c => ({ path: `/files/media/${c.videoId}.m4a`, offset: 0 }),
      cutClip: async (_src, _from, _to, name) => { cuts.push(name); return { file: `${name}.m4a`, image: null }; },
      loadWords: async () => [
        { w: 'hello', from: 65000, to: 65800 },
        { w: 'apple', from: 65900, to: 66600 },
        { w: 'today', from: 66700, to: 67800 },
      ],
      writeTempVoice: async (_bytes, ext, fileName) => {
        const p = `/files/tts-cache/${fileName}`;
        writtenTemps.push({ ext, fileName, p });
        return p;
      },
      now: () => 3000,
    });

    assert.equal(res.stopped, undefined);
    assert.deepEqual(res.sent, ['droid-pic-wav', 'droid-pic-long', 'droid-pic-miss', 'droid-vid']);
    assert.equal(res.silent, 2, 'picLong + picMiss silent; picWav has word voice');

    // Note 0: Japanese picture card (wordVoice='clip' bypassed, WAV ext preserved, no shot, empty Time)
    const nPic = addedNotes[0];
    assert.equal(nPic.deckId, 20, 'LinguaClip::Japanese from img-ja- prefix');
    assert.match(nPic.fields[1], /^\[sound:lc_3000_img-ja-s1_2_00_w\.wav\]$/);
    assert.equal(nPic.fields[2], '', 'no screenshot');
    assert.equal(nPic.fields[7], '', 'picture card timestamp must be empty');
    assert.equal(writtenTemps.length, 1);
    assert.equal(writtenTemps[0].ext, 'wav');
    assert.ok(addedMedia[0].path.endsWith('.wav'));
    assert.ok(removedFiles.includes(writtenTemps[0].p), 'temp voice file cleaned up');

    // Note 1 & 2: >300 chars and missing voice -> no audio, empty timestamp
    for (const n of [addedNotes[1], addedNotes[2]]) {
      assert.equal(n.fields[1], '');
      assert.equal(n.fields[2], '');
      assert.equal(n.fields[7], '');
    }

    // Never cut clips for picture cards; normal video card still cuts both word and line
    assert.equal(cuts.length, 2);
    assert.ok(cuts.every(name => name.includes('v-en_65.00')));
    const nVid = addedNotes[3];
    assert.equal(nVid.deckId, 10);
    assert.match(nVid.fields[1], /^\[sound:lc_3000_v-en_65_00_w\.m4a\]\[sound:lc_3000_v-en_65_00\.m4a\]$/);
    assert.equal(nVid.fields[7], '01:05');
  } finally {
    globalThis.window = origWindow;
  }
}

console.log('test-anki-picture: all passed');
