// 看图学词练习会话纯逻辑辅助：过滤空词出题、单词朗读不二次触发付费 TTS（付费模式失败不出系统声）、可取消延迟任务定时器（零 React 依赖）。
import type { PictureItem } from '../../types';
import type { DictLang } from '../dictionary';

/** Build a shuffled quiz slot order containing only active items with a non-empty word. */
export function buildQuizOrder(
  items: readonly PictureItem[],
  rng: () => number = Math.random,
): number[] {
  const out = items
    .filter(it => !it.gone && it.word.trim().length > 0)
    .map(it => it.slot);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export interface SpeakPictureWordDeps {
  fetchWordUrl: (word: string, recordId: string) => Promise<string | null>;
  playAudioUrl: (url: string) => Promise<boolean>;
  speakSystem: (text: string, lang: DictLang) => void;
  isCurrent: () => boolean;
  /** Paid TTS mode: a failed read-aloud stays silent instead of the system voice. */
  noSystemFallback?: () => boolean;
}

/**
 * Pronounce a picture word once via `wordVoiceUrl` (free: dictionary -> Edge; paid: the chosen service only).
 * If it returns null or audio playback fails: free mode falls back to system speech, paid mode stays silent;
 * neither re-enters `loadClip` / `synthesizeTts` (no double paid-TTS billing).
 */
export async function speakPictureWordOnce(
  word: string,
  recordId: string,
  lang: DictLang,
  deps: SpeakPictureWordDeps,
): Promise<'audio' | 'system' | 'silent' | 'skipped'> {
  const clean = word.trim();
  if (!clean) return 'skipped';
  const url = await deps.fetchWordUrl(clean, recordId).catch(() => null);
  if (!deps.isCurrent()) return 'skipped';
  if (url) {
    const played = await deps.playAudioUrl(url).catch(() => false);
    if (played) return 'audio';
    if (!deps.isCurrent()) return 'skipped';
  }
  if (deps.noSystemFallback?.()) return 'silent';
  deps.speakSystem(clean, lang);
  return 'system';
}

export interface DelayedTask {
  schedule: (fn: () => void, ms: number) => void;
  cancel: () => void;
  isPending: () => boolean;
}

/** Cancellable single-slot delayed timer (cancels any prior pending timer before scheduling). */
export function createDelayedTask(
  setTimer: (fn: () => void, ms: number) => number = (fn, ms) => window.setTimeout(fn, ms),
  clearTimer: (id: number) => void = (id) => window.clearTimeout(id),
): DelayedTask {
  let id: number | null = null;
  return {
    schedule(fn, ms) {
      if (id !== null) clearTimer(id);
      id = setTimer(() => {
        id = null;
        fn();
      }, ms);
    },
    cancel() {
      if (id !== null) {
        clearTimer(id);
        id = null;
      }
    },
    isPending() {
      return id !== null;
    },
  };
}
