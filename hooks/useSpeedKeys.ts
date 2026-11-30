import { useEffect, useRef } from 'react';
import { usePracticeContext } from './usePracticeContext';
import { matches } from '../utils/shortcuts';
import { SPEEDS, stepSpeed, toggleSpeed } from '../utils/speedPref';

// The dictation page's speed keys (docs/phrase.md「听写页底栏」): one step slower / faster, and
// 1× ⇄ the last other speed. They change the remembered speed, so the line playing now changes
// at once. blocked: recording an Anki clip, a done overlay, the retry sheet or the AI tutor is up.
export function useSpeedKeys(blocked: boolean) {
  const { video, actions } = usePracticeContext();
  const speed = video.playbackSpeed;
  const now = useRef(speed);
  now.current = speed;
  const lastOther = useRef<number | null>(speed !== 1 ? speed : null);
  useEffect(() => { if (speed !== 1) lastOther.current = speed; }, [speed]);
  const set = useRef(actions.onSetPlaybackSpeed);
  set.current = actions.onSetPlaybackSpeed;

  useEffect(() => {
    if (blocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const cur = now.current;
      const next = matches(e, 'dict.slower') ? stepSpeed(SPEEDS.dictation, cur, -1)
        : matches(e, 'dict.faster') ? stepSpeed(SPEEDS.dictation, cur, 1)
        : matches(e, 'dict.speedReset') ? toggleSpeed(cur, lastOther.current)
        : null;
      if (next === null) return;
      e.preventDefault();
      if (next !== cur) set.current(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [blocked]);
}
