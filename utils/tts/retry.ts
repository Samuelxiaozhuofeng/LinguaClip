// 付费发音服务的重试（docs/tts-providers.md §3）：只在网络 / 超时 / 429 / 5xx 时再试，最多共 3 次，带短退避；4xx 一律不重试。
// 每次尝试有自己的超时，盖住整个请求（含音频体读取），到点取消这次请求、按超时再试。
// 服务商可自定单次时限、超时不再试（Gemini：生成慢、被取消的请求可能照样计费，见适配器 attemptTimeoutMs / retryOnTimeout）。
import { TtsError } from './types';

export const PAID_TTS_ATTEMPTS = 3;
export const PAID_TTS_BACKOFF_MS = [400, 1000];
export const PAID_ATTEMPT_TIMEOUT_MS = 7000;
/** Longest a paid synthesis can take: every attempt timing out plus the back-offs (≈ 22.4 s). */
export const PAID_TTS_BUDGET_MS = PAID_TTS_ATTEMPTS * PAID_ATTEMPT_TIMEOUT_MS + PAID_TTS_BACKOFF_MS.reduce((a, b) => a + b, 0);

/** Network-level failure, timeout, HTTP 429 or 5xx — worth another try. 401/402/400 etc. are not. */
export function isRetryableTtsError(e: unknown): boolean {
  if (!(e instanceof TtsError)) return true; // a raw thrown error = transport failure
  if (e.status !== undefined) return e.status === 429 || e.status >= 500;
  return e.code === 'network' || e.code === 'timeout';
}

const wait = (ms: number) => new Promise<void>(res => setTimeout(res, ms));

/** One attempt with a hard deadline over the whole request (headers and body): on timeout the request is aborted. */
export function withAttemptTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ac = new AbortController();
  return new Promise<T>((res, rej) => {
    const timer = setTimeout(() => { ac.abort(); rej(new TtsError('timeout', '请求超时')); }, ms);
    run(ac.signal).then(v => { clearTimeout(timer); res(v); }, e => { clearTimeout(timer); rej(e); });
  });
}

export async function withTtsRetry<T>(
  run: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = wait,
  retryOnTimeout = true,
): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (i + 1 >= PAID_TTS_ATTEMPTS || !isRetryableTtsError(e)) throw e;
      if (!retryOnTimeout && e instanceof TtsError && e.code === 'timeout') throw e;
      await sleep(PAID_TTS_BACKOFF_MS[i] ?? PAID_TTS_BACKOFF_MS[PAID_TTS_BACKOFF_MS.length - 1]);
    }
  }
}
