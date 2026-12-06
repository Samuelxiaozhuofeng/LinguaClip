// 三步跟读与单句循环互斥：跟读录音或回放期间挂起页面单句循环，并在暂停主播放时立即清掉待续播的循环计时器。
import { useCallback, useEffect, useRef } from 'react';
import { holdPageLoop } from '../utils/loop';

const clearListeners = new Set<() => void>();

/** Register a player's loop-timer clear callback (e.g. useVideoPlayer.clearLoop). */
export function subscribeShadowLoopClear(fn: () => void): () => void {
  clearListeners.add(fn);
  return () => {
    clearListeners.delete(fn);
  };
}

/** Notify active players to cancel any pending single-line loop timer immediately. */
export function notifyShadowPauseMain(): void {
  clearListeners.forEach(fn => fn());
}

/**
 * Hold the page's single-line loop while shadowing owns audio (recording or playing back
 * the user's clip), and wrap `onPauseMain` so pending loop timers are cleared synchronously
 * before opening the mic or starting user playback. Always releases on inactive or unmount.
 */
export function useShadowLoopHold(
  active: boolean,
  onPauseMain: () => void | Promise<void>,
): () => void | Promise<void> {
  const onPauseRef = useRef(onPauseMain);
  onPauseRef.current = onPauseMain;

  useEffect(() => {
    if (!active) return;
    notifyShadowPauseMain();
    return holdPageLoop();
  }, [active]);

  return useCallback(() => {
    notifyShadowPauseMain();
    return onPauseRef.current();
  }, []);
}
