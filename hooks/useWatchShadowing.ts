// Watch-page shadowing adapter (B1.4): binds WatchPage video/target/navigation to useShadowing,
// using one-shot single-line playback for "原声" comparison so recording stays intact.
import type { Subtitle } from '../types';
import type { DictLang } from '../utils/dictionary';
import { useShadowing, type ShadowingState } from './useShadowing';

export function useWatchShadowing(args: {
  videoRef: { current: HTMLVideoElement | null };
  target: Subtitle | null;
  lang: DictLang;
  playing: boolean;
  blocked: boolean;
  clearLoopGap: () => void;
  navRef: { current: { replay: () => void; next: () => void; playOriginal?: () => void } };
}): ShadowingState {
  const { videoRef, target, lang, playing, blocked, clearLoopGap, navRef } = args;
  return useShadowing({
    line: target,
    lang,
    playing,
    blocked,
    shortcutId: 'watch.shadow',
    gapShortcutId: 'watch.shadowGap',
    onPauseMain: () => { clearLoopGap(); videoRef.current?.pause(); },
    onPlayOriginal: () => (navRef.current.playOriginal ?? navRef.current.replay)(),
    onAdvance: () => navRef.current.next(),
    isAtLineEnd: () => !!target && !!videoRef.current && videoRef.current.currentTime >= target.endTime - 0.15,
  });
}
