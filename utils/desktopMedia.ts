// 桌面端 Route B 媒体/语音/本地 whisper 守护与开口练识别 Tauri 命令（拆分自 utils/desktop.ts 以保持单文件 ≤ 500 行；仅供 desktop.ts / speakAsr.ts 调用）。
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

let jobSeq = 0;
const nextJobId = (prefix: string) => `${prefix}-${Date.now()}-${++jobSeq}`;
const makeAbortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });

// Article Edge TTS synthesis (src-tauri/src/tts_article.rs) and SSRF-safe web HTML fetch.
export type TtsArticleProgress = { done: number; total: number };
export type TtsArticleWord = { word: string; start: number; end: number; line: number };
export type TtsArticleResult = { audioPath: string; srt: string; words: TtsArticleWord[] };
export type FetchArticleResult = { finalUrl: string; html: string };

export async function ttsArticle(
  id: string,
  lines: string[],
  voice: string,
  rate = '+0%',
  onProgress?: (p: TtsArticleProgress) => void,
  voices?: string[],
): Promise<TtsArticleResult> {
  const core = await import('@tauri-apps/api/core');
  const dispatch = (p: TtsArticleProgress) => onProgress?.(p);
  const channel = typeof core.Channel === 'function'
    ? new core.Channel<TtsArticleProgress>(dispatch)
    : ({ onmessage: dispatch } as unknown);
  return invoke<TtsArticleResult>('tts_article', {
    id, lines, voice, voices: voices?.length ? voices : null, rate, onProgress: channel,
  });
}

export async function fetchArticleHtml(url: string): Promise<FetchArticleResult> {
  const res = await invoke<FetchArticleResult | string>('fetch_article_html', { url });
  return typeof res === 'string'
    ? { finalUrl: url, html: res }
    : { finalUrl: res?.finalUrl || url, html: res?.html ?? '' };
}

// Blind-ASR transcription for shadowing & speak-drill (src-tauri/src/shadow.rs & speak_asr.rs).
export type ShadowWord = { word: string; start: number; end: number };
export type ShadowTranscript = { text: string; words: ShadowWord[] };
export type ShadowTranscribeArgs = {
  wavBytes: Uint8Array;
  lang: string;
  engine: 'groq' | 'bailian' | 'custom' | 'local';
  apiKey?: string | null;
  apiUrl?: string | null;
  model?: string | null;
  gpu?: boolean;
  gpuName?: string | null;
  jobId?: string;
  signal?: AbortSignal;
};

export const shadowCancel = (jobId: string): Promise<void> =>
  invoke<void>('shadow_cancel', { jobId });

export async function shadowTranscribe(args: ShadowTranscribeArgs): Promise<ShadowTranscript> {
  const { signal } = args;
  if (signal?.aborted) throw makeAbortError();
  const jobId = args.jobId || nextJobId('shadow');
  const raw = invoke<ShadowTranscript>('shadow_transcribe', {
    wavBytes: Array.from(args.wavBytes),
    lang: args.lang,
    engine: args.engine,
    apiKey: args.apiKey ?? null,
    apiUrl: args.apiUrl ?? null,
    model: args.model ?? null,
    gpu: args.gpu ?? false,
    gpuName: args.gpuName ?? null,
    jobId,
  });
  if (!signal) return raw;

  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      void shadowCancel(jobId).catch(() => {});
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // Suppress unhandled rejection if Rust returns Err("cancelled") after abort promise already rejected.
  raw.catch(() => {});
  try {
    return await Promise.race([raw, aborted]);
  } catch (err) {
    if (signal.aborted) throw makeAbortError();
    throw err;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

// Speak-drill standalone local base model (`ggml-base-q5_1.bin`, ~60MB, no VAD required; src-tauri/src/speak_asr.rs).
export type SpeakBaseModelStatus = {
  ready: boolean;
  activeModel: 'turbo' | 'small' | 'base' | null;
  baseInstalled: boolean;
  binaryInstalled: boolean;
  dir: string;
  bytes: number;
};

export const speakBaseModelStatus = (
  preferred?: string | null,
  gpu?: boolean,
): Promise<SpeakBaseModelStatus> =>
  invoke<SpeakBaseModelStatus>('speak_base_model_status', {
    preferred: preferred ?? null,
    gpu: gpu ?? false,
  });

export const cancelSpeakBaseModelInstall = (jobId?: string | null): Promise<void> =>
  invoke<void>('cancel_speak_base_model_install', { jobId: jobId ?? null });

export const onSpeakBaseModelProgress = (fn: (pct: number) => void): Promise<UnlistenFn> =>
  listen<number>('speak-base-model-progress', e => fn(e.payload));

export async function installSpeakBaseModel(
  onProgress: (pct: number) => void,
  opts?: { gpu?: boolean; signal?: AbortSignal; jobId?: string },
): Promise<void> {
  const signal = opts?.signal;
  if (signal?.aborted) throw makeAbortError();
  const jobId = opts?.jobId || nextJobId('base');
  let settled = false;
  let lastPct = -1;
  const report = (pct: number) => {
    if (settled || signal?.aborted) return;
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    if (clamped !== lastPct) {
      lastPct = clamped;
      onProgress(clamped);
    }
  };
  const unlisten = await onSpeakBaseModelProgress(report);
  if (signal?.aborted) {
    settled = true;
    unlisten();
    throw makeAbortError();
  }
  const raw = invoke<void>('install_speak_base_model', {
    jobId,
    gpu: opts?.gpu ?? false,
  });
  let onAbort: (() => void) | null = null;
  const race = signal
    ? Promise.race([
      raw,
      new Promise<never>((_, reject) => {
        onAbort = () => {
          void cancelSpeakBaseModelInstall(jobId).catch(() => {});
          reject(makeAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ])
    : raw;
  if (signal) raw.catch(() => {});
  try {
    await race;
    report(100);
  } catch (err) {
    if (signal?.aborted) throw makeAbortError();
    throw err;
  } finally {
    settled = true;
    unlisten();
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

// Optional desktop local whisper-server daemon (src-tauri/src/whisper_daemon.rs, loopback 127.0.0.1:0).
export type WhisperDaemonStatus = {
  available: boolean; running: boolean; endpoint: string | null;
  model: string | null; serverPath: string | null; idleTimeoutSecs: number;
};

export const whisperDaemonStatus = (model?: string, gpu?: boolean): Promise<WhisperDaemonStatus> =>
  invoke<WhisperDaemonStatus>('whisper_daemon_status', { model: model ?? null, gpu: gpu ?? false });
export const whisperDaemonStart = (model?: string, gpu?: boolean, gpuName?: string | null): Promise<WhisperDaemonStatus> =>
  invoke<WhisperDaemonStatus>('whisper_daemon_start', { model: model ?? null, gpu: gpu ?? false, gpuName: gpuName ?? null });
export const whisperDaemonStop = (): Promise<WhisperDaemonStatus> =>
  invoke<WhisperDaemonStatus>('whisper_daemon_stop');
