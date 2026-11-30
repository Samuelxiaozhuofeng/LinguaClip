// 桌面端 Route B 媒体/语音/本地 whisper 守护 Tauri 命令（拆分自 utils/desktop.ts 以保持单文件 ≤ 500 行；仅供 desktop.ts 统一再导出）。
import { invoke } from '@tauri-apps/api/core';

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

// Blind-ASR transcription for three-step shadowing (src-tauri/src/shadow.rs).
export type ShadowWord = { word: string; start: number; end: number };
export type ShadowTranscript = { text: string; words: ShadowWord[] };
export type ShadowTranscribeArgs = {
  wavBytes: Uint8Array;
  lang: string;
  engine: 'groq' | 'bailian' | 'custom' | 'local';
  apiKey?: string | null;
  apiUrl?: string | null;
  model?: string | null;
  signal?: AbortSignal;
};

export async function shadowTranscribe(args: ShadowTranscribeArgs): Promise<ShadowTranscript> {
  return invoke<ShadowTranscript>('shadow_transcribe', {
    wavBytes: Array.from(args.wavBytes),
    lang: args.lang,
    engine: args.engine,
    apiKey: args.apiKey ?? null,
    apiUrl: args.apiUrl ?? null,
    model: args.model ?? null,
  });
}

// Optional desktop local whisper-server daemon (src-tauri/src/whisper_daemon.rs, loopback 127.0.0.1:0).
export type WhisperDaemonStatus = {
  available: boolean; running: boolean; endpoint: string | null;
  model: string | null; serverPath: string | null; idleTimeoutSecs: number;
};

export const whisperDaemonStatus = (model?: string): Promise<WhisperDaemonStatus> =>
  invoke<WhisperDaemonStatus>('whisper_daemon_status', { model: model ?? null });
export const whisperDaemonStart = (model?: string): Promise<WhisperDaemonStatus> =>
  invoke<WhisperDaemonStatus>('whisper_daemon_start', { model: model ?? null });
export const whisperDaemonStop = (): Promise<WhisperDaemonStatus> =>
  invoke<WhisperDaemonStatus>('whisper_daemon_stop');
