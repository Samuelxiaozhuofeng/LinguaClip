// Same-origin AudioWorklet + ScriptProcessor 16kHz mono WAV microphone recorder (B1.4).
// Pure web-standard module; obeys strict `script-src 'self'` CSP (static script URL only)
// and Android Bluetooth A2DP focus iron rule (never pre-open mic; always stop all tracks
// and close AudioContext immediately in `finally` before returning/resuming playback).
import {
  SHADOW_SAMPLE_RATE,
  computeRmsEnvelope,
  createSilenceState,
  encodeWav16kMono,
  frameRms,
  resampleLinear,
  shouldSilenceStop,
  type SilenceDetectorConfig,
} from './shadowing';
import { holdMic } from './micLive';

export interface RecordingResult {
  wav: Uint8Array;
  blob: Blob;
  samples16k: Float32Array;
  durationSec: number;
  envelope: number[];
  stopReason: 'manual' | 'silence' | 'max';
}

export interface RecorderOptions {
  beforeOpenMic?: () => void | Promise<void>;
  onLevel?: (rms: number, elapsedMs: number) => void;
  onAutoStop?: (result: RecordingResult) => void;
  autoStop?: boolean;
  silence?: SilenceDetectorConfig;
  envelopeBins?: number;
  signal?: AbortSignal;
}

export interface ShadowRecorderHandle {
  stop: () => Promise<RecordingResult>;
  cancel: () => Promise<void>;
}

const WORKLET_PROCESSOR_NAME = 'linguaclip-shadow-recorder';
const DEFAULT_ENVELOPE_BINS = 24;
const WORKLET_FLUSH_TIMEOUT_MS = 60;

// Same-origin static script URL (Vite copies public/recorderWorklet.js and
// mobile/public/recorderWorklet.js; mobile sw.js precaches it for offline PWA).
export function resolveWorkletUrl(): string {
  const env = typeof import.meta !== 'undefined' ? (import.meta as { env?: { BASE_URL?: string } }).env : undefined;
  const base = env?.BASE_URL || '/';
  const cleanBase = base.endsWith('/') ? base : `${base}/`;
  const rel = `${cleanBase}recorderWorklet.js`;
  if (typeof location !== 'undefined' && location.href) {
    return new URL(rel, location.href).toString();
  }
  return rel;
}

function normalizeMicError(err: unknown): Error {
  if (err instanceof Error && err.message.startsWith('mic:')) return err;
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return new Error('mic:denied');
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return new Error('mic:notfound');
  if (name === 'NotReadableError' || name === 'TrackStartError') return new Error('mic:busy');
  return new Error('mic:failed');
}

function concatFloat32(chunks: Float32Array[], totalLength: number): Float32Array {
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function createAudioContext(): AudioContext {
  const Ctor = (globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  }).AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) throw new Error('mic:unsupported');
  try {
    return new Ctor({ sampleRate: SHADOW_SAMPLE_RATE });
  } catch {
    return new Ctor();
  }
}

export async function startRecording(opts: RecorderOptions = {}): Promise<ShadowRecorderHandle> {
  if (opts.signal?.aborted) throw new Error('mic:aborted');
  // Android Bluetooth A2DP focus iron rule: caller pauses main playback BEFORE mic opens.
  await opts.beforeOpenMic?.();
  if (opts.signal?.aborted) throw new Error('mic:aborted');

  const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
    throw new Error('mic:unsupported');
  }

  let stream: MediaStream;
  try {
    stream = await mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
  } catch (err) {
    throw normalizeMicError(err);
  }
  const releaseMic = holdMic(); // the lookup card's listen strip stays silent while this is open

  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let silentGain: GainNode | null = null;
  let stopPosted = false;
  let releasePromise: Promise<void> | null = null;
  let resolveFlush: (() => void) | null = null;

  // Idempotent shared promise so concurrent stop()/cancel() always await actual track.stop() & ctx.close().
  const releaseHardware = (): Promise<void> => {
    if (releasePromise) return releasePromise;
    releasePromise = (async () => {
      resolveFlush?.();
      resolveFlush = null;
      try {
        if (workletNode) {
          if (!stopPosted) {
            stopPosted = true;
            try { workletNode.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
          }
          workletNode.port.onmessage = null;
          workletNode.disconnect();
          workletNode = null;
        }
        if (scriptNode) {
          scriptNode.onaudioprocess = null;
          scriptNode.disconnect();
          scriptNode = null;
        }
        if (source) {
          source.disconnect();
          source = null;
        }
        if (silentGain) {
          silentGain.disconnect();
          silentGain = null;
        }
      } finally {
        for (const track of stream.getTracks()) {
          try { track.stop(); } catch { /* ignore */ }
        }
        releaseMic();
        if (ctx) {
          const closing = ctx;
          ctx = null;
          try { await closing.close(); } catch { /* ignore */ }
        }
      }
    })();
    return releasePromise;
  };

  const chunks: Float32Array[] = [];
  let totalSamples = 0;
  let silenceState = createSilenceState();
  let stopped = false;
  let flushing = false;
  let settledResult: Promise<RecordingResult> | null = null;
  let inputSampleRate = SHADOW_SAMPLE_RATE;
  const envelopeBins = opts.envelopeBins ?? DEFAULT_ENVELOPE_BINS;

  const appendChunk = (samples: Float32Array): Float32Array => {
    const copy = new Float32Array(samples.length);
    copy.set(samples);
    chunks.push(copy);
    totalSamples += copy.length;
    return copy;
  };

  const flushWorkletTail = async (): Promise<void> => {
    if (!workletNode || stopPosted) return;
    flushing = true;
    stopPosted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>(resolve => {
        resolveFlush = resolve;
        timer = setTimeout(resolve, WORKLET_FLUSH_TIMEOUT_MS);
        try {
          workletNode?.port.postMessage({ type: 'stop' });
        } catch {
          resolve();
        }
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      resolveFlush = null;
      flushing = false;
    }
  };

  const finalize = (reason: 'manual' | 'silence' | 'max'): Promise<RecordingResult> => {
    if (settledResult) return settledResult;
    settledResult = (async () => {
      try {
        if (reason === 'manual' && !stopped) {
          await flushWorkletTail();
        }
        stopped = true;
        await releaseHardware();
        const raw = concatFloat32(chunks, totalSamples);
        const samples16k = inputSampleRate === SHADOW_SAMPLE_RATE
          ? raw
          : resampleLinear(raw, inputSampleRate, SHADOW_SAMPLE_RATE);
        const wav = encodeWav16kMono(samples16k, SHADOW_SAMPLE_RATE);
        const wavBytes = new Uint8Array(wav.byteLength);
        wavBytes.set(wav);
        const blob = new Blob([wavBytes], { type: 'audio/wav' });
        const durationSec = samples16k.length / SHADOW_SAMPLE_RATE;
        const envelope = computeRmsEnvelope(samples16k, envelopeBins);
        return { wav, blob, samples16k, durationSec, envelope, stopReason: reason };
      } finally {
        stopped = true;
        await releaseHardware();
        chunks.length = 0;
        totalSamples = 0;
      }
    })();
    return settledResult;
  };

  const onSamples = (samples: Float32Array) => {
    if (stopped || samples.length === 0) return;
    const copy = appendChunk(samples);
    if (flushing) return;
    const rms = frameRms(copy);
    const chunkMs = (copy.length / inputSampleRate) * 1000;
    const step = shouldSilenceStop(silenceState, rms, chunkMs, opts.silence);
    silenceState = step.next;
    opts.onLevel?.(rms, silenceState.elapsedMs);
    if (opts.autoStop !== false && step.stop && step.reason) {
      const reason = step.reason;
      stopped = true;
      void finalize(reason).then(res => { opts.onAutoStop?.(res); });
    }
  };

  const onInitAbort = () => {
    stopped = true;
    void releaseHardware();
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      await releaseHardware();
      throw new Error('mic:aborted');
    }
    opts.signal.addEventListener('abort', onInitAbort, { once: true });
  }

  try {
    ctx = createAudioContext();
    if (opts.signal?.aborted) throw new Error('mic:aborted');
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      await ctx.resume();
    }
    if (opts.signal?.aborted) throw new Error('mic:aborted');
    inputSampleRate = ctx.sampleRate || SHADOW_SAMPLE_RATE;
    source = ctx.createMediaStreamSource(stream);
    silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(ctx.destination);

    let wired = false;
    if (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function' && typeof AudioWorkletNode !== 'undefined') {
      try {
        await ctx.audioWorklet.addModule(resolveWorkletUrl());
        if (opts.signal?.aborted) throw new Error('mic:aborted');
        workletNode = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        workletNode.port.onmessage = (ev: MessageEvent) => {
          const data = ev.data as { samples?: Float32Array; done?: boolean } | undefined;
          if (data?.samples instanceof Float32Array) onSamples(data.samples);
          if (data?.done) {
            resolveFlush?.();
            resolveFlush = null;
          }
        };
        source.connect(workletNode);
        workletNode.connect(silentGain);
        wired = true;
      } catch (err) {
        if (opts.signal?.aborted) throw new Error('mic:aborted');
        workletNode = null;
        void err;
      }
    }

    if (opts.signal?.aborted) throw new Error('mic:aborted');
    if (!wired) {
      if (typeof ctx.createScriptProcessor !== 'function') {
        throw new Error('mic:unsupported');
      }
      scriptNode = ctx.createScriptProcessor(2048, 1, 1);
      scriptNode.onaudioprocess = (ev: AudioProcessingEvent) => {
        const input = ev.inputBuffer.getChannelData(0);
        if (input) onSamples(input);
      };
      source.connect(scriptNode);
      scriptNode.connect(silentGain);
    }
  } catch (err) {
    opts.signal?.removeEventListener('abort', onInitAbort);
    await releaseHardware();
    throw normalizeMicError(err);
  }
  opts.signal?.removeEventListener('abort', onInitAbort);

  return {
    stop: () => finalize('manual'),
    cancel: async () => {
      stopped = true;
      chunks.length = 0;
      totalSamples = 0;
      await releaseHardware();
    },
  };
}
