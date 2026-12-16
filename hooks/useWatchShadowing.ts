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
  gapBlocked?: boolean; // 只挡跟读留白倒计时（退出回听停在 W 的这次暂停），不挡 M / G 快捷键
  clearLoopGap: () => void;
  navRef: { current: { replay: () => void; next: () => void; playOriginal?: () => void } };
  held?: () => boolean; // 「轮到你说」holds the main player: the countdown / original never move it meanwhile
}): ShadowingState {
  const { videoRef, target, lang, playing, blocked, gapBlocked, clearLoopGap, navRef, held } = args;
  return useShadowing({
    line: target,
    lang,
    playing,
    blocked,
    gapBlocked,
    shortcutId: 'watch.shadow',
    gapShortcutId: 'watch.shadowGap',
    onPauseMain: () => { clearLoopGap(); videoRef.current?.pause(); },
    onPlayOriginal: () => { if (!held?.()) (navRef.current.playOriginal ?? navRef.current.replay)(); },
    onAdvance: () => { if (!held?.()) navRef.current.next(); },
    isAtLineEnd: () => !!target && !!videoRef.current && videoRef.current.currentTime >= target.endTime - 0.15,
  });
}
