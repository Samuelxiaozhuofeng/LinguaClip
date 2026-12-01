/**
 * Checks B1.4 three-step progressive shadowing:
 * 1) Post-line gap clamp formula: clamp(1.2 * dur, 2s, 15s)
 * 2) 16kHz 16-bit mono RIFF/WAVE encoding, 48kHz->16kHz downsampling, and header parsing
 * 3) RMS envelope & silence auto-stop state machine (leading silence safe, post-speech stop, max cap)
 * 4) Blind-ASR LCS word alignment (textTokenizer + lemmatize, inflection, missed words, fillers, zero 0-100 score)
 * 5) Rhythm normalization (RMS & timed-word inputs, [0, 1] bounds, empty/flat safety)
 * 6) Recorder lifecycle (beforeOpenMic before getUserMedia, same-origin worklet, track.stop() on stop/cancel/error,
 *    idempotent double-stop, ScriptProcessor fallback)
 * 7) Platform & default-OFF guards (no blob: worklet URL, worklet static copies match, sw.js precache,
 *    Info.plist NSMicrophoneUsageDescription, AndroidManifest RECORD_AUDIO, getShadowing default false & shortcuts inactive)
 * Run with: node test-shadowing.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: k => { store.delete(k); },
};

const entry = join(tmpdir(), `shadowing-entry-${process.pid}.ts`);
const out = join(tmpdir(), `shadowing-bundle-${process.pid}.mjs`);
writeFileSync(entry, `
export * from '${process.cwd()}/utils/shadowing';
export * from '${process.cwd()}/utils/lemmatize';
export * from '${process.cwd()}/utils/recorder';
export * from '${process.cwd()}/utils/storage';
export * from '${process.cwd()}/utils/shortcuts';
`);
await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  define: { 'import.meta.env': JSON.stringify({ BASE_URL: '/app/' }) },
});
const S = await import(out);

// --- 1. Step 1: Post-line gap clamp clamp(1.2 * dur, 2s, 15s) ---
assert.equal(S.shadowGapSec(0.5), 2, '0.5s clamps up to 2s');

// Item 6a pure guard: claimRecordingGen accepts each recording generation strictly once (shared by manual & auto-stop)
{
  const claim = { currentGen: 1, acceptedGen: 0 };
  assert.equal(S.claimRecordingGen(claim, 1), true, 'Item6a: first claim for gen 1 succeeds');
  assert.equal(S.claimRecordingGen(claim, 1), false, 'Item6a: duplicate claim (double-click / auto-stop race) for gen 1 rejected');
  claim.currentGen = 2;
  assert.equal(S.claimRecordingGen(claim, 1), false, 'Item6a: stale gen 1 rejected after gen 2 starts');
  assert.equal(S.claimRecordingGen(claim, 2), true, 'Item6a: gen 2 succeeds once');
  assert.equal(S.claimRecordingGen(claim, 2), false, 'Item6a: duplicate gen 2 rejected');
  claim.currentGen = 3; // cancelled before accept
  assert.equal(S.claimRecordingGen(claim, 2), false, 'Item6a: cancelled gen rejected');
}
assert.equal(S.shadowGapMs(0.5), 2000, '0.5s -> 2000ms');
assert.equal(S.shadowGapSec(5), 6, '5s -> 6s (1.2x)');
assert.equal(S.shadowGapMs(5), 6000, '5s -> 6000ms');
assert.equal(S.shadowGapSec(20), 15, '20s clamps down to 15s');
assert.equal(S.shadowGapMs(20), 15000, '20s -> 15000ms');
assert.equal(S.shadowGapMs(0), 2000, '0s clamps to 2000ms');
assert.equal(S.shadowGapMs(-3), 2000, 'negative clamps to 2000ms');
assert.equal(S.shadowGapMs(Number.NaN), 2000, 'NaN clamps to 2000ms');

// --- 2. Step 2: WAV 16kHz 16-bit mono header & 48kHz -> 16kHz downsampling ---
const rate48 = 48000;
const durSec = 0.5;
const sine48 = new Float32Array(rate48 * durSec);
for (let i = 0; i < sine48.length; i++) {
  sine48[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / rate48);
}
const wav = S.encodeWav16kMono(sine48, rate48);
assert.ok(wav instanceof Uint8Array, 'encodeWav16kMono returns Uint8Array');
const expectedSamples = 8000; // 0.5s * 16000Hz
assert.equal(wav.byteLength, 44 + expectedSamples * 2, 'exact 44-byte header + 16kHz 16-bit mono payload');

const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
const ascii = (start, len) => String.fromCharCode(...wav.slice(start, start + len));
assert.equal(ascii(0, 4), 'RIFF', 'RIFF magic');
assert.equal(dv.getUint32(4, true), 36 + expectedSamples * 2, 'RIFF chunk size');
assert.equal(ascii(8, 4), 'WAVE', 'WAVE magic');
assert.equal(ascii(12, 4), 'fmt ', 'fmt chunk');
assert.equal(dv.getUint32(16, true), 16, 'PCM fmt length');
assert.equal(dv.getUint16(20, true), 1, 'PCM format = 1');
assert.equal(dv.getUint16(22, true), 1, 'mono channels = 1');
assert.equal(dv.getUint32(24, true), 16000, 'sampleRate = 16000');
assert.equal(dv.getUint32(28, true), 32000, 'byteRate = 32000');
assert.equal(dv.getUint16(32, true), 2, 'blockAlign = 2');
assert.equal(dv.getUint16(34, true), 16, 'bitsPerSample = 16');
assert.equal(ascii(36, 4), 'data', 'data chunk');
assert.equal(dv.getUint32(40, true), expectedSamples * 2, 'data byte size');

// Verify downsampled audio kept non-zero sine energy (not all zeros / not clipped)
let maxAbsPcm = 0;
for (let i = 0; i < expectedSamples; i++) {
  const v = Math.abs(dv.getInt16(44 + i * 2, true));
  if (v > maxAbsPcm) maxAbsPcm = v;
}
assert.ok(maxAbsPcm > 12000 && maxAbsPcm < 18000, `downsampled 0.5-amp 440Hz sine peak in range (got ${maxAbsPcm})`);

const parsed = S.parseWavHeader(wav);
assert.ok(parsed, 'parseWavHeader parses valid WAV');
assert.equal(parsed.sampleRate, 16000);
assert.equal(parsed.channels, 1);
assert.equal(parsed.bitsPerSample, 16);
assert.equal(parsed.sampleCount, expectedSamples);
assert.ok(Math.abs(parsed.durationSec - 0.5) < 1e-6, 'parsed duration ~0.5s');
assert.equal(S.parseWavHeader(new Uint8Array(10)), null, 'short buffer rejected');
assert.equal(S.parseWavHeader(new Uint8Array(64)), null, 'zeroed non-RIFF buffer rejected');

// Clamping extreme samples > 1 / < -1
const clipped = S.encodeWav16kMono(new Float32Array([2.5, -2.5, 0]), 16000);
const cdv = new DataView(clipped.buffer, clipped.byteOffset, clipped.byteLength);
assert.equal(cdv.getInt16(44, true), 32767, '+2.5 clamped to +32767');
assert.equal(cdv.getInt16(46, true), -32768, '-2.5 clamped to -32768');
assert.equal(cdv.getInt16(48, true), 0, '0 stays 0');

// --- 3. RMS envelope & silence auto-stop ---
const quietThenLoud = new Float32Array(1600);
quietThenLoud.fill(0.5, 800, 1600);
const env = S.computeRmsEnvelope(quietThenLoud, 8);
assert.equal(env.length, 8, 'envelope has requested bin count');
assert.ok(env.slice(0, 4).every(v => v === 0), 'silent half is 0');
assert.ok(env.slice(4).every(v => Math.abs(v - 0.5) < 1e-3), 'loud half RMS ~0.5');
assert.deepEqual(S.computeRmsEnvelope(new Float32Array(0), 4), [0, 0, 0, 0], 'empty samples -> zero bins');

// Leading silence before speech MUST NOT trigger silence stop
let st = S.createSilenceState();
for (let i = 0; i < 40; i++) {
  const step = S.shouldSilenceStop(st, 0.002, 100);
  st = step.next;
  assert.equal(step.stop, false, `leading silence at ${(i + 1) * 100}ms does not stop`);
}
assert.equal(st.speechDetected, false, 'still no speech detected');

// Speech detected after minSpeechMs (300ms > 250ms)
for (let i = 0; i < 4; i++) {
  const step = S.shouldSilenceStop(st, 0.08, 100);
  st = step.next;
  assert.equal(step.stop, false, 'active speech does not stop');
}
assert.equal(st.speechDetected, true, 'speech detected');

// Brief 1s pause followed by more speech resets silence counter
for (let i = 0; i < 10; i++) {
  const step = S.shouldSilenceStop(st, 0.003, 100);
  st = step.next;
  assert.equal(step.stop, false, 'short pause does not stop');
}
st = S.shouldSilenceStop(st, 0.09, 100).next;
assert.equal(st.silenceMs, 0, 'resumed speech resets silence timer');

// Sustained silence >= 1800ms after speech triggers silence stop
let stopped = null;
for (let i = 0; i < 20; i++) {
  const step = S.shouldSilenceStop(st, 0.002, 100);
  st = step.next;
  if (step.stop) { stopped = step; break; }
}
assert.ok(stopped && stopped.stop && stopped.reason === 'silence', 'post-speech silence triggers stop');

// Max duration cap stops even during continuous speech
let stMax = S.createSilenceState();
let maxHit = null;
for (let i = 0; i < 310; i++) {
  const step = S.shouldSilenceStop(stMax, 0.1, 100, { maxDurationMs: 30000 });
  stMax = step.next;
  if (step.stop) { maxHit = step; break; }
}
assert.ok(maxHit && maxHit.reason === 'max', '30s cap triggers max stop');

// --- 4. Step 3: LCS word alignment (textTokenizer + lemmatize, ZERO 0-100 score!) ---
const exact = S.alignShadowWords(
  'Hello, world! Nice to meet you.',
  [
    { word: 'hello', start: 0.1, end: 0.4 },
    { word: 'world', start: 0.45, end: 0.8 },
    { word: 'nice', start: 0.9, end: 1.1 },
    { word: 'to', start: 1.1, end: 1.2 },
    { word: 'meet', start: 1.2, end: 1.5 },
    { word: 'you', start: 1.5, end: 1.7 },
  ],
  'en',
);
assert.deepEqual(exact.missedWords, [], 'exact match has zero missed words');
assert.ok(exact.tokens.some(t => !t.isWord && t.text === ',' && !t.missed), 'punctuation preserved as non-word');
assert.equal(exact.tokens.map(t => t.text).join(''), 'Hello, world! Nice to meet you.', 'exact text reconstruction');

// Morphological & accent match
const morph = S.alignShadowWords(
  'She walked to the café with cats.',
  [
    { word: 'she', start: 0.0, end: 0.2 },
    { word: 'walk', start: 0.2, end: 0.5 },
    { word: 'to', start: 0.5, end: 0.6 },
    { word: 'the', start: 0.6, end: 0.7 },
    { word: 'cafe', start: 0.7, end: 1.0 },
    { word: 'with', start: 1.0, end: 1.2 },
    { word: 'cat', start: 1.2, end: 1.5 },
  ],
  'en',
);
assert.deepEqual(morph.missedWords, [], 'morphological & accent variations match cleanly');

// Cross-package real B1.2 utils/lemmatize.ts integration (irregulars & Japanese)
assert.equal(S.lemmatize('went', 'en'), 'go', 'real B1.2 lemmatize: went -> go');
assert.equal(S.lemmatize('running', 'en'), 'run', 'real B1.2 lemmatize: running -> run');
const irregAligned = S.alignShadowWords(
  'They went running with children yesterday.',
  [
    { word: 'they', start: 0.0, end: 0.2 },
    { word: 'go', start: 0.2, end: 0.4 },
    { word: 'run', start: 0.4, end: 0.6 },
    { word: 'with', start: 0.6, end: 0.8 },
    { word: 'child', start: 0.8, end: 1.1 },
    { word: 'yesterday', start: 1.1, end: 1.6 },
  ],
  'en',
);
assert.deepEqual(irregAligned.missedWords, [], 'alignShadowWords matches irregulars via real B1.2 lemmatize.ts');
const irregMiss = S.alignShadowWords(
  'They went running yesterday.',
  [{ word: 'they' }, { word: 'stopped' }, { word: 'yesterday' }],
  'en',
);
assert.deepEqual(irregMiss.missedWords, ['went', 'running'], 'unmatched irregulars still flagged as missed');
assert.equal(S.lemmatize('食べました', 'ja'), '食べました', 'real B1.2 lemmatize handles Japanese safely without kuromoji');
const jaForms = S.alignShadowWords('毎日日本語を勉強しています。', ['毎日', 'にほんご', 'を', '勉強', 'して', 'います'].map(word => ({ word })), 'ja');
assert.deepEqual(jaForms.missedWords, ['日', '本', '語'], 'Japanese kanji vs kana without reading flags kanji only, keeps kana/kanji hits');

// Missed word + extra spoken fillers do not break alignment
const partial = S.alignShadowWords(
  'I really enjoy learning new languages every morning.',
  [
    { word: 'um', start: 0.0, end: 0.2 },
    { word: 'I', start: 0.2, end: 0.3 },
    { word: 'really', start: 0.3, end: 0.6 },
    { word: 'uh', start: 0.6, end: 0.7 },
    { word: 'enjoy', start: 0.7, end: 1.0 },
    // "learning" missed
    { word: 'new', start: 1.1, end: 1.3 },
    { word: 'languages', start: 1.3, end: 1.8 },
    // "every" missed
    { word: 'morning', start: 1.9, end: 2.3 },
  ],
  'en',
);
assert.deepEqual(partial.missedWords, ['learning', 'every'], 'flags exact missed words despite extra fillers');
const wordTokens = partial.tokens.filter(t => t.isWord);
assert.equal(wordTokens.find(t => t.text === 'enjoy')?.missed, false);
assert.equal(wordTokens.find(t => t.text === 'learning')?.missed, true);
assert.equal(wordTokens.find(t => t.text === 'languages')?.missed, false);
assert.equal(wordTokens.find(t => t.text === 'every')?.missed, true);
assert.equal(wordTokens.find(t => t.text === 'morning')?.missed, false);

// Strict anti-fake-score guard: ZERO numeric score / accuracy / pct / grade / rating fields
const forbiddenScoreKeys = ['score', 'accuracy', 'pct', 'percent', 'grade', 'rating', 'points'];
for (const key of Object.keys(partial)) {
  assert.ok(!forbiddenScoreKeys.includes(key.toLowerCase()), `no fake score field on ShadowAlignment: ${key}`);
}
for (const tok of partial.tokens) {
  for (const key of Object.keys(tok)) {
    assert.ok(!forbiddenScoreKeys.includes(key.toLowerCase()), `no fake score field on AlignedToken: ${key}`);
  }
}

// (d) Japanese/CJK sub-word alignment (no-kuromoji char/kana fallback) + Latin contractions + empty words[] fallback
const jaPartial = S.alignShadowWords('今日はいい天気です。', ['今日', 'は', '天', '気', 'です'].map(word => ({ word })), 'ja');
assert.equal(jaPartial.tokens.map(t => t.text).join(''), '今日はいい天気です。', 'Japanese exact text reconstruction');
assert.deepEqual(jaPartial.missedWords, ['い', 'い'], 'Japanese flags only missed chars without kuromoji');
assert.ok(jaPartial.tokens.some(t => !t.isWord && t.text === '。' && !t.missed), 'Japanese punctuation preserved');

const jaKana = S.alignShadowWords('コーヒーを飲みます', ['こーひー', 'を', '飲み', 'ます'].map(word => ({ word })), 'ja');
assert.deepEqual(jaKana.missedWords, [], 'hiragana/katakana kanaFold match across sub-word tokens');

const contractions = S.alignShadowWords(
  "I've heard it’s not what we don't want.",
  ['I', "'ve", 'heard', 'it', '’s', 'not', 'what', 'we', 'don', "'t", 'want'].map((word, idx) => ({ word, start: idx * 0.1, end: (idx + 1) * 0.1 })),
  'en',
);
assert.deepEqual(contractions.missedWords, [], 'apostrophe-leading continuation tokens merge cleanly');
assert.deepEqual(S.alignShadowWords('Good morning everyone.', [{ word: 'Good morning' }], 'en').missedWords, ['everyone'], 'text-only fallback aligns word-by-word');

// --- 5. Rhythm normalization ---
const r1 = S.normalizeRhythm([0, 0.25, 0.5, 1.0, 0.5, 0], 6);
assert.equal(r1.length, 6);
assert.ok(r1.every(v => Number.isFinite(v) && v >= 0 && v <= 1) && Math.max(...r1) === 1, 'rhythm values in [0, 1] peaking at 1');
assert.deepEqual(S.normalizeRhythm([], 8), [0, 0, 0, 0, 0, 0, 0, 0], 'empty rhythm -> zeros');
assert.deepEqual(S.normalizeRhythm([0, 0, 0], 4), [0, 0, 0, 0], 'flat zero rhythm -> zeros');
assert.deepEqual(S.normalizeRhythm([Number.NaN, -1, 0], 3), [0, 0, 0], 'NaN/negative safe');

const rWords = S.normalizeRhythm([{ start: 0.0, end: 0.4 }, { start: 0.8, end: 1.0 }], 10, { start: 0, end: 1.0 });
assert.ok(rWords.length === 10 && rWords.every(v => v >= 0 && v <= 1) && rWords[0] > 0.5 && rWords[5] === 0 && rWords[9] > 0.5, 'timed-word rhythm preserves silence gap');

// --- 6. Recorder lifecycle & Android Bluetooth A2DP focus iron rule ---
const events = [];
let trackStopped = 0, ctxClosed = 0, workletLoadedUrl = null, workletInstance = null, flushTailChunk = null, closeDelayMs = 0;

globalThis.location = { href: 'https://linguaclipapp.com/app/' };
const prevNav = globalThis.navigator, prevAudioCtx = globalThis.AudioContext, prevWorkletNode = globalThis.AudioWorkletNode;

Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    mediaDevices: {
      async getUserMedia(constraints) {
        events.push(['getUserMedia', constraints]);
        return { getTracks: () => [{ stop() { trackStopped++; events.push(['track.stop']); } }] };
      },
    },
  },
});

function FakeWorkletNode(_ctx, name) {
  const node = {
    name,
    port: {
      onmessage: null,
      postMessage: msg => {
        events.push(['worklet.post', msg]);
        if (msg && msg.type === 'stop') {
          const tail = flushTailChunk;
          flushTailChunk = null;
          setTimeout(() => node.port.onmessage?.({ data: tail ? { samples: tail, done: true } : { done: true } }), 5);
        }
      },
    },
    connect() {},
    disconnect() { events.push(['worklet.disconnect']); },
  };
  workletInstance = node;
  return node;
}

function FakeAudioContext() {
  return {
    sampleRate: 48000, state: 'running', destination: {},
    audioWorklet: { addModule: async url => { workletLoadedUrl = url; events.push(['addModule', url]); } },
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; },
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; },
    async close() { if (closeDelayMs > 0) await new Promise(r => setTimeout(r, closeDelayMs)); ctxClosed++; events.push(['ctx.close']); },
  };
}

Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, writable: true, value: FakeWorkletNode });
Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: FakeAudioContext });

const recUrl = S.resolveWorkletUrl();
assert.ok(recUrl.endsWith('/app/recorderWorklet.js') && !recUrl.startsWith('blob:') && !recUrl.startsWith('data:'), `same-origin worklet URL: ${recUrl}`);

// (a) Async delayed beforeOpenMic (simulating Android Media3 pause IPC) MUST finish before getUserMedia
const handle = await S.startRecording({
  beforeOpenMic: async () => { events.push(['beforeOpenMic:start']); await new Promise(r => setTimeout(r, 20)); events.push(['beforeOpenMic:done']); },
  autoStop: false,
});
assert.deepEqual(events.slice(0, 3).map(e => e[0]), ['beforeOpenMic:start', 'beforeOpenMic:done', 'getUserMedia'], 'async Media3 pause finishes strictly BEFORE getUserMedia');
assert.equal(workletLoadedUrl, 'https://linguaclipapp.com/app/recorderWorklet.js', 'AudioWorklet loaded same-origin static file');

// (c) Worklet stop-flush tail retention + delayed ctx.close() awaited by concurrent stop()
const chunk = new Float32Array(12000); // 0.25s @ 48kHz -> 4000 samples @ 16kHz
for (let i = 0; i < chunk.length; i++) chunk[i] = 0.4 * Math.sin((2 * Math.PI * 300 * i) / 48000);
workletInstance.port.onmessage({ data: { samples: chunk } });
flushTailChunk = new Float32Array(3000).fill(0.25); // +1000 samples @ 16kHz flushed on stop
closeDelayMs = 15;

const [res1, res2] = await Promise.all([handle.stop(), handle.stop()]);
assert.equal(res1, res2, 'concurrent double stop is idempotent');
assert.equal(trackStopped, 1, 'MediaStreamTrack.stop() called immediately on stop');
assert.equal(ctxClosed, 1, 'AudioContext.close() awaited before stop resolves');
const recWavInfo = S.parseWavHeader(res1.wav);
assert.ok(recWavInfo && recWavInfo.sampleRate === 16000 && recWavInfo.channels === 1 && recWavInfo.sampleCount === 5000, '4000 chunk + 1000 flushed tail preserved as 16kHz mono WAV');
closeDelayMs = 0;

// (b) AudioContext failure AFTER getUserMedia succeeds MUST immediately call track.stop() (no mic leak!)
function ThrowingAudioContext() { throw new Error('audio-context-init-failed'); }
Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: ThrowingAudioContext });
await assert.rejects(() => S.startRecording({ autoStop: false }), /mic:failed/, 'AudioContext init failure rejects cleanly');
assert.equal(trackStopped, 2, 'getUserMedia track.stop() still called when AudioContext setup throws');

// Fallback to ScriptProcessor when AudioWorklet fails + cancel releases mic immediately
let scriptDisconnected = false;
function FallbackAudioContext() {
  return {
    sampleRate: 16000, state: 'running', destination: {},
    audioWorklet: { addModule: async () => { throw new Error('csp/unsupported'); } },
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; },
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; },
    createScriptProcessor() { return { onaudioprocess: null, connect() {}, disconnect() { scriptDisconnected = true; } }; },
    async close() { ctxClosed++; },
  };
}
Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: FallbackAudioContext });
const handle2 = await S.startRecording({ autoStop: false });
await handle2.cancel();
assert.ok(trackStopped === 3 && ctxClosed === 2 && scriptDisconnected, 'ScriptProcessor fallback & cancel() release all hardware');

// (d) D3: Aborting during async init (pending ctx.resume / addModule) immediately stops tracks & closes AudioContext
{
  let resolveResume;
  const resumePromise = new Promise(r => { resolveResume = r; });
  const tracksBefore = trackStopped, closesBefore = ctxClosed;
  function HangingResumeAudioContext() {
    return {
      sampleRate: 16000, state: 'suspended', destination: {},
      resume: () => resumePromise,
      audioWorklet: { addModule: async () => {} },
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; },
      createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; },
      async close() { ctxClosed++; events.push(['ctx.close']); },
    };
  }
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: HangingResumeAudioContext });
  const ac = new AbortController();
  const pendingStart = S.startRecording({ autoStop: false, signal: ac.signal });
  // Wait for getUserMedia to resolve and enter suspended ctx.resume()
  await new Promise(r => setTimeout(r, 10));
  ac.abort();
  await new Promise(r => setTimeout(r, 10));
  // Tracks and AudioContext MUST already be released BEFORE ctx.resume() ever settles!
  assert.equal(trackStopped, tracksBefore + 1, 'D3: track.stop() called immediately on abort during ctx.resume()');
  assert.equal(ctxClosed, closesBefore + 1, 'D3: AudioContext.close() called immediately on abort during ctx.resume()');
  resolveResume();
  await assert.rejects(() => pendingStart, /mic:aborted/, 'D3: aborted startRecording rejects with mic:aborted');
}

// Restore globals
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
Object.defineProperty(globalThis, 'AudioContext', { configurable: true, writable: true, value: prevAudioCtx });
Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, writable: true, value: prevWorkletNode });

// --- 6b. (e) resolveDesktopAsr strictly respects cfg.mode (from real hooks/useShadowing.ts) ---
const hookOut = join(tmpdir(), `shadow-hook-${process.pid}.mjs`);
const stubTauriPlugin = {
  name: 'stub-tauri',
  setup(b) {
    b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      loader: 'js',
      contents: `const noop = async () => null; export const invoke = noop, convertFileSrc = p => p, fetch = globalThis.fetch, homeDir = async () => '', join = async (...p) => p.join('/'), getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} }), getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: noop }), listen = async () => () => {}, open = noop, save = noop, openUrl = noop, revealItemInDir = noop, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => '', check = noop, relaunch = noop, getVersion = async () => '0.11.0';`,
    }));
  },
};
await build({ entryPoints: ['hooks/useShadowing.ts'], bundle: true, format: 'esm', outfile: hookOut, logLevel: 'error', plugins: [stubTauriPlugin] });
const { resolveDesktopAsr } = await import(hookOut);
const dummyWav = new Uint8Array([82, 73, 70, 70]);
const sig = new AbortController().signal;
const mkCfg = (o) => ({ mode: 'local', localModel: 'standard', gpu: false, gpuName: '', groqKey: '', bailianKey: '', customUrl: '', customKey: '', customModel: 'whisper-1', splitLong: true, ...o });

const localWithGroq = resolveDesktopAsr(dummyWav, 'en', sig, mkCfg({ mode: 'local', localModel: 'light', groqKey: 'gsk_valid_secret_key_123456' }));
assert.ok(localWithGroq?.engine === 'local' && localWithGroq?.model === 'light', 'mode=local MUST stay local even when groqKey is set');
const localWinGpu = resolveDesktopAsr(dummyWav, 'en', sig, mkCfg({ mode: 'local', localModel: 'standard', gpu: true, gpuName: 'NVIDIA RTX 4070' }), true);
assert.equal(localWinGpu?.gpu, true, 'Windows local shadowing passes gpu=true');
assert.equal(localWinGpu?.gpuName, 'NVIDIA RTX 4070', 'Windows local shadowing passes gpuName');
const localWinNoGpu = resolveDesktopAsr(dummyWav, 'en', sig, mkCfg({ mode: 'local', localModel: 'standard', gpu: false, gpuName: '' }), true);
assert.equal(localWinNoGpu?.gpu, false, 'Windows local shadowing passes gpu=false when disabled');
assert.equal(localWinNoGpu?.gpuName, null, 'empty gpuName maps to null');
const localMacGpu = resolveDesktopAsr(dummyWav, 'en', sig, mkCfg({ mode: 'local', localModel: 'standard', gpu: true, gpuName: 'Apple' }), false);
assert.equal(localMacGpu?.gpu, false, 'non-Windows local shadowing forces gpu=false');
assert.equal(localMacGpu?.gpuName, 'Apple', 'non-Windows still passes gpuName || null');
assert.equal(resolveDesktopAsr(dummyWav, 'en', sig, mkCfg({ mode: 'cloud', groqKey: '', bailianKey: 'sk-valid' })), null, 'mode=cloud with missing groqKey returns null');
assert.equal(resolveDesktopAsr(dummyWav, 'en', sig, mkCfg({ mode: 'cloud', groqKey: 'gsk_live_key_1234' }))?.engine, 'groq', 'mode=cloud uses groq');
assert.equal(resolveDesktopAsr(dummyWav, 'ja', sig, mkCfg({ mode: 'bailian', bailianKey: 'sk-bailian-1234' }))?.engine, 'bailian', 'mode=bailian uses bailian');
const customOk = resolveDesktopAsr(dummyWav, 'en', sig, mkCfg({ mode: 'custom', customUrl: 'https://asr.example.com/v1', customKey: 'sk-custom-1234', customModel: 'whisper-large' }));
assert.ok(customOk?.engine === 'custom' && customOk?.apiUrl === 'https://asr.example.com/v1', 'mode=custom uses custom');

// --- 6c. D1 / D2 / D6: Desktop & Mobile shadowing gap lifecycle (blocked, typing gapBlocked, playOriginal) ---
{
  const gapHookOut = join(tmpdir(), `shadow-gap-hook-${process.pid}.mjs`);
  const reactEffectShim = {
    name: 'react-effect-shim',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-eff-shim', namespace: 'shim' }));
      b.onLoad({ filter: /^react-eff-shim$/, namespace: 'shim' }, () => ({
        loader: 'js',
        contents: `
          let states = [], refs = [], cbs = [], effects = [], si = 0, ri = 0, ci = 0, ei = 0;
          const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
          export const __reset = () => {
            for (const e of effects) e?.cleanup?.();
            states = []; refs = []; cbs = []; effects = []; si = 0; ri = 0; ci = 0; ei = 0;
          };
          export const __render = (fn) => {
            si = 0; ri = 0; ci = 0; ei = 0;
            let out = fn();
            let dirty = false;
            for (const e of effects) {
              if (e && e.pending) {
                e.pending = false;
                e.cleanup?.();
                e.cleanup = e.cb() || undefined;
                dirty = true;
              }
            }
            if (dirty) {
              si = 0; ri = 0; ci = 0; ei = 0;
              out = fn();
            }
            return out;
          };
          export const useState = init => {
            const i = si++;
            if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
            return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
          };
          export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
          export const useCallback = (fn, deps) => {
            const i = ci++;
            const prev = cbs[i];
            if (prev && sameDeps(deps, prev.deps)) return prev.fn;
            cbs[i] = { fn, deps };
            return fn;
          };
          export const useEffect = (cb, deps) => {
            const i = ei++;
            const prev = effects[i];
            const changed = !prev || !deps || !sameDeps(deps, prev.deps);
            if (changed) effects[i] = { cb, deps, cleanup: prev?.cleanup, pending: true };
          };
          export const useSyncExternalStore = (_s, g) => g();
        `,
      }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        loader: 'js',
        contents: `const noop = async () => null; export const invoke = noop, convertFileSrc = p => p, fetch = globalThis.fetch, homeDir = async () => '', join = async (...p) => p.join('/'), getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} }), getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: noop }), listen = async () => () => {}, open = noop, save = noop, openUrl = noop, revealItemInDir = noop, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => '', check = noop, relaunch = noop, getVersion = async () => '0.12.0';`,
      }));
    },
  };
  await build({
    stdin: {
      contents: `
        export { useShadowing, useWatchShadowing } from './hooks/useShadowing';
        export { useMobileShadowing } from './mobile/useShadowing';
        export { __reset, __render } from 'react';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true, format: 'esm', outfile: gapHookOut, logLevel: 'error', plugins: [reactEffectShim],
  });
  const GH = await import(gapHookOut);

  const intervals = new Map();
  let nextIv = 1;
  const prevWin = globalThis.window;
  globalThis.window = {
    setInterval: (fn) => { const id = nextIv++; intervals.set(id, fn); return id; },
    clearInterval: (id) => { intervals.delete(id); },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  store.set('linguaclip_practice_config', JSON.stringify({ shadowing: true }));

  try {
    const line1 = { id: 1, startTime: 0, endTime: 2, text: 'Hello world' };

    // D1: Desktop gap interval MUST clear when blocked turns true, AND must not call onAdvance if blocked at expiry
    {
      GH.__reset();
      let advances = 0;
      let props = {
        line: line1, lang: 'en', playing: true, blocked: false,
        onPauseMain: () => {}, onPlayOriginal: () => {}, onAdvance: () => { advances++; },
        isAtLineEnd: () => true,
      };
      let st = GH.__render(() => GH.useShadowing(props));
      st.toggleGap();
      st = GH.__render(() => GH.useShadowing(props));
      props = { ...props, playing: false };
      st = GH.__render(() => GH.useShadowing(props));
      assert.equal(intervals.size, 1, 'D1: gap countdown interval started at line end');

      // Now open dictionary / AI tutor / subtitle edit -> blocked becomes true
      props = { ...props, blocked: true };
      st = GH.__render(() => GH.useShadowing(props));
      assert.equal(intervals.size, 0, 'D1: desktop gap interval MUST be cleared when blocked becomes true');
      assert.equal(st.gapLeftMs, 0, 'D1: gapLeftMs resets to 0 when blocked');
      assert.equal(advances, 0, 'D1: onAdvance must not fire when blocked');

      // Race check: interval callback expires after blocked flips true on optsRef -> must NOT call onAdvance
      GH.__reset();
      intervals.clear();
      advances = 0;
      props = {
        line: line1, lang: 'en', playing: true, blocked: false,
        onPauseMain: () => {}, onPlayOriginal: () => {}, onAdvance: () => { advances++; },
        isAtLineEnd: () => true,
      };
      st = GH.__render(() => GH.useShadowing(props));
      st.toggleGap();
      GH.__render(() => GH.useShadowing(props));
      props = { ...props, playing: false };
      GH.__render(() => GH.useShadowing(props));
      const [cb] = [...intervals.values()];
      assert.equal(typeof cb, 'function');
      // Mutate blocked on the shared props object (simulating render updating optsRef before interval is cleared)
      props.blocked = true;
      const realNow = Date.now;
      Date.now = () => realNow() + 20_000;
      try {
        cb();
        assert.equal(advances, 0, 'D1: expiry callback re-checks blocked and does NOT call onAdvance');
        assert.equal(intervals.size, 0, 'D1: expiry callback clears interval when blocked');
      } finally {
        Date.now = realNow;
      }
    }

    // D6 (Desktop): typing (gapBlocked=true) clears active gap countdown and prevents auto-advance
    {
      GH.__reset();
      intervals.clear();
      let advances = 0;
      let props = {
        line: line1, lang: 'en', playing: true, blocked: false, gapBlocked: false,
        onPauseMain: () => {}, onPlayOriginal: () => {}, onAdvance: () => { advances++; },
        isAtLineEnd: () => true,
      };
      let st = GH.__render(() => GH.useShadowing(props));
      st.toggleGap();
      GH.__render(() => GH.useShadowing(props));
      props = { ...props, playing: false };
      GH.__render(() => GH.useShadowing(props));
      assert.equal(intervals.size, 1, 'D6 desktop: gap started');
      props = { ...props, gapBlocked: true };
      st = GH.__render(() => GH.useShadowing(props));
      assert.equal(intervals.size, 0, 'D6 desktop: typing clears gap countdown');
      assert.equal(advances, 0, 'D6 desktop: typing prevents auto-advance');
    }

    // D6 (Mobile): typing (gapBlocked=true) clears active mobile gap countdown
    {
      GH.__reset();
      intervals.clear();
      let advances = 0;
      let props = {
        line: line1, lang: 'en', playing: false, holdEndCount: 0, blocked: false, gapBlocked: false,
        onPauseMain: () => {}, onPlayOriginal: () => {}, onAdvance: () => { advances++; },
      };
      let st = GH.__render(() => GH.useMobileShadowing(props));
      st.toggleGap();
      GH.__render(() => GH.useMobileShadowing(props));
      props = { ...props, holdEndCount: 1 };
      GH.__render(() => GH.useMobileShadowing(props));
      assert.equal(intervals.size, 1, 'D6 mobile: gap started on holdEndCount');
      props = { ...props, gapBlocked: true };
      st = GH.__render(() => GH.useMobileShadowing(props));
      assert.equal(intervals.size, 0, 'D6 mobile: typing clears mobile gap countdown');
      assert.equal(advances, 0, 'D6 mobile: typing prevents auto-advance');
    }

    // D2 (Watch hook): useWatchShadowing prefers navRef.current.playOriginal over replay
    {
      GH.__reset();
      intervals.clear();
      let origCalls = 0, replayCalls = 0;
      const st = GH.__render(() => GH.useWatchShadowing({
        videoRef: { current: null }, target: line1, lang: 'en', playing: false, blocked: false,
        clearLoopGap: () => {},
        navRef: { current: { replay: () => { replayCalls++; }, next: () => {}, playOriginal: () => { origCalls++; } } },
      }));
      st.playOriginal();
      assert.equal(origCalls, 1, 'D2: useWatchShadowing calls navRef.current.playOriginal');
      assert.equal(replayCalls, 0, 'D2: does not fall back to continuous replay when playOriginal is provided');
    }

    // Item 5: Post-answer (FEEDBACK) replay MUST re-enable gap countdown & auto-advance on desktop & mobile
    {
      // Desktop: gap starts -> typing (gapBlocked=true) clears it -> FEEDBACK (gapBlocked=false) -> replay finishes -> gap starts & advances!
      GH.__reset();
      intervals.clear();
      let advances = 0;
      let props = {
        line: line1, lang: 'en', playing: true, blocked: false, gapBlocked: false,
        onPauseMain: () => {}, onPlayOriginal: () => {}, onAdvance: () => { advances++; },
        isAtLineEnd: () => true,
      };
      let st = GH.__render(() => GH.useShadowing(props));
      st.toggleGap();
      GH.__render(() => GH.useShadowing(props));
      props = { ...props, playing: false };
      GH.__render(() => GH.useShadowing(props));
      assert.equal(intervals.size, 1, 'Item5 desktop: initial gap started');

      // Typing starts -> gapBlocked=true clears countdown
      props = { ...props, gapBlocked: true };
      GH.__render(() => GH.useShadowing(props));
      assert.equal(intervals.size, 0, 'Item5 desktop: typing clears gap');

      // Answer submitted (FEEDBACK): gapBlocked becomes false; replay current line -> ends -> gap MUST start again!
      props = { ...props, gapBlocked: false, playing: true };
      GH.__render(() => GH.useShadowing(props));
      props = { ...props, playing: false };
      GH.__render(() => GH.useShadowing(props));
      assert.equal(intervals.size, 1, 'Item5 desktop: replay in FEEDBACK starts gap countdown again');
      const [cb] = [...intervals.values()];
      const realNow = Date.now;
      Date.now = () => realNow() + 20_000;
      try { cb(); } finally { Date.now = realNow; }
      assert.equal(advances, 1, 'Item5 desktop: gap expiry auto-advances in FEEDBACK');

      // Mobile: holdEndCount=1 -> gap starts -> typing (gapBlocked=true) clears it -> answered (gapBlocked=false) -> replay holdEndCount=2 -> gap starts & advances!
      GH.__reset();
      intervals.clear();
      advances = 0;
      let mProps = {
        line: line1, lang: 'en', playing: false, holdEndCount: 0, blocked: false, gapBlocked: false,
        onPauseMain: () => {}, onPlayOriginal: () => {}, onAdvance: () => { advances++; },
      };
      let mst = GH.__render(() => GH.useMobileShadowing(mProps));
      mst.toggleGap();
      GH.__render(() => GH.useMobileShadowing(mProps));
      mProps = { ...mProps, holdEndCount: 1 };
      GH.__render(() => GH.useMobileShadowing(mProps));
      assert.equal(intervals.size, 1, 'Item5 mobile: initial gap started');
      mProps = { ...mProps, gapBlocked: true };
      GH.__render(() => GH.useMobileShadowing(mProps));
      assert.equal(intervals.size, 0, 'Item5 mobile: typing clears gap');
      mProps = { ...mProps, gapBlocked: false, holdEndCount: 2 };
      GH.__render(() => GH.useMobileShadowing(mProps));
      assert.equal(intervals.size, 1, 'Item5 mobile: replay after answering starts gap countdown again');
      const [mcb] = [...intervals.values()];
      const realNow2 = Date.now;
      Date.now = () => realNow2() + 20_000;
      try { mcb(); } finally { Date.now = realNow2; }
      assert.equal(advances, 1, 'Item5 mobile: gap expiry auto-advances after answering');

      // Wiring guards: Studio.tsx & mobile/ways/Dictation.tsx must only block gap during active answering, not after feedback/result
      const studioSrc = readFileSync('components/Studio.tsx', 'utf8');
      const mobileDictSrc = readFileSync('mobile/ways/Dictation.tsx', 'utf8');
      assert.ok(
        /gapBlocked:\s*[^\n]*PracticeMode\.FEEDBACK/.test(studioSrc),
        'Item5: Studio.tsx excludes PracticeMode.FEEDBACK from gapBlocked',
      );
      assert.ok(
        !/gapBlocked:\s*typed\.length\s*>\s*0\s*,/.test(mobileDictSrc),
        'Item5: mobile/ways/Dictation.tsx does not unconditionally block gap when typed.length > 0 after result/reveal',
      );
    }
  } finally {
    GH.__reset();
    globalThis.window = prevWin;
  }
}

// --- 7. Static, CSP, PWA, Permission & Default-OFF Shortcut Guards ---
const recorderSrc = readFileSync('utils/recorder.ts', 'utf8');
assert.ok(!/['"`]blob:|createObjectURL\s*\(|data:\s*(?:text|application)\/javascript/i.test(recorderSrc), 'recorder.ts NEVER uses blob:/data: URL or createObjectURL for worklet');
assert.ok(!/@tauri-apps/.test(recorderSrc), 'recorder.ts has zero @tauri-apps imports');
assert.ok(!/@tauri-apps/.test(readFileSync('utils/shadowing.ts', 'utf8')), 'shadowing.ts has zero @tauri-apps imports');

const workletCanonical = readFileSync('utils/recorderWorklet.js', 'utf8');
assert.ok(workletCanonical.includes('registerProcessor'), 'recorderWorklet.js registers processor');
assert.equal(readFileSync('public/recorderWorklet.js', 'utf8'), workletCanonical, 'public/recorderWorklet.js matches canonical copy');
assert.equal(readFileSync('mobile/public/recorderWorklet.js', 'utf8'), workletCanonical, 'mobile/public/recorderWorklet.js matches canonical copy');

const swSrc = readFileSync('mobile/public/sw.js', 'utf8');
assert.ok(swSrc.includes('recorderWorklet.js'), 'mobile/public/sw.js precaches recorderWorklet.js');

assert.ok(existsSync('src-tauri/Info.plist'), 'src-tauri/Info.plist exists');
const plistSrc = readFileSync('src-tauri/Info.plist', 'utf8');
assert.ok(plistSrc.includes('NSMicrophoneUsageDescription'), 'Info.plist contains NSMicrophoneUsageDescription');

const manifestSrc = readFileSync('src-tauri/gen/android/app/src/main/AndroidManifest.xml', 'utf8');
assert.ok(manifestSrc.includes('android.permission.RECORD_AUDIO'), 'AndroidManifest.xml contains RECORD_AUDIO');

// Default OFF iron rule + shortcuts inactive when OFF, active when ON
store.clear();
assert.equal(S.getShadowing(), false, 'getShadowing() defaults to false');
S.refreshShortcuts();
const shadowActionIds = S.ACTIONS.filter(a => a.id.includes('shadow')).map(a => a.id);
assert.ok(shadowActionIds.length >= 2, `shadowing shortcuts defined (${shadowActionIds.join(', ')})`);
for (const id of shadowActionIds) {
  assert.equal(S.getCombo(id).code, '', `${id} is inactive (empty combo) when shadowing is OFF`);
  assert.ok(!S.liveActions().some(a => a.id === id), `${id} hidden from liveActions() when shadowing is OFF`);
}
S.setPracticeFlag('shadowing', true);
assert.equal(S.getShadowing(), true, 'getShadowing() true after enabling');
S.refreshShortcuts();
for (const id of shadowActionIds) {
  assert.ok(S.getCombo(id).code.length > 0, `${id} becomes active when shadowing is ON`);
  assert.ok(S.liveActions().some(a => a.id === id), `${id} listed in liveActions() when shadowing is ON`);
}
S.setPracticeFlag('shadowing', false);
S.refreshShortcuts();
for (const id of shadowActionIds) {
  assert.equal(S.getCombo(id).code, '', `${id} becomes inactive again when turned back OFF`);
}

console.log('shadowing ok');
