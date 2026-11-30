// Three-step progressive shadowing pure logic (gap timer, 16kHz mono WAV encode/parse,
// RMS envelope, silence auto-stop, blind-ASR LCS word alignment, rhythm normalization).
// Pure web-standard module (Desktop + Android + PWA shared).
import type { DictLang } from './dictionary';
import { hasKana, jaGroups, kanaFold } from './japanese';
import { lemmatize } from './lemmatize';
import { TokenType, tokenizeText, type Token } from './textTokenizer';

export const SHADOW_GAP_MIN_SEC = 2;
export const SHADOW_GAP_MAX_SEC = 15;
export const SHADOW_GAP_FACTOR = 1.2;
export const SHADOW_SAMPLE_RATE = 16000;

export interface WavInfo { sampleRate: number; channels: number; bitsPerSample: number; dataOffset: number; dataBytes: number; sampleCount: number; durationSec: number; }
export interface SilenceDetectorConfig { speechThreshold?: number; silenceThreshold?: number; minSpeechMs?: number; silenceHoldMs?: number; maxDurationMs?: number; }
export interface SilenceDetectorState { speechDetected: boolean; speechMs: number; silenceMs: number; elapsedMs: number; }
export interface RecognizedWord { word: string; start?: number; end?: number; }
export interface AlignedToken { text: string; isWord: boolean; missed: boolean; matchedWord?: string; start?: number; end?: number; }
export interface ShadowAlignment { tokens: AlignedToken[]; missedWords: string[]; recognizedText: string; }
export type RhythmInput = number[] | { start: number; end: number; weight?: number }[];

// Step 1: post-line pause gap = clamp(1.2 * duration, 2s, 15s).
export function shadowGapSec(lineDurationSec: number): number {
  if (!Number.isFinite(lineDurationSec) || lineDurationSec <= 0) return SHADOW_GAP_MIN_SEC;
  return Math.min(SHADOW_GAP_MAX_SEC, Math.max(SHADOW_GAP_MIN_SEC, SHADOW_GAP_FACTOR * lineDurationSec));
}
export const shadowGapMs = (lineDurationSec: number): number => Math.round(shadowGapSec(lineDurationSec) * 1000);

// Downsample with box-filter averaging (anti-aliased speech) or upsample linearly.
export function resampleLinear(samples: Float32Array, fromRate: number, toRate = SHADOW_SAMPLE_RATE): Float32Array {
  if (samples.length === 0) return new Float32Array(0);
  if (!Number.isFinite(fromRate) || fromRate <= 0 || !Number.isFinite(toRate) || toRate <= 0 || fromRate === toRate) {
    return new Float32Array(samples);
  }
  const outLen = Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const out = new Float32Array(outLen);
  const ratio = fromRate / toRate;
  if (ratio > 1) {
    for (let i = 0; i < outLen; i++) {
      const a = Math.floor(i * ratio);
      const b = Math.min(samples.length, Math.max(a + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = a; j < b; j++) sum += samples[j];
      out[i] = sum / (b - a);
    }
  } else {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = samples[Math.min(idx, samples.length - 1)];
      const s1 = samples[Math.min(idx + 1, samples.length - 1)];
      out[i] = s0 + (s1 - s0) * frac;
    }
  }
  return out;
}

const writeAscii = (view: DataView, offset: number, str: string) => {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
};
const readAscii = (bytes: Uint8Array, offset: number, len: number) => {
  let out = '';
  for (let i = 0; i < len; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
};

// Encodes float PCM samples into a 16kHz 16-bit signed little-endian mono RIFF/WAVE buffer.
export function encodeWav16kMono(samples: Float32Array, sampleRate = SHADOW_SAMPLE_RATE): Uint8Array {
  const pcm = sampleRate === SHADOW_SAMPLE_RATE ? samples : resampleLinear(samples, sampleRate, SHADOW_SAMPLE_RATE);
  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SHADOW_SAMPLE_RATE, true);
  view.setUint32(28, SHADOW_SAMPLE_RATE * 2, true); // byteRate
  view.setUint16(32, 2, true); // blockAlign
  view.setUint16(34, 16, true); // bitsPerSample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, Number.isFinite(pcm[i]) ? pcm[i] : 0));
    const val = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, val)), true);
  }
  return new Uint8Array(buf);
}

// Parses a PCM WAV header (walking chunks safely for extra padding chunks).
export function parseWavHeader(bytes: Uint8Array): WavInfo | null {
  if (bytes.byteLength < 44 || readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  let fmt: { sampleRate: number; channels: number; bitsPerSample: number } | null = null;
  let data: { offset: number; bytes: number } | null = null;
  while (pos + 8 <= bytes.byteLength) {
    const id = readAscii(bytes, pos, 4);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (body + size > bytes.byteLength) return null;
    if (id === 'fmt ' && size >= 16) {
      const audioFormat = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      if (audioFormat !== 1 || channels < 1 || sampleRate < 1 || bitsPerSample < 8) return null;
      fmt = { sampleRate, channels, bitsPerSample };
    } else if (id === 'data') {
      data = { offset: body, bytes: size };
    }
    pos = body + size + (size & 1);
  }
  if (!fmt || !data) return null;
  const bytesPerSample = fmt.channels * (fmt.bitsPerSample / 8);
  if (bytesPerSample <= 0) return null;
  const sampleCount = Math.floor(data.bytes / bytesPerSample);
  return { ...fmt, dataOffset: data.offset, dataBytes: data.bytes, sampleCount, durationSec: sampleCount / fmt.sampleRate };
}

export function frameRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Number.isFinite(samples[i]) ? samples[i] : 0;
    sumSq += v * v;
  }
  return Math.min(1, Math.sqrt(sumSq / samples.length));
}

export function computeRmsEnvelope(samples: Float32Array, bins: number): number[] {
  const n = Math.floor(bins);
  if (n <= 0) return [];
  if (samples.length === 0) return new Array<number>(n).fill(0);
  const out = new Array<number>(n);
  const step = samples.length / n;
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * step);
    const b = Math.min(samples.length, Math.max(a + 1, Math.floor((i + 1) * step)));
    let sumSq = 0;
    for (let j = a; j < b; j++) {
      const v = Number.isFinite(samples[j]) ? samples[j] : 0;
      sumSq += v * v;
    }
    out[i] = Math.min(1, Math.sqrt(sumSq / (b - a)));
  }
  return out;
}

export const createSilenceState = (): SilenceDetectorState => ({
  speechDetected: false, speechMs: 0, silenceMs: 0, elapsedMs: 0,
});

export function shouldSilenceStop(
  state: SilenceDetectorState,
  rms: number,
  chunkDurationMs: number,
  cfg?: SilenceDetectorConfig,
): { next: SilenceDetectorState; stop: boolean; reason: 'silence' | 'max' | null } {
  const speechThreshold = cfg?.speechThreshold ?? 0.025;
  const silenceThreshold = cfg?.silenceThreshold ?? 0.015;
  const minSpeechMs = cfg?.minSpeechMs ?? 250;
  const silenceHoldMs = cfg?.silenceHoldMs ?? 1800;
  const maxDurationMs = cfg?.maxDurationMs ?? 30000;
  const dt = Number.isFinite(chunkDurationMs) && chunkDurationMs > 0 ? chunkDurationMs : 0;
  const level = Number.isFinite(rms) && rms > 0 ? rms : 0;

  let { speechDetected, speechMs, silenceMs, elapsedMs } = state;
  elapsedMs += dt;
  if (elapsedMs >= maxDurationMs) {
    return { next: { speechDetected, speechMs, silenceMs, elapsedMs }, stop: true, reason: 'max' };
  }
  if (!speechDetected) {
    if (level >= speechThreshold) {
      speechMs += dt;
      if (speechMs >= minSpeechMs) { speechDetected = true; silenceMs = 0; }
    } else {
      speechMs = Math.max(0, speechMs - dt * 0.5);
    }
    return { next: { speechDetected, speechMs, silenceMs, elapsedMs }, stop: false, reason: null };
  }
  if (level >= silenceThreshold) {
    speechMs += dt;
    silenceMs = 0;
    return { next: { speechDetected, speechMs, silenceMs, elapsedMs }, stop: false, reason: null };
  }
  silenceMs += dt;
  const stop = silenceMs >= silenceHoldMs;
  return { next: { speechDetected, speechMs, silenceMs, elapsedMs }, stop, reason: stop ? 'silence' : null };
}

// --- Step 3: Word-level blind-ASR LCS alignment (STRICTLY ZERO 0-100 fake scores) ---

const EDGE_PUNCT_RE = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu;
const INFLECTION_ENDINGS = ['s', 'es', 'ed', 'd', 'ing', 'er', 'est'];
const cleanWord = (raw: string) => raw.normalize('NFC').replace(/’/g, "'").replace(EDGE_PUNCT_RE, '').trim();
const foldWord = (raw: string) => raw.normalize('NFD').replace(/\p{M}/gu, '').replace(/'/g, '').toLowerCase();

function latinInflectionMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (s.length < 3) return false;
  if (l.startsWith(s) && INFLECTION_ENDINGS.includes(l.slice(s.length))) return true;
  const tail = s[s.length - 1];
  if (l === `${s}${tail}ed` || l === `${s}${tail}ing`) return true;
  if (tail === 'e' && (l === `${s.slice(0, -1)}ing` || l === `${s.slice(0, -1)}ed`)) return true;
  if (tail === 'y' && (l === `${s.slice(0, -1)}ies` || l === `${s.slice(0, -1)}ied`)) return true;
  return false;
}

function wordsMatch(expected: Token, recognized: string, lang: DictLang): boolean {
  const ec = cleanWord(expected.value);
  const rc = cleanWord(recognized);
  if (!ec || !rc) return false;
  const el = lemmatize(ec, lang);
  const rl = lemmatize(rc, lang);
  if (el && rl && el === rl) return true;
  if (lang === 'ja' || expected.reading || hasKana(ec) || hasKana(rc)) {
    const rk = kanaFold(rc);
    if (rk === kanaFold(ec) || (expected.reading && rk === kanaFold(expected.reading))) return true;
  }
  const ef = foldWord(el || ec);
  const rf = foldWord(rl || rc);
  if (ef && rf && ef === rf) return true;
  return lang !== 'ja' && latinInflectionMatch(ef, rf);
}

const CJK_RE = /[\u3005\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/u;
const APOS_CONT_RE = /^['’](?:t|s|m|re|ll|ve|d)\b/i;

function tokenizeCjkChars(text: string): Token[] {
  const out: Token[] = [];
  const pat = /([A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*)|([\u3005\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f])|(\s+)|([^\s])/gu;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = pat.exec(text)) !== null) {
    if (m[1] || m[2]) out.push({ type: TokenType.WORD, value: m[1] || m[2], index: idx++ });
    else if (m[3]) out.push({ type: TokenType.SPACE, value: m[3], index: idx++ });
    else out.push({ type: TokenType.PUNCTUATION, value: m[4], index: idx++ });
  }
  return out;
}

function mergeLatinContractions(words: RecognizedWord[]): RecognizedWord[] {
  const out: RecognizedWord[] = [];
  for (const item of words) {
    const raw = (item.word ?? '').trim();
    if (!raw) continue;
    if (APOS_CONT_RE.test(raw) && out.length > 0) {
      const prev = out[out.length - 1];
      prev.word += raw;
      if (item.end !== undefined) prev.end = prev.end !== undefined ? Math.max(prev.end, item.end) : item.end;
    } else {
      out.push({ word: raw, start: item.start, end: item.end });
    }
  }
  return out;
}

function flattenRecognized(recognizedWords: RecognizedWord[], isCjk: boolean, useCjkCharFallback: boolean): RecognizedWord[] {
  if (isCjk) {
    const joined = recognizedWords.map(w => (w.word ?? '').trim()).filter(Boolean).join('');
    if (!joined) return [];
    const tks = useCjkCharFallback ? tokenizeCjkChars(joined) : tokenizeText(joined);
    return tks.filter(tk => tk.type === TokenType.WORD).map(tk => ({ word: tk.value }));
  }
  const out: RecognizedWord[] = [];
  for (const item of mergeLatinContractions(recognizedWords)) {
    for (const tk of tokenizeText(item.word)) {
      if (tk.type === TokenType.WORD) out.push({ word: tk.value, start: item.start, end: item.end });
    }
  }
  return out;
}

export function alignShadowWords(
  expectedText: string,
  recognizedWords: RecognizedWord[],
  lang: DictLang,
): ShadowAlignment {
  const isCjk = lang === 'ja' || hasKana(expectedText) || CJK_RE.test(expectedText);
  const useCjkCharFallback = isCjk && (!hasKana(expectedText) || jaGroups(expectedText) === null);
  const rawTokens = useCjkCharFallback ? tokenizeCjkChars(expectedText) : tokenizeText(expectedText);
  const expWordIdx: number[] = [];
  const expWords: Token[] = [];
  rawTokens.forEach((tk, idx) => {
    if (tk.type === TokenType.WORD) { expWordIdx.push(idx); expWords.push(tk); }
  });
  const recWords = flattenRecognized(recognizedWords, isCjk, useCjkCharFallback);
  const m = expWords.length;
  const n = recWords.length;

  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = wordsMatch(expWords[i], recWords[j].word, lang)
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const matchedRec = new Map<number, RecognizedWord>();
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (wordsMatch(expWords[i], recWords[j].word, lang)) {
      matchedRec.set(expWordIdx[i], recWords[j]);
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }

  const missedWords: string[] = [];
  const tokens: AlignedToken[] = rawTokens.map((tk, idx) => {
    if (tk.type !== TokenType.WORD) return { text: tk.value, isWord: false, missed: false };
    const hit = matchedRec.get(idx);
    if (!hit) { missedWords.push(tk.value); return { text: tk.value, isWord: true, missed: true }; }
    return {
      text: tk.value, isWord: true, missed: false, matchedWord: hit.word,
      ...(hit.start !== undefined ? { start: hit.start } : {}),
      ...(hit.end !== undefined ? { end: hit.end } : {}),
    };
  });
  return {
    tokens,
    missedWords,
    recognizedText: recognizedWords.map(w => w.word.trim()).filter(Boolean).join(isCjk ? '' : ' '),
  };
}

// Normalizes an RMS envelope or word-timing span list into `targetBins` values in [0, 1].
export function normalizeRhythm(
  input: RhythmInput,
  targetBins = 24,
  range?: { start: number; end: number },
): number[] {
  const bins = Math.floor(targetBins);
  if (bins <= 0) return [];
  if (!Array.isArray(input) || input.length === 0) return new Array<number>(bins).fill(0);

  const raw = new Array<number>(bins).fill(0);
  if (typeof input[0] === 'number') {
    const nums = input as number[];
    const step = nums.length / bins;
    for (let i = 0; i < bins; i++) {
      const a = Math.floor(i * step);
      const b = Math.min(nums.length, Math.max(a + 1, Math.floor((i + 1) * step)));
      let sum = 0;
      for (let j = a; j < b; j++) sum += Number.isFinite(nums[j]) && nums[j] > 0 ? nums[j] : 0;
      raw[i] = sum / (b - a);
    }
  } else {
    const spans = input as { start: number; end: number; weight?: number }[];
    let t0 = range && Number.isFinite(range.start) ? range.start : Number.POSITIVE_INFINITY;
    let t1 = range && Number.isFinite(range.end) ? range.end : Number.NEGATIVE_INFINITY;
    if (!(t1 > t0)) {
      t0 = Number.POSITIVE_INFINITY; t1 = Number.NEGATIVE_INFINITY;
      for (const s of spans) {
        if (Number.isFinite(s.start) && s.start < t0) t0 = s.start;
        if (Number.isFinite(s.end) && s.end > t1) t1 = s.end;
      }
    }
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return raw;
    const binDur = (t1 - t0) / bins;
    for (let i = 0; i < bins; i++) {
      const b0 = t0 + i * binDur;
      const b1 = b0 + binDur;
      let acc = 0;
      for (const s of spans) {
        if (!Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
        const ov = Math.min(b1, Math.max(s.start, s.end)) - Math.max(b0, s.start);
        if (ov > 0) acc += (ov / binDur) * (Number.isFinite(s.weight) && (s.weight ?? 1) > 0 ? (s.weight as number) : 1);
      }
      raw[i] = acc;
    }
  }
  const peak = Math.max(0, ...raw);
  return peak <= 0 ? raw : raw.map(v => Math.max(0, Math.min(1, v / peak)));
}

// Shared reference rhythm estimator for desktop & mobile shadowing bars (prefers real timed words).
export function estimateShadowOrigRhythm(
  text: string | undefined,
  bins: number,
  timedWords?: { from: number; to: number }[],
): number[] {
  if (timedWords && timedWords.length > 0) {
    const spans = timedWords
      .filter(w => w.to > 0 && w.from < 1)
      .map(w => ({ start: Math.max(0, w.from), end: Math.min(1, Math.max(w.from + 0.02, w.to)) }));
    if (spans.length > 0) return normalizeRhythm(spans, bins, { start: 0, end: 1 });
  }
  if (!text) return new Array<number>(bins).fill(0);
  const words = tokenizeText(text).filter(t => t.type === TokenType.WORD);
  if (words.length === 0) return new Array<number>(bins).fill(0);
  const total = words.reduce((s, w) => s + Math.max(1, w.value.length), 0) + Math.max(0, words.length - 1);
  let cur = 0;
  const spans = words.map(w => {
    const len = Math.max(1, w.value.length);
    const span = { start: cur / total, end: (cur + len) / total };
    cur += len + 1;
    return span;
  });
  return normalizeRhythm(spans, bins, { start: 0, end: 1 });
}

export interface RecordingClaimState { currentGen: number; acceptedGen: number; }

/** Claims a recording generation at most once across manual stop, double-click stop, and auto-stop. */
export function claimRecordingGen(state: RecordingClaimState, gen: number): boolean {
  if (gen <= 0 || state.currentGen !== gen || state.acceptedGen >= gen) return false;
  state.acceptedGen = gen;
  return true;
}

export type ShadowErrorKey =
  | 'shadow.errDenied' | 'shadow.errNotFound' | 'shadow.errBusy' | 'shadow.errUnsupported'
  | 'shadow.errFailed' | 'shadow.errWhisperMissing' | 'shadow.errNeedAsr' | 'shadow.errDiagnose';

export function mapShadowErrorKey(err: unknown): ShadowErrorKey {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (msg.includes('mic:denied')) return 'shadow.errDenied';
  if (msg.includes('mic:notfound')) return 'shadow.errNotFound';
  if (msg.includes('mic:busy')) return 'shadow.errBusy';
  if (msg.includes('mic:unsupported')) return 'shadow.errUnsupported';
  if (msg.startsWith('mic:')) return 'shadow.errFailed';
  if (msg.includes('whisper_missing')) return 'shadow.errWhisperMissing';
  if (msg.includes('cloud:key') || msg.includes('cloud:nokey') || msg.includes('missing-url')) return 'shadow.errNeedAsr';
  return 'shadow.errDiagnose';
}
