import { useEffect, useRef } from 'react';
import { usePracticeContext } from './usePracticeContext';
import { matches } from '../utils/shortcuts';
import { speedKeyTarget } from '../utils/speedPref';
import { SLOW_REPLAY_RATE } from '../utils/studyWays';

// The dictation page's speed keys (docs/phrase.md「听写页底栏」): one step slower / faster, and
// 1× ⇄ the last other speed, all from the speed shown (0.75× while this line's replays are slowed).
// They change the remembered speed, so the line playing now changes at once. blocked: recording an
// Anki clip, a done overlay, the retry sheet or the AI tutor is up.
export function useSpeedKeys(blocked: boolean) {
  const { video, actions } = usePracticeContext();
  const speed = video.playbackSpeed;
  const shown = useRef(speed);
  shown.current = video.lineSlowed ? SLOW_REPLAY_RATE : speed;
  const lastOther = useRef<number | null>(speed !== 1 ? speed : null);
  useEffect(() => { if (speed !== 1) lastOther.current = speed; }, [speed]);
  const set = useRef(actions.onSetPlaybackSpeed);
  set.current = actions.onSetPlaybackSpeed;

  useEffect(() => {
    if (blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const action = matches(e, 'dict.slower') ? 'slower' : matches(e, 'dict.faster') ? 'faster' : matches(e, 'dict.speedReset') ? 'reset' : null;
      if (!action) return;
      e.preventDefault();
      const next = speedKeyTarget(action, shown.current, lastOther.current);
      if (next !== null) set.current(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [blocked]);
}
